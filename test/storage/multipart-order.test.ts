/**
 * Multipart files keep the request's order (framework#95 item 3, hub RFC-0042 §8.3).
 *
 * Each file is written to its own temp file, and a large file takes longer to flush and close
 * than a small one sent after it. `files`, `filesIn()` and `file()` must still list the files in
 * the order the client sent them, not the order their temp files finished: a form with several
 * files in one field (`attachments[]`, the pages of a scan) relies on that order, and an add-on
 * indexes files by it.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseMultipart } from '../../src/storage/multipart.ts'

let temp: string
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sv-up-order-'))
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
})

interface FilePart {
  readonly field: string
  readonly filename: string
  readonly size: number
}

/** The bytes of a file part: its name repeated, so each file's content is recognisable. */
function content(part: FilePart): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(part.size)
  const label = new TextEncoder().encode(`${part.filename};`)
  for (let i = 0; i < bytes.length; i++) bytes[i] = label[i % label.length] ?? 0
  return bytes
}

/** A multipart request with the parts in this order, encoded to bytes first (see uploads.test.ts). */
async function request(parts: readonly FilePart[], fields: Readonly<Record<string, string>> = {}) {
  const fd = new FormData()
  for (const [name, value] of Object.entries(fields)) fd.append(name, value)
  for (const part of parts)
    fd.append(part.field, new Blob([content(part)], { type: 'text/plain' }), part.filename)
  const encoded = new Response(fd)
  return new Request('http://x.test/upload', {
    method: 'POST',
    body: await encoded.arrayBuffer(),
    headers: { 'content-type': encoded.headers.get('content-type') ?? '' },
  })
}

/**
 * Large and small files interleaved, so temp files finish out of order: each large file is still
 * flushing when the small ones after it have closed.
 */
function interleaved(field: (index: number) => string, count: number): FilePart[] {
  return Array.from({ length: count }, (_, index) => ({
    field: field(index),
    filename: `f${String(index).padStart(2, '0')}.txt`,
    size: index % 3 === 0 ? 3 * 1024 * 1024 : 1 + index,
  }))
}

describe('multipart files keep the request order', () => {
  it('many files in one field: files and filesIn() list them as sent, every time', async () => {
    const parts = interleaved(() => 'attachments', 12)
    const expected = parts.map((part) => part.filename)
    for (let run = 0; run < 5; run++) {
      const result = await parseMultipart(await request(parts), {
        tempDir: temp,
        maxFiles: 20,
      })
      try {
        expect(
          result.files.map((file) => file.clientName),
          `run ${run}`,
        ).toEqual(expected)
        expect(result.filesIn('attachments').map((file) => file.clientName)).toEqual(expected)
        // The bytes belong to the file of that name (the order is not just a relabelling).
        for (const [index, file] of result.filesIn('attachments').entries()) {
          const part = parts[index]
          expect(file.size).toBe(part?.size)
          if (part === undefined) throw new Error(`no part ${index}`)
          const onDisk = createHash('sha256')
            .update(await readFile(file.tempPath))
            .digest('hex')
          expect(onDisk).toBe(createHash('sha256').update(content(part)).digest('hex'))
          expect(file.sha256).toBe(onDisk)
        }
      } finally {
        await result.cleanup()
      }
    }
  })

  it('files across several fields keep their order, overall and within each field', async () => {
    const fields = ['scan', 'cover', 'scan', 'scan', 'cover', 'scan', 'other', 'scan']
    const parts = interleaved((index) => fields[index] ?? 'other', fields.length)
    const result = await parseMultipart(await request(parts, { title: 'Q3' }), {
      tempDir: temp,
      maxFiles: 20,
    })
    try {
      expect(result.fields).toEqual({ title: ['Q3'] })
      expect(result.files.map((file) => file.clientName)).toEqual(
        parts.map((part) => part.filename),
      )
      for (const name of ['scan', 'cover', 'other'])
        expect(
          result.filesIn(name).map((file) => file.clientName),
          name,
        ).toEqual(parts.filter((part) => part.field === name).map((part) => part.filename))
      // file() is the first file the client sent in that field.
      expect(result.file('scan')?.clientName).toBe('f00.txt')
      expect(result.file('cover')?.clientName).toBe('f01.txt')
    } finally {
      await result.cleanup()
    }
    expect(await readdir(temp)).toEqual([])
  })
})
