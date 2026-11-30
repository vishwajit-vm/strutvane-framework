/**
 * Header values: validation (no injection) and encoding (RFC 5322 folding, RFC 2047 encoded
 * words, RFC 2231 parameters), so every header line we write is 7-bit and under 998 octets.
 *
 * **Refuse, never strip.** A CR or LF in a header value is the classic header-injection attack
 * (`subject = "Hi\r\nBcc: everyone@…"`). Stripping it would still send *some* message the
 * attacker shaped; refusing it (`mail_invalid_message`, reason `header_injection`) sends nothing
 * and tells the developer where unvalidated input reached a header.
 *
 * @module
 */
import type { MailAddress } from './address.ts'
import { invalidMessage } from './errors.ts'

/** RFC 5322 limit for one header line, CRLF excluded. */
export const MAX_LINE = 998
/** Where we fold when we can (RFC 5322 "SHOULD"). */
const SOFT_LINE = 78
/** Longest header value we accept before encoding. */
export const MAX_HEADER_VALUE = 998

/**
 * Headers the API sets itself. They can't be set as custom headers: a second `Content-Type` or
 * `Bcc` would change how the message is read or who gets it.
 */
export const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'content-id',
  'return-path',
  'received',
])

const HEADER_NAME = /^[!-9;-~]{1,76}$/
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
const PHRASE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]*$/
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

/**
 * Throw unless `value` is safe as a header value: no CR, LF or NUL (`header_injection`), no other
 * control character except tab (`invalid_header`), at most {@link MAX_HEADER_VALUE} characters.
 *
 * @example
 * assertHeaderValue(subject, 'subject')
 */
export function assertHeaderValue(value: string, field: string): void {
  if (/[\r\n\0]/.test(value))
    throw invalidMessage(
      'header_injection',
      `${field} contains a line break. Line breaks are never allowed in mail headers: validate the input that reached this header.`,
      { field },
    )
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
  if (/[\u0001-\u0008\u000b-\u001f\u007f]/.test(value))
    throw invalidMessage('invalid_header', `${field} contains a control character; remove it.`, {
      field,
    })
  if (value.length > MAX_HEADER_VALUE)
    throw invalidMessage(
      'invalid_header',
      `${field} is longer than ${MAX_HEADER_VALUE} characters; shorten it.`,
      { field },
    )
}

/**
 * Throw unless `name` is a valid custom header name that the API doesn't set itself.
 *
 * @example
 * assertCustomHeaderName('X-Campaign', 'headers') // ok
 */
export function assertCustomHeaderName(name: string, field: string): void {
  if (!HEADER_NAME.test(name))
    throw invalidMessage(
      /[\r\n\0]/.test(name) ? 'header_injection' : 'invalid_header',
      `${field}: a header name is 1 to 76 visible ASCII characters without ":" (for example X-Campaign).`,
      { field },
    )
  if (RESERVED_HEADERS.has(name.toLowerCase()))
    throw invalidMessage(
      'invalid_header',
      `${field}: "${name}" is set by the mailer itself; use the envelope (from, to, cc, bcc, replyTo, subject) instead.`,
      { field },
    )
}

/**
 * Unstructured text (a subject) for a header: as it is when it is printable ASCII, else RFC 2047
 * encoded words (UTF-8, base64), each at most 75 characters.
 *
 * @example
 * encodeText('Grüße') // '=?UTF-8?B?R3LDvMOfZQ==?='
 */
export function encodeText(value: string): string {
  if (PRINTABLE_ASCII.test(value) && !value.includes('=?')) return value
  return encodedWords(value).join(' ')
}

/**
 * A display name as an RFC 5322 phrase: plain atoms, a quoted string, or encoded words.
 *
 * @example
 * encodeDisplayName('Ada Lovelace') // 'Ada Lovelace'
 * encodeDisplayName('Lovelace, Ada') // '"Lovelace, Ada"'
 */
export function encodeDisplayName(name: string): string {
  if (!PRINTABLE_ASCII.test(name) || name.includes('=?')) return encodedWords(name).join(' ')
  if (PHRASE.test(name) && name.trim() === name && !name.includes('  ')) return name
  return `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * An address list for `From`, `To`, `Cc` or `Reply-To`.
 *
 * @example
 * formatAddresses([{ address: 'ada@example.com', name: 'Ada' }]) // 'Ada <ada@example.com>'
 */
export function formatAddresses(addresses: readonly MailAddress[]): string {
  return addresses
    .map((entry) =>
      entry.name === undefined
        ? entry.address
        : `${encodeDisplayName(entry.name)} <${entry.address}>`,
    )
    .join(', ')
}

/**
 * A MIME parameter (`filename`, `name`): quoted ASCII when possible, else RFC 2231
 * (`filename*=UTF-8''…`).
 *
 * @example
 * mimeParameter('filename', 'report.pdf') // 'filename="report.pdf"'
 * mimeParameter('filename', 'Bericht für Mai.pdf') // "filename*=UTF-8''Bericht%20f%C3%BCr%20Mai.pdf"
 */
export function mimeParameter(name: string, value: string): string {
  if (PRINTABLE_ASCII.test(value) && !/["\\]/.test(value)) return `${name}="${value}"`
  const encoded = [...new TextEncoder().encode(value)]
    .map((byte) => {
      const char = String.fromCharCode(byte)
      return byte < 0x80 && TOKEN.test(char) && char !== "'" && char !== '*' && char !== '%'
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    })
    .join('')
  return `${name}*=UTF-8''${encoded}`
}

/**
 * One header line, folded at spaces to about 78 characters, CRLF-terminated. Throws if a single
 * unbreakable piece is longer than 998 characters (it can't be sent).
 *
 * @example
 * foldHeader('Subject', 'Hello') // 'Subject: Hello\r\n'
 */
export function foldHeader(name: string, value: string): string {
  const words = value.split(' ')
  const lines: string[] = []
  let line = `${name}:`
  for (const word of words) {
    const candidate = `${line} ${word}`
    if (candidate.length <= SOFT_LINE || line.length <= name.length + 1) line = candidate
    else {
      lines.push(line)
      line = ` ${word}`
    }
  }
  lines.push(line)
  if (lines.some((entry) => entry.length > MAX_LINE))
    throw invalidMessage(
      'invalid_header',
      `The ${name} header has a part longer than ${MAX_LINE} characters without a space; shorten it.`,
      { field: name },
    )
  return `${lines.join('\r\n')}\r\n`
}

/** RFC 2047 B-encoded words, each at most 75 characters, never splitting a character. */
function encodedWords(value: string): string[] {
  const encoder = new TextEncoder()
  const words: string[] = []
  // 45 bytes of UTF-8 → 60 base64 characters + 12 for "=?UTF-8?B?" and "?=" = 72 ≤ 75.
  const maxBytes = 45
  let chunk = ''
  let size = 0
  for (const char of value) {
    const bytes = encoder.encode(char).length
    if (size + bytes > maxBytes && chunk !== '') {
      words.push(word(chunk))
      chunk = ''
      size = 0
    }
    chunk += char
    size += bytes
  }
  if (chunk !== '' || words.length === 0) words.push(word(chunk))
  return words
}

function word(text: string): string {
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}
