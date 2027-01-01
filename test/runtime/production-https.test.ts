/**
 * A production app whose APP_URL is not https (acceptance B-11 in 0.5.7, framework#61 in 0.6).
 *
 * The session, CSRF and maintenance-bypass cookies are `Secure` (and `__Host-`) only when
 * `APP_URL` is https. 0.5.7 logged an error line at start; since 0.6:
 * - `start`/`dev` refuse before the port opens (`app_url_not_https`), with a message and hint from
 *   the CLI catalog that name the fix, the proxy case and the explicit opt-out;
 * - `APP_REQUIRE_HTTPS=false` is the only way to start anyway: one warning line on every start;
 * - `security:check` and `doctor` FAIL with the same text, also with the opt-out (the cookies are
 *   still not Secure).
 * The whole class is covered: every APP_URL that is not an https URL (http in any case, other
 * schemes, loopback and IPv6 hosts, no scheme, empty, not set, garbage), and no credential or path
 * from APP_URL is ever printed.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { appDoctorChecks } from '../../src/console/commands/app/inspect.ts'
import { securityFindings } from '../../src/console/commands/app/security-check.ts'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { BootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { APP_ENVIRONMENTS } from '../../src/foundation/env.ts'
import { SessionCookieToken } from '../../src/http/session-cookie.ts'
import { type StartedApplication, startApplication } from '../../src/runtime/server.ts'
import { isHttpsAppUrl } from '../../src/security/app-url.ts'
import {
  checkServeGuards,
  configuredAppUrl,
  insecureAppUrl,
  requiresHttps,
} from '../../src/security/boot-guards.ts'
import { appFolder, buildApp, cleanupFolders, testConfig } from '../commands/helpers.ts'

let started: StartedApplication | undefined
afterEach(async () => {
  await started?.stop()
  started = undefined
  cleanupFolders()
})

/** Every APP_URL here is refused in production, with the origin shown as the second value. */
const NOT_HTTPS = [
  ['http://localhost:3411', 'http://localhost:3411'],
  ['http://app.example.com', 'http://app.example.com'],
  ['HTTP://APP.EXAMPLE.COM', 'http://app.example.com'],
  ['  http://app.example.com  ', 'http://app.example.com'],
  ['ws://app.example.com', 'ws://app.example.com'],
  ['wss://app.example.com', 'wss://app.example.com'],
  ['ftp://app.example.com', 'ftp://app.example.com'],
  // Loopback and *.localhost get no exception (see insecureAppUrl).
  ['http://127.0.0.1:8000', 'http://127.0.0.1:8000'],
  ['http://[::1]:3000', 'http://[::1]:3000'],
  ['http://[2001:db8::1]/', 'http://[2001:db8::1]'],
  ['http://app.localhost', 'http://app.localhost'],
  ['app.example.com', 'not a URL'],
  ['//app.example.com', 'not a URL'],
  ['not a url', 'not a URL'],
  ['', 'empty'],
  ['   ', 'empty'],
  ['javascript:alert(1)', 'a javascript: URL'],
  ['data:text/html,hi', 'a data: URL'],
] as const

/** Every APP_URL here is https: accepted in production. */
const HTTPS = [
  'https://app.example.com',
  'HTTPS://app.example.com/',
  'HtTpS://app.example.com',
  '  https://app.example.com  ',
  '\thttps://app.example.com\n',
  'https://localhost:8443',
  'https://app.localhost',
  'https://[::1]:8443',
  'https://[2001:db8::1]/',
] as const

const SECRET = 'hunter2-not-a-real-password' // trufflehog:ignore
const WITH_SECRET = `http://admin:${SECRET}@app.example.com/private?token=${SECRET}`

/** The refusal `checkServeGuards` throws for `appUrl` (fails the test when it does not throw). */
function refusal(appUrl: string | undefined, requireHttps?: boolean): BootError {
  try {
    checkServeGuards({
      environment: 'production',
      appUrl,
      ...(requireHttps === undefined ? {} : { requireHttps }),
    })
  } catch (error) {
    if (error instanceof BootError) return error
    throw error
  }
  throw new Error(`expected ${JSON.stringify(appUrl)} to be refused`)
}

