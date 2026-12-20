/**
 * A production app whose APP_URL is not https (acceptance B-11, 0.5.7).
 *
 * The session, CSRF and maintenance-bypass cookies are `Secure` (and `__Host-`) only when
 * `APP_URL` is https. `security:check` flagged an http production APP_URL, but `start` served
 * without a word. In 0.5.x a patch must not stop a running deployment from starting, so:
 * - `start` logs one error line (what is wrong, how to fix it, that 0.6 refuses);
 * - `security:check` and `doctor` FAIL with the same text;
 * - `APP_REQUIRE_HTTPS=true` opts in to the 0.6 refusal now (`insecure_configuration`).
 * The whole class is covered: every APP_URL that is not an https URL (http, other schemes, no
 * scheme, garbage), and no credential or path from APP_URL is ever printed.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { appDoctorChecks } from '../../src/console/commands/app/inspect.ts'
import { securityFindings } from '../../src/console/commands/app/security-check.ts'
import { SessionCookieToken } from '../../src/http/session-cookie.ts'
import { type StartedApplication, startApplication } from '../../src/runtime/server.ts'
import { isHttpsAppUrl } from '../../src/security/app-url.ts'
import { checkServeGuards, insecureAppUrl, requiresHttps } from '../../src/security/boot-guards.ts'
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

const SECRET = 'hunter2-not-a-real-password' // trufflehog:ignore
const WITH_SECRET = `http://admin:${SECRET}@app.example.com/private?token=${SECRET}`

describe('insecureAppUrl / checkServeGuards', () => {
  it.each(NOT_HTTPS)('production with APP_URL %j is a finding', (appUrl) => {
    expect(insecureAppUrl('production', appUrl)).toBeDefined()
    const lines = checkServeGuards({ environment: 'production', appUrl })
    expect(lines).toHaveLength(1)
    expect(() =>
      checkServeGuards({ environment: 'production', appUrl, requireHttps: true }),
    ).toThrow(expect.objectContaining({ code: 'insecure_configuration' }))
  })

  it.each(['https://app.example.com', 'HTTPS://app.example.com/', 'https://localhost:8443'])(
    'production with APP_URL %j is fine',
    (appUrl) => {
      expect(insecureAppUrl('production', appUrl)).toBeUndefined()
      expect(checkServeGuards({ environment: 'production', appUrl, requireHttps: true })).toEqual(
        [],
      )
    },
  )

  it.each(['local', 'testing', 'development', 'staging'])('does not check APP_ENV=%s', (env) => {
    expect(insecureAppUrl(env, 'http://localhost')).toBeUndefined()
    expect(
      checkServeGuards({ environment: env, appUrl: 'http://localhost', requireHttps: true }),
    ).toEqual([])
  })

  it('the line names the fix, the proxy case, the 0.6 refusal and the opt-in', () => {
    const [line] = checkServeGuards({ environment: 'production', appUrl: 'http://localhost:3411' })
    expect(line).toContain('http://localhost:3411')
    expect(line).toContain('Set APP_URL to the public https URL')
    expect(line).toContain('TLS-terminating proxy')
    expect(line).toContain('From 0.6 the server refuses to start')
    expect(line).toContain('APP_REQUIRE_HTTPS=true')
  })

  it('never prints credentials or a path from APP_URL', () => {
    const line = checkServeGuards({ environment: 'production', appUrl: WITH_SECRET }).join('\n')
    expect(line).not.toContain(SECRET)
    expect(line).not.toContain('/private')
    expect(() =>
      checkServeGuards({ environment: 'production', appUrl: WITH_SECRET, requireHttps: true }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining(SECRET) }))
  })

  it('APP_REQUIRE_HTTPS: off when unset or false-like, on otherwise (a typo fails closed)', () => {
    for (const off of [undefined, '', ' ', 'false', 'FALSE', '0', 'no', 'off'])
      expect(requiresHttps(off), String(off)).toBe(false)
    for (const on of ['true', 'TRUE', '1', 'yes', 'on', 'ture'])
      expect(requiresHttps(on), on).toBe(true)
  })
})

describe('startApplication in production', () => {
  const production = (APP_URL: string, extra: Record<string, string> = {}) => {
    const base = appFolder()
    const built = buildApp(base, {
      env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL, ...extra },
    })
    return { base, ...built }
  }

  it('an http APP_URL starts (0.5.x) and logs one error line that names the fix', async () => {
    const { base, app, logger } = production(WITH_SECRET)
    started = await startApplication({ root: base, port: 0, load: async () => app })
    const errors = logger.entries.filter((entry) => entry.level === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('Set APP_URL to the public https URL')
    expect(JSON.stringify(logger.entries)).not.toContain(SECRET)
  })

  it('APP_REQUIRE_HTTPS=true refuses before the port opens, and shuts the app down', async () => {
    const { base, app } = production('http://localhost:3411', { APP_REQUIRE_HTTPS: 'true' })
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

  it('an https APP_URL serves Secure __Host- cookies and logs nothing about it', async () => {
    const { base, app, logger } = production('https://app.example.com', {
      APP_REQUIRE_HTTPS: 'true',
    })
    started = await startApplication({ root: base, port: 0, load: async () => app })
    const cookie = started.app.make(SessionCookieToken)
    expect(cookie.secure).toBe(true)
    expect(cookie.name.startsWith('__Host-')).toBe(true)
    expect(logger.entries.some((entry) => /APP_URL/.test(entry.message))).toBe(false)
  })
})

describe('security:check and doctor fail with the same text', () => {
  it('security:check: the https finding is the line start logs', async () => {
    const { app } = buildApp(appFolder(), {
      env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL: 'http://app.example.com' },
    })
    try {
      const findings = await securityFindings(app, { connect: false })
      const https = findings.find((finding) => finding.check === 'https')
      expect(https?.status).toBe('fail')
      const [line] = checkServeGuards({
        environment: 'production',
        appUrl: 'http://app.example.com',
      })
      expect(https?.detail).toBe(line)
    } finally {
      await app.shutdown()
    }
  })

  it('doctor: app-url-https fails with the same message and hint', async () => {
    const base = appFolder()
    const checks = await appDoctorChecks(base, [], {
      load: async () =>
        buildApp(base, {
          env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL: 'http://app.example.com' },
        }).app,
    })
    const check = checks.find((candidate) => candidate.id === 'app-url-https')
    const finding = insecureAppUrl('production', 'http://app.example.com')
    expect(check).toEqual({
      id: 'app-url-https',
      status: 'fail',
      message: finding?.message,
      hint: finding?.hint,
    })
  })

  it('doctor: nothing to report for an https production APP_URL', async () => {
    const base = appFolder()
    const checks = await appDoctorChecks(base, [], {
      load: async () =>
        buildApp(base, {
          env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL: 'https://app.example.com' },
        }).app,
    })
    expect(checks.some((candidate) => candidate.id === 'app-url-https')).toBe(false)
  })
})

describe('one https rule for APP_URL (isHttpsAppUrl)', () => {
  it.each([
    ['https://app.example.com', true],
    ['HTTPS://app.example.com', true],
    ['HtTpS://app.example.com/', true],
    ['https:garbage', true], // parses: scheme https, host "garbage"
    ['http://app.example.com', false],
    ['app.example.com', false],
    ['', false],
    ['not a url', false],
  ] as const)('%j → %s', (url, expected) => {
    expect(isHttpsAppUrl(url)).toBe(expected)
    // The start check, security:check and doctor ask the same helper.
    expect(insecureAppUrl('production', url) === undefined).toBe(expected)
  })

  it('APP_URL=HTTPS://… (upper case) gets a Secure __Host- session cookie and no warning', async () => {
    const base = appFolder()
    const { app, logger } = buildApp(base, {
      env: { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL: 'HTTPS://APP.EXAMPLE.COM' },
    })
    started = await startApplication({ root: base, port: 0, load: async () => app })
    const cookie = started.app.make(SessionCookieToken)
    expect(cookie.secure).toBe(true)
    expect(cookie.name.startsWith('__Host-')).toBe(true)
    expect(logger.entries.some((entry) => /APP_URL/.test(entry.message))).toBe(false)
  })

  it('security:check and doctor agree for an upper-case https APP_URL', async () => {
    const env = { APP_ENV: 'production', APP_DEBUG: 'false', APP_URL: 'HTTPS://APP.EXAMPLE.COM' }
    const { app } = buildApp(appFolder(), { env })
    try {
      const findings = await securityFindings(app, { connect: false })
      expect(findings.find((finding) => finding.check === 'https')?.status).toBe('pass')
      expect(findings.find((finding) => finding.check === 'cookies')?.status).toBe('pass')
    } finally {
      await app.shutdown()
    }
    const base = appFolder()
    const checks = await appDoctorChecks(base, [], {
      load: async () => buildApp(base, { env }).app,
    })
    expect(checks.some((check) => check.id === 'app-url-https')).toBe(false)
  })
})
