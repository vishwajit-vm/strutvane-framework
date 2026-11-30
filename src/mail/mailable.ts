/**
 * `Mailable`: one kind of mail as a class, Laravel's `Mailable` (`envelope()`, `content()`,
 * `attachments()`).
 *
 * ```ts
 * export class InvoicePaid extends Mailable {
 *   readonly #invoice: Invoice
 *   constructor(invoice: Invoice) {
 *     super()
 *     this.#invoice = invoice
 *   }
 *   override envelope(): MailEnvelope {
 *     return { subject: `Invoice ${this.#invoice.number} is paid` }
 *   }
 *   override content(): MailContent {
 *     return {
 *       text: 'Thanks! Invoice {{ number }} is paid.',
 *       html: '<p>Thanks! Invoice <b>{{ number }}</b> is paid.</p>',
 *       with: { number: this.#invoice.number },
 *     }
 *   }
 * }
 * await Mail.to(customer).send(new InvoicePaid(invoice))
 * ```
 *
 * **Why a class?** The class is the mail's identity: `Mail.fake().assertSent(InvoicePaid)` finds it
 * by class, and the queue will register mailables by name (RFC-0006 §14). Each method may be async
 * (load data in `content()`); rendering happens only when the mail is sent.
 *
 * @module
 */
import type { AddressInput, Recipients } from './address.ts'
import type { Attachment } from './attachment.ts'
import type { MessageDraft } from './message.ts'
import { renderTemplate, SafeHtml, type TemplateData } from './template.ts'

/**
 * Who a mail is from and to, and its subject (`envelope()`).
 *
 * @example
 * const envelope: MailEnvelope = { subject: 'Welcome', replyTo: 'support@example.com' }
 */
export interface MailEnvelope {
  readonly subject: string
  /** Default: the mailer's From (`MAIL_FROM_ADDRESS`). */
  readonly from?: AddressInput
  readonly replyTo?: Recipients
  /** Added to the recipients given with `Mail.to()`. */
  readonly to?: Recipients
  readonly cc?: Recipients
  readonly bcc?: Recipients
  /** Extra headers such as `X-Campaign`; structural headers are refused. */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * The body (`content()`). With `with`, `text` and `html` are `{{ placeholder }}` templates (HTML
 * values escaped); without it they are used as they are. `html` may also be `html\`…\``.
 *
 * @example
 * const content: MailContent = { text: 'Hi {{ name }}', with: { name: 'Ada' } }
 */
export interface MailContent {
  readonly text?: string
  readonly html?: string | SafeHtml
  readonly with?: TemplateData
}

/** A value or a promise of it. */
export type MaybePromise<TValue> = TValue | Promise<TValue>

/**
 * The base class of every mail. Override `envelope()` and `content()`; `attachments()` is
 * optional.
 *
 * @example
 * class Ping extends Mailable {
 *   override envelope(): MailEnvelope { return { subject: 'Ping' } }
 *   override content(): MailContent { return { text: 'pong' } }
 * }
 */
export abstract class Mailable {
  /** Subject, From, recipients and headers. */
  abstract envelope(): MaybePromise<MailEnvelope>
  /** The text and/or HTML body. */
  abstract content(): MaybePromise<MailContent>
  /** Files to attach. Default: none. */
  attachments(): MaybePromise<readonly Attachment[]> {
    return []
  }
}

/**
 * Recipients added outside the mailable (`Mail.to(…).cc(…)`).
 *
 * @example
 * const extra: ExtraRecipients = { to: ['ada@example.com'], cc: [], bcc: [] }
 */
export interface ExtraRecipients {
  readonly to: readonly AddressInput[]
  readonly cc: readonly AddressInput[]
  readonly bcc: readonly AddressInput[]
}

/**
 * Render a mailable into a message draft: envelope, rendered templates, attachments, and the extra
 * recipients merged after the mailable's own.
 *
 * @example
 * const draft = await renderMailable(new Ping(), { to: ['ada@example.com'], cc: [], bcc: [] })
 */
export async function renderMailable(
  mailable: Mailable,
  extra: ExtraRecipients,
): Promise<MessageDraft> {
  const envelope = await mailable.envelope()
  const content = await mailable.content()
  const attachments = await mailable.attachments()
  const data = content.with
  const text =
    content.text === undefined || data === undefined
      ? content.text
      : renderTemplate(content.text, data, 'text', 'content.text')
  const htmlSource = content.html
  const htmlBody =
    htmlSource instanceof SafeHtml
      ? htmlSource.value
      : htmlSource === undefined || data === undefined
        ? htmlSource
        : renderTemplate(htmlSource, data, 'html', 'content.html')
  return {
    subject: envelope.subject,
    from: envelope.from,
    replyTo: envelope.replyTo,
    to: merge(envelope.to, extra.to),
    cc: merge(envelope.cc, extra.cc),
    bcc: merge(envelope.bcc, extra.bcc),
    headers: envelope.headers,
    text,
    html: htmlBody,
    attachments,
  }
}

function merge(
  own: Recipients | undefined,
  extra: readonly AddressInput[],
): readonly AddressInput[] {
  const list: readonly AddressInput[] =
    own === undefined ? [] : Array.isArray(own) ? own : [own as AddressInput]
  return [...list, ...extra]
}
