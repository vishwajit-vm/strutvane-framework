/**
 * `MailNotification`: the mail of a notification, Laravel's `MailMessage` (`subject`, `greeting`,
 * `line`, `action`, `salutation`), rendered into a text and an HTML body by the framework.
 *
 * ```ts
 * new MailNotification()
 *   .subject('Invoice paid')
 *   .line('We received your payment.')
 *   .action('View invoice', 'https://app.example.com/invoices/inv_1')
 *   .line('Thank you for your business!')
 * ```
 *
 * Lines before `action()` come above the button, lines after it below. The greeting, the salutation
 * and the "copy this link" text under the button come from the message catalog
 * (`notifications.mail.*`) in the notification's locale unless set here.
 *
 * **Safety:** every value is HTML-escaped (the mail core's `html` tag), so data in a line can't
 * inject markup; header fields go through the mail core's checks (CR/LF refused); and the action
 * URL must be an absolute `https:` link (`http:` only in local and testing), so a notification
 * can't carry a `javascript:` or `data:` link.
 *
 * @module
 */
import type { AddressInput, Recipients } from '../mail/address.ts'
import type { Attachment } from '../mail/attachment.ts'
import { Mailable, type MailContent, type MailEnvelope } from '../mail/mailable.ts'
import { html, type SafeHtml } from '../mail/template.ts'
import { invalidNotification } from './errors.ts'

/**
 * The tone of a mail: `error` changes the default greeting and the button colour.
 *
 * @example
 * const level: MailLevel = 'success'
 */
export type MailLevel = 'info' | 'success' | 'error'

/**
 * What rendering a {@link MailNotification} needs from the channel.
 *
 * @example
 * const options: MailRenderOptions = { to: 'ada@example.com', appName: 'Acme', environment: 'production', t: (key) => key, fallbackSubject: 'Invoice paid' }
 */
export interface MailRenderOptions {
  readonly to: Recipients
  readonly appName: string
  readonly environment: string
  readonly fallbackSubject: string
  t(key: string, params?: Readonly<Record<string, string>>): string
}

const BUTTON_COLOURS: Readonly<Record<MailLevel, string>> = {
  info: '#2563eb',
  success: '#16a34a',
  error: '#dc2626',
}

/**
 * A notification's mail, built fluently.
 *
 * @example
 * return new MailNotification().subject('Welcome').line('Thanks for signing up.')
 */
export class MailNotification {
  #subject: string | undefined
  #greeting: string | undefined
  #salutation: string | undefined
  #level: MailLevel = 'info'
  #action: { readonly text: string; readonly url: string } | undefined
  readonly #intro: string[] = []
  readonly #outro: string[] = []
  #mailer: string | undefined
  #from: AddressInput | undefined
  #replyTo: Recipients | undefined
  readonly #cc: AddressInput[] = []
  readonly #bcc: AddressInput[] = []
  readonly #attachments: Attachment[] = []
  readonly #headers: Record<string, string> = {}

  /** The subject (default: the type name, humanised). */
  subject(subject: string): this {
    this.#subject = subject
    return this
  }

  /** The first line (default: "Hello!", or "Whoops!" for errors, from the catalog). */
  greeting(greeting: string): this {
    this.#greeting = greeting
    return this
  }

  /** A paragraph: above the button before `action()`, below it after. */
  line(text: string): this {
    const paragraphs = this.#action === undefined ? this.#intro : this.#outro
    paragraphs.push(text)
    return this
  }

  /** Several paragraphs. */
  lines(texts: readonly string[]): this {
    for (const text of texts) this.line(text)
    return this
  }

  /** The button (one per mail). The URL must be absolute `https:` (`http:` in local/testing). */
  action(text: string, url: string): this {
    this.#action = { text, url }
    return this
  }

  /** The closing (default: "Regards," and the app name, from the catalog). */
  salutation(salutation: string): this {
    this.#salutation = salutation
    return this
  }

  /** The tone: `success` or `error` colour the button; `error` changes the default greeting. */
  level(level: MailLevel): this {
    this.#level = level
    return this
  }

  /** Shorthand for `level('success')`. */
  success(): this {
    return this.level('success')
  }

  /** Shorthand for `level('error')`. */
  error(): this {
    return this.level('error')
  }

  /** Send through this mailer of `config/mail.ts` (default: the default mailer). */
  mailer(name: string): this {
    this.#mailer = name
    return this
  }

  /** The From address (default: `MAIL_FROM_ADDRESS`). */
  from(address: AddressInput): this {
    this.#from = address
    return this
  }

  /** Where replies go. */
  replyTo(recipients: Recipients): this {
    this.#replyTo = recipients
    return this
  }

  /** Copy someone in. */
  cc(recipients: Recipients): this {
    this.#cc.push(...list(recipients))
    return this
  }

  /** Blind-copy someone (never visible in the headers). */
  bcc(recipients: Recipients): this {
    this.#bcc.push(...list(recipients))
    return this
  }

  /** Attach a file (`Attachment.fromData()`, `Attachment.fromPath()`). */
  attach(attachment: Attachment): this {
    this.#attachments.push(attachment)
    return this
  }

  /** An extra header (`X-Campaign`); the mail core refuses structural headers and CR/LF. */
  header(name: string, value: string): this {
    this.#headers[name] = value
    return this
  }

