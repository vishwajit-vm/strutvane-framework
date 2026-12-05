/**
 * The public mail types: what compiles, and the misuse that must not.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { Mail } from '../../src/facades/index.ts'
import {
  Attachment,
  html,
  type Mailable,
  type MailConfig,
  type MailManager,
  type MailTransport,
  type MailTransportFactory,
  type PendingMail,
  type SafeHtml,
  type SentMessage,
} from '../../src/index.ts'
import { Mailable as MailableClass } from '../../src/mail/mailable.ts'

class Welcome extends MailableClass {
  override envelope() {
    return { subject: 'Hi' }
  }
  override content() {
    return { text: 'Hi {{ name }}', with: { name: 'Ada', user: { id: 1 } } }
  }
}

describe('mail types', () => {
  it('the facade chain returns typed results', () => {
    expectTypeOf(Mail.to('a@example.com')).toEqualTypeOf<PendingMail>()
    expectTypeOf(
      Mail.to({ email: 'a@example.com', name: 'Ada' }).send(new Welcome()),
    ).toEqualTypeOf<Promise<SentMessage>>()
    expectTypeOf(Mail.mailer('smtp').queue(new Welcome())).toEqualTypeOf<Promise<void>>()
    expectTypeOf(html`<p>${'x'}</p>`).toEqualTypeOf<SafeHtml>()
    expectTypeOf(new Welcome()).toExtend<Mailable>()
  })

  it('refuses misuse at compile time', () => {
    // @ts-expect-error a recipient is an address, not a number
    Mail.to(42)
    // @ts-expect-error send() takes a Mailable, not a plain object
    Mail.to('a@example.com').send({ subject: 'x' })
    // @ts-expect-error raw() needs its options (subject, recipients)
    Mail.raw('text')
    // @ts-expect-error html`` refuses objects
    html`${{ a: 1 }}`
    // @ts-expect-error an attachment's content is bytes or text
    Attachment.fromData(42, 'a.txt')
    // @ts-expect-error Mailable is abstract: envelope() and content() must be written
    class Empty extends MailableClass {}
    void Empty
  })

  it('config and package transports have checked shapes', () => {
    const config = {
      default: 'smtp',
      mailers: {
        smtp: { transport: 'smtp', host: 'mx.example.com', port: 587, encryption: 'tls' },
      },
      from: { address: 'a@example.com', name: 'A' },
      limits: { attachments: 5 },
    } satisfies MailConfig
    expectTypeOf(config.default).toEqualTypeOf<string>()
    // @ts-expect-error port is a number
    const bad: MailConfig = { mailers: { smtp: { transport: 'smtp', port: '587' } } }
    void bad
    // @ts-expect-error limits are numbers
    const badLimits: MailConfig = { limits: { attachments: 'many' } }
    void badLimits
    const factory: MailTransportFactory = (options, context) => ({
      name: `${String(options['transport'])}:${context.mailer}`,
      send: async () => ({}),
    })
    expectTypeOf(factory).returns.toEqualTypeOf<MailTransport>()
    // @ts-expect-error a transport must send
    const noSend: MailTransport = { name: 'x' }
    void noSend
    expectTypeOf<MailManager['mailer']>().returns.toHaveProperty('transportName')
  })
})