describe('checkServeGuards: refuses by default in production (0.6)', () => {
  it.each(NOT_HTTPS)('APP_URL %j is refused, showing %j', (appUrl, origin) => {
    for (const requireHttps of [undefined, true]) {
      const error = refusal(appUrl, requireHttps)
      expect(error.code).toBe('app_url_not_https')
      expect(error.params).toEqual({ origin })
      expect(error.message).toBe(
        `The app refuses to start: APP_ENV=production with an APP_URL that is not https (${origin}): session and CSRF cookies can't be Secure.`,
      )
    }
    expect(insecureAppUrl('production', appUrl)?.origin).toBe(origin)
  })

  it('a missing APP_URL is refused and named "not set"', () => {
    const error = refusal(undefined)
    expect(error.params).toEqual({ origin: 'not set' })
    expect(error.message).toContain('(not set)')
  })

  it.each(HTTPS)('APP_URL %j is accepted', (appUrl) => {
    expect(insecureAppUrl('production', appUrl)).toBeUndefined()
    expect(checkServeGuards({ environment: 'production', appUrl })).toEqual([])
    expect(checkServeGuards({ environment: 'production', appUrl, requireHttps: false })).toEqual([])
  })

  it.each(['local', 'testing', 'development', 'staging'])('does not check APP_ENV=%s', (env) => {
    for (const appUrl of ['http://localhost', undefined, 'not a url'])
      expect(checkServeGuards({ environment: env, appUrl })).toEqual([])
    expect(insecureAppUrl(env, 'http://localhost')).toBeUndefined()
  })

  it('the hint names the fix, the proxy case and the explicit opt-out', () => {
    const { hint } = refusal('http://localhost:3411')
    expect(hint).toContain('Set APP_URL to the public https URL')
    expect(hint).toContain('TLS-terminating proxy')
    expect(hint).toContain('TRUST_PROXY')
    expect(hint).toContain('rewrites the scheme')
    expect(hint).toContain('APP_REQUIRE_HTTPS=false')
  })

  it('APP_REQUIRE_HTTPS=false starts with one warning line naming the opt-out', () => {
    const lines = checkServeGuards({
      environment: 'production',
      appUrl: 'http://app.example.com',
      requireHttps: false,
    })
    expect(lines).toEqual([
      "Started with APP_REQUIRE_HTTPS=false: APP_ENV=production with an APP_URL that is not https (http://app.example.com): session and CSRF cookies can't be Secure. Remove APP_REQUIRE_HTTPS=false once APP_URL is the https address.",
    ])
    expect(Object.isFrozen(lines)).toBe(true)
  })

  it('never prints credentials, a path or a query from APP_URL', () => {
    const error = refusal(WITH_SECRET)
    const printed = JSON.stringify([error.message, error.hint, error.params])
    expect(printed).not.toContain(SECRET)
    expect(printed).not.toContain('admin')
    expect(printed).not.toContain('/private')
    const warning = checkServeGuards({
      environment: 'production',
      appUrl: WITH_SECRET,
      requireHttps: false,
    }).join('\n')
    expect(warning).not.toContain(SECRET)
    expect(warning).not.toContain('/private')
  })
})

describe('requiresHttps (APP_REQUIRE_HTTPS)', () => {
  it('is on when unset or empty: the refusal is the default', () => {
    for (const unset of [undefined, '', ' ']) expect(requiresHttps(unset), String(unset)).toBe(true)
  })

  it('only an explicit false-like value turns it off', () => {
    for (const off of ['false', 'FALSE', ' False ', '0', 'no', 'NO', 'off', 'Off'])
      expect(requiresHttps(off), off).toBe(false)
  })

  it('anything else is on, so a typo fails closed', () => {
    for (const on of ['true', 'TRUE', '1', 'yes', 'on', 'flase', 'nope', 'fasle', '00'])
      expect(requiresHttps(on), on).toBe(true)
  })
})