  /** The mailer chosen with {@link MailNotification.mailer}, if any. */
  get mailerName(): string | undefined {
    return this.#mailer
  }

  /**
   * The mailable the mail channel sends.
   *
   * @example
   * const mailable = message.toMailable({ to: 'ada@example.com', appName: 'Acme', environment: 'production', fallbackSubject: 'Ping', t })
   */
  toMailable(options: MailRenderOptions): Mailable {
    const action =
      this.#action === undefined
        ? undefined
        : { text: this.#action.text, url: checkActionUrl(this.#action.url, options.environment) }
    const greeting =
      this.#greeting ??
      options.t(
        this.#level === 'error'
          ? 'notifications.mail.greeting_error'
          : 'notifications.mail.greeting',
      )
    const salutation = this.#salutation ?? options.t('notifications.mail.salutation')
    const signature =
      this.#salutation === undefined
        ? options.t('notifications.mail.signature', { app: options.appName })
        : undefined
    const fallback =
      action === undefined
        ? undefined
        : options.t('notifications.mail.action_fallback', { action: action.text })
    const envelope: MailEnvelope = {
      subject: this.#subject ?? options.fallbackSubject,
      to: options.to,
      ...(this.#from === undefined ? {} : { from: this.#from }),
      ...(this.#replyTo === undefined ? {} : { replyTo: this.#replyTo }),
      ...(this.#cc.length === 0 ? {} : { cc: [...this.#cc] }),
      ...(this.#bcc.length === 0 ? {} : { bcc: [...this.#bcc] }),
      ...(Object.keys(this.#headers).length === 0 ? {} : { headers: { ...this.#headers } }),
    }
    const text = [
      greeting,
      ...this.#intro,
      ...(action === undefined ? [] : [`${action.text}: ${action.url}`]),
      ...this.#outro,
      signature === undefined ? salutation : `${salutation}\n${signature}`,
    ].join('\n\n')
    const body = renderHtml({
      greeting,
      intro: this.#intro,
      outro: this.#outro,
      action,
      fallback,
      salutation,
      signature,
      colour: BUTTON_COLOURS[this.#level],
    })
    return new NotificationMailable(envelope, { text, html: body }, [...this.#attachments])
  }
}

/** The mailable a {@link MailNotification} renders into. */
class NotificationMailable extends Mailable {
  readonly #envelope: MailEnvelope
  readonly #content: MailContent
  readonly #attachments: readonly Attachment[]

  constructor(envelope: MailEnvelope, content: MailContent, attachments: readonly Attachment[]) {
    super()
    this.#envelope = envelope
    this.#content = content
    this.#attachments = attachments
  }

  override envelope(): MailEnvelope {
    return this.#envelope
  }

  override content(): MailContent {
    return this.#content
  }

  override attachments(): readonly Attachment[] {
    return this.#attachments
  }
}

/**
 * A safe action link: absolute, `https:` (or `http:` in local/testing), no credentials in it.
 *
 * @example
 * checkActionUrl('https://app.example.com/invoices/1', 'production') // the URL, normalised
 */
export function checkActionUrl(url: string, environment: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw actionUrlError()
  }
  const plainAllowed = environment === 'local' || environment === 'testing'
  const scheme = parsed.protocol
  if (scheme !== 'https:' && !(plainAllowed && scheme === 'http:')) throw actionUrlError()
  if (parsed.username !== '' || parsed.password !== '') throw actionUrlError()
  return parsed.href
}

function actionUrlError() {
  return invalidNotification(
    'invalid_action_url',
    'Mail action links must be absolute https:// URLs without credentials (http:// only in local and testing): build them with url() or route().',
    { field: 'action' },
  )
}

interface HtmlParts {
  readonly greeting: string
  readonly intro: readonly string[]
  readonly outro: readonly string[]
  readonly action: { readonly text: string; readonly url: string } | undefined
  readonly fallback: string | undefined
  readonly salutation: string
  readonly signature: string | undefined
  readonly colour: string
}

/** The HTML body: a plain, inline-styled layout every mail client renders. */
function renderHtml(parts: HtmlParts): SafeHtml {
  const paragraph = (text: string): SafeHtml =>
    html`<p style="margin:0 0 16px;line-height:1.5">${text}</p>`
  const button =
    parts.action === undefined
      ? undefined
      : html`<p style="margin:24px 0;text-align:center"><a href="${parts.action.url}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:${parts.colour};color:#ffffff;text-decoration:none;font-weight:600">${parts.action.text}</a></p>`
  const fallback =
    parts.action === undefined || parts.fallback === undefined
      ? undefined
      : html`<p style="margin:24px 0 0;font-size:12px;color:#6b7280;line-height:1.5">${parts.fallback}<br><span style="word-break:break-all">${parts.action.url}</span></p>`
  return html`<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827"><div style="max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border-radius:8px"><h1 style="margin:0 0 16px;font-size:20px">${parts.greeting}</h1>${parts.intro.map(paragraph)}${button}${parts.outro.map(paragraph)}<p style="margin:16px 0 0;line-height:1.5">${parts.salutation}${parts.signature === undefined ? '' : html`<br>${parts.signature}`}</p>${fallback}</div></body></html>`
}

function list(recipients: Recipients): readonly AddressInput[] {
  return Array.isArray(recipients) ? recipients : [recipients as AddressInput]
}
