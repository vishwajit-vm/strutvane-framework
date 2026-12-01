/**
 * The mail contract: what `Mail`, `node strut mail:test`, add-on drivers (SES, Postmark, Resend)
 * and the future queue job talk to.
 *
 * - {@link MailTransport}: one driver instance (smtp, log, array, or a package's). It receives a
 *   validated, encoded {@link OutgoingMail} and delivers it; it never builds or checks messages.
 * - {@link Mailer}: one named mailer from `config/mail.ts` (a transport plus the From default
 *   and the limits). `Mail.mailer('smtp')`.
 * - {@link MailManager}: every mailer plus the default one; the facade's service
 *   (`MailManagerToken`).
 * - {@link MailQueue}: how `queue()` hands a mail to the queue. Nothing in the framework binds it
 *   yet: the framework queue carries plain JSON and a `Mailable` is a class instance, so it waits
 *   for a mailable registry (RFC-0006 §14, mail RFC-0007). A provider may bind it; mail never
 *   imports queue code. Queued notifications with a `mail` channel already run on the queue.
 *
 * @module
 */
import { type Token, token } from '../core/container.ts'
import type { AddressInput, Recipients } from './address.ts'
import type { MailFake } from './fake.ts'
import type { Mailable } from './mailable.ts'
import type { MailMessage, MessageDraft } from './message.ts'
import type { EncodedMessage } from './mime.ts'

/**
 * What a transport gets: the validated message (for API drivers that send fields) and the
 * encoded bytes plus envelope (for SMTP-like drivers). Both describe the same mail.
 *
 * @example
 * const bytes = outgoing.encoded.raw
 */
export interface OutgoingMail {
  /** The mailer's name in `config/mail.ts`. */
  readonly mailer: string
  readonly message: MailMessage
  readonly encoded: EncodedMessage
}

/**
 * What a transport reports after a successful delivery.
 *
 * @example
 * const result: TransportResult = { secure: true, response: '250 2.0.0 Ok: queued' }
 */
export interface TransportResult {
  /** The server's final answer, when there is one (no personal data: SMTP answers name a queue id). */
  readonly response?: string
  /** Whether the message travelled over TLS (SMTP), when the transport knows. */
  readonly secure?: boolean
}

/**
 * One mail driver instance. Implementations must never log credentials or message bodies, and
 * must throw `MailError` (`mail_transport_failed`) for delivery failures.
 *
 * @example
 * const transport: MailTransport = { name: 'array', send: async () => ({}) }
 */
export interface MailTransport {
  /** The driver's name (`smtp`, `log`, `array`, `ses`…). */
  readonly name: string
  /** Deliver one mail. */
  send(mail: OutgoingMail): Promise<TransportResult>
  /** Release resources (open connections); called when the app shuts down. */
  close?(): Promise<void>
}

/**
 * The outcome of `send()`.
 *
 * @example
 * const sent = await Mail.to('ada@example.com').send(new WelcomeMail('Ada'))
 * sent.messageId // '<…@example.com>'
 */
export interface SentMessage {
  readonly messageId: string
  readonly mailer: string
  /** The transport's name (`smtp`, `log`, `array`, or `fake` under `Mail.fake()`). */
  readonly transport: string
  readonly envelope: EncodedMessage['envelope']
  /** Encoded size in bytes. */
  readonly size: number
  readonly response?: string
  readonly secure?: boolean
}

/**
 * The body and envelope of `Mail.raw()`: everything but the text.
 *
 * @example
 * await Mail.raw('Disk almost full', { to: 'ops@example.com', subject: 'Alert' })
 */
export type RawMailOptions = Omit<MessageDraft, 'text' | 'html'>

/**
 * Recipients collected by `to()`, `cc()` and `bcc()` before `send()`, `queue()` or `raw()`.
 * Each call adds to the list; the mailable's own `envelope()` recipients are kept too.
 *
 * @example
 * await Mail.to(user).bcc('audit@example.com').send(new InvoicePaid(invoice))
 */
