/**
 * The mail channel against a real SMTP server (Mailpit, `test/helpers/mail-server.ts`): a
 * `MailNotification` arrives with its subject, greeting, lines, button and signature in both
 * bodies, translated into the notifiable's locale, with data escaped in the HTML; an on-demand
 * route with a display name; and a header-injection attempt in a route sends nothing at all.
 */
import { describe, expect, inject, it } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { resolveMailConfig } from '../../src/mail/config.ts'
import { MailManagerImpl } from '../../src/mail/manager.ts'
import type { NotificationError } from '../../src/notifications/errors.ts'
import { MailNotification } from '../../src/notifications/mail-message.ts'
import { notifiable } from '../../src/notifications/notifiable.ts'
import { defineNotification } from '../../src/notifications/notification.ts'
import { type MailpitMessage, mailpitFor, uniqueAddress } from '../mail/helpers.ts'
import { MemoryLogger, NOW, rejection, TestUser, testManager } from './helpers.ts'

const info = inject('mailpit')
const skipped = 'skipped' in info ? info.skipped : undefined
const servers = 'skipped' in info ? undefined : info

/** Wait until Mailpit has stored the mail. */
async function delivered(api: string, address: string): Promise<MailpitMessage[]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const messages = await mailpitFor(api, address)
    if (messages.length > 0) return messages
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return mailpitFor(api, address)
}

const Welcome = defineNotification<{ name: string }>({
  type: 'welcome',
  via: () => ['mail'],
  toMail: (_notifiable, data, ctx) =>
    new MailNotification()
      .subject(`Welcome, ${data.name}`)
      .line(`Your account <b>${data.name}</b> is ready.`)
      .action('Open the app', 'https://app.example.com/start?ref=mail&x=1')
      .line(ctx.t('notifications.mail.salutation')),
})

describe.skipIf(skipped !== undefined)(
  `the mail channel against Mailpit${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
  () => {
    function smtpManager() {
      if (servers === undefined) throw new Error('no Mailpit')
      const environment = 'testing'
      const logger = new MemoryLogger()
      const mail = new MailManagerImpl({
        config: resolveMailConfig(
          {
            default: 'smtp',
            mailers: {
              smtp: {
                transport: 'smtp',
                host: '127.0.0.1',
                port: servers.plain.smtpPort,
                timeout: 10,
              },
            },
            from: { address: 'app@example.com', name: 'Acme' },
          },
          { environment, basePath: process.cwd(), appUrl: 'http://localhost', drivers: new Map() },
        ),
        drivers: new Map(),
        basePath: process.cwd(),
        environment,
        logger,
        clock: createTestClock(NOW),
        queue: () => undefined,
      })
      return { ...testManager({ mail }), mail, api: servers.plain.api }
    }

    it('delivers the rendered notification, escaped and in the notifiable locale', async () => {
      const { manager, api, mail } = smtpManager()
      try {
        const to = uniqueAddress()
        const user = new TestUser('1', to, 'Ada <script>', 'hi')
        await manager.send(user, Welcome.with({ name: '<Ada & co>' }))
        const [message] = await delivered(api, to)
        expect(message?.Subject).toBe('Welcome, <Ada & co>')
        expect(message?.From).toEqual({ Name: 'Acme', Address: 'app@example.com' })
        expect(message?.To).toEqual([{ Name: 'Ada <script>', Address: to }])
        expect(message?.Text).toContain('नमस्ते!')
        expect(message?.Text).toContain('Your account <b><Ada & co></b> is ready.')
        expect(message?.Text).toContain('Open the app: https://app.example.com/start?ref=mail&x=1')
        expect(message?.Text).toContain('सादर,')
        expect(message?.Text).toContain('Acme')
        const html = message?.HTML ?? ''
        expect(html).toContain('&lt;b&gt;&lt;Ada &amp; co&gt;&lt;/b&gt;')
        expect(html).not.toContain('<b><Ada')
        expect(html).toContain('href="https://app.example.com/start?ref=mail&amp;x=1"')
      } finally {
        await mail.close()
      }
    })

    it('sends to an on-demand route with a display name', async () => {
      const { manager, api, mail } = smtpManager()
      try {
        const to = uniqueAddress('ops')
        await manager
          .route('mail', { address: to, name: 'Ops Team' })
          .notify(Welcome.with({ name: 'Ops' }))
        const [message] = await delivered(api, to)
        expect(message?.To).toEqual([{ Name: 'Ops Team', Address: to }])
        expect(message?.Text).toContain('Hello!')
      } finally {
        await mail.close()
      }
    })

    it('a header injection in a route is refused and nothing reaches the server', async () => {
      const { manager, api, mail } = smtpManager()
      try {
        const victim = uniqueAddress('victim')
        const error = await rejection<NotificationError>(
          manager.send(
            notifiable({
              type: 'users',
              id: '9',
              routes: { mail: `${uniqueAddress()}\r\nBcc: ${victim}` },
            }),
            Welcome.with({ name: 'x' }),
          ),
        )
        expect(error.code).toBe('notification_delivery_failed')
        expect((error.cause as { code: string }).code).toBe('mail_invalid_message')
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(await mailpitFor(api, victim, 'bcc')).toEqual([])
        expect(await mailpitFor(api, victim)).toEqual([])
      } finally {
        await mail.close()
      }
    })
  },
)
