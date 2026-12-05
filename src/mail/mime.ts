/**
 * Encode a {@link MailMessage} as an RFC 5322 / MIME message: 7-bit clean, CRLF line endings,
 * every line under 998 octets.
 *
 * **Why always 7-bit?** Text parts are quoted-printable and attachments base64, so the message
 * never needs the server's `8BITMIME` or `SMTPUTF8` extensions and survives any relay unchanged.
 * Headers are folded and RFC 2047-encoded (`headers.ts`). Bcc recipients are never written: they
 * exist only in the SMTP envelope.
 *
 * Structure:
 * - text only or html only: a single part;
 * - text and html: `multipart/alternative` (text first, as RFC 2046 orders by preference);
 * - attachments: `multipart/mixed` around the body.
 *
 * @module
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { AttachmentData } from './attachment.ts'
import { invalidMessage } from './errors.ts'
import { encodeText, foldHeader, formatAddresses, mimeParameter } from './headers.ts'
import { envelopeRecipients, type MailMessage } from './message.ts'

/**
 * The encoded message plus its SMTP envelope.
 *
 * @example
 * const { raw, envelope } = encodeMessage(message, { now: Date.now(), maxBytes })
 */
export interface EncodedMessage {
  /** `<id@domain>`, as written in the `Message-ID` header. */
  readonly messageId: string
  /** `MAIL FROM` and `RCPT TO` (To, Cc and Bcc, each once). */
  readonly envelope: { readonly from: string; readonly recipients: readonly string[] }
  /** The message bytes (CRLF line endings, not dot-stuffed). */
  readonly raw: Uint8Array
}

/**
 * Options for {@link encodeMessage}.
 *
 * @example
 * const options: EncodeOptions = { now: clock.now(), maxBytes: 25 * 1024 * 1024 }
 */
export interface EncodeOptions {
  /** The `Date` header (epoch milliseconds). */
  readonly now: number
  /** Refuse messages larger than this (`too_large`). */
  readonly maxBytes: number
  /** Boundary and Message-ID randomness; tests pass a fixed one. */
  readonly random?: () => string
}

/**
 * Encode a message. Throws `mail_invalid_message` (`too_large`) over `maxBytes`.
 *
 * @example
 * const encoded = encodeMessage(message, { now: Date.now(), maxBytes: DEFAULT_MAIL_LIMITS.messageBytes })
 */
export function encodeMessage(message: MailMessage, options: EncodeOptions): EncodedMessage {
  const random = options.random ?? ((): string => randomBytes(12).toString('hex'))
  const domain = message.from.address.slice(message.from.address.lastIndexOf('@') + 1)
  const messageId = `<${options.random === undefined ? randomUUID() : random()}@${domain}>`
  let head = ''
  head += foldHeader('Date', rfc5322Date(options.now))
  head += foldHeader('From', formatAddresses([message.from]))
  if (message.replyTo.length > 0) head += foldHeader('Reply-To', formatAddresses(message.replyTo))
  if (message.to.length > 0) head += foldHeader('To', formatAddresses(message.to))
  if (message.cc.length > 0) head += foldHeader('Cc', formatAddresses(message.cc))
  head += foldHeader('Subject', encodeText(message.subject))
  head += foldHeader('Message-ID', messageId)
  head += 'MIME-Version: 1.0\r\n'
  for (const [name, value] of Object.entries(message.headers))
    head += foldHeader(name, encodeText(value))
  const body = bodyPart(message, random)
  const raw = new TextEncoder().encode(`${head}${body}`)
  if (raw.byteLength > options.maxBytes)
    throw invalidMessage(
      'too_large',
      `The encoded mail is ${raw.byteLength} bytes; the limit is ${options.maxBytes} (config/mail.ts limits.messageBytes). Attachments grow by a third when encoded; send a link instead.`,
      { size: raw.byteLength, limit: options.maxBytes },
    )
  return Object.freeze({
    messageId,
    envelope: Object.freeze({
      from: message.from.address,
      recipients: Object.freeze([...envelopeRecipients(message)]),
    }),
    raw,
  })
}

