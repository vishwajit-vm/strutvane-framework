/**
 * Mail config: the MAIL_* fallback, boot-time checks with friendly errors (never echoing secrets),
 * and the SMTP TLS decision table.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BootError } from '../../src/foundation/boot-error.ts'
import {
  type MailConfigContext,
  mailConfigFromEnv,
  resolveMailConfig,
  unknownMailer,
} from '../../src/mail/config.ts'
import type { MailTransportFactory } from '../../src/mail/drivers.ts'
import { DEFAULT_MAIL_LIMITS } from '../../src/mail/message.ts'
import {
  describeSmtp,
  isLoopback,
  type SmtpContext,
  smtpSettings,
} from '../../src/mail/smtp/settings.ts'

const context: MailConfigContext = {
  environment: 'local',
  basePath: tmpdir(),
  appUrl: 'https://app.example.com',
  drivers: new Map(),
}
const smtpContext = (environment = 'local'): SmtpContext => ({
  mailer: 'smtp',
  environment,
  basePath: tmpdir(),
  appUrl: 'https://app.example.com',
})
const folders: string[] = []
afterEach(() => {
  for (const path of folders.splice(0))
    rmSync(path, { recursive: true, force: true, maxRetries: 5 })
})

function bootError(run: () => unknown): BootError {
  try {
    run()
  } catch (error) {
    if (error instanceof BootError) return error
    throw error
  }
  throw new Error('expected a BootError')
}

describe('mail config', () => {
  it('builds the installer keys into a config (no config/mail.ts needed)', () => {
    const resolved = resolveMailConfig(
      mailConfigFromEnv({
        MAIL_MAILER: 'smtp',
        MAIL_HOST: 'mailpit',
        MAIL_PORT: '1025',
        MAIL_FROM_ADDRESS: 'app@example.com',
        APP_NAME: 'Blog',
      }),
      context,
    )
    expect(resolved.default).toBe('smtp')
    expect(resolved.from).toEqual({ address: 'app@example.com', name: 'Blog' })
    expect(resolved.limits).toEqual(DEFAULT_MAIL_LIMITS)
    const smtp = resolved.mailers.get('smtp')?.smtp
    expect(smtp).toMatchObject({
      host: 'mailpit',
      port: 1025,
      implicitTls: false,
      startTls: 'opportunistic',
      requireTls: false,
      localDomain: 'app.example.com',
      commandTimeoutMs: 30_000,
      connectTimeoutMs: 10_000,
    })
    expect([...resolved.mailers.keys()].sort()).toEqual(['array', 'log', 'smtp'])
  })

  it('defaults to the log mailer, Laravel-style, with bodies only in development', () => {
    const local = resolveMailConfig(mailConfigFromEnv({}), context)
    expect(local.default).toBe('log')
    expect(local.from).toEqual({ address: 'hello@example.com', name: 'Example' })
    expect(local.mailers.get('log')?.bodies).toBe(true)
    const production = resolveMailConfig(mailConfigFromEnv({}), {
      ...context,
      environment: 'production',
    })
    expect(production.mailers.get('log')?.bodies).toBe(false)
    const forced = resolveMailConfig(mailConfigFromEnv({ MAIL_LOG_BODIES: 'true' }), {
      ...context,
      environment: 'production',
    })
    expect(forced.mailers.get('log')?.bodies).toBe(true)
  })

  it('MAIL_LOG_BODIES: unset or empty follows the environment, true/false (or 1/0) always win', () => {
    // What README and the TSDoc say: on by default in the development environments (local,
    // development, testing, test), off in every other one; the key overrides that both ways.
    const bodies = (env: Record<string, string>, environment: string): boolean | undefined =>
      resolveMailConfig(mailConfigFromEnv(env), { ...context, environment }).mailers.get('log')
        ?.bodies
    for (const environment of ['local', 'development', 'testing', 'test'])
      expect(bodies({}, environment), environment).toBe(true)
    for (const environment of ['production', 'staging', 'preview'])
      expect(bodies({}, environment), environment).toBe(false)
    expect(bodies({ MAIL_LOG_BODIES: '' }, 'production')).toBe(false)
    expect(bodies({ MAIL_LOG_BODIES: '' }, 'local')).toBe(true)
    expect(bodies({ MAIL_LOG_BODIES: 'false' }, 'local')).toBe(false)
    expect(bodies({ MAIL_LOG_BODIES: '0' }, 'local')).toBe(false)
    expect(bodies({ MAIL_LOG_BODIES: '1' }, 'staging')).toBe(true)
    expect(() => bodies({ MAIL_LOG_BODIES: 'yes' }, 'local')).toThrow(/must be true or false/)
  })

  it('accepts a config file shape with limits, array max and no From', () => {
    const resolved = resolveMailConfig(
      { mailers: { tests: { transport: 'array', max: 5 } }, limits: { attachments: 3 } },
      context,
    )
    expect(resolved.from).toBeUndefined()
    expect(resolved.mailers.get('tests')?.max).toBe(5)
    expect(resolved.limits).toEqual({ ...DEFAULT_MAIL_LIMITS, attachments: 3 })
    expect(resolveMailConfig({ from: { address: '' } }, context).from).toBeUndefined()
  })

  it.each([
    [null, 'invalid_mail_config'],
    [[], 'invalid_mail_config'],
    [{ mailers: [] }, 'invalid_mail_config'],
    [{ mailers: { a: 'smtp' } }, 'invalid_mail_config'],
    [{ default: 'smpt', mailers: { smtp: { transport: 'smtp' } } }, 'unknown_mailer'],
    [{ default: 3 }, 'invalid_mail_config'],
    [{ mailers: { x: { transport: 'sendmail' } } }, 'unknown_mail_transport'],
    [{ mailers: { x: { transport: 'smpt' } } }, 'unknown_mail_transport'],
    [{ mailers: { x: { transport: 'array', max: 0 } } }, 'invalid_mail_config'],
    [{ mailers: { x: { transport: 'log', bodies: 'maybe' } } }, 'invalid_mail_config'],
    [{ from: 'hello@example.com' }, 'invalid_mail_config'],
    [{ from: { address: 3 } }, 'invalid_mail_config'],
    [{ from: { address: 'Ada <a@example.com>' } }, 'invalid_mail_config'],
    [{ limits: [] }, 'invalid_mail_config'],
    [{ limits: { messageBytes: -1 } }, 'invalid_mail_config'],
    [{ limits: { attachmentsBytes: 5 } }, 'invalid_mail_config'],
  ])('refuses %j with %s', (config, code) => {
    expect(bootError(() => resolveMailConfig(config, context)).code).toBe(code)
  })

  it('suggests the closest mailer and transport names', () => {
    expect(unknownMailer('smpt', ['smtp', 'log']).hint).toBe('Did you mean "smtp"?')
    expect(unknownMailer('zzzzzz', ['smtp', 'log']).hint).toContain('log, smtp')
    expect(
      bootError(() => resolveMailConfig({ mailers: { x: { transport: 'smpt' } } }, context)).hint,
    ).toBe('Did you mean "smtp"?')
  })

  it('accepts a package transport by name', () => {
    const drivers = new Map<string, MailTransportFactory>([
      ['ses', () => ({ name: 'ses', send: async () => ({}) })],
    ])
    const resolved = resolveMailConfig(
      { default: 'ses', mailers: { ses: { transport: 'ses', region: 'eu-west-1' } } },
      { ...context, drivers },
    )
    expect(resolved.mailers.get('ses')?.options).toEqual({ transport: 'ses', region: 'eu-west-1' })
  })
})

describe('SMTP settings and the TLS decision', () => {
  it.each([
    // [environment, host, extra settings, expected { implicitTls, startTls, requireTls }]
    ['local', 'mailpit', {}, [false, 'opportunistic', false]],
    ['testing', '127.0.0.1', {}, [false, 'opportunistic', false]],
    ['production', '127.0.0.1', {}, [false, 'opportunistic', false]],
    ['production', 'localhost', {}, [false, 'opportunistic', false]],
    ['production', 'smtp.example.com', {}, [false, 'opportunistic', true]],
    ['staging', 'smtp.example.com', {}, [false, 'opportunistic', true]],
    ['local', 'smtp.example.com', { username: 'u', password: 'p' }, [false, 'opportunistic', true]],
    ['local', '127.0.0.1', { username: 'u', password: 'p' }, [false, 'opportunistic', false]],
    ['production', 'smtp.example.com', { allowPlaintext: true }, [false, 'opportunistic', false]],
    ['production', 'smtp.example.com', { allowPlaintext: 'true' }, [false, 'opportunistic', false]],
    ['local', 'mailpit', { encryption: 'tls' }, [false, 'required', true]],
    [
      'local',
      'mailpit',
      { encryption: 'STARTTLS', allowPlaintext: true },
      [false, 'required', true],
    ],
    ['local', 'mailpit', { encryption: 'none' }, [false, 'never', false]],
    ['local', 'mailpit', { encryption: null }, [false, 'opportunistic', false]],
    ['production', 'smtp.example.com', { encryption: 'ssl' }, [true, 'never', false]],
    ['production', 'smtp.example.com', { scheme: 'smtps' }, [true, 'never', false]],
    ['production', 'smtp.example.com', { port: 465 }, [true, 'never', false]],
    [
      'production',
      'smtp.example.com',
      { port: 465, scheme: 'smtp' },
      [false, 'opportunistic', true],
    ],
  ] as const)('%s, %s, %j', (environment, host, extra, [implicitTls, startTls, requireTls]) => {
    const settings = smtpSettings({ transport: 'smtp', host, ...extra }, smtpContext(environment))
    expect({
      implicitTls: settings.implicitTls,
      startTls: settings.startTls,
      requireTls: settings.requireTls,
    }).toEqual({ implicitTls, startTls, requireTls })
  })

  it('refuses TLS turned off where TLS is required, at boot', () => {
    const error = bootError(() =>
      smtpSettings({ host: 'smtp.example.com', encryption: 'none' }, smtpContext('production')),
    )
    expect(error.code).toBe('mail_tls_required')
    expect(error.hint).toContain('MAIL_ALLOW_PLAINTEXT')
    expect(() =>
      smtpSettings(
        { host: 'smtp.example.com', encryption: 'none', allowPlaintext: true },
        smtpContext('production'),
      ),
    ).not.toThrow()
  })

  it('reads MAIL_URL (it wins) without ever echoing it', () => {
    const settings = smtpSettings(
      { url: 'smtps://user%40x:p%40ss@smtp.example.com', host: 'ignored.example.com', port: 25 }, // trufflehog:ignore
      smtpContext('production'),
    )
    expect(settings).toMatchObject({
      host: 'smtp.example.com',
      port: 465,
      implicitTls: true,
      username: 'user@x',
      password: 'p@ss',
    })
    expect(smtpSettings({ url: 'smtp://[::1]:2525' }, smtpContext()).host).toBe('::1')
    expect(smtpSettings({ url: 'smtp://mx.example.com' }, smtpContext()).port).toBe(25)
    for (const url of [
      'http://x',
      'not a url with secret-pass',
      'smtp://u:%E0%A4%A@x.example.com', // trufflehog:ignore
    ]) {
      const error = bootError(() => smtpSettings({ url }, smtpContext()))
      expect(error.code).toBe('invalid_mail_config')
      expect(error.message).not.toContain('secret-pass')
      expect(error.message).not.toContain('%E0')
    }
  })

  it.each([
    [{ host: 'bad host' }],
    [{ host: 'a\r\nb' }],
    [{ port: 0 }],
    [{ port: 70_000 }],
    [{ port: 'abc' }],
    [{ scheme: 'http' }],
    [{ encryption: 'maybe' }],
    [{ encryption: 3 }],
    [{ scheme: 'smtps', encryption: 'tls' }],
    [{ password: 'p' }],
    [{ timeout: 0 }],
    [{ connectTimeout: 601 }],
    [{ localDomain: 'not a host' }],
    [{ allowPlaintext: 'yes' }],
    [{ username: 42 }],
    [{ tlsCa: 'missing-ca.pem' }],
  ])('refuses %j', (extra) => {
    expect(bootError(() => smtpSettings({ transport: 'smtp', ...extra }, smtpContext())).code).toBe(
      'invalid_mail_config',
    )
  })

  it('reads a PEM CA bundle relative to the app, and refuses a file without certificates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sv-ca-'))
    folders.push(dir)
    writeFileSync(
      join(dir, 'ca.pem'),
      '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    )
    writeFileSync(join(dir, 'empty.pem'), 'nothing here')
    const context = { ...smtpContext(), basePath: dir }
    expect(smtpSettings({ tlsCa: 'ca.pem' }, context).ca).toContain('BEGIN CERTIFICATE')
    expect(smtpSettings({ tlsCa: join(dir, 'ca.pem') }, context).ca).toContain('BEGIN')
    expect(bootError(() => smtpSettings({ tlsCa: 'empty.pem' }, context)).code).toBe(
      'invalid_mail_config',
    )
  })

  it('picks the EHLO name from MAIL_EHLO_DOMAIN or APP_URL', () => {
    const with_ = (appUrl: string, localDomain?: string): string =>
      smtpSettings(localDomain === undefined ? {} : { localDomain }, { ...smtpContext(), appUrl })
        .localDomain
    expect(with_('https://app.example.com:8443/x')).toBe('app.example.com')
    expect(with_('http://127.0.0.1:3000')).toBe('[127.0.0.1]')
    expect(with_('http://[::1]:3000')).toBe('[IPv6:::1]')
    expect(with_('not a url')).toBe('localhost')
    expect(with_('http://x', 'mx.example.com')).toBe('mx.example.com')
    expect(with_('http://x', '[10.0.0.1]')).toBe('[10.0.0.1]')
  })

  it('describes a mailer without the password, and knows loopback hosts', () => {
    const text = describeSmtp(
      smtpSettings(
        {
          host: 'smtp.example.com',
          port: 587,
          username: 'u',
          password: 'hunter2',
          encryption: 'tls',
        },
        smtpContext('production'),
      ),
    )
    expect(text).toBe('smtp.example.com:587 (STARTTLS required, with AUTH)')
    expect(describeSmtp(smtpSettings({ port: 465 }, smtpContext()))).toContain('implicit TLS')
    expect(describeSmtp(smtpSettings({ encryption: 'none' }, smtpContext()))).toContain('no TLS')
    expect(describeSmtp(smtpSettings({}, smtpContext()))).toContain('STARTTLS when offered')
    for (const host of ['localhost', 'a.localhost', '127.0.0.1', '127.9.9.9', '::1', '[::1]'])
      expect(isLoopback(host)).toBe(true)
    for (const host of ['mailpit', '10.0.0.1', 'localhost.example.com', '128.0.0.1'])
      expect(isLoopback(host)).toBe(false)
  })
})
