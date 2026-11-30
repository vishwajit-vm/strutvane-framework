/**
 * The mail manager: named mailers from the checked config, bound as `MailManagerToken` (a
 * provider's own binding wins).
 *
 * Every send goes through one path, whatever the transport:
 * 1. render (a `Mailable`, or the text of `raw()`) into a draft;
 * 2. {@link buildMessage}: addresses, headers, subject, content, limits, attachments;
 * 3. {@link encodeMessage}: the MIME bytes, checked against `limits.messageBytes`;
 * 4. the transport (or the fake recorder under `Mail.fake()`).
 *
 * A successful send is logged at `debug` with the mailer, transport, message id and size: never
 * the addresses, subject or body (the `log` transport has its own, development-only, detail).
 *
 * @module
 */

import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import { BootError } from '../foundation/boot-error.ts'
import { type AddressInput, parseAddresses, type Recipients } from './address.ts'
import type { ResolvedMailConfig, ResolvedMailer } from './config.ts'
import { unknownMailer } from './config.ts'
import type {
  Mailer,
  MailManager,
  MailQueue,
  MailTransport,
  PendingMail,
  RawMailOptions,
  SentMessage,
} from './contract.ts'
import type { MailTransportFactory } from './drivers.ts'
import { MailFake } from './fake.ts'
import { type Mailable, renderMailable } from './mailable.ts'
import { buildMessage, type MessageDraft } from './message.ts'
import { encodeMessage } from './mime.ts'
import { describeSmtp } from './smtp/settings.ts'
import { SmtpTransport } from './smtp/transport.ts'
import { ArrayTransport, LogTransport } from './transports.ts'

/**
 * What {@link MailManagerImpl} needs.
 *
 * @example
 * new MailManagerImpl({ config, drivers: new Map(), basePath, environment: 'local', logger, clock, queue: () => undefined })
 */
export interface MailManagerOptions {
  readonly config: ResolvedMailConfig
  readonly drivers: ReadonlyMap<string, MailTransportFactory>
  readonly basePath: string
  readonly environment: string
  readonly logger: Logger
  readonly clock: Clock
  /** The bound mail queue, looked up at `queue()` time (it may be bound after boot). */
  readonly queue: () => MailQueue | undefined
}

/**
 * The built-in mail manager.
 *
 * @example
 * const manager = new MailManagerImpl(options)
 * await manager.to('ada@example.com').send(new WelcomeMail('Ada'))
 */
export class MailManagerImpl implements MailManager {
  readonly defaultMailer: string
  readonly #options: MailManagerOptions
  readonly #mailers = new Map<string, AppMailer>()
  readonly #transports = new Map<string, MailTransport>()
  #fake: MailFake | undefined

  constructor(options: MailManagerOptions) {
    this.#options = options
    this.defaultMailer = options.config.default
  }

