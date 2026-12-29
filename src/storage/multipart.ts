/**
 * Streaming multipart parsing with limits enforced **while streaming** (RFC-0002 §3).
 *
 * Files are written straight to a temp folder as they arrive, hashed and measured on the fly,
 * and their first bytes are sniffed for the real type. The moment any limit is crossed the
 * request is abandoned: reading stops, every temp file is deleted, and a problem is thrown
 * (`file_too_large` / `too_many_files` 413, `upload_incomplete` 400, `payload_too_large` 413).
 * Temp files are also deleted when the caller is done (`cleanup()`), whatever happened.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type busboy from 'busboy'
import { StrutvaneError, ValidationError } from '../core/index.ts'
import { lazyRequire } from '../support/lazy.ts'
import { sanitizeFileName } from './keys.ts'
import { detectMime, SNIFF_BYTES } from './mime.ts'
import { UploadedFile } from './uploaded-file.ts'

/** Limits for one multipart request. All are enforced during streaming. */
export interface MultipartLimits {
  /** Max bytes per file. Default 25 MB. */
  readonly maxFileSize?: number
  /** Max number of files. Default 10. */
  readonly maxFiles?: number
  /** Max bytes across all files. Default 100 MB. */
  readonly maxTotalSize?: number
  /** Max number of non-file fields. Default 100. */
  readonly maxFields?: number
  /** Max bytes per non-file field value. Default 64 KB. */
  readonly maxFieldSize?: number
  /** Max parts (files + fields). Default 200. */
  readonly maxParts?: number
  /** Allowed file field names. Files in other fields are rejected. Default: any. */
  readonly fileFields?: readonly string[]
  /** Abort when no bytes arrive for this long (stalled uploads). Default 30 s. */
  readonly idleTimeoutMs?: number
  /**
   * Abort when the whole request takes longer than this, however steadily bytes arrive.
   * Default 120 s. Without a total deadline a client sending one byte just before every idle
   * timeout could hold a connection, a parser and temp files open indefinitely.
   */
  readonly totalTimeoutMs?: number
  /** Temp folder. Default the OS temp dir. */
  readonly tempDir?: string
}

/**
 * A parsed multipart request. Call `cleanup()` when done (also safe after `store()`).
 *
 * Files are listed in the order the client sent them (request order), in `files` and in
 * `filesIn()`, whatever order their temp files finished writing in: a large file sent first is
 * still first. Forms rely on it for several files in one field (`attachments[]`, the pages of a
 * scan).
 *
 * @example
 * const upload = await parseMultipart(request)
 * try {
 *   const pages = upload.filesIn('pages') // in the order the client sent them
 * } finally {
 *   await upload.cleanup()
 * }
 */
export interface MultipartResult {
  readonly fields: Readonly<Record<string, readonly string[]>>
  /** Every file, in request order. */
  readonly files: readonly UploadedFile[]
  /** The first file the client sent in one field. */
  file(name: string): UploadedFile | undefined
  /** The files of one field, in request order. */
  filesIn(name: string): UploadedFile[]
  cleanup(): Promise<void>
}

const MB = 1024 * 1024

/** `busboy`, loaded on the first upload: CLI runs and most requests never need it (issue #35). */
const loadBusboy = lazyRequire<typeof busboy>('busboy')

