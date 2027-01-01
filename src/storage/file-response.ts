/**
 * Stream a stored file as an HTTP `Response` (RFC-0048 §2.5): `disk.download(key)` and
 * `disk.response(key)`, Laravel's `Storage::download()` / `Storage::response()`, and the headers
 * signed links are served with.
 *
 * Why the framework writes every header itself:
 * - `Content-Type` comes from {@link servedType}: the stored type only for display-only types,
 *   otherwise `application/octet-stream`, so an uploaded SVG or HTML file can never run in the
 *   app's origin, whatever was stored or asked for;
 * - `Content-Disposition` is built by {@link contentDispositionHeader} from a sanitised name, with
 *   an ASCII fallback and RFC 8187 encoding, so a file name can't split the header;
 * - `nosniff`, a sandboxing CSP and `Cache-Control: private, no-store` are always sent and can't
 *   be overridden by the caller's extra headers.
 *
 * @module
 */
import type { StorageDisk, StoredFile } from '../contracts/index.ts'
import { FileNotFoundError } from './body.ts'
import { contentDispositionHeader, parseContentDisposition } from './disposition.ts'
import { servedType } from './mime.ts'

/**
 * Options for `download()` / `response()`.
 *
 * @example
 * const options: FileResponseOptions = { name: 'Invoice 7.pdf', headers: { 'X-Invoice': '7' } }
 */
export interface FileResponseOptions {
  /** The file name the browser saves as. Default: the key's last segment. Sanitised. */
  readonly name?: string
  /**
   * Extra headers. Names must be HTTP tokens and values may not contain CR, LF or NUL. The
   * security headers, `Content-Type`, `Content-Disposition` and `Content-Length` can't be set here.
   */
  readonly headers?: Readonly<Record<string, string>>
}

/** Headers a caller may not override: the ones that keep a stored file from running or leaking. */
const PROTECTED: ReadonlySet<string> = new Set([
  'content-type',
  'content-disposition',
  'content-length',
  'x-content-type-options',
  'content-security-policy',
  'cache-control',
])
/** An HTTP field name (RFC 9110 token). */
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: CR, LF and NUL are what is refused.
const BAD_VALUE = /[\r\n\u0000]/

/**
 * The headers a stored file is sent with (shared by downloads, responses and signed links).
 * `wanted` is the disposition asked for; `inline` is only honoured for display-only types.
 *
 * @example
 * storedFileHeaders(info, { wanted: 'attachment', name: 'q1.pdf' })
 */
export function storedFileHeaders(
  info: StoredFile,
  options: {
    readonly wanted: 'inline' | 'attachment'
    readonly name: string
    /** A response type asked for (signed-link override); still goes through `servedType()`. */
    readonly contentType?: string | undefined
  },
): Headers {
  const served = servedType(options.contentType ?? info.contentType)
  const disposition = served.disposition === 'inline' ? options.wanted : 'attachment'
  return new Headers({
    'Content-Type': served.contentType,
    'Content-Disposition': contentDispositionHeader(disposition, options.name),
    'Content-Length': String(info.size),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  })
}

/**
 * Stream `key` from `disk` as a `Response`. Throws `FileNotFoundError` for a missing file (the
 * HTTP layer answers 404) and a `TypeError` for a bad extra header.
 *
 * @example
 * return fileResponse(disk, 'invoices/7.pdf', 'attachment', { name: 'Invoice 7.pdf' })
 */
export async function fileResponse(
  disk: StorageDisk,
  key: string,
  wanted: 'inline' | 'attachment',
  options: FileResponseOptions = {},
): Promise<Response> {
  const extra = checkedHeaders(options.headers)
  const info = await disk.stat(key)
  if (info === undefined) throw new FileNotFoundError(key)
  const headers = storedFileHeaders(info, {
    wanted,
    name: options.name ?? key.split('/').pop() ?? 'file',
  })
  for (const [name, value] of extra) headers.set(name, value)
  return new Response(await disk.get(key), { status: 200, headers })
}

/** Validate a caller's extra headers before anything is read. */
function checkedHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): readonly (readonly [string, string])[] {
  const out: [string, string][] = []
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!TOKEN.test(name)) throw new TypeError(`"${name.slice(0, 40)}" is not a valid header name`)
    if (typeof value !== 'string' || BAD_VALUE.test(value))
      throw new TypeError(`The value of header "${name}" may not contain CR, LF or NUL`)
    if (PROTECTED.has(name.toLowerCase()))
      throw new TypeError(
        `The "${name}" header is set by the framework; use the name option or response() instead`,
      )
    out.push([name, value])
  }
  return out
}

/**
 * The disposition and file name a signed link asked for, or the defaults (`inline` when allowed,
 * the key's last segment). `value` has already been validated when the link was made and checked.
 *
 * @example
 * requestedDisposition('attachment; filename="q1.pdf"', 'reports/q1.pdf') // { type: 'attachment', filename: 'q1.pdf' }
 */
export function requestedDisposition(
  value: string | undefined,
  key: string,
): { readonly type: 'inline' | 'attachment'; readonly filename: string } {
  const parsed = value === undefined ? undefined : parseContentDisposition(value)
  return {
    type: parsed?.type ?? 'inline',
    filename: parsed?.filename ?? key.split('/').pop() ?? 'file',
  }
}
