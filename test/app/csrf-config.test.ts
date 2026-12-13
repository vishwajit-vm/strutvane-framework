/**
 * `config/session.ts` `csrf` in the application (0.5.1 fix). The 0.5.0 changelog told apps to list
 * a cross-origin front end in `csrf.origins` there, but the application only read
 * `withMiddleware((m) => m.validateCsrfTokens({ origins }))`: a SPA listed in the config still got
 * 419. These tests drive the real pipeline (`app.handle`) with the setting in the config tree, as
 * the skeleton's `config/index.ts` hands it over, and pin down: a listed origin passes with a
 * token, an unlisted one doesn't, both places merge, and a bad value stops the boot.
 */
import { describe, expect, it } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { ClockToken, LoggerToken } from '../../src/core/tokens.ts'
import { Application } from '../../src/foundation/application.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import type { HttpContext } from '../../src/http/app/context.ts'
import type { MiddlewareConfig } from '../../src/http/app/middleware.ts'
import { csrfToken } from '../../src/http/csrf.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { csrfFromConfig } from '../../src/security/csrf-config.ts'
import { SecuritySettingError } from '../../src/security/setting-error.ts'
import { BlogDb, BlogDbToken } from './fixtures/blog/app/models/store.ts'
import { AppServiceProvider } from './fixtures/blog/app/providers/app.provider.ts'
import { blogConfig } from './fixtures/blog/bootstrap/app.ts'
import { BLOG_BASE, MemoryLogger, NOW, seed, testEnv } from './helpers.ts'

const SPA = 'https://spa.example.com'
const ADMIN = 'https://admin.example.com'
const SESSION = 'session-abc'
const ok = (ctx: HttpContext): Response => ctx.json({ ok: true })

/** Boot an app whose `config/session.ts` exports `session`, with an API POST route. */
async function boot(
  session: unknown,
  configure: (m: MiddlewareConfig) => void = () => {},
): Promise<{ app: Application; logger: MemoryLogger }> {
  const app = Application.configure({ basePath: BLOG_BASE, env: testEnv })
    .withConfig({ ...blogConfig, session: defineConfig(() => session) })
    .withProviders([AppServiceProvider])
    .withRouting({
      api: defineRoutes([Route.post('/thing', ok), Route.post('/webhooks/stripe', ok)]),
    })
    .withMiddleware(configure)
    .create()
  const logger = new MemoryLogger()
  const database = new BlogDb()
  seed(database)
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, createTestClock(NOW))
  app.container.value(BlogDbToken, database)
  await app.boot()
  return { app, logger }
}

/** A cookie-carrying POST from `origin`, with the session's token unless `token` is false. */
async function post(
  app: Application,
  origin: string,
  { token = true, path = '/api/thing' }: { token?: boolean; path?: string } = {},
): Promise<number> {
  const headers: Record<string, string> = {
    cookie: `strutvane_session=${SESSION}`,
    origin,
    'content-type': 'application/json',
  }
  if (token) headers['x-xsrf-token'] = csrfToken(app.security.csrf.key, SESSION)
  const response = await app.handle(
    new Request(`http://localhost${path}`, { method: 'POST', headers, body: '{}' }),
  )
  if (response.status === 419)
    expect(((await response.json()) as { code?: string }).code).toBe('csrf_token_mismatch')
  return response.status
}

async function bootMessage(session: unknown): Promise<string> {
  const error = await boot(session).then(
    () => undefined,
    (caught: unknown) => caught,
  )
  if (!isBootError(error)) throw new Error(`Expected a boot error, got ${String(error)}`)
  expect(error.code).toBe('insecure_configuration')
  expect(error.hint).toContain('config/session.ts')
  return error.message
}

