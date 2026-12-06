/**
 * The `log` and `array` transports.
 *
 * - `log` (Laravel's `log` mailer, the default in a new app): one `info` record per mail through
 *   the app's logger. A summary (message id, sizes, recipient count, attachment types) is always
 *   there; **the subject, addresses, attachment names and bodies only when `bodies` is on**. The
 *   mail config decides it: `MAIL_LOG_BODIES` (or the mailer's `bodies`) when set, else on in the
 *   development environments (`local`, `development`, `testing`, `test`) and off in every other
 *   one. A developer then sees the password-reset link in the log, while production logs hold no
 *   personal data or secret links unless the app sets `MAIL_LOG_BODIES=true`. The logger's own
 *   redaction applies on top.
 * - `array`: keeps sent mails in memory (bounded; the oldest is dropped), for tests and
 *   `Mail.fake()`.
 *
 * @module
 */
import type { Logger } from '../contracts/logger.ts'
import type { MailTransport, OutgoingMail, TransportResult } from './contract.ts'

/**
 * Options of the `log` transport.
 *
 * @example
 * new LogTransport(logger, { bodies: true })
 */
export interface LogTransportOptions {
  /** Also write the subject, from/to/cc/bcc, attachment file names, text and HTML. */
  readonly bodies: boolean
}

/**
 * The `log` transport.
 *
 * @example
 * const transport = new LogTransport(app.make(LoggerToken), { bodies: true })
 */
export class LogTransport implements MailTransport {
  readonly name = 'log'
  readonly #logger: Logger
  readonly #bodies: boolean

  constructor(logger: Logger, options: LogTransportOptions) {
    this.#logger = logger.child({ module: 'mail' })
    this.#bodies = options.bodies
  }

  /**
   * Write the mail to the log.
   *
   * @example
   * await transport.send(outgoing)
   */
  send(mail: OutgoingMail): Promise<TransportResult> {
    const { message, encoded } = mail
    const summary = {
      mailer: mail.mailer,
      messageId: encoded.messageId,
      size: encoded.raw.byteLength,
      recipients: encoded.envelope.recipients.length,
      attachments: message.attachments.map((attachment) => ({
        contentType: attachment.contentType,
        size: attachment.content.byteLength,
      })),
    }
    const details = this.#bodies
      ? {
          subject: message.subject,
          filenames: message.attachments.map((attachment) => attachment.filename),
          from: encoded.envelope.from,
          to: message.to.map((entry) => entry.address),
          cc: message.cc.map((entry) => entry.address),
          bcc: message.bcc.map((entry) => entry.address),
          ...(message.text === undefined ? {} : { text: message.text }),
          ...(message.html === undefined ? {} : { html: message.html }),
        }
      : {}
    this.#logger.info(`Mail ${encoded.messageId} written to the log (log mailer)`, {
      ...summary,
      ...details,
    })
    return Promise.resolve({})
  }
}

/**
 * Options of the `array` transport.
 *
 * @example
 * new ArrayTransport({ max: 100 })
 */
export interface ArrayTransportOptions {
  /** Most mails kept; the oldest is dropped. Default 1,000. */
  readonly max?: number
}

/**
 * The `array` transport: sent mails in memory.
 *
 * @example
 * const transport = new ArrayTransport()
 * await transport.send(outgoing)
 * transport.messages.length // 1
 */
export class ArrayTransport implements MailTransport {
  readonly name = 'array'
  readonly #max: number
  readonly #messages: OutgoingMail[] = []

  constructor(options: ArrayTransportOptions = {}) {
    this.#max = options.max ?? 1000
  }

  /** The kept mails, oldest first. */
  get messages(): readonly OutgoingMail[] {
    return [...this.#messages]
  }

  /**
   * Keep the mail.
   *
   * @example
   * await transport.send(outgoing)
   */
  send(mail: OutgoingMail): Promise<TransportResult> {
    this.#messages.push(mail)
    if (this.#messages.length > this.#max) this.#messages.shift()
    return Promise.resolve({})
  }

  /** Forget every kept mail. */
  clear(): void {
    this.#messages.length = 0
  }
}