  get mailerNames(): readonly string[] {
    return [...this.#options.config.mailers.keys()].sort()
  }

  mailer(name: string = this.defaultMailer): Mailer {
    const existing = this.#mailers.get(name)
    if (existing !== undefined) return existing
    const resolved = this.#options.config.mailers.get(name)
    if (resolved === undefined) throw unknownMailer(name, this.mailerNames)
    const created = new AppMailer(this, resolved)
    this.#mailers.set(name, created)
    return created
  }

  to(recipients: Recipients): PendingMail {
    return this.mailer().to(recipients)
  }

  cc(recipients: Recipients): PendingMail {
    return this.mailer().cc(recipients)
  }

  bcc(recipients: Recipients): PendingMail {
    return this.mailer().bcc(recipients)
  }

  send(mailable: Mailable): Promise<SentMessage> {
    return this.mailer().send(mailable)
  }

  queue(mailable: Mailable): Promise<void> {
    return this.mailer().queue(mailable)
  }

  raw(text: string, options: RawMailOptions): Promise<SentMessage> {
    return this.mailer().raw(text, options)
  }

  fake(): MailFake {
    this.#fake ??= new MailFake()
    return this.#fake
  }

  /**
   * Where a mailer sends, without secrets (`node strut mail:test` prints it).
   *
   * @example
   * manager.describe('smtp') // 'smtp: smtp.example.com:587 (STARTTLS required, with AUTH)'
   */
  describe(name: string = this.defaultMailer): string {
    const mailer = this.#options.config.mailers.get(name)
    if (mailer === undefined) throw unknownMailer(name, this.mailerNames)
    if (mailer.smtp !== undefined) return `smtp: ${describeSmtp(mailer.smtp)}`
    if (mailer.transport === 'log')
      return `log: the app log${mailer.bodies === true ? ' (with subject, addresses and bodies)' : ' (summary only)'}`
    if (mailer.transport === 'array') return 'array: kept in memory, never delivered'
    return `${mailer.transport} (a package transport)`
  }

  async close(): Promise<void> {
    const transports = [...this.#transports.values()]
    this.#transports.clear()
    await Promise.allSettled(transports.map((transport) => transport.close?.()))
  }

  /** The transport of one mailer, created on first use. */
  transportFor(mailer: ResolvedMailer): MailTransport {
    const existing = this.#transports.get(mailer.name)
    if (existing !== undefined) return existing
    const created = this.#createTransport(mailer)
    this.#transports.set(mailer.name, created)
    return created
  }

  /** Build, encode and deliver one draft through `mailer`. */
  async deliver(
    mailer: ResolvedMailer,
    draft: MessageDraft,
    mailable: Mailable | undefined,
  ): Promise<SentMessage> {
    const { config, clock, logger } = this.#options
    const message = await buildMessage(draft, config.from, config.limits)
    const encoded = encodeMessage(message, {
      now: clock.now(),
      maxBytes: config.limits.messageBytes,
    })
    const base = {
      messageId: encoded.messageId,
      mailer: mailer.name,
      envelope: encoded.envelope,
      size: encoded.raw.byteLength,
    }
    const fake = this.#fake
    if (fake !== undefined) {
      fake.recordSent({ mailer: mailer.name, mailable, message, encoded })
      return Object.freeze({ ...base, transport: 'fake' })
    }
    const transport = this.transportFor(mailer)
    const result = await transport.send({ mailer: mailer.name, message, encoded })
    logger.debug('Mail sent', {
      module: 'mail',
      mailer: mailer.name,
      transport: transport.name,
      messageId: encoded.messageId,
      size: base.size,
      ...(result.secure === undefined ? {} : { secure: result.secure }),
    })
    return Object.freeze({
      ...base,
      transport: transport.name,
      ...(result.response === undefined ? {} : { response: result.response }),
      ...(result.secure === undefined ? {} : { secure: result.secure }),
    })
  }

  /** Hand one mail to the queue (or the fake). Recipients are checked now, the mailable later. */
  async enqueue(
    mailer: ResolvedMailer,
    mailable: Mailable,
    recipients: {
      readonly to: readonly AddressInput[]
      readonly cc: readonly AddressInput[]
      readonly bcc: readonly AddressInput[]
    },
  ): Promise<void> {
    parseAddresses(recipients.to, 'to')
    parseAddresses(recipients.cc, 'cc')
    parseAddresses(recipients.bcc, 'bcc')
    const job = Object.freeze({ mailer: mailer.name, mailable, ...recipients })
    const fake = this.#fake
    if (fake !== undefined) {
      fake.recordQueued(job)
      return
    }
    const queue = this.#options.queue()
    if (queue === undefined)
      throw new BootError(
        'mail_queue_not_configured',
        'Mail queue() needs a queue, and none is bound in this app.',
        'Use send() to send now, or a queued notification with a mail channel (it runs on the app queue). Queued mailables need a provider that binds MailQueueToken: the framework queue carries plain JSON and does not serialise a Mailable yet.',
      )
    await queue.enqueue(job)
  }

  #createTransport(mailer: ResolvedMailer): MailTransport {
    const { logger, clock, basePath, environment } = this.#options
    if (mailer.smtp !== undefined) return new SmtpTransport(mailer.smtp)
    if (mailer.transport === 'log')
      return new LogTransport(logger, { bodies: mailer.bodies === true })
    if (mailer.transport === 'array')
      return new ArrayTransport(mailer.max === undefined ? {} : { max: mailer.max })
    const factory = this.#options.drivers.get(mailer.transport)
    if (factory === undefined) throw unknownMailer(mailer.name, this.mailerNames)
    const transport = factory(mailer.options, {
      mailer: mailer.name,
      basePath,
      environment,
      logger,
      clock,
    })
    if (typeof transport !== 'object' || transport === null || typeof transport.send !== 'function')
      throw new BootError(
        'invalid_mail_driver',
        `The "${mailer.transport}" transport factory did not return a transport for the "${mailer.name}" mailer.`,
        'A transport factory must return an object with send(mail) (the MailTransport contract).',
      )
    return transport
  }
}

/** One named mailer. */
class AppMailer implements Mailer {
  readonly #manager: MailManagerImpl
  readonly #resolved: ResolvedMailer

