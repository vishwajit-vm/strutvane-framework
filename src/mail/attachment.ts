/**
 * Mail attachments: bytes or a file, with a filename and a content type, read with a size limit.
 *
 * Failure scenarios (each `mail_invalid_message`, reason `attachment` unless noted):
 * - a filename with a line break (`header_injection`), a path separator, or over 255 characters;
 * - a content type that isn't a plain `type/subtype`;
 * - a file that is missing, not a regular file, or larger than the limit (`too_large`): the size
 *   is checked from `stat` before reading, and the read itself stops one byte past the limit, so a
 *   file that grows while it is read can't exhaust memory.
 *
 * @module
 */
import { open, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { invalidMessage } from './errors.ts'
import { assertHeaderValue } from './headers.ts'

/**
 * A resolved attachment, ready to encode.
 *
 * @example
 * const data: AttachmentData = { filename: 'a.txt', contentType: 'text/plain', content: new Uint8Array() }
 */
export interface AttachmentData {
  readonly filename: string
  /** `type/subtype`, lowercase. */
  readonly contentType: string
  readonly content: Uint8Array
}

/**
 * Options for {@link Attachment.fromData} and {@link Attachment.fromPath}.
 *
 * @example
 * const options: AttachmentOptions = { contentType: 'application/pdf' }
 */
export interface AttachmentOptions {
  /** `type/subtype`; default: from the filename's extension, else `application/octet-stream`. */
  readonly contentType?: string
}

const MAX_FILENAME = 255
const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/

/** Common types by extension. Anything else is `application/octet-stream`. */
const TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.ics': 'text/calendar',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.xml': 'application/xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
})

type Source =
  | { readonly kind: 'data'; readonly content: Uint8Array }
  | { readonly kind: 'path'; readonly path: string }

/**
 * One attachment. Create it with {@link Attachment.fromData} or {@link Attachment.fromPath};
 * files are read only when the mail is sent.
 *
 * @example
 * Attachment.fromData(csv, 'report.csv')
 * Attachment.fromPath('/srv/app/storage/app/invoices/42.pdf', { as: 'Invoice 42.pdf' })
 */
export class Attachment {
  readonly filename: string
  readonly contentType: string
  readonly #source: Source

  private constructor(source: Source, filename: string, contentType: string | undefined) {
    this.#source = source
    this.filename = filename
    this.contentType =
      contentType ?? TYPES[extname(filename).toLowerCase()] ?? 'application/octet-stream'
  }

  /**
   * Attach bytes (or text, encoded as UTF-8).
   *
   * @example
   * Attachment.fromData('a,b\n1,2\n', 'report.csv')
   */
  static fromData(
    content: Uint8Array | string,
    filename: string,
    options: AttachmentOptions = {},
  ): Attachment {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
    return new Attachment({ kind: 'data', content: bytes }, filename, options.contentType)
  }

  /**
   * Attach a file, read when the mail is sent. `as` sets the filename the recipient sees
   * (default: the file's own name).
   *
   * @example
   * Attachment.fromPath(join(app.basePath, 'storage/app/terms.pdf'), { as: 'Terms.pdf' })
   */
  static fromPath(
    path: string,
    options: AttachmentOptions & { readonly as?: string } = {},
  ): Attachment {
    return new Attachment({ kind: 'path', path }, options.as ?? basename(path), options.contentType)
  }

  /**
   * Validate the name and type and read the content, at most `maxBytes`. `field` names the
   * attachment in errors (`attachments[0]`).
   *
   * @example
   * const data = await attachment.resolve(10 * 1024 * 1024, 'attachments[0]')
   */
  async resolve(maxBytes: number, field: string): Promise<AttachmentData> {
    checkFilename(this.filename, `${field}.filename`)
    const contentType = this.contentType.toLowerCase()
    if (!CONTENT_TYPE.test(contentType))
      throw invalidMessage(
        /[\r\n\0]/.test(contentType) ? 'header_injection' : 'attachment',
        `${field}: the content type must be a plain type/subtype such as application/pdf.`,
        { field },
      )
    const content =
      this.#source.kind === 'data'
        ? this.#source.content
        : await readLimited(this.#source.path, maxBytes, field)
    if (content.byteLength > maxBytes) throw tooLarge(field, maxBytes)
    return Object.freeze({ filename: this.filename, contentType, content })
  }
}

function checkFilename(filename: string, field: string): void {
  assertHeaderValue(filename, field)
  if (filename.trim() === '' || filename.length > MAX_FILENAME)
    throw invalidMessage('attachment', `${field} must be 1 to ${MAX_FILENAME} characters.`, {
      field,
    })
  if (/[/\\]/.test(filename))
    throw invalidMessage(
      'attachment',
      `${field} contains a path separator; give the name the recipient should see (as: 'Invoice.pdf').`,
      { field },
    )
}

function tooLarge(field: string, maxBytes: number): Error {
  return invalidMessage(
    'too_large',
    `${field} is larger than the attachment limit (${maxBytes} bytes; config/mail.ts limits.attachmentBytes). Send a link instead.`,
    { field, limit: maxBytes },
  )
}

async function readLimited(path: string, maxBytes: number, field: string): Promise<Uint8Array> {
  let size: number
  try {
    const info = await stat(path)
    if (!info.isFile()) throw new Error('not a regular file')
    size = info.size
  } catch {
    throw invalidMessage(
      'attachment',
      `${field}: the file does not exist or is not a regular file. Check the path given to Attachment.fromPath().`,
      { field },
    )
  }
  if (size > maxBytes) throw tooLarge(field, maxBytes)
  const handle = await open(path, 'r')
  try {
    // One byte more than stat reported: filling it means the file grew while we read it, and a
    // silently truncated attachment is worse than an error.
    const buffer = Buffer.alloc(size + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > size)
      throw invalidMessage(
        'attachment',
        `${field}: the file changed while it was being read. Attach a file that is no longer being written.`,
        { field },
      )
    return new Uint8Array(buffer.buffer, buffer.byteOffset, total)
  } finally {
    await handle.close()
  }
}
