/**
 * Responses for one user only (docs/12 §8): a response to an authenticated request, or one that
 * sets a cookie, gets `Cache-Control: no-store` unless the handler chose its own caching, so no
 * browser or shared cache keeps a copy someone else could be shown. Also: with an `https://`
 * `APP_URL` the XSRF cookie is `Secure` and HSTS is sent, like the session cookie, even when TLS
 * ends at a proxy the app was not told to trust.
 */
import { describe, expect, it } from 'vitest'
import type { HttpContext } from '../../src/http/app/context.ts'
import { csrfToken } from '../../src/http/csrf.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { author, blogApp, customApp, type TestApp, tokens } from './helpers.ts'

const SESSION = 'session-abc'
const json = (ctx: HttpContext): Response => ctx.json({ user: ctx.user?.id ?? null })
const cached =
  (value: string) =>
  (_ctx: HttpContext): Response =>
    new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': value } })
const withCookie = (_ctx: HttpContext): Response =>
  new Response('{}', { headers: { 'set-cookie': 'theme=dark; Path=/; HttpOnly' } })

const routes = {
  web: defineRoutes([
    Route.get('/page', json),
    Route.get('/theme', withCookie),
    Route.get('/whoami', (ctx) => ctx.json({ ip: ctx.ip, secure: ctx.state.secure })),
  ]),
  api: defineRoutes([
    Route.get('/me', json),
    Route.get('/feed', cached('private, max-age=60')),
    Route.get('/public-feed', cached('public, max-age=300')),
  ]),
}

async function app(
  configure: Parameters<typeof customApp>[1] = () => {},
  env: Record<string, string> = {},
): Promise<TestApp> {
  return customApp(routes, configure, env)
}