  constructor(manager: MailManagerImpl, resolved: ResolvedMailer) {
    this.#manager = manager
    this.#resolved = resolved
  }

  get name(): string {
    return this.#resolved.name
  }

  get transportName(): string {
    return this.#resolved.transport
  }

  /** The mailer's transport (created on first use), for `mail:test` and tests. */
  get transport(): MailTransport {
    return this.#manager.transportFor(this.#resolved)
  }

  to(recipients: Recipients): PendingMail {
    return this.#pending().to(recipients)
  }

  cc(recipients: Recipients): PendingMail {
    return this.#pending().cc(recipients)
  }

  bcc(recipients: Recipients): PendingMail {
    return this.#pending().bcc(recipients)
  }

  send(mailable: Mailable): Promise<SentMessage> {
    return this.#pending().send(mailable)
  }

  queue(mailable: Mailable): Promise<void> {
    return this.#pending().queue(mailable)
  }

  raw(text: string, options: RawMailOptions): Promise<SentMessage> {
    return this.#pending().raw(text, options)
  }

  #pending(): PendingMail {
    return new Pending(this.#manager, this.#resolved, { to: [], cc: [], bcc: [] })
  }
}

type Extra = {
  readonly to: readonly AddressInput[]
  readonly cc: readonly AddressInput[]
  readonly bcc: readonly AddressInput[]
}

/** Recipients collected before `send()`; each call returns a new value (safe to reuse). */
class Pending implements PendingMail {
  readonly #manager: MailManagerImpl
  readonly #mailer: ResolvedMailer
  readonly #extra: Extra

  constructor(manager: MailManagerImpl, mailer: ResolvedMailer, extra: Extra) {
    this.#manager = manager
    this.#mailer = mailer
    this.#extra = extra
  }

  to(recipients: Recipients): PendingMail {
    return this.#with('to', recipients)
  }

  cc(recipients: Recipients): PendingMail {
    return this.#with('cc', recipients)
  }

  bcc(recipients: Recipients): PendingMail {
    return this.#with('bcc', recipients)
  }

  async send(mailable: Mailable): Promise<SentMessage> {
    const draft = await renderMailable(mailable, this.#extra)
    return this.#manager.deliver(this.#mailer, draft, mailable)
  }

  queue(mailable: Mailable): Promise<void> {
    return this.#manager.enqueue(this.#mailer, mailable, this.#extra)
  }

  raw(text: string, options: RawMailOptions): Promise<SentMessage> {
    const list = (
      own: Recipients | undefined,
      extra: readonly AddressInput[],
    ): readonly AddressInput[] => [
      ...(own === undefined ? [] : Array.isArray(own) ? own : [own as AddressInput]),
      ...extra,
    ]
    return this.#manager.deliver(
      this.#mailer,
      {
        ...options,
        text,
        to: list(options.to, this.#extra.to),
        cc: list(options.cc, this.#extra.cc),
        bcc: list(options.bcc, this.#extra.bcc),
      },
      undefined,
    )
  }

  #with(kind: keyof Extra, recipients: Recipients): PendingMail {
    const added: readonly AddressInput[] = Array.isArray(recipients)
      ? recipients
      : [recipients as AddressInput]
    return new Pending(this.#manager, this.#mailer, {
      ...this.#extra,
      [kind]: [...this.#extra[kind], ...added],
    })
  }
}
