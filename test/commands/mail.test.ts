/**
 * Mail in a booted app: the config checked at boot (MAIL_* keys or config/mail.ts), the `Mail`
 * facade, package transports registered in `register()`, shutdown, and `node strut mail:test`
 * (against Mailpit when Docker is available).
 */
import { afterEach, describe, expect, inject, it } from 'vitest'
import { Mail } from '../../src/facades/index.ts'
import { Application } from '../../src/foundation/application.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { runInApplication } from '../../src/foundation/current.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { type MailManager, MailManagerToken, type MailTransport } from '../../src/mail/contract.ts'
import { MailDriverRegistryToken } from '../../src/mail/drivers.ts'
import { Mailable, type MailContent, type MailEnvelope } from '../../src/mail/mailable.ts'
import { ArrayTransport } from '../../src/mail/transports.ts'
import { mailpitFor, uniqueAddress } from '../mail/helpers.ts'
import { appFolder, buildApp, cleanupFolders, strut, testConfig } from './helpers.ts'

afterEach(cleanupFolders)

class Ping extends Mailable {
  override envelope(): MailEnvelope {
    return { subject: 'Ping' }
  }
  override content(): MailContent {
    return { text: 'pong' }
  }
}

async function booted(env: Readonly<Record<string, string>>, config = testConfig) {
  const built = buildApp(appFolder(), { env, config })
  await built.app.boot()
  return built
}

async function bootFailure(env: Readonly<Record<string, string>>, config = testConfig) {
  try {
    await booted(env, config)
  } catch (error) {
    if (isBootError(error)) return error
    throw error
  }
  throw new Error('expected the boot to fail')
}

describe('mail in an app', () => {
  it('binds the manager from the MAIL_* keys, and the facade sends through it', async () => {
    const { app } = await booted({ MAIL_MAILER: 'array', MAIL_FROM_ADDRESS: 'app@example.com' })
    const manager = app.make(MailManagerToken)
    expect(manager.defaultMailer).toBe('array')
    const sent = await runInApplication(app, () => Mail.to('ada@example.com').send(new Ping()))
    expect(sent.envelope.from).toBe('app@example.com')
    const fake = await runInApplication(app, async () => {
      const recorder = Mail.fake()
      await Mail.raw('x', { to: 'b@example.com', subject: 'Raw' })
      await Mail.mailer('array').cc('c@example.com').send(new Ping())
      await Mail.bcc('d@example.com').send(new Ping())
      await Mail.cc('e@example.com').send(new Ping())
      await Mail.send(new Ping()).catch(() => undefined)
      await Mail.queue(new Ping()).catch(() => undefined)
      return recorder
    })
    fake.assertSentCount(4)
    fake.assertSent(Ping, (mail) => mail.hasCc('c@example.com'))
    fake.assertQueued(Ping)
    await app.shutdown()
  })

  it('reads config/mail.ts when the app has one', async () => {
    const mail = defineConfig(() => ({
      default: 'tests',
      mailers: { tests: { transport: 'array', max: 3 } },
      from: { address: 'cfg@example.com' },
    }))
    const { app } = await booted({ MAIL_MAILER: 'smtp' }, { ...testConfig, mail })
    expect(app.make(MailManagerToken).defaultMailer).toBe('tests')
    await app.shutdown()
  })

  it('stops the boot on a bad mail config, naming the fix', async () => {
    expect((await bootFailure({ MAIL_MAILER: 'smpt' })).hint).toBe('Did you mean "smtp"?')
    const tls = await bootFailure({
      APP_ENV: 'production',
      MAIL_MAILER: 'smtp',
      MAIL_HOST: 'smtp.example.com',
      MAIL_ENCRYPTION: 'none',
    })
    expect(tls.code).toBe('mail_tls_required')
    expect((await bootFailure({ MAIL_PORT: 'abc' })).code).toBe('invalid_mail_config')
    const leaked = await bootFailure({ MAIL_URL: 'ftp://user:s3cret-pass@x' }) // trufflehog:ignore
    expect(`${leaked.message} ${leaked.hint}`).not.toContain('s3cret-pass')
  })

  it('a provider can add a transport in register(), or bind its own manager', async () => {
    const delivered = new ArrayTransport()
    class SesProvider extends ServiceProvider {
      override register(app: Application): void {
        app.make(MailDriverRegistryToken).extend('ses', (): MailTransport => delivered)
      }
    }
    const mail = defineConfig(() => ({
      default: 'ses',
      mailers: { ses: { transport: 'ses' } },
      from: { address: 'a@example.com' },
    }))
    const app = Application.configure({
      basePath: appFolder(),
      env: { APP_ENV: 'testing', APP_KEY: `base64:${Buffer.alloc(32, 1).toString('base64')}` },
    })
      .withConfig({ ...testConfig, mail })
      .withProviders([SesProvider])
      .create()
    await app.boot()
    await app.make(MailManagerToken).to('x@example.com').send(new Ping())
    expect(delivered.messages).toHaveLength(1)
    expect(() => app.make(MailDriverRegistryToken).extend('late', () => delivered)).toThrow(
      /after the mail manager was built/,
    )
    await app.shutdown()

    const own = { defaultMailer: 'mine' } as unknown as MailManager
    class OwnMail extends ServiceProvider {
      override register(app: Application): void {
        app.container.value(MailManagerToken, own)
      }
    }
    const other = Application.configure({
      basePath: appFolder(),
      env: {
        APP_ENV: 'testing',
        APP_KEY: `base64:${Buffer.alloc(32, 2).toString('base64')}`,
        MAIL_MAILER: 'nonsense',
      },
    })
      .withConfig(testConfig)
      .withProviders([OwnMail])
      .create()
    await other.boot()
    expect(other.make(MailManagerToken)).toBe(own)
    await other.shutdown()
  })
})