describe('configuredAppUrl', () => {
  const config = (values: Record<string, unknown>) => ({
    has: (path: string) => path in values,
    get: (path: string) => values[path],
  })

  it('is the configured string, or undefined when none is configured', () => {
    expect(configuredAppUrl(config({ 'app.url': 'https://a.example' }))).toBe('https://a.example')
    expect(configuredAppUrl(config({ 'app.url': '' }))).toBe('')
    expect(configuredAppUrl(config({}))).toBeUndefined()
    expect(configuredAppUrl(config({ 'app.url': undefined }))).toBeUndefined()
    expect(configuredAppUrl(config({ 'app.url': 42 }))).toBeUndefined()
  })
})

describe('the CLI renders the refusal from its catalog (RFC-0003)', () => {
  it.each([
    'http://app.example.com',
    'http://[::1]:3000',
    undefined,
    '',
    'javascript:alert(1)',
    WITH_SECRET,
  ])('APP_URL %j: catalog message and hint = the BootError text', (appUrl) => {
    const error = refusal(appUrl)
    const failure = toFailure(error)
    expect(failure.code).toBe('app_url_not_https')
    expect(failure.exitCode).toBe(EXIT.VALIDATION)
    expect(failure.unexpected).toBe(false)
    // One wording: the catalog entry rendered with params.origin is exactly the thrown text.
    expect(renderMessages(failure)).toEqual({ message: error.message, hint: error.hint })
    expect(JSON.stringify(renderMessages(failure))).not.toContain(SECRET)
  })

  it('only string params reach the catalog, and detail stays the fallback text', () => {
    const error = new BootError('some_boot_code', 'Message.', 'Hint.')
    Object.defineProperty(error, 'params', {
      value: { origin: 'http://a.example', count: 3, detail: 'forged', nested: { x: 1 } },
    })
    const failure = toFailure(error)
    expect(failure.params).toEqual({ origin: 'http://a.example', detail: 'Message.\n  → Hint.' })
    // A code with no catalog entry prints its own message, as before.
    expect(renderMessages(failure).message).toBe('Message.\n  → Hint.')
  })
})