describe('Cache-Control on personal responses', () => {
  it('is no-store on every response to a signed-in user: API, page, 404 and 405', async () => {
    const prepared = await app()
    const asAuthor = prepared.client.actingAs(author(prepared, 1))
    for (const [method, path] of [
      ['GET', '/api/me'],
      ['GET', '/page'],
      ['GET', '/api/nowhere'],
      ['DELETE', '/api/me'],
    ] as const) {
      const response =
        method === 'GET' ? await asAuthor.get(path) : await asAuthor.withoutCsrf().deleteJson(path)
      expect(response.headers.get('cache-control'), `${method} ${path}`).toBe('no-store')
    }
  })

  it('is no-store on the CRUD API of a resource for a signed-in user, and only then', async () => {
    const { client } = await blogApp()
    const signedIn = client.withHeaders({ authorization: `Bearer ${tokens.alice}` })
    for (const path of ['/api/posts', '/api/posts/alice-draft']) {
      const response = await signedIn.getJson(path)
      response.assertStatus(200)
      expect(response.headers.get('cache-control'), path).toBe('no-store')
    }
    const guest = await client.getJson('/api/posts')
    guest.assertStatus(200)
    expect(guest.headers.get('cache-control')).toBeNull()
  })

  it('is no-store when the request carries credentials, even if no user was resolved', async () => {
    const prepared = await app()
    const response = await prepared.client
      .withHeaders({ authorization: 'Bearer not-a-real-token' }) // trufflehog:ignore
      .get('/api/me')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('is no-store on a response that sets a cookie, including the XSRF token alone', async () => {
    const prepared = await app()
    expect((await prepared.client.get('/theme')).headers.get('cache-control')).toBe('no-store')
    const withSession = await prepared.client
      .withHeaders({ cookie: `strutvane_session=${SESSION}` })
      .get('/page')
    expect(withSession.headers.get('set-cookie')).toContain('XSRF-TOKEN=')
    expect(withSession.headers.get('cache-control')).toBe('no-store')
  })

  it("never overrides the handler's own caching", async () => {
    const prepared = await app()
    const asAuthor = prepared.client.actingAs(author(prepared, 1))
    expect((await asAuthor.get('/api/feed')).headers.get('cache-control')).toBe(
      'private, max-age=60',
    )
    expect((await asAuthor.get('/api/public-feed')).headers.get('cache-control')).toBe(
      'public, max-age=300',
    )
  })

  it('leaves anonymous responses that set no cookie as they were', async () => {
    const prepared = await app()
    expect((await prepared.client.get('/page')).headers.get('cache-control')).toBeNull()
  })

  it('uses a configured cacheControl, and none at all with cacheControl: false', async () => {
    const configured = await app((m) => m.securityHeaders({ cacheControl: 'private, no-cache' }))
    expect(
      (await configured.client.actingAs(author(configured, 1)).get('/api/me')).headers.get(
        'cache-control',
      ),
    ).toBe('private, no-cache')
    // A configured value a shared cache may store stays on anonymous pages, never on personal ones.
    const shared = await app((m) => m.securityHeaders({ cacheControl: 'public, max-age=300' }))
    expect((await shared.client.get('/page')).headers.get('cache-control')).toBe(
      'public, max-age=300',
    )
    for (const path of ['/page', '/api/me'])
      expect(
        (await shared.client.actingAs(author(shared, 1)).get(path)).headers.get('cache-control'),
        path,
      ).toBe('no-store')
    expect((await shared.client.get('/theme')).headers.get('cache-control')).toBe('no-store')
    const off = await app((m) => m.securityHeaders({ cacheControl: false }))
    expect(
      (await off.client.actingAs(author(off, 1)).get('/api/me')).headers.get('cache-control'),
    ).toBeNull()
  })
})

describe('an https APP_URL with no trusted proxy', () => {
  const production = { APP_ENV: 'production', APP_DEBUG: 'false' }
  const page = (prepared: TestApp, host: string, session = 'strutvane_session') =>
    prepared.app.handle(
      new Request(`http://${host}/page`, { headers: { cookie: `${session}=${SESSION}` } }),
      { ip: '198.51.100.9' },
    )

  it('makes the XSRF cookie Secure and sends HSTS, like the session cookie', async () => {
    const prepared = await app(() => {}, { ...production, APP_URL: 'https://blog.example.com' })
    // The session cookie of an https APP_URL carries the __Host- prefix.
    const response = await page(prepared, 'blog.example.com', '__Host-strutvane_session')
    const cookie = response.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('XSRF-TOKEN=')
    expect(cookie).toMatch(/XSRF-TOKEN=[^;]+;[^,]*\bSecure\b/)
    expect(response.headers.get('strict-transport-security')).toContain('max-age=')
  })

  it('keeps both off for an http APP_URL', async () => {
    const prepared = await app(() => {}, { ...production, APP_URL: 'http://blog.example.com' })
    const response = await page(prepared, 'blog.example.com')
    const cookie = response.headers.get('set-cookie') ?? ''
    expect(cookie).toContain(`XSRF-TOKEN=${csrfToken(prepared.app.security.csrf.key, SESSION)}`)
    expect(cookie).not.toContain('Secure')
    expect(response.headers.get('strict-transport-security')).toBeNull()
  })
})

describe('TRUST_PROXY from config/app.ts', () => {
  const forwarded = (prepared: TestApp, peer: string) =>
    prepared.app.handle(
      new Request('http://localhost/whoami', {
        headers: { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' },
      }),
      { ip: peer },
    )

  it('trusts that many proxies in front of the app', async () => {
    const prepared = await app(() => {}, { TRUST_PROXY: '1' })
    expect(await (await forwarded(prepared, '10.0.0.5')).json()).toEqual({
      ip: '203.0.113.7',
      secure: true,
    })
  })

  it('trusts none with TRUST_PROXY=0, the default', async () => {
    for (const env of [{ TRUST_PROXY: '0' }, {}]) {
      const prepared = await app(() => {}, env)
      expect(await (await forwarded(prepared, '10.0.0.5')).json()).toEqual({
        ip: '10.0.0.5',
        secure: false,
      })
    }
  })

  it("lets withMiddleware's own trustProxies() win", async () => {
    const prepared = await app((m) => m.trustProxies({ at: ['10.0.0.0/8'] }), { TRUST_PROXY: '1' })
    expect(((await (await forwarded(prepared, '192.0.2.1')).json()) as { ip: string }).ip).toBe(
      '192.0.2.1',
    )
    expect(((await (await forwarded(prepared, '10.0.0.5')).json()) as { ip: string }).ip).toBe(
      '203.0.113.7',
    )
  })
})
