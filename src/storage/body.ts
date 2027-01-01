/**
 * Helpers shared by disks: turning any {@link FileBody} into a byte stream while hashing and
 * counting it, so disks never buffer large files and always know size and sha256.
 *
 * @module
 */
import { createHash, type Hash } from 'node:crypto'
import type { FileBody } from '../contracts/index.ts'

/** Thrown by disks when a key does not exist. */
export class FileNotFoundError extends Error {
  override readonly name = 'FileNotFoundError'
  readonly key: string
  constructor(key: string) {
    super(`File not found: ${key}`)
    this.key = key
  }
}

/** A byte stream for a body. */
export function toStream(body: FileBody): ReadableStream<Uint8Array> {
  const source = typeof body === 'string' ? new TextEncoder().encode(body) : body
  if (source instanceof Uint8Array) {
    const bytes = source
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }
  return source
}

/** A pass-through that hashes and counts what flows through it. */
export function measuring(): {
  stream: TransformStream<Uint8Array, Uint8Array>
  result: () => { size: number; sha256: string }
} {
  const hash: Hash = createHash('sha256')
  let size = 0
  let digest: string | undefined
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk)
      size += chunk.byteLength
      controller.enqueue(chunk)
    },
  })
  return {
    stream,
    result: () => {
      digest ??= hash.digest('hex')
      return { size, sha256: digest }
    },
  }
}

/**
 * Read a whole stream into memory, refusing (and cancelling the stream) past `maxBytes`. For small
 * files only (`json()`); everything else streams.
 *
 * @example
 * const bytes = await readBytes(await disk.get('settings.json'), 1024 * 1024)
 */
export async function readBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new RangeError(
          `The file is larger than ${maxBytes} bytes; raise maxBytes or read it as a stream with get().`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/**
 * One stream that yields each part in order (bytes, or streams read to the end). Parts that are
 * streams are only opened when reached, and a cancel cancels the current one, so nothing is left
 * half-read. Used by `append()` / `prepend()`.
 *
 * @example
 * concatStreams([await disk.get('log.txt'), new TextEncoder().encode('\nmore')])
 */
export function concatStreams(
  parts: readonly (Uint8Array | ReadableStream<Uint8Array>)[],
): ReadableStream<Uint8Array> {
  let index = 0
  let current: ReadableStreamDefaultReader<Uint8Array> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (current !== undefined) {
          const { done, value } = await current.read()
          if (!done) {
            controller.enqueue(value)
            return
          }
          current.releaseLock()
          current = undefined
        }
        const part = parts[index]
        index += 1
        if (part === undefined) {
          controller.close()
          return
        }
        if (part instanceof Uint8Array) {
          if (part.byteLength > 0) {
            controller.enqueue(part)
            return
          }
          continue
        }
        current = part.getReader()
      }
    },
    async cancel(reason) {
      await current?.cancel(reason)
      for (const part of parts.slice(index))
        if (!(part instanceof Uint8Array)) await part.cancel(reason)
    },
  })
}
