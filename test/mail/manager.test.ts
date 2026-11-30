/**
 * The mail manager: one path for every transport, the fake, the queue hand-off, package
 * transports through the registry, and what the logs may (and may not) contain.
 */
import { describe, expect, it } from 'vitest'
import type { LogFields, Logger } from '../../src/contracts/logger.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { BootError } from '../../src/foundation/boot-error.ts'
import { Attachment } from '../../src/mail/attachment.ts'
import { resolveMailConfig } from '../../src/mail/config.ts'
import type { MailTransport, OutgoingMail, QueuedMail } from '../../src/mail/contract.ts'
import { MailDriverRegistry, type MailTransportFactory } from '../../src/mail/drivers.ts'
import { MailFake } from '../../src/mail/fake.ts'
import { Mailable, type MailContent, type MailEnvelope } from '../../src/mail/mailable.ts'
import { MailManagerImpl } from '../../src/mail/manager.ts'
import { html } from '../../src/mail/template.ts'
import { ArrayTransport, LogTransport } from '../../src/mail/transports.ts'
import { MemoryLogger } from '../app/helpers.ts'
import { NOW, outgoing, rejection, thrown } from './helpers.ts'

class WelcomeMail extends Mailable {
  readonly #name: string
  constructor(name: string) {
    super()
    this.#name = name
  }
  override envelope(): MailEnvelope {
    return { subject: `Welcome, ${this.#name}`, bcc: 'audit@example.com' }
  }
  override content(): MailContent {
    return {
      text: 'Hi {{ name }}',
      html: '<p>Hi {{ name }}</p>',
      with: { name: this.#name },
    }
  }
}

class AsyncMail extends Mailable {
  override async envelope(): Promise<MailEnvelope> {
    return { subject: 'Async', to: 'own@example.com', from: { address: 'own-from@example.com' } }
  }
  override async content(): Promise<MailContent> {
    return { html: html`<b>${'<safe>'}</b>`, text: 'literal {{ not a template }}' }
  }
}

class Other extends Mailable {
  override envelope(): MailEnvelope {
    return { subject: 'Other' }
  }
  override content(): MailContent {
    return { text: 'x' }
  }
}

function manager(
  config: unknown,
  options: {
    readonly environment?: string
    readonly drivers?: ReadonlyMap<string, MailTransportFactory>
    readonly queue?: () => { enqueue(mail: QueuedMail): Promise<void> } | undefined
  } = {},
) {
  const logger = new MemoryLogger()
  const drivers = options.drivers ?? new Map()
  const environment = options.environment ?? 'testing'
  const resolved = resolveMailConfig(config, {
    environment,
    basePath: '.',
    appUrl: 'http://localhost',
    drivers,
  })
  const mail = new MailManagerImpl({
    config: resolved,
    drivers,
    basePath: '.',
    environment,
    logger,
    clock: createTestClock(NOW),
    queue: options.queue ?? (() => undefined),
  })
  return { mail, logger }
}

const ARRAY = { default: 'array', from: { address: 'app@example.com', name: 'App' } }

function arrayOf(mail: MailManagerImpl, name = 'array'): ArrayTransport {
  const transport = (mail.mailer(name) as unknown as { transport: MailTransport }).transport
  if (!(transport instanceof ArrayTransport)) throw new Error('not an array transport')
  return transport
}

describe('MailManagerImpl', () => {
  it('renders, validates, encodes and delivers a mailable, merging recipients', async () => {
    const { mail, logger } = manager(ARRAY)
    const sent = await mail
      .to({ email: 'ada@example.com', name: 'Ada' })
      .cc('cc@example.com')
      .send(new WelcomeMail('<Ada>'))
    expect(sent).toMatchObject({ mailer: 'array', transport: 'array', size: expect.any(Number) })
    expect(sent.envelope.recipients).toEqual([
      'ada@example.com',
      'cc@example.com',
      'audit@example.com',
    ])
    const [kept] = arrayOf(mail).messages
    expect(kept?.message.subject).toBe('Welcome, <Ada>')
    expect(kept?.message.text).toBe('Hi <Ada>')
    expect(kept?.message.html).toBe('<p>Hi &lt;Ada&gt;</p>')
    expect(kept?.message.from).toEqual({ address: 'app@example.com', name: 'App' })
    // The debug record names the mail, never who it went to or what it said.
    const record = logger.entries.find((entry) => entry.message === 'Mail sent')
    expect(record?.fields).toMatchObject({
      mailer: 'array',
      transport: 'array',
      messageId: sent.messageId,
    })
    expect(JSON.stringify(logger.entries)).not.toMatch(/ada@|Welcome|Hi /)
  })

  it('takes recipients, From and async content from the mailable itself', async () => {
    const { mail } = manager(ARRAY)
    await mail.send(new AsyncMail())
    const message = arrayOf(mail).messages[0]?.message
    expect(message?.to).toEqual([{ address: 'own@example.com' }])
    expect(message?.from).toEqual({ address: 'own-from@example.com' })
    expect(message?.html).toBe('<b>&lt;safe&gt;</b>')
    expect(message?.text).toBe('literal {{ not a template }}')
  })

  it('sends raw text, pending builders are immutable and reusable', async () => {
    const { mail } = manager(ARRAY)
    const base = mail.to('a@example.com')
    await base.bcc('b@example.com').raw('Body', { subject: 'Raw', cc: 'c@example.com' })
    await base.raw('Body 2', { subject: 'Raw 2', to: ['d@example.com'] })
    const [first, second] = arrayOf(mail).messages
    expect(first?.encoded.envelope.recipients).toEqual([
      'a@example.com',
      'c@example.com',
      'b@example.com',
    ])
    expect(second?.encoded.envelope.recipients).toEqual(['d@example.com', 'a@example.com'])
    expect(second?.message.text).toBe('Body 2')
    await mail.cc('x@example.com').raw('t', { subject: 's' })
    await mail.bcc('y@example.com').raw('t', { subject: 's' })
    await mail.raw('t', { subject: 's', to: 'z@example.com' })
    expect(arrayOf(mail).messages).toHaveLength(5)
  })

  it('fails before the transport for invalid messages', async () => {
    const { mail } = manager(ARRAY)
    expect((await rejection(mail.to('bad').send(new Other()))).reason).toBe('invalid_address')
    expect((await rejection(mail.send(new Other()))).reason).toBe('no_recipients')
    expect(arrayOf(mail).messages).toHaveLength(0)
  })

  it('names mailers, refuses unknown ones and describes them without secrets', () => {
    const { mail } = manager({
      ...ARRAY,
      mailers: {
        smtp: {
          transport: 'smtp',
          host: 'smtp.example.com',
          username: 'u',
          password: 'hunter2',
          encryption: 'tls',
        },
        tests: { transport: 'array' },
      },
    })
    expect(mail.mailerNames).toEqual(['array', 'log', 'smtp', 'tests'])
    expect(mail.mailer('smtp').transportName).toBe('smtp')
    expect(mail.mailer('smtp')).toBe(mail.mailer('smtp'))
    expect(mail.describe('smtp')).toBe('smtp: smtp.example.com:2525 (STARTTLS required, with AUTH)')
    expect(mail.describe('log')).toContain('with subject') // testing: bodies on
    expect(mail.describe()).toContain('array')
    const error = thrown(() => mail.mailer('smpt')) as unknown as BootError
    expect(error.code).toBe('unknown_mailer')
    expect((thrown(() => mail.describe('nope')) as unknown as BootError).code).toBe(
      'unknown_mailer',
    )
  })

  it('the log transport writes a summary, and bodies only when asked', async () => {
    const quiet = manager({ ...ARRAY, default: 'log' }, { environment: 'production' })
    await quiet.mail.to('ada@example.com').send(new WelcomeMail('Ada'))
    const summary = quiet.logger.entries.find((entry) => entry.level === 'info')
    expect(summary?.message).toMatch(/^Mail <.+> written to the log \(log mailer\)$/)
    expect(summary?.fields).toMatchObject({ mailer: 'log', recipients: 2 })
    expect(JSON.stringify(summary)).not.toMatch(/ada@|Welcome|Hi Ada/)
    expect(quiet.mail.describe()).toContain('summary only')

    const loud = manager({ ...ARRAY, default: 'log' }, { environment: 'local' })
    await loud.mail.to('ada@example.com').send(new WelcomeMail('Ada'))
    const detail = loud.logger.entries.find((entry) => entry.level === 'info')
    expect(detail?.fields).toMatchObject({
      subject: 'Welcome, Ada',
      to: ['ada@example.com'],
      bcc: ['audit@example.com'],
      text: 'Hi Ada',
      html: '<p>Hi Ada</p>',
    })
    expect(loud.mail.describe('log')).toContain('with subject')
  })

  it('Mail.fake() records instead of sending, still validating every message', async () => {
    const { mail } = manager(ARRAY)
    const fake = mail.fake()
    expect(mail.fake()).toBe(fake)
    fake.assertNothingSent()
    fake.assertNothingQueued()
    const sent = await mail.to('Ada@Example.com').send(new WelcomeMail('Ada'))
    expect(sent.transport).toBe('fake')
    await mail.mailer('log').raw('t', { to: 'x@example.com', subject: 's' })
    expect(arrayOf(mail).messages).toHaveLength(0)
    fake.assertSent(WelcomeMail)
    fake.assertSent(
      WelcomeMail,
      (entry) => entry.hasTo('ada@example.com') && entry.hasBcc('audit@example.com'),
    )
    fake.assertSentCount(2)
    fake.assertSentCount(1, WelcomeMail)
    fake.assertNotSent(Other)
    fake.assertNotSent(WelcomeMail, (entry) => entry.hasCc('ada@example.com'))
    expect(fake.sentOf(WelcomeMail)[0]?.mailable).toBeInstanceOf(WelcomeMail)
    expect(fake.sent[1]?.mailable).toBeUndefined()
    expect(fake.sent[1]?.mailer).toBe('log')
    expect(() => fake.assertSent(Other)).toThrow(
      /Expected a Other mail to be sent, but none was \(2/,
    )
    expect(() => fake.assertSent(WelcomeMail, () => false)).toThrow(/none matched/)
    expect(() => fake.assertNotSent(WelcomeMail)).toThrow(/Expected no WelcomeMail/)
    expect(() => fake.assertSentCount(3)).toThrow(/Expected 3 mail/)
    expect(() => fake.assertNothingSent()).toThrow(/2 were/)
    expect((await rejection(mail.to('bad').send(new Other()))).reason).toBe('invalid_address')

    await mail.to('q@example.com').queue(new Other())
    fake.assertQueued(Other)
    fake.assertQueued(Other, (job) => job.to.includes('q@example.com'))
    expect(fake.queued).toHaveLength(1)
    expect(() => fake.assertQueued(WelcomeMail)).toThrow(/to be queued/)
    expect(() => fake.assertNothingQueued()).toThrow(/1 were/)
  })

  it('queue() hands the mailable to the bound queue, checking recipients first', async () => {
    const jobs: QueuedMail[] = []
    const { mail } = manager(ARRAY, {
      queue: () => ({ enqueue: async (job) => void jobs.push(job) }),
    })
    const mailable = new WelcomeMail('Ada')
    await mail.to('ada@example.com').bcc('b@example.com').queue(mailable)
    await mail.queue(new Other())
    expect(jobs[0]).toEqual({
      mailer: 'array',
      mailable,
      to: ['ada@example.com'],
      cc: [],
      bcc: ['b@example.com'],
    })
    expect(Object.isFrozen(jobs[0])).toBe(true)
    expect((await rejection(mail.to('bad').queue(mailable))).reason).toBe('invalid_address')
    expect(jobs).toHaveLength(2)
  })

  it('queue() without a queue is a friendly boot-style error', async () => {
    const { mail } = manager(ARRAY)
    const error = (await rejection(mail.queue(new Other()))) as unknown as BootError
    expect(error).toBeInstanceOf(BootError)
    expect(error.code).toBe('mail_queue_not_configured')
    expect(error.hint).toContain('send()')
  })

  it('uses package transports from the registry and closes them on shutdown', async () => {
    const seen: OutgoingMail[] = []
    let closed = 0
    const drivers = new Map<string, MailTransportFactory>([
      [
        'ses',
        (config, context) => ({
          name: 'ses',
          send: async (outgoingMail) => {
            seen.push(outgoingMail)
            return {
              response: `${String(config['region'])}:${context.mailer}:${context.environment}`,
            }
          },
          close: async () => {
            closed++
          },
        }),
      ],
      ['broken', () => ({ name: 'broken' }) as unknown as MailTransport],
    ])
    const { mail } = manager(
      {
        ...ARRAY,
        mailers: { ses: { transport: 'ses', region: 'eu' }, bad: { transport: 'broken' } },
      },
      { drivers },
    )
    const sent = await mail.mailer('ses').to('a@example.com').send(new Other())
    expect(sent.response).toBe('eu:ses:testing')
    expect(sent.transport).toBe('ses')
    expect(seen[0]?.mailer).toBe('ses')
    const error = (await rejection(
      mail.mailer('bad').to('a@example.com').send(new Other()),
    )) as unknown as BootError
    expect(error.code).toBe('invalid_mail_driver')
    await mail.close()
    await mail.close()
    expect(closed).toBe(1)
  })
})

describe('transports', () => {
  it('the array transport keeps at most max mails and can be cleared', async () => {
    const transport = new ArrayTransport({ max: 2 })
    const mail = await outgoing({ to: 'a@example.com', subject: 's', text: 't' })
    for (let i = 0; i < 3; i++) await transport.send(mail)
    expect(transport.messages).toHaveLength(2)
    transport.clear()
    expect(transport.messages).toHaveLength(0)
    expect(new ArrayTransport().name).toBe('array')
  })

  it('the log transport logs as a mail child logger', async () => {
    const bindings: unknown[] = []
    class Recording extends MemoryLogger {
      override child(fields?: LogFields): Logger {
        bindings.push(fields)
        return this
      }
    }
    const logger = new Recording()
    const transport = new LogTransport(logger, { bodies: false })
    await transport.send(await outgoing({ to: 'a@example.com', subject: 's', html: '<p>h</p>' }))
    expect(bindings).toEqual([{ module: 'mail' }])
    expect(logger.entries).toHaveLength(1)
    expect(logger.entries[0]?.fields).not.toHaveProperty('html')

    const detailed = new MemoryLogger()
    await new LogTransport(detailed, { bodies: true }).send(
      await outgoing({
        to: 'a@example.com',
        cc: 'c@example.com',
        subject: 's',
        html: '<p>h</p>',
        attachments: [Attachment.fromData('x', 'Ada invoice.txt')],
      }),
    )
    expect(detailed.entries[0]?.fields).toMatchObject({
      cc: ['c@example.com'],
      filenames: ['Ada invoice.txt'],
      html: '<p>h</p>',
      attachments: [{ contentType: 'text/plain', size: 1 }],
    })
    expect(detailed.entries[0]?.fields).not.toHaveProperty('text')
  })
})

describe('MailDriverRegistry', () => {
  const factory: MailTransportFactory = () => ({ name: 'x', send: async () => ({}) })

  it('adds transports and refuses bad names, built-ins, duplicates and late ones', () => {
    const registry = new MailDriverRegistry()
    expect(registry.extend('ses', factory)).toBe(registry)
    expect(registry.factories.has('ses')).toBe(true)
    const code = (run: () => unknown): string => (thrown(run) as unknown as BootError).code
    expect(code(() => registry.extend('SES', factory))).toBe('invalid_mail_driver_name')
    expect(code(() => registry.extend('x'.repeat(65), factory))).toBe('invalid_mail_driver_name')
    expect(code(() => registry.extend('postmark', 'nope' as unknown as MailTransportFactory))).toBe(
      'invalid_mail_driver',
    )
    expect(code(() => registry.extend('smtp', factory))).toBe('duplicate_mail_driver')
    expect((thrown(() => registry.extend('smtp', factory)) as unknown as BootError).hint).toContain(
      'built in',
    )
    expect((thrown(() => registry.extend('ses', factory)) as unknown as BootError).hint).toContain(
      'Two providers',
    )
    registry.seal()
    expect(code(() => registry.extend('resend', factory))).toBe('mail_driver_after_boot')
  })

  it('MailFake works on its own', () => {
    const fake = new MailFake()
    expect(fake.sent).toEqual([])
    expect(fake.queued).toEqual([])
  })
})
