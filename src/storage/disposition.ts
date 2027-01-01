/**
 * `Content-Disposition` for storage responses and signed links (RFC-0048 §2.4–2.5): parsing what a
 * caller asks for, and writing the header ourselves, so a caller's string (or a stored file name)
 * never reaches a header as it is.
 *
 * Also validates {@link TemporaryUrlOptions}: the same rules apply when a link is made, when a
 * custom builder is called and when the link is served.
 *
 * @module
 */
import type { TemporaryUrlOptions } from '../contracts/index.ts'
import { sanitizeFileName } from './keys.ts'
import { assertStorableContentType, isStorableContentType } from './mime.ts'

/** What a `Content-Disposition` asks for. */
export interface Disposition {
  readonly type: 'inline' | 'attachment'
  /** The file name, already sanitised ({@link sanitizeFileName}); absent: none was given. */
  readonly filename?: string
}

/** Longest accepted disposition string (a file name of about 200 characters fits comfortably). */
const MAX_DISPOSITION = 255
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
const CONTROL = /[\u0000-\u001f\u007f]/
/** `filename="…"` (no quote or backslash inside) or `filename=token`. */
const FILENAME = /^filename\s*=\s*(?:"([^"\\]*)"|([A-Za-z0-9!#$&+.^_`|~-]+))$/i

/**
 * Parse `inline` / `attachment`, optionally followed by `; filename="…"` or `; filename=token`.
 * Returns `undefined` for anything else (other parameters, `filename*`, control characters,
 * quotes inside the name, more than 255 characters): callers refuse those.
 *
 * @example
 * parseContentDisposition('attachment; filename="q1.pdf"') // { type: 'attachment', filename: 'q1.pdf' }
 * parseContentDisposition('inline\r\nSet-Cookie: a=b') // undefined
 */
export function parseContentDisposition(value: string): Disposition | undefined {
  if (typeof value !== 'string' || value.length > MAX_DISPOSITION || CONTROL.test(value))
    return undefined
  const [head = '', ...rest] = value.split(';')
  const type = head.trim().toLowerCase()
  if (type !== 'inline' && type !== 'attachment') return undefined
  if (rest.length === 0) return { type }
  if (rest.length !== 1) return undefined
  const match = FILENAME.exec((rest[0] ?? '').trim())
  if (match === null) return undefined
  const raw = match[1] ?? match[2] ?? ''
  return { type, filename: sanitizeFileName(raw) }
}

/** Characters kept in the quoted ASCII fallback name: printable ASCII minus `"`, `\`, `;`, `%`. */
const ASCII_SAFE = /^[\x20-\x7e]$/
const RFC8187_KEEP = /^[A-Za-z0-9!#$&+.^_`|~-]$/

/**
 * A `Content-Disposition` header value: `attachment; filename="<ASCII fallback>"`, plus
 * `filename*=UTF-8''<percent-encoded>` when the name is not plain ASCII (RFC 6266, RFC 8187).
 * The name is sanitised first (no path parts, control or bidi characters), so the result is always
 * a single safe header value.
 *
 * @example
 * contentDispositionHeader('attachment', 'Bericht für Mai.pdf')
 * // `attachment; filename="Bericht f_r Mai.pdf"; filename*=UTF-8''Bericht%20f%C3%BCr%20Mai.pdf`
 */
export function contentDispositionHeader(type: 'inline' | 'attachment', name: string): string {
  const clean = sanitizeFileName(name)
  let ascii = ''
  let plain = true
  for (const char of clean) {
    const safe = ASCII_SAFE.test(char) && !'"\\;%'.includes(char)
    if (!safe) plain = false
    ascii += safe ? char : '_'
  }
  if (plain) return `${type}; filename="${ascii}"`
  const encoded = [...new TextEncoder().encode(clean)]
    .map((byte) => {
      const char = String.fromCharCode(byte)
      return byte < 0x80 && RFC8187_KEEP.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    })
    .join('')
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** The longest a temporary link may live: past a week, a "temporary" URL is a permanent leak. */
export const MAX_TEMPORARY_URL_SECONDS: number = 7 * 24 * 3600
/** Default temporary link lifetime (RFC-0002). */
export const DEFAULT_TEMPORARY_URL_SECONDS: number = 300

/**
 * Check temporary-URL options, throwing a `TypeError` / `RangeError` that names the fix. Returns
 * the expiry to use.
 *
 * @example
 * assertTemporaryUrlOptions({ expiresInSeconds: 600, contentType: 'application/pdf' }) // 600
 */
export function assertTemporaryUrlOptions(options: TemporaryUrlOptions = {}): number {
  const seconds = options.expiresInSeconds ?? DEFAULT_TEMPORARY_URL_SECONDS
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TEMPORARY_URL_SECONDS)
    throw new RangeError('expiresInSeconds must be a whole number between 1 second and 7 days')
  if (options.contentType !== undefined) {
    if (options.contentType === '')
      throw new TypeError('contentType must be one media type such as "application/pdf"')
    assertStorableContentType(options.contentType)
  }
  if (
    options.contentDisposition !== undefined &&
    parseContentDisposition(options.contentDisposition) === undefined
  )
    throw new TypeError(
      'contentDisposition must be "inline" or "attachment", optionally with a file name: attachment; filename="report.pdf"',
    )
  return seconds
}

/**
 * Whether signed-link response overrides read back from a URL are acceptable (the served side of
 * {@link assertTemporaryUrlOptions}; never throws).
 *
 * @example
 * validResponseOverrides({ contentType: 'text/plain' }) // true
 */
export function validResponseOverrides(options: {
  readonly contentType?: string | undefined
  readonly contentDisposition?: string | undefined
}): boolean {
  if (options.contentType !== undefined && !isStorableContentType(options.contentType)) return false
  if (
    options.contentDisposition !== undefined &&
    parseContentDisposition(options.contentDisposition) === undefined
  )
    return false
  return true
}