describe('BootError params', () => {
  it('default to an empty frozen record; given params are copied and frozen', () => {
    const plain = new BootError('a_code', 'Message.', 'Hint.')
    expect(plain.params).toEqual({})
    expect(Object.isFrozen(plain.params)).toBe(true)
    const source = { origin: 'http://a.example' }
    const cause = new Error('inner')
    const withParams = new BootError('a_code', 'Message.', 'Hint.', { params: source, cause })
    source.origin = 'changed'
    expect(withParams.params).toEqual({ origin: 'http://a.example' })
    expect(Object.isFrozen(withParams.params)).toBe(true)
    expect(withParams.cause).toBe(cause)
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

  /** Count the app's shutdowns, to prove a refused start closes what boot opened. */
  const countShutdowns = (app: ReturnType<typeof buildApp>['app']) => {
    const counter = { shutdowns: 0 }
    const shutdown = app.shutdown.bind(app)
    app.shutdown = (options) => {
      counter.shutdowns += 1
      return shutdown(options)
    }
    return counter
  }

  it('an http APP_URL is refused before the port opens, and the app is shut down', async () => {
    const { base, app, logger } = production(WITH_SECRET)
    const counter = countShutdowns(app)
    const failure = await startApplication({ root: base, port: 0, load: async () => app }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(BootError)
    expect(failure).toMatchObject({
      code: 'app_url_not_https',
      params: { origin: 'http://app.example.com' },
    })
    expect(counter.shutdowns).toBe(1)
    expect(logger.entries.some((entry) => entry.message === 'Server started')).toBe(false)
    expect(JSON.stringify(logger.entries)).not.toContain(SECRET)
  })

  it('a typo in APP_REQUIRE_HTTPS still refuses (fails closed)', async () => {
    const { base, app } = production('http://localhost:3411', { APP_REQUIRE_HTTPS: 'flase' })
    await expect(
      startApplication({ root: base, port: 0, load: async () => app }),
    ).rejects.toMatchObject({ code: 'app_url_not_https' })
  })

  it('no APP_URL configured at all is refused as "not set"', async () => {
    const base = appFolder()
    const { app } = buildApp(base, {
      env: { APP_ENV: 'production', APP_DEBUG: 'false' },
      config: {
        ...testConfig,
        app: defineConfig((env) => ({
          name: 'No URL',
          env: env.oneOf('APP_ENV', APP_ENVIRONMENTS, 'production'),
          debug: env.boolean('APP_DEBUG', false),
          key: env.string('APP_KEY'),
        })),
      },
    })
    await expect(
      startApplication({ root: base, port: 0, load: async () => app }),
    ).rejects.toMatchObject({ code: 'app_url_not_https', params: { origin: 'not set' } })
  })

  it('APP_REQUIRE_HTTPS=false starts and logs one warning (no error), with no secret', async () => {
    const { base, app, logger } = production(WITH_SECRET, { APP_REQUIRE_HTTPS: 'false' })
    started = await startApplication({ root: base, port: 0, load: async () => app })
    const warnings = logger.entries.filter(
      (entry) => entry.level === 'warn' && entry.message.includes('APP_URL'),
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain('Started with APP_REQUIRE_HTTPS=false')
    expect(logger.entries.some((entry) => entry.level === 'error')).toBe(false)
    expect(JSON.stringify(logger.entries)).not.toContain(SECRET)
    // The opt-out lets it start; it does not make the cookies Secure.
    expect(started.app.make(SessionCookieToken).secure).toBe(false)
  })

  it('an https APP_URL serves Secure __Host- cookies and logs nothing about it', async () => {
    const { base, app, logger } = production('https://app.example.com')
    started = await startApplication({ root: base, port: 0, load: async () => app })
    const cookie = started.app.make(SessionCookieToken)
    expect(cookie.secure).toBe(true)
    expect(cookie.name.startsWith('__Host-')).toBe(true)
    expect(logger.entries.some((entry) => /APP_URL/.test(entry.message))).toBe(false)
  })

  it('only start refuses: the app still boots for commands such as migrate', async () => {
    const { app } = production('http://app.example.com')
    try {
      await app.boot()
      expect(app.environment).toBe('production')
    } finally {
      await app.shutdown()
    }
  })
})

describe('security:check and doctor fail with the same text', () => {
  const productionEnv = (extra: Record<string, string> = {}) => ({
    APP_ENV: 'production',
    APP_DEBUG: 'false',
    APP_URL: 'http://app.example.com',
    ...extra,
  })

  it.each([{}, { APP_REQUIRE_HTTPS: 'false' }])(
    'security:check: the https finding is the refusal text (%j)',
    async (extra) => {
      const { app } = buildApp(appFolder(), { env: productionEnv(extra) })
      try {
        const findings = await securityFindings(app, { connect: false })
        const https = findings.find((finding) => finding.check === 'https')
        expect(https?.status).toBe('fail')
        const finding = insecureAppUrl('production', 'http://app.example.com')
        expect(https?.detail).toBe(`${finding?.message} ${finding?.hint}`)
      } finally {
        await app.shutdown()
      }
    },
  )

  it.each([{}, { APP_REQUIRE_HTTPS: 'false' }])(
    'doctor: app-url-https fails with the same message and hint (%j)',
    async (extra) => {
      const base = appFolder()
      const checks = await appDoctorChecks(base, [], {
        load: async () => buildApp(base, { env: productionEnv(extra) }).app,
      })
      const check = checks.find((candidate) => candidate.id === 'app-url-https')
      const finding = insecureAppUrl('production', 'http://app.example.com')
      expect(check).toEqual({
        id: 'app-url-https',
        status: 'fail',
        message: finding?.message,
        hint: finding?.hint,
      })
    },
  )

  it('doctor: nothing to report for an https production APP_URL', async () => {
    const base = appFolder()
    const checks = await appDoctorChecks(base, [], {
      load: async () =>
        buildApp(base, {
          env: productionEnv({ APP_URL: 'https://app.example.com' }),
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
    ['  https://app.example.com  ', true],
    ['https:garbage', true], // parses: scheme https, host "garbage"
    ['http://app.example.com', false],
    ['wss://app.example.com', false],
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