export interface PendingMail {
  to(recipients: Recipients): PendingMail
  cc(recipients: Recipients): PendingMail
  bcc(recipients: Recipients): PendingMail
  /** Render and send now. */
  send(mailable: Mailable): Promise<SentMessage>
  /** Hand the mail to the queue ({@link MailQueue}); rendering happens in the worker. */
  queue(mailable: Mailable): Promise<void>
  /** Send a plain-text mail without a mailable. */
  raw(text: string, options: RawMailOptions): Promise<SentMessage>
}

/**
 * One named mailer (`config/mail.ts` `mailers.<name>`).
 *
 * @example
 * await app.make(MailManagerToken).mailer('smtp').to('ada@example.com').send(mail)
 */
export interface Mailer {
  /** The mailer's name (`smtp`). */
  readonly name: string
  /** Its transport's name (`smtp`, `log`, `array`, or a package driver). */
  readonly transportName: string
  to(recipients: Recipients): PendingMail
  cc(recipients: Recipients): PendingMail
  bcc(recipients: Recipients): PendingMail
  /** Send a mailable to the recipients its `envelope()` names. */
  send(mailable: Mailable): Promise<SentMessage>
  /** Queue a mailable for the recipients its `envelope()` names. */
  queue(mailable: Mailable): Promise<void>
  /** Send a plain-text mail. */
  raw(text: string, options: RawMailOptions): Promise<SentMessage>
}

/**
 * The mail manager: every mailer from `config/mail.ts` plus the default one.
 *
 * @example
 * const manager = app.make(MailManagerToken)
 * await manager.to('ada@example.com').send(new WelcomeMail('Ada'))
 */
export interface MailManager extends Omit<Mailer, 'name' | 'transportName'> {
  /** The default mailer's name (`MAIL_MAILER`, else `log`). */
  readonly defaultMailer: string
  /** Every configured mailer name, sorted. */
  readonly mailerNames: readonly string[]
  /** A mailer by name (the default when omitted); a friendly `BootError` for unknown names. */
  mailer(name?: string): Mailer
  /**
   * Record instead of sending, for tests (Laravel's `Mail::fake()`): every mailer and `queue()`
   * then record into the returned {@link MailFake}. Messages are still built and validated.
   */
  fake(): MailFake
  /** Close every transport that was opened (the app calls this on shutdown). */
  close(): Promise<void>
}

/**
 * One mail handed to the queue. The queue module decides how to store it (RFC-0006 §14: the
 * mailable's registered name and plain data, rendered in the worker).
 *
 * @example
 * const job: QueuedMail = { mailer: 'smtp', mailable, to: ['ada@example.com'], cc: [], bcc: [] }
 */
export interface QueuedMail {
  readonly mailer: string
  readonly mailable: Mailable
  readonly to: readonly AddressInput[]
  readonly cc: readonly AddressInput[]
  readonly bcc: readonly AddressInput[]
}

/**
 * Where `queue()` sends mails. A provider binds it; the framework queue does not yet (it carries
 * plain JSON, and a `Mailable` is a class instance: a mailable registry is still to be designed).
 * Without a binding `queue()` throws `mail_queue_not_configured`.
 *
 * @example
 * app.container.value(MailQueueToken, { enqueue: async (mail) => jobs.push(mail) })
 */
export interface MailQueue {
  enqueue(mail: QueuedMail): Promise<void>
}

/**
 * The container token for the mail manager.
 *
 * @example
 * app.make(MailManagerToken).mailer('log')
 */
export const MailManagerToken: Token<MailManager> = token<MailManager>('strutvane.mail')

/**
 * The container token for the mail queue (bound by a provider; see {@link MailQueue}).
 *
 * @example
 * app.container.has(MailQueueToken)
 */
export const MailQueueToken: Token<MailQueue> = token<MailQueue>('strutvane.mail.queue')
