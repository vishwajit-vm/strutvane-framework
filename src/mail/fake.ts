/**
 * `Mail.fake()`: record mails instead of sending them, and assert on them (Laravel's
 * `Mail::fake()`).
 *
 * ```ts
 * const mail = Mail.fake()
 * await registerUser({ email: 'ada@example.com' })
 * mail.assertSent(WelcomeMail, (sent) => sent.hasTo('ada@example.com'))
 * mail.assertNotSent(PasswordChanged)
 * ```
 *
 * **Messages are still built and checked:** a fake send renders the mailable, validates every
 * address and header and encodes the message, exactly like a real send. So a test catches a
 * missing template variable or an invalid address; it only skips the transport.
 *
 * @module
 */
import { AssertionError } from 'node:assert'
import type { QueuedMail } from './contract.ts'
import type { Mailable } from './mailable.ts'
import type { MailMessage } from './message.ts'
import type { EncodedMessage } from './mime.ts'

/**
 * A mailable class, for `assertSent(WelcomeMail)`.
 *
 * @example
 * const type: MailableClass<WelcomeMail> = WelcomeMail
 */
export type MailableClass<TMailable extends Mailable> = abstract new (...args: never[]) => TMailable

/**
 * One recorded send.
 *
 * @example
 * fake.sent[0]?.message.subject
 */
export interface RecordedMail<TMailable extends Mailable = Mailable> {
  readonly mailer: string
  /** The mailable, or `undefined` for `Mail.raw()`. */
  readonly mailable: TMailable | undefined
  readonly message: MailMessage
  readonly encoded: EncodedMessage
  /** Whether `address` is in To (case-insensitive). */
  hasTo(address: string): boolean
  /** Whether `address` is in Cc. */
  hasCc(address: string): boolean
  /** Whether `address` is in Bcc. */
  hasBcc(address: string): boolean
}

/**
 * The recorder `Mail.fake()` returns.
 *
 * @example
 * const fake = app.make(MailManagerToken).fake()
 * fake.assertNothingSent()
 */
export class MailFake {
  readonly #sent: RecordedMail[] = []
  readonly #queued: QueuedMail[] = []

  /** Every recorded send, oldest first. */
  get sent(): readonly RecordedMail[] {
    return [...this.#sent]
  }

  /** Every recorded `queue()` call, oldest first. */
  get queued(): readonly QueuedMail[] {
    return [...this.#queued]
  }

  /**
   * The recorded sends of one mailable class.
   *
   * @example
   * fake.sentOf(WelcomeMail).length // 1
   */
  sentOf<TMailable extends Mailable>(type: MailableClass<TMailable>): RecordedMail<TMailable>[] {
    return this.#sent.filter(
      (entry): entry is RecordedMail<TMailable> => entry.mailable instanceof type,
    )
  }

  /**
   * Fail unless a mail of `type` was sent (and matched `predicate`, when given).
   *
   * @example
   * fake.assertSent(WelcomeMail, (mail) => mail.hasTo('ada@example.com'))
   */
  assertSent<TMailable extends Mailable>(
    type: MailableClass<TMailable>,
    predicate?: (mail: RecordedMail<TMailable>) => boolean,
  ): void {
    const matching = this.sentOf(type).filter(
      (entry) => predicate === undefined || predicate(entry),
    )
    if (matching.length === 0)
      fail(
        predicate === undefined
          ? `Expected a ${type.name} mail to be sent, but none was (${this.#sent.length} mail(s) sent in total).`
          : `Expected a ${type.name} mail matching the check to be sent; ${this.sentOf(type).length} ${type.name} mail(s) were sent, none matched.`,
      )
  }

  /**
   * Fail if a mail of `type` (matching `predicate`, when given) was sent.
   *
   * @example
   * fake.assertNotSent(PasswordChanged)
   */
  assertNotSent<TMailable extends Mailable>(
    type: MailableClass<TMailable>,
    predicate?: (mail: RecordedMail<TMailable>) => boolean,
  ): void {
    const matching = this.sentOf(type).filter(
      (entry) => predicate === undefined || predicate(entry),
    )
    if (matching.length > 0)
      fail(`Expected no ${type.name} mail to be sent, but ${matching.length} was/were.`)
  }

  /**
   * Fail unless exactly `count` mails were sent (of `type`, when given).
   *
   * @example
   * fake.assertSentCount(2)
   */
  assertSentCount<TMailable extends Mailable>(
    count: number,
    type?: MailableClass<TMailable>,
  ): void {
    const actual = type === undefined ? this.#sent.length : this.sentOf(type).length
    if (actual !== count)
      fail(
        `Expected ${count} ${type === undefined ? '' : `${type.name} `}mail(s) to be sent, but ${actual} were.`,
      )
  }

  /**
   * Fail if anything was sent.
   *
   * @example
   * fake.assertNothingSent()
   */
  assertNothingSent(): void {
    if (this.#sent.length > 0) fail(`Expected no mail to be sent, but ${this.#sent.length} were.`)
  }

  /**
   * Fail unless a mail of `type` was queued (and matched `predicate`, when given).
   *
   * @example
   * fake.assertQueued(WelcomeMail)
   */
  assertQueued<TMailable extends Mailable>(
    type: MailableClass<TMailable>,
    predicate?: (mail: QueuedMail) => boolean,
  ): void {
    const matching = this.#queued.filter(
      (entry) => entry.mailable instanceof type && (predicate === undefined || predicate(entry)),
    )
    if (matching.length === 0)
      fail(
        `Expected a ${type.name} mail to be queued, but none was (${this.#queued.length} queued in total).`,
      )
  }

  /**
   * Fail if anything was queued.
   *
   * @example
   * fake.assertNothingQueued()
   */
  assertNothingQueued(): void {
    if (this.#queued.length > 0)
      fail(`Expected no mail to be queued, but ${this.#queued.length} were.`)
  }

  /** Record a send (the mail manager calls this). */
  recordSent(entry: {
    readonly mailer: string
    readonly mailable: Mailable | undefined
    readonly message: MailMessage
    readonly encoded: EncodedMessage
  }): void {
    const has = (list: MailMessage['to'], address: string): boolean =>
      list.some((item) => item.address.toLowerCase() === address.toLowerCase())
    this.#sent.push(
      Object.freeze({
        ...entry,
        hasTo: (address: string): boolean => has(entry.message.to, address),
        hasCc: (address: string): boolean => has(entry.message.cc, address),
        hasBcc: (address: string): boolean => has(entry.message.bcc, address),
      }),
    )
  }

  /** Record a `queue()` call (the mail manager calls this). */
  recordQueued(entry: QueuedMail): void {
    this.#queued.push(entry)
  }
}

function fail(message: string): never {
  throw new AssertionError({ message })
}
