/**
 * `MailMessage`: a validated, frozen mail, built from a draft (what a `Mailable` or `Mail.raw()`
 * produced) under the mailer's limits.
 *
 * Everything that can be wrong with a message is checked here, once, before any transport sees it:
 * addresses, header values, the subject, content, attachment count and sizes, recipient count. So
 * every driver (SMTP, log, array, an add-on's API driver) gets the same guarantees.
 *
 * @module
 */
import {
  type AddressInput,
  type MailAddress,
  parseAddress,
  parseAddresses,
  type Recipients,
} from './address.ts'
import type { Attachment, AttachmentData } from './attachment.ts'
import { invalidMessage } from './errors.ts'
import { assertCustomHeaderName, assertHeaderValue } from './headers.ts'

/**
 * Size and count limits (`config/mail.ts` `limits`).
 *
 * @example
 * const limits: MailLimits = { ...DEFAULT_MAIL_LIMITS, attachments: 5 }
 */
export interface MailLimits {
  /** The whole encoded message, headers and attachments included. Default 25 MiB. */
  readonly messageBytes: number
  /** One attachment, before encoding. Default 10 MiB. */
  readonly attachmentBytes: number
  /** Attachments per message. Default 20. */
  readonly attachments: number
  /** To + Cc + Bcc. Default 100. */
  readonly recipients: number
}

/** The default limits. Most providers refuse messages over 25 MB (encoded); so do we. */
export const DEFAULT_MAIL_LIMITS: MailLimits = Object.freeze({
  messageBytes: 25 * 1024 * 1024,
  attachmentBytes: 10 * 1024 * 1024,
  attachments: 20,
  recipients: 100,
})

/**
 * What a message is built from. Every field is checked by {@link buildMessage}.
 *
 * @example
 * const draft: MessageDraft = { to: 'ada@example.com', subject: 'Hi', text: 'Hello' }
 */
export interface MessageDraft {
  readonly from?: AddressInput | undefined
  readonly replyTo?: Recipients | undefined
  readonly to?: Recipients | undefined
  readonly cc?: Recipients | undefined
  readonly bcc?: Recipients | undefined
  readonly subject?: string | undefined
  readonly text?: string | undefined
  readonly html?: string | undefined
  readonly attachments?: readonly Attachment[] | undefined
  /** Extra headers (`X-Campaign`); structural ones (`From`, `Content-Type`…) are refused. */
  readonly headers?: Readonly<Record<string, string>> | undefined
}

/**
 * A validated message. Frozen; safe to hand to any transport.
 *
 * @example
 * message.to.map((recipient) => recipient.address)
 */
export interface MailMessage {
  readonly from: MailAddress
  readonly replyTo: readonly MailAddress[]
  readonly to: readonly MailAddress[]
  readonly cc: readonly MailAddress[]
  readonly bcc: readonly MailAddress[]
  readonly subject: string
  readonly text?: string
  readonly html?: string
  readonly attachments: readonly AttachmentData[]
  readonly headers: Readonly<Record<string, string>>
}

/** Longest subject we accept (it is folded and encoded into lines under 998 octets). */
export const MAX_SUBJECT = 998
const MAX_CUSTOM_HEADERS = 50

/**
 * Validate a draft and resolve its attachments. `defaultFrom` is the mailer's or the global From.
 *
 * @example
 * const message = await buildMessage(draft, { address: 'hello@example.com' }, DEFAULT_MAIL_LIMITS)
 */
export async function buildMessage(
  draft: MessageDraft,
  defaultFrom: MailAddress | undefined,
  limits: MailLimits,
): Promise<MailMessage> {
  const from = draft.from === undefined ? defaultFrom : parseAddress(draft.from, 'from')
  if (from === undefined)
    throw invalidMessage(
      'missing_from',
      'The mail has no From address. Set MAIL_FROM_ADDRESS (config/mail.ts from.address), or return from in envelope().',
    )
  const to = parseAddresses(draft.to, 'to')
  const cc = parseAddresses(draft.cc, 'cc')
  const bcc = parseAddresses(draft.bcc, 'bcc')
  const replyTo = parseAddresses(draft.replyTo, 'replyTo')
  const count = to.length + cc.length + bcc.length
  if (count === 0)
    throw invalidMessage(
      'no_recipients',
      'The mail has no recipients. Use Mail.to(address), or return to in envelope().',
    )
  if (count > limits.recipients)
    throw invalidMessage(
      'too_many_recipients',
      `The mail has ${count} recipients; the limit is ${limits.recipients} (config/mail.ts limits.recipients). Send one mail per recipient instead.`,
      { count, limit: limits.recipients },
    )
  const subject = draft.subject ?? ''
  assertHeaderValue(subject, 'subject')
  if (subject.trim() === '')
    throw invalidMessage(
      'missing_subject',
      'The mail has no subject. Return subject in envelope().',
    )
  if (subject.length > MAX_SUBJECT)
    throw invalidMessage(
      'invalid_header',
      `The subject is longer than ${MAX_SUBJECT} characters.`,
      {
        field: 'subject',
      },
    )
  const text = draft.text === '' ? undefined : draft.text
  const htmlBody = draft.html === '' ? undefined : draft.html
  if (text === undefined && htmlBody === undefined)
    throw invalidMessage('no_content', 'The mail has no body. Return text or html from content().')
  const attachments = draft.attachments ?? []
  if (attachments.length > limits.attachments)
    throw invalidMessage(
      'too_many_attachments',
      `The mail has ${attachments.length} attachments; the limit is ${limits.attachments} (config/mail.ts limits.attachments).`,
      { count: attachments.length, limit: limits.attachments },
    )
  const resolved: AttachmentData[] = []
  for (const [index, attachment] of attachments.entries())
    resolved.push(await attachment.resolve(limits.attachmentBytes, `attachments[${index}]`))
  return Object.freeze({
    from,
    replyTo: Object.freeze(replyTo),
    to: Object.freeze(to),
    cc: Object.freeze(cc),
    bcc: Object.freeze(bcc),
    subject,
    ...(text === undefined ? {} : { text }),
    ...(htmlBody === undefined ? {} : { html: htmlBody }),
    attachments: Object.freeze(resolved),
    headers: customHeaders(draft.headers),
  })
}

function customHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  if (headers === undefined) return Object.freeze({})
  const entries = Object.entries(headers)
  if (entries.length > MAX_CUSTOM_HEADERS)
    throw invalidMessage('invalid_header', `At most ${MAX_CUSTOM_HEADERS} custom headers.`, {
      field: 'headers',
    })
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  const seen = new Set<string>()
  for (const [name, value] of entries) {
    assertCustomHeaderName(name, 'headers')
    if (typeof value !== 'string')
      throw invalidMessage('invalid_header', `headers.${name} must be a string.`, {
        field: `headers.${name}`,
      })
    assertHeaderValue(value, `headers.${name}`)
    if (seen.has(name.toLowerCase()))
      throw invalidMessage(
        'invalid_header',
        `headers.${name} is given twice (names ignore case).`,
        {
          field: `headers.${name}`,
        },
      )
    seen.add(name.toLowerCase())
    out[name] = value
  }
  return Object.freeze(out)
}

/**
 * Every envelope recipient (To, Cc and Bcc), each address once (case-insensitive).
 *
 * @example
 * envelopeRecipients(message) // ['ada@example.com', 'audit@example.com']
 */
export function envelopeRecipients(message: MailMessage): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of [...message.to, ...message.cc, ...message.bcc]) {
    const key = entry.address.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry.address)
  }
  return out
}