/** Content headers + body for the message (single part or multipart). */
function bodyPart(message: MailMessage, random: () => string): string {
  const content = contentPart(message, random)
  if (message.attachments.length === 0) return `${content}\r\n`
  const boundary = `=_sv_mixed_${random()}`
  let out = `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n`
  out += `--${boundary}\r\n${content}\r\n`
  for (const attachment of message.attachments)
    out += `--${boundary}\r\n${attachmentPart(attachment)}\r\n`
  return `${out}--${boundary}--\r\n`
}

function contentPart(message: MailMessage, random: () => string): string {
  const { text, html } = message
  if (text !== undefined && html !== undefined) {
    const boundary = `=_sv_alt_${random()}`
    return (
      `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n` +
      `--${boundary}\r\n${textPart('plain', text)}\r\n` +
      `--${boundary}\r\n${textPart('html', html)}\r\n` +
      `--${boundary}--`
    )
  }
  return html !== undefined ? textPart('html', html) : textPart('plain', text ?? '')
}

function textPart(subtype: 'plain' | 'html', body: string): string {
  return (
    `Content-Type: text/${subtype}; charset=utf-8\r\n` +
    'Content-Transfer-Encoding: quoted-printable\r\n\r\n' +
    quotedPrintable(body)
  )
}

function attachmentPart(attachment: AttachmentData): string {
  const charset = attachment.contentType.startsWith('text/') ? '; charset=utf-8' : ''
  return (
    foldHeader(
      'Content-Type',
      `${attachment.contentType}${charset}; ${mimeParameter('name', attachment.filename)}`,
    ) +
    'Content-Transfer-Encoding: base64\r\n' +
    foldHeader(
      'Content-Disposition',
      `attachment; ${mimeParameter('filename', attachment.filename)}`,
    ) +
    '\r\n' +
    base64Lines(attachment.content)
  )
}

/**
 * Base64 in lines of 76 characters (RFC 2045), CRLF-separated, no trailing newline.
 *
 * @example
 * base64Lines(new TextEncoder().encode('hi')) // 'aGk='
 */
export function base64Lines(bytes: Uint8Array): string {
  const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  const lines: string[] = []
  for (let index = 0; index < encoded.length; index += 76)
    lines.push(encoded.slice(index, index + 76))
  return lines.join('\r\n')
}

/**
 * Quoted-printable (RFC 2045 §6.7) of UTF-8 text: any line ending becomes CRLF, lines are at most
 * 76 characters (soft breaks `=`), trailing spaces and tabs are encoded, and so is a `.` at the
 * start of a line (harmless, and it keeps the body safe even for a relay that mishandles
 * dot-stuffing).
 *
 * @example
 * quotedPrintable('Grüße') // 'Gr=C3=BC=C3=9Fe'
 */
export function quotedPrintable(text: string): string {
  const encoder = new TextEncoder()
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => qpLine(encoder.encode(line)))
    .join('\r\n')
}

function qpLine(bytes: Uint8Array): string {
  const tokens: string[] = []
  bytes.forEach((byte, index) => {
    const last = index === bytes.length - 1
    const literal =
      (byte >= 33 && byte <= 126 && byte !== 61 && !(byte === 46 && index === 0)) ||
      ((byte === 32 || byte === 9) && !last)
    tokens.push(
      literal ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`,
    )
  })
  // Soft line breaks: at most 75 characters + "=" per physical line, never splitting a "=XX".
  const lines: string[] = []
  let current = ''
  for (const token of tokens) {
    if (current.length + token.length > 75) {
      lines.push(`${current}=`)
      current = ''
    }
    current += token
  }
  lines.push(current)
  return lines.join('\r\n')
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

/**
 * An RFC 5322 date in UTC (`Fri, 27 Nov 2026 07:46:15 +0000`).
 *
 * @example
 * rfc5322Date(Date.UTC(2026, 10, 27, 7, 46, 15)) // 'Fri, 27 Nov 2026 07:46:15 +0000'
 */
export function rfc5322Date(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
}
