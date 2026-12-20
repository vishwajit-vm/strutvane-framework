/**
 * Acceptance B-18 (0.5.7), the HTTP half:
 * - `GET /nope` from a browser (`Accept: text/html`) got problem+json from an app that serves
 *   HTML pages; it now gets a small HTML 404 page (no stack, no request values), while the API
 *   and every client that did not ask for HTML keep problem+json;
 * - a CORS preflight with CORS off answered `405`: `OPTIONS` on a path that exists now answers
 *   `204` with `Allow` and no CORS headers (the browser still blocks the cross-origin call), and
 *   `OPTIONS` on a path that does not exist stays a 404.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { NotFoundError } from '../../src/core/errors/errors.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { appFolder, buildApp, cleanupFolders } from '../commands/helpers.ts'

afterEach(cleanupFolders)

const web = defineRoutes([
  Route.get('/', (ctx) => ctx.html('<!doctype html><title>Welcome</title>')),
  Route.get('/items', (ctx) => ctx.json([])),
  Route.post('/items', (ctx) => ctx.json({ created: true })),
  Route.get('/gone', () => {
    // A not-found that carries its own headers (and tries to loosen the page's rules).
    throw new NotFoundError('page', {
      headers: {
        'x-extra': 'kept',
        link: '</help>; rel="help"',
        'content-security-policy': 'default-src *',
        'cache-control': 'public, max-age=3600',
      },
    })
  }),
])

function app() {
  return buildApp(appFolder(), { web }).app
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  return app().handle(new Request(`http://localhost${path}`, init), {
    testing: { withoutCsrf: true },
  })
}

const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

describe('a browser gets an HTML 404 page', () => {
  it('for a navigation to a page that does not exist', async () => {
    const response = await send('/nope', { headers: { accept: BROWSER } })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(response.headers.get('x-request-id')).toBeTruthy()
    const html = await response.text()
    expect(html).toContain('<h1><span>404</span>')
    expect(html).toContain(response.headers.get('x-request-id') ?? 'missing')
    expect(html).not.toMatch(/<script/i)
  })

  it('never echoes the requested path or query (no reflected markup)', async () => {
    const payload = '/%3Cscript%3Ealert(1)%3C/script%3E?q=%3Cimg%20src=x%20onerror=alert(1)%3E'
    const response = await send(payload, { headers: { accept: BROWSER } })
    const html = await response.text()
    expect(html).not.toMatch(/<script|<img|onerror|alert/i)
  })

  it.each([
    ['the API prefix', '/api/nope', BROWSER, 'GET'],
    ['the API prefix spelled with percent-escapes (/%61pi)', '/%61pi/nope', BROWSER, 'GET'],
    ['the API prefix itself, percent-escaped', '/%61%70%69', BROWSER, 'GET'],
    ['an Accept without text/html', '/nope', '*/*', 'GET'],
    ['no Accept at all', '/nope', '', 'GET'],
    ['an Accept that names JSON too', '/nope', 'text/html, application/json', 'GET'],
    ['a POST', '/nope', BROWSER, 'POST'],
  ])('keeps problem+json for %s', async (_case, path, accept, method) => {
    const response = await send(path, {
      method,
      headers: accept === '' ? {} : { accept },
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toMatch(/^application\/problem\+json/)
    const problem = (await response.json()) as { code?: string }
    expect(problem.code).toBe('not_found')
  })

  it('a HEAD navigation gets the status and headers, no body', async () => {
    const response = await send('/nope', { method: 'HEAD', headers: { accept: BROWSER } })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await response.text()).toBe('')
  })
})

describe('the 404 answer and caches (Vary: Accept)', () => {
  it('the HTML page says it varies by Accept', async () => {
    const response = await send('/nope', { headers: { accept: BROWSER } })
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('vary')).toMatch(/\baccept\b/i)
  })

  it('so does the problem+json answer for the same URL', async () => {
    const response = await send('/nope', { headers: { accept: 'application/json' } })
    expect(response.headers.get('content-type')).toMatch(/^application\/problem\+json/)
    expect(response.headers.get('vary')).toMatch(/\baccept\b/i)
  })

  it('a POST (never an HTML page) does not vary', async () => {
    const response = await send('/nope', { method: 'POST', headers: { accept: BROWSER } })
    expect(response.headers.get('vary')).toBeNull()
  })

  it("keeps the error's own headers on the HTML page, but never its CSP or caching", async () => {
    const response = await send('/gone', { headers: { accept: BROWSER } })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('x-extra')).toBe('kept')
    expect(response.headers.get('link')).toBe('</help>; rel="help"')
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('vary')).toMatch(/\baccept\b/i)
    expect(response.headers.get('x-request-id')).toBeTruthy()
  })

  it("keeps the error's own headers on problem+json too", async () => {
    const response = await send('/gone', { headers: { accept: 'application/json' } })
    expect(response.headers.get('content-type')).toMatch(/^application\/problem\+json/)
    expect(response.headers.get('x-extra')).toBe('kept')
  })
})

describe('OPTIONS', () => {
  it('on a path that exists: 204 with Allow and no CORS headers (CORS off)', async () => {
    const response = await send('/items', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://other.example',
        'access-control-request-method': 'POST',
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('allow')?.split(', ').sort()).toEqual([
      'GET',
      'HEAD',
      'OPTIONS',
      'POST',
    ])
    for (const [name] of response.headers)
      expect(name.toLowerCase().startsWith('access-control-'), name).toBe(false)
  })

  it('on a path that does not exist: 404', async () => {
    const response = await send('/nope', { method: 'OPTIONS' })
    expect(response.status).toBe(404)
  })

  it('another method that does not exist is still a 405 with Allow', async () => {
    const response = await send('/items', { method: 'DELETE' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toContain('POST')
  })
})
