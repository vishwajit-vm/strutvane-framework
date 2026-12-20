/**
 * A production server must not start with an APP_URL that is not https (acceptance B-11, 0.5.7).
 *
 * The session, CSRF and maintenance-bypass cookies are `Secure` (and `__Host-`) only when
 * `APP_URL` is https. `security:check` flagged an http production APP_URL, but `start` served
 * anyway. The whole class is covered: every APP_URL that is not an https URL (http, other
 * schemes, no scheme, garbage) is refused in production before the port opens, and the opt-out
 * is explicit, per start, and logged.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { commands } from '../../src/commands.ts'
import { SessionCookieToken } from '../../src/http/session-cookie.ts'
import { type StartedApplication, startApplication } from '../../src/runtime/server.ts'
import { checkServeGuards } from '../../src/security/boot-guards.ts'
import { appFolder, buildApp, cleanupFolders } from '../commands/helpers.ts'

let started: StartedApplication | undefined
afterEach(async () => {
  await started?.stop()
  started = undefined
  cleanupFolders()
})

const NOT_HTTPS = [
  'http://localhost:3411',
  'http://app.example.com',
  'HTTP://APP.EXAMPLE.COM',
  'ws://app.example.com',
  'ftp://app.example.com',
  'app.example.com',
  '//app.example.com',
  '',
  'not a url',
  'javascript:alert(1)',
] as const

describe('checkServeGuards', () => {
  it.each(NOT_HTTPS)('refuses production with APP_URL %j', (appUrl) => {
    expect(() => checkServeGuards({ environment: 'production', appUrl })).toThrow(
      expect.objectContaining({ code: 'insecure_configuration' }),
    )
  })

  it.each(['https://app.example.com', 'HTTPS://app.example.com/', 'https://localhost:8443'])(
    'serves production with APP_URL %j',
    (appUrl) => {
      expect(checkServeGuards({ environment: 'production', appUrl })).toEqual([])
    },
  )

  it.each(['local', 'testing', 'development'])('does not check APP_ENV=%s', (environment) => {
    expect(checkServeGuards({ environment, appUrl: 'http://localhost' })).toEqual([])
  })

  it('the refusal says how to fix it and names the opt-out', () => {
    let message = ''
    let hint = ''
    try {
      checkServeGuards({ environment: 'production', appUrl: 'http://localhost:3411' })
    } catch (error) {
      message = String((error as Error).message)
      hint = String((error as { hint?: unknown }).hint)
    }
    expect(message).toContain('http://localhost:3411')
    expect(hint).toContain('https')
    expect(hint).toContain('TRUST_PROXY')
    expect(hint).toContain('--allow-http')
  })

  it('never prints credentials or a path from APP_URL', () => {
    const secret = 'hunter2-not-a-real-password' // trufflehog:ignore
    const appUrl = `http://admin:${secret}@app.example.com/private?token=${secret}`
    expect(() => checkServeGuards({ environment: 'production', appUrl })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(secret) }),
    )
    const warnings = checkServeGuards({ environment: 'production', appUrl, allowHttp: true })
    expect(warnings.join('\n')).not.toContain(secret)
  })

  it('--allow-http starts with a warning, and only for that call', () => {
    const warnings = checkServeGuards({
      environment: 'production',
      appUrl: 'http://localhost:3411',
      allowHttp: true,
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/--allow-http.*not Secure/)
    expect(() =>
      checkServeGuards({ environment: 'production', appUrl: 'http://localhost:3411' }),
    ).toThrow()
  })
})

describe('startApplication in production', () => {
  const production = (APP_URL: string) => {
    const base = appFolder()
    const built = buildApp(base, { env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL } })
    return { base, ...built }
  }

  it('refuses an http APP_URL before the port opens, and shuts the app down', async () => {
    const { base, app } = production('http://localhost:3411')
    let shutdowns = 0
    const shutdown = app.shutdown.bind(app)
    app.shutdown = (options) => {
      shutdowns += 1
      return shutdown(options)
    }
    await expect(
      startApplication({ root: base, port: 0, load: async () => app }),
    ).rejects.toMatchObject({ code: 'insecure_configuration' })
    expect(shutdowns).toBe(1)
  })

  it('serves an https APP_URL with Secure __Host- cookies', async () => {
    const { base, app } = production('https://app.example.com')
    started = await startApplication({ root: base, port: 0, load: async () => app })
    expect(started.app.environment).toBe('production')
    const cookie = started.app.make(SessionCookieToken)
    expect(cookie.secure).toBe(true)
    expect(cookie.name.startsWith('__Host-')).toBe(true)
  })

  it('--allow-http serves and logs why it is unsafe', async () => {
    const { base, app, logger } = production('http://localhost:3411')
    started = await startApplication({
      root: base,
      port: 0,
      load: async () => app,
      allowHttp: true,
    })
    expect(
      logger.entries.some((entry) => entry.level === 'warn' && /--allow-http/.test(entry.message)),
    ).toBe(true)
  })

  it('start and dev take --allow-http', () => {
    for (const name of ['start', 'dev']) {
      const command = commands.find((candidate) => candidate.name === name)
      expect(command?.flags, name).toHaveProperty('allow-http')
    }
  })
})