describe("config('session.csrf') in the application", () => {
  it('trusts an origin listed in csrf.origins, with a valid token only', async () => {
    // Control: without the setting the same request is refused, so the setting is what opens it.
    const without = await boot({ cookie: 'strutvane_session' })
    expect(await post(without.app, SPA)).toBe(419)
    expect(without.app.security.csrf.origins).toEqual(['http://localhost'])
    const { app } = await boot({ cookie: 'strutvane_session', csrf: { origins: [SPA] } })
    expect(await post(app, SPA)).toBe(200)
    // Still needs the token: a trusted origin is a second check, never a replacement.
    expect(await post(app, SPA, { token: false })).toBe(419)
  })

  it('refuses an origin that is not listed, and lookalikes of a listed one, even with a token', async () => {
    const { app } = await boot({ csrf: { origins: [SPA] } })
    expect(await post(app, SPA)).toBe(200)
    expect(await post(app, 'https://evil.example')).toBe(419)
    expect(await post(app, `${SPA}.evil.net`)).toBe(419)
    expect(await post(app, 'http://spa.example.com')).toBe(419)
    expect(await post(app, 'https://spa.example.com:8443')).toBe(419)
    // The app's own origin is unaffected.
    expect(await post(app, 'http://localhost')).toBe(200)
  })

  it('normalises the configured origin like the browser sends it (case, default port, slash)', async () => {
    const { app } = await boot({ csrf: { origins: ['HTTPS://SPA.Example.com:443/'] } })
    expect(await post(app, SPA)).toBe(200)
  })

  it('merges with validateCsrfTokens(): both places are honoured, neither overrides the other', async () => {
    const { app } = await boot({ csrf: { origins: [SPA] } }, (m) =>
      m.validateCsrfTokens({ origins: [ADMIN] }),
    )
    expect(await post(app, SPA)).toBe(200)
    expect(await post(app, ADMIN)).toBe(200)
    expect(await post(app, 'https://evil.example')).toBe(419)
    expect(app.security.csrf.origins).toEqual(['http://localhost', ADMIN, SPA])
  })

  it('honours csrf.except for third-party callbacks, matched on the full path', async () => {
    const { app, logger } = await boot({ csrf: { except: ['api/webhooks/*', 'nothing/*'] } })
    expect(
      await post(app, 'https://payments.example', { token: false, path: '/api/webhooks/stripe' }),
    ).toBe(200)
    expect(await post(app, 'https://payments.example', { token: false })).toBe(419)
    expect(logger.messages('warn').join('\n')).toContain(
      'The CSRF exception "nothing/*" matches no route',
    )
  })

  it('stops the boot for "*", "null", paths and credentials, naming each one and the config key', async () => {
    const message = await bootMessage({
      csrf: {
        origins: [
          '*',
          'null',
          'https://spa.example.com/app',
          'https://user@spa.example.com',
          'https://*.example.com',
          'ftp://spa.example.com',
        ],
      },
    })
    expect(message).toMatch(/6 security settings are unsafe/)
    for (const origin of [
      '"*"',
      '"null"',
      '"https://spa.example.com/app"',
      '"https://*.example.com"',
    ])
      expect(message).toContain(`config('session.csrf').origins: ${origin} must be an exact origin`)
  })

  it('stops the boot for csrf: false, a wrong shape, an unknown key or a bad pattern', async () => {
    expect(await bootMessage({ csrf: false })).toContain(
      "config('session.csrf') is false, but CSRF protection can't be switched off app-wide",
    )
    expect(await bootMessage({ csrf: [SPA] })).toContain("config('session.csrf') must be an object")
    expect(await bootMessage({ csrf: { origin: [SPA] } })).toContain(
      "config('session.csrf').origin is not a CSRF setting",
    )
    expect(await bootMessage({ csrf: { origins: SPA } })).toContain(
      `config('session.csrf').origins must be a list of strings, not the text "${SPA}"`,
    )
    expect(await bootMessage({ csrf: { except: ['has space'] } })).toContain(
      `config('session.csrf').except: "has space" is not a path pattern`,
    )
  })

  it('reports a bad config value together with bad validateCsrfTokens() settings, in one boot error', async () => {
    const error = await boot({ csrf: { origins: ['*'] } }, (m) =>
      m.validateCsrfTokens({ origins: ['null'] }),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    if (!isBootError(error)) throw new Error(`Expected a boot error, got ${String(error)}`)
    expect(error.message).toMatch(/2 security settings are unsafe/)
    expect(error.message).toContain(`config('session.csrf').origins: "*"`)
    expect(error.message).toContain('csrf.origins: "null"')
  })
})

describe('csrfFromConfig', () => {
  it('returns the checked options, {} for no value', () => {
    expect(csrfFromConfig(undefined)).toEqual({})
    expect(csrfFromConfig({})).toEqual({})
    expect(csrfFromConfig({ origins: [SPA], except: ['webhooks/*'] })).toEqual({
      origins: [SPA],
      except: ['webhooks/*'],
    })
  })

  it.each([
    [null, 'not null'],
    [true, 'not a boolean'],
    ['https://spa.example.com', 'not the text "https://spa.example.com"'],
    [3, 'not a number'],
  ])('refuses %j as the whole value', (value, expected) => {
    expect(() => csrfFromConfig(value)).toThrow(SecuritySettingError)
    expect(() => csrfFromConfig(value)).toThrow(expected)
  })

  it('refuses non-string entries and lists that are not arrays, every problem at once', () => {
    let caught: unknown
    try {
      csrfFromConfig({ origins: [42, null], except: { a: 1 }, extra: true })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SecuritySettingError)
    expect((caught as SecuritySettingError).problems).toEqual([
      `config('session.csrf').extra is not a CSRF setting; the settings are "except" and "origins".`,
      `config('session.csrf').except must be a list of strings, not an object.`,
      `config('session.csrf').origins: "42" must be an exact origin such as https://admin.example.com (no path, no "*", never "null")`,
      `config('session.csrf').origins: "null" must be an exact origin such as https://admin.example.com (no path, no "*", never "null")`,
    ])
  })
})