describe('node strut mail:test', () => {
  it('sends through the default mailer and says where it went', async () => {
    const base = appFolder()
    const make = () => buildApp(base, { env: { MAIL_MAILER: 'log' } }).app
    const result = await strut(['mail:test', 'ada@example.com', '--json'], { cwd: base, app: make })
    expect(result.code, result.stderr).toBe(0)
    expect(result.json().data).toMatchObject({
      mailer: 'log',
      transport: 'log',
      messageId: expect.stringMatching(/^<.+@example\.com>$/),
    })
    const text = await strut(['mail:test', 'ada@example.com', '--mailer=array'], {
      cwd: base,
      app: make,
    })
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout + text.stderr).toContain('The array mailer keeps mail in memory only.')
    const log = await strut(['mail:test', 'ada@example.com'], { cwd: base, app: make })
    expect(log.stdout + log.stderr).toContain('writes the mail to the app log')
  })

  it('reports an invalid recipient, an unknown mailer and a failed delivery with their hints', async () => {
    const base = appFolder()
    const invalid = await strut(['mail:test', 'Ada <ada@example.com>', '--json'], { cwd: base })
    expect(invalid.code).toBe(2)
    expect(invalid.json().error?.code).toBe('mail_invalid_message')
    const unknown = await strut(['mail:test', 'a@example.com', '--mailer=smpt', '--json'], {
      cwd: base,
    })
    expect(unknown.code).toBe(3)
    expect(unknown.json().error?.code).toBe('unknown_mailer')
    const make = () =>
      buildApp(base, {
        env: {
          MAIL_MAILER: 'smtp',
          MAIL_HOST: '127.0.0.1',
          MAIL_PORT: '1',
          MAIL_PASSWORD: 'hunter2',
          MAIL_USERNAME: 'u',
        },
      }).app
    const failed = await strut(['mail:test', 'a@example.com'], { cwd: base, app: make })
    expect(failed.code).toBe(1)
    expect(failed.stdout + failed.stderr).toContain('mail_transport_failed (connection)')
    expect(failed.stdout + failed.stderr).toContain(
      '127.0.0.1:1 (STARTTLS when offered, with AUTH)',
    )
    expect(failed.stdout + failed.stderr).not.toContain('hunter2')
  })

  const info = inject('mailpit')
  const skipped = 'skipped' in info ? info.skipped : undefined
  it.skipIf(skipped !== undefined)(
    `delivers to a real SMTP server (Mailpit)${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    async () => {
      if ('skipped' in info) return
      const base = appFolder()
      const to = uniqueAddress()
      const make = () =>
        buildApp(base, {
          env: {
            MAIL_MAILER: 'smtp',
            MAIL_HOST: '127.0.0.1',
            MAIL_PORT: String(info.plain.smtpPort),
          },
        }).app
      const result = await strut(['mail:test', to, '--json'], { cwd: base, app: make })
      expect(result.code, result.stderr).toBe(0)
      expect(result.json().data).toMatchObject({ mailer: 'smtp', transport: 'smtp', secure: false })
      let found: Awaited<ReturnType<typeof mailpitFor>> = []
      for (let attempt = 0; attempt < 50 && found.length === 0; attempt++) {
        found = await mailpitFor(info.plain.api, to)
        if (found.length === 0) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(found[0]?.Subject).toBe('Command Test: test mail')
    },
  )
})