/** Parse a multipart/form-data request. */
export async function parseMultipart(
  request: Request,
  limits: MultipartLimits = {},
): Promise<MultipartResult> {
  const type = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\s*;/i.test(type)) {
    throw new StrutvaneError('unsupported_media_type', {
      status: 415,
      params: { expected: 'multipart/form-data' },
    })
  }
  if (!request.body) throw new StrutvaneError('upload_incomplete', { status: 400 })
  // Loaded before the temp folder exists and outside the parser's try: a missing package is a
  // server fault (500), never reported to the client as a malformed upload.
  const createParser = loadBusboy()
  const maxFileSize = limits.maxFileSize ?? 25 * MB
  const maxFiles = limits.maxFiles ?? 10
  const maxTotal = limits.maxTotalSize ?? 100 * MB
  const dir = join(limits.tempDir ?? tmpdir(), `strutvane-upload-${randomUUID()}`)
  await mkdir(dir, { recursive: true })

  // A prototype-free map: field names like `__proto__` or `constructor` are just names.
  const fields: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  // One slot per file part, taken when the part starts (busboy reports parts in request order)
  // and filled when its temp file is closed. Temp files close in whatever order the disk finishes
  // them (a large file sent first closes after a small one sent next), so the result is read from
  // the slots, never from completion order.
  const slots: (UploadedFile | undefined)[] = []
  const cleanup = async (): Promise<void> => {
    // Retries: Windows may hold a just-closed temp file for a moment (EBUSY/EPERM).
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  let parser: busboy.Busboy
  try {
    parser = createParser({
      headers: { 'content-type': type },
      limits: {
        fileSize: maxFileSize,
        files: maxFiles,
        fields: limits.maxFields ?? 100,
        fieldSize: limits.maxFieldSize ?? 64 * 1024,
        parts: limits.maxParts ?? 200,
        headerPairs: 20,
      },
    })
  } catch (error) {
    await cleanup().catch(() => undefined)
    throw new StrutvaneError('upload_incomplete', { status: 400, cause: error })
  }

  const source = Readable.fromWeb(
    request.body as import('node:stream/web').ReadableStream<Uint8Array>,
  )
  let total = 0
  let failure: unknown
  const pending: Promise<void>[] = []
  const writers = new Set<WriteStream>()
  const closed: Promise<void>[] = []

  const done = new Promise<void>((resolveDone, rejectDone) => {
    let idle: ReturnType<typeof setTimeout> | undefined
    const deadline = setTimeout(
      () => fail(new StrutvaneError('upload_incomplete', { status: 408 })),
      limits.totalTimeoutMs ?? 120_000,
    )
    const resetIdle = (): void => {
      clearTimeout(idle)
      idle = setTimeout(
        () => fail(new StrutvaneError('upload_incomplete', { status: 408 })),
        limits.idleTimeoutMs ?? 30_000,
      )
    }
    const fail = (error: unknown): void => {
      if (failure !== undefined) return
      failure = error
      clearTimeout(idle)
      clearTimeout(deadline)
      source.unpipe(parser)
      source.destroy()
      for (const w of writers) w.destroy()
      rejectDone(error)
    }

    parser.on('file', (name, stream, info) => {
      resetIdle()
      if (failure !== undefined) {
        stream.resume()
        return
      }
      if (limits.fileFields && !limits.fileFields.includes(name)) {
        stream.resume()
        fail(new ValidationError([{ path: [name], code: 'unknown_field' }]))
        return
      }
      const slot = slots.length
      slots.push(undefined)
      const tempPath = join(dir, `${slot}-${randomUUID()}`)
      const out = createWriteStream(tempPath, { flags: 'wx' })
      // A disk error, or a write racing `fail()` destroying the stream, must reject the upload,
      // never surface as an uncaught exception.
      out.on('error', (error) =>
        fail(new StrutvaneError('upload_incomplete', { status: 400, cause: error })),
      )
      writers.add(out)
      closed.push(new Promise<void>((r) => out.once('close', () => r())))
      const hash = createHash('sha256')
      const head: Buffer[] = []
      let headLength = 0
      let size = 0
      pending.push(
        new Promise<void>((resolveFile) => {
          stream.on('data', (chunk: Buffer) => {
            if (failure !== undefined || out.destroyed) return
            resetIdle()
            size += chunk.length
            total += chunk.length
            if (total > maxTotal) {
              fail(new StrutvaneError('payload_too_large', { status: 413 }))
              return
            }
            hash.update(chunk)
            if (headLength < SNIFF_BYTES) {
              head.push(chunk.subarray(0, SNIFF_BYTES - headLength))
              headLength += Math.min(chunk.length, SNIFF_BYTES - headLength)
            }
            if (!out.write(chunk)) {
              stream.pause()
              out.once('drain', () => stream.resume())
            }
          })
          stream.on('limit', () =>
            fail(
              new StrutvaneError('file_too_large', { status: 413, params: { max: maxFileSize } }),
            ),
          )
          stream.on('error', (error) =>
            fail(new StrutvaneError('upload_incomplete', { status: 400, cause: error })),
          )
          stream.on('end', () => {
            if (failure !== undefined || out.destroyed) {
              resolveFile()
              return
            }
            out.end(() => {
              writers.delete(out)
              if (failure === undefined) {
                slots[slot] = new UploadedFile({
                  fieldName: name,
                  clientName: sanitizeFileName(info.filename),
                  clientMime: info.mimeType,
                  detectedMime: detectMime(new Uint8Array(Buffer.concat(head))),
                  size,
                  sha256: hash.digest('hex'),
                  tempPath,
                })
              }
              resolveFile()
            })
          })
        }),
      )
    })
    parser.on('field', (name, value, info) => {
      resetIdle()
      if (info.valueTruncated) {
        fail(
          new ValidationError([
            { path: [name], code: 'too_long', params: { max: limits.maxFieldSize ?? 64 * 1024 } },
          ]),
        )
        return
      }
      const list = fields[name] ?? []
      list.push(value)
      fields[name] = list
    })
    parser.on('filesLimit', () =>
      fail(new StrutvaneError('too_many_files', { status: 413, params: { max: maxFiles } })),
    )
    parser.on('fieldsLimit', () => fail(new StrutvaneError('payload_too_large', { status: 413 })))
    parser.on('partsLimit', () => fail(new StrutvaneError('payload_too_large', { status: 413 })))
    parser.on('error', (error) =>
      fail(new StrutvaneError('upload_incomplete', { status: 400, cause: error })),
    )
    parser.on('close', () => {
      clearTimeout(idle)
      clearTimeout(deadline)
      Promise.all(pending).then(() => {
        if (failure === undefined) resolveDone()
      }, fail)
    })
    source.on('error', (error) =>
      fail(new StrutvaneError('upload_incomplete', { status: 400, cause: error })),
    )
    source.on('aborted', () => fail(new StrutvaneError('upload_incomplete', { status: 400 })))
    // Any received byte counts as progress (not just part boundaries), so a large field or a
    // file header arriving slowly is not mistaken for a stall, and a stall is caught anywhere.
    source.on('data', resetIdle)
    resetIdle()
    source.pipe(parser)
  })

  try {
    await done
  } catch (error) {
    // Wait (briefly) for open temp files to close: Windows cannot delete open files. The timer is
    // cleared either way, so a rejected upload never leaves a 2 s timer behind it.
    let wait: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(closed),
      new Promise((r) => {
        wait = setTimeout(r, 2000)
      }),
    ])
    clearTimeout(wait)
    // The upload's own error is what the client and the logs need; a folder that can't be removed
    // yet must not replace it (the OS temp folder is the last resort).
    await cleanup().catch(() => undefined)
    throw error
  }
  // Every slot is filled once the parse succeeded (a file that did not finish fails the upload).
  const files = slots.filter((file): file is UploadedFile => file !== undefined)
  return {
    fields,
    files,
    file: (name) => files.find((f) => f.fieldName === name),
    filesIn: (name) => files.filter((f) => f.fieldName === name),
    cleanup,
  }
}
