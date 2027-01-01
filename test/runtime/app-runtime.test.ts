/**
 * The app runtime of a generated (v2) app, reproducing the demo acceptance run's blockers:
 *
 * - FW-1 / FW-2: `node strut dev` and `node strut build` failed on every app with
 *   "No strutvane.config.ts" (they loaded the v1 project to read the port).
 * - FW-3: `node strut start` never served the built UI (`dist/web`): `GET /assets/…` was a 404.
 * - FW-1 (dev): the project's Vite was only mounted for v1 projects.
 * - DOCK-2: bound to `0.0.0.0` (inside a container) every request was `400 untrusted_host`,
 *   because the request URL named the wildcard bind address; and `APP_HOST` was ignored.
 *
 * Real sockets and real servers; the UI comes from files on disk or a stand-in Vite package in
 * the project (the framework has no Vite of its own, by design).
 */
import { request } from 'node:http'
import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { LoggerToken } from '../../src/core/tokens.ts'
import { Application } from '../../src/foundation/application.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { UI_FALLTHROUGH_HEADER } from '../../src/http/ui-paths.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { isWildcardAddress, requestUrlHost } from '../../src/runtime/serve.ts'
import {
  appUrlMismatch,
  browsableUrl,
  configuredHost,
  isApplicationProject,
  portFlagAppUrl,
  type StartedApplication,
  startApplication,
  startedUrl,
  startProject,
} from '../../src/runtime/server.ts'
import { MemoryLogger } from '../app/helpers.ts'
import { APP_KEY, appFolder, cleanupFolders, sourceUrl, writeFiles } from '../commands/helpers.ts'

let started: StartedApplication | undefined
const blockers: Server[] = []
afterEach(async () => {
  await started?.stop()
  started = undefined
  for (const blocker of blockers.splice(0))
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  cleanupFolders()
})

const html = { accept: 'text/html' }

const config = {
  app: defineConfig((env) => ({
    name: 'Runtime Test',
    env: env.string('APP_ENV', 'production'),
    debug: false,
    url: env.string('APP_URL', 'http://localhost'),
    key: env.string('APP_KEY'),
  })),
}

/** An app on `root`: a page at `/about`, an API route, and the health route. */
function buildApp(root: string, env: Record<string, string> = {}): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost', ...env },
  })
    .withConfig(config)
    .withRouting({
      web: defineRoutes([Route.get('/about', (ctx) => ctx.json({ page: 'about' }))]),
      api: defineRoutes([Route.get('/hello', (ctx) => ctx.json({ message: 'hi' }))]),
      health: '/up',
    })
    .create()
  app.container.value(LoggerToken, new MemoryLogger())
  return app
}

/** The built UI `node strut build` writes (Vite's layout: `index.html` + hashed `assets/`). */
const BUILT_UI = {
  'dist/web/index.html':
    '<!doctype html><title>Northwind</title><script type="module" src="/assets/index-1a2b3c.js"></script>',
  'dist/web/assets/index-1a2b3c.js': 'console.log("ui")\n',
  'dist/web/favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
}

/** A stand-in `vite`: answers every request with a page naming the path; `/missing*` → `next()`. */
const FAKE_VITE = `
const state = (globalThis.__svAppFakeVite ??= { configs: [], closed: 0 })
export async function loadConfigFromFile() {
  return { path: 'vite.config.ts', config: { root: 'resources/ui' }, dependencies: [] }
}
export async function createServer(config) {
  state.configs.push(config)
  return {
    middlewares(req, res, next) {
      if (req.url.startsWith('/missing')) return next()
      res.setHeader('content-type', 'text/html')
      res.end('<!doctype html><title>vite ' + req.method + ' ' + req.url + '</title>')
    },
    async close() { state.closed += 1 },
  }
}
`
const FAKE_VITE_FILES = {
  'vite.config.ts': 'export default {}\n',
  'node_modules/vite/package.json': JSON.stringify({
    name: 'vite',
    version: '0.0.0-fake',
    type: 'module',
    exports: { '.': { import: './index.js' }, './package.json': './package.json' },
    bin: { vite: 'bin/vite.js' },
  }),
  'node_modules/vite/index.js': FAKE_VITE,
}
const fakeVite = (): { configs: Record<string, unknown>[]; closed: number } =>
  (
    globalThis as unknown as {
      __svAppFakeVite: { configs: Record<string, unknown>[]; closed: number }
    }
  ).__svAppFakeVite

describe('FW-3: node strut start serves the built UI next to the API (one port)', () => {
  it('serves files, the SPA fallback and the API, with the right caching and headers', async () => {
    const root = appFolder(BUILT_UI)
    started = await startApplication({ root, port: 0, load: async () => buildApp(root) })
    const base = started.server.url

    const asset = await fetch(`${base}/assets/index-1a2b3c.js`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await asset.text()).toContain('console.log')

    // A client-side route survives a reload: index.html, never cached, with a page CSP.
    const page = await fetch(`${base}/customers/7`, { headers: html })
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-cache')
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(page.headers.get('x-frame-options') ?? 'deny').toMatch(/deny/i)
    expect(await page.text()).toContain('<title>Northwind</title>')
    expect((await fetch(`${base}/`, { headers: html })).status).toBe(200)

    // Routes win, the API keeps its problem+json 404s, writes never reach the UI.
    expect(await (await fetch(`${base}/about`, { headers: html })).json()).toEqual({
      page: 'about',
    })
    expect(await (await fetch(`${base}/api/hello`)).json()).toEqual({ message: 'hi' })
    const missingApi = await fetch(`${base}/api/nope`, { headers: html })
    expect(missingApi.status).toBe(404)
    expect(missingApi.headers.get('content-type')).toContain('problem+json')
    const post = await fetch(`${base}/customers`, { method: 'POST' })
    expect(post.headers.get('content-type')).toContain('problem+json')
    expect((await fetch(`${base}/up`)).status).toBe(200)

    // A missing asset is a 404 (no index.html for files), and nothing escapes dist/web.
    expect((await fetch(`${base}/assets/gone.js`)).status).toBe(404)
    expect((await fetch(`${base}/..%2fbootstrap%2fapp.ts`, { headers: html })).status).toBe(404)
    expect((await fetch(`${base}/.env`)).status).toBe(404)
    const head = await fetch(`${base}/favicon.svg`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })

  it('the demo layout: API under /api/v1, auth under /api/v1/auth, manifest and UI on one port', async () => {
    const root = appFolder(BUILT_UI)
    const load = async (): Promise<Application> => {
      const app = Application.configure({
        basePath: root,
        env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
      })
        .withConfig(config)
        .withRouting({
          api: defineRoutes([Route.get('/hello', (ctx) => ctx.json({ message: 'hi' }))]),
          apiPrefix: '/api/v1',
          health: '/up',
        })
        .create()
      // What @strutvane/auth's provider does: its routes under the API base, in the api group.
      app.addRoutes(defineRoutes([Route.get('/session', (ctx) => ctx.json({ user: null }))]), {
        prefix: '/api/v1/auth',
        group: 'api',
      })
      app.container.value(LoggerToken, new MemoryLogger())
      return app
    }
    started = await startApplication({ root, port: 0, load })
    const base = started.server.url
    expect(await (await fetch(`${base}/api/v1/hello`)).json()).toEqual({ message: 'hi' })
    expect(await (await fetch(`${base}/api/v1/auth/session`)).json()).toEqual({ user: null })
    const manifest = await fetch(`${base}/.well-known/strutvane.json`)
    expect(manifest.status).toBe(200)
    expect(((await manifest.json()) as { app: { apiVersion: string } }).app.apiVersion).toBe('v1')
    // Unknown API and auth paths stay problem+json 404s, even for a browser navigation.
    for (const path of ['/api/v1/nope', '/api/v1/auth/nope']) {
      const missing = await fetch(`${base}${path}`, { headers: html })
      expect(missing.status, path).toBe(404)
      expect(missing.headers.get('content-type'), path).toContain('problem+json')
    }
    // Everything else is the UI: assets, and index.html for client-side routes.
    expect((await fetch(`${base}/assets/index-1a2b3c.js`)).status).toBe(200)
    expect(await (await fetch(`${base}/customers/7`, { headers: html })).text()).toContain(
      '<title>Northwind</title>',
    )
  })

  it('serves the API only when there is no build, or with web: false', async () => {
    const root = appFolder()
    started = await startApplication({ root, port: 0, load: async () => buildApp(root) })
    expect((await fetch(`${started.server.url}/customers`, { headers: html })).status).toBe(404)
    await started.stop()

    const built = appFolder(BUILT_UI)
    started = await startApplication({
      root: built,
      port: 0,
      web: false,
      load: async () => buildApp(built),
    })
    expect((await fetch(`${started.server.url}/assets/index-1a2b3c.js`)).status).toBe(404)
  })

  it('refuses serveUi() once the app is booting', async () => {
    const app = buildApp(appFolder())
    await app.boot()
    expect(() => app.serveUi({ files: 'dist/web' })).toThrow(/serveUi\(\) was called after/)
    await app.shutdown()
  })
})

describe("FW-1: node strut dev mounts the project's Vite on the app's port", () => {
  it('hands UI requests to Vite, keeps the API, and closes Vite on stop', async () => {
    const root = appFolder({ ...FAKE_VITE_FILES, ...BUILT_UI })
    const before = fakeVite()?.closed ?? 0
    started = await startApplication({
      root,
      port: 0,
      vite: true,
      load: async () => buildApp(root),
    })
    const base = started.server.url
    const config = fakeVite().configs.at(-1) as {
      root: string
      appType: string
      server: { middlewareMode: boolean }
    }
    expect(config.appType).toBe('spa')
    expect(config.server.middlewareMode).toBe(true)
    expect(config.root.replace(/\\/g, '/')).toBe(`${root.replace(/\\/g, '/')}/resources/ui`)

    const page = await fetch(`${base}/customers/7`, { headers: html })
    expect(await page.text()).toContain('vite GET /customers/7')
    // A stale dist/web never shadows Vite in development.
    expect(await (await fetch(`${base}/assets/index-1a2b3c.js`)).text()).toContain(
      'vite GET /assets/index-1a2b3c.js',
    )
    expect(await (await fetch(`${base}/api/hello`)).json()).toEqual({ message: 'hi' })
    const missingApi = await fetch(`${base}/api/nope`, { headers: html })
    expect(missingApi.headers.get('content-type')).toContain('problem+json')
    // Vite passing on yields the app's own 404, and the marker never leaks.
    const passed = await fetch(`${base}/missing.js`)
    expect(passed.status).toBe(404)
    expect(passed.headers.has(UI_FALLTHROUGH_HEADER)).toBe(false)

    await started.stop()
    started = undefined
    expect(fakeVite().closed).toBe(before + 1)
  })

  it('serves the API alone (and says why) without a Vite config', async () => {
    const root = appFolder(BUILT_UI)
    const app = buildApp(root)
    const logger = new MemoryLogger()
    app.container.value(LoggerToken, logger)
    started = await startApplication({ root, port: 0, vite: true, load: async () => app })
    expect((await fetch(`${started.server.url}/assets/index-1a2b3c.js`)).status).toBe(404)
    expect(logger.entries.map((entry) => entry.message)).toContain(
      'No vite.config.* in the project: serving the API only',
    )
  })

  it('startProject routes an application (bootstrap/app.ts, no strutvane.config.ts) here', () => {
    const app = appFolder()
    expect(isApplicationProject(app)).toBe(true)
    writeFiles(app, { 'strutvane.config.ts': 'export default {}\n' })
    expect(isApplicationProject(app)).toBe(false)
    expect(isApplicationProject(appFolder({}))).toBe(true)
    expect(typeof startProject).toBe('function')
  })
})

/** A real `bootstrap/app.ts` (imports the framework source), with its port and host from `.env`. */
function realApp(env: Record<string, string>): string {
  const root = appFolder()
  writeFiles(root, {
    'bootstrap/app.ts': `import { dirname } from 'node:path'
import { Application } from '${sourceUrl('foundation/application.ts')}'
import { defineConfig } from '${sourceUrl('foundation/config.ts')}'
import { defineRoutes, Route } from '${sourceUrl('routing/route.ts')}'

const app = defineConfig((env) => ({
  name: 'Real',
  env: env.string('APP_ENV', 'production'),
  debug: false,
  url: env.string('APP_URL', 'http://localhost'),
  key: env.string('APP_KEY'),
  port: env.integer('APP_PORT', 3000),
}))

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig({ app })
  .withRouting({ web: defineRoutes([Route.get('/', (ctx) => ctx.json({ hello: true }))]) })
  .create()
`,
    '.env': Object.entries({ APP_ENV: 'local', APP_KEY, ...env })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
  })
  return root
}

/** The command context the CLI hands contributed commands. */
function context(root: string, flags: Record<string, string | boolean> = {}) {
  const lines: string[] = []
  const ctx: CommandContextLike = {
    flags,
    requireProject: () => ({ root }),
    appEnv: 'local',
    out: {
      line: (text = '') => void lines.push(text),
      success: (text) => void lines.push(text),
      info: (text) => void lines.push(text),
      warn: (text) => void lines.push(text),
      table: () => undefined,
    },
  }
  return { ctx, lines }
}

const command = (name: string) => {
  const found = commands.find((c) => c.name === name)
  if (found === undefined) throw new Error(`no ${name} command`)
  return found
}

/** Hold a port, so `node strut dev` must report it before starting its child. */
async function takenPort(): Promise<number> {
  const blocker = createServer()
  blockers.push(blocker)
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
  const address = blocker.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

describe('FW-1 / FW-2: dev and build work on an application (no strutvane.config.ts)', () => {
  it('build boots the app (every route checked) instead of asking for strutvane.config.ts', async () => {
    const root = realApp({})
    const { ctx, lines } = context(root)
    await expect(command('build').run(ctx)).resolves.toBeUndefined()
    expect(lines.join('\n')).toMatch(/App boots: \d+ route\(s\)/)
    expect(lines.join('\n')).not.toContain('strutvane.config.ts')
  })

  it('build fails with the boot error when the app cannot boot', async () => {
    const root = realApp({ APP_KEY: 'weak' })
    const { ctx } = context(root)
    const failure = await command('build')
      .run(ctx)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(isBootError(failure)).toBe(true)
  })

  it("dev reads the app's own port (APP_PORT) and reports it taken before starting", async () => {
    const port = await takenPort()
    const root = realApp({ APP_PORT: String(port) })
    const { ctx } = context(root)
    await expect(command('dev').run(ctx)).rejects.toThrow(new RegExp(`Port ${port} is already`))
  })
})

describe('DOCK-2: listening on every interface inside a container', () => {
  it('request URLs never name a wildcard bind address', () => {
    expect(requestUrlHost('0.0.0.0', '0.0.0.0')).toBe('127.0.0.1')
    expect(requestUrlHost('::', '[::]')).toBe('[::1]')
    expect(requestUrlHost('0:0:0:0:0:0:0:0', '[0:0:0:0:0:0:0:0]')).toBe('[::1]')
    expect(requestUrlHost('127.0.0.1', '127.0.0.1')).toBe('127.0.0.1')
    expect(requestUrlHost('10.0.0.5', '10.0.0.5')).toBe('10.0.0.5')
  })

  it('bound to 0.0.0.0 (APP_HOST), the APP_URL host is served and other hosts still refused', async () => {
    const root = appFolder()
    const app = buildApp(root, { APP_URL: 'http://northwind.test:3002', APP_HOST: '0.0.0.0' })
    started = await startApplication({ root, port: 0, load: async () => app })
    expect(started.server.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+$/)
    const port = started.server.port
    const get = (host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/up', headers: { host } }, (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += String(chunk)
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        })
        req.on('error', reject)
        req.end()
      })
    // The Host the browser on the Docker host sends, the APP_URL host, and a hostile one.
    expect((await get('localhost:3002')).status).toBe(200)
    expect((await get('northwind.test:3002')).status).toBe(200)
    const refused = await get('attacker.example')
    expect(refused.status).toBe(400)
    expect(refused.body).toContain('untrusted_host')
  })

  // D-14: compose sets APP_HOST=0.0.0.0, and nobody can open http://0.0.0.0:3002 on Windows.
  it('a wildcard bind prints APP_URL when it is set', () => {
    const server = { url: 'http://0.0.0.0:3002', port: 3002 }
    expect(browsableUrl(server, 'http://localhost:8080')).toBe('http://localhost:8080')
    expect(browsableUrl(server, ' https://app.example.test/ ')).toBe('https://app.example.test')
    expect(browsableUrl(server, 'https://app.example.test/admin/')).toBe(
      'https://app.example.test/admin',
    )
    // Never print user info, a query or a fragment someone put in APP_URL.
    const withUserInfo = 'https://user:secret@app.example.test/?token=x#y' // trufflehog:ignore
    expect(browsableUrl(server, withUserInfo)).toBe('https://app.example.test')
  })

  it('a wildcard bind without a usable APP_URL prints http://localhost:<port>', () => {
    const server = { url: 'http://0.0.0.0:3002', port: 3002 }
    expect(browsableUrl(server, undefined)).toBe('http://localhost:3002')
    expect(browsableUrl(server, '')).toBe('http://localhost:3002')
    expect(browsableUrl(server, 'not a url')).toBe('http://localhost:3002')
    expect(browsableUrl(server, 'ftp://files.example.test')).toBe('http://localhost:3002')
  })

  it('an IPv6 wildcard bind follows the same rule', () => {
    expect(browsableUrl({ url: 'http://[::]:3002', port: 3002 }, undefined)).toBe(
      'http://localhost:3002',
    )
    expect(
      browsableUrl({ url: 'http://[0:0:0:0:0:0:0:0]:3002', port: 3002 }, 'http://localhost:3002'),
    ).toBe('http://localhost:3002')
    expect(isWildcardAddress('::')).toBe(true)
    expect(isWildcardAddress('[::]')).toBe(true)
    expect(isWildcardAddress('0.0.0.0')).toBe(true)
    expect(isWildcardAddress('::1')).toBe(false)
    expect(isWildcardAddress('[::1]')).toBe(false)
    expect(isWildcardAddress('127.0.0.1')).toBe(false)
    expect(isWildcardAddress('localhost')).toBe(false)
  })

  it('a specific bind address is printed unchanged, whatever APP_URL says', () => {
    const cases = [
      { url: 'http://127.0.0.1:3000', port: 3000 },
      { url: 'http://10.0.0.5:3000', port: 3000 },
      { url: 'http://[::1]:3000', port: 3000 },
      { url: 'http://localhost:3000', port: 3000 },
    ]
    for (const server of cases) {
      expect(browsableUrl(server, 'https://app.example.test')).toBe(server.url)
      expect(browsableUrl(server, undefined)).toBe(server.url)
    }
  })

  // framework#127 (acceptance A-05): sign-in accepts only APP_URL's origin, so a loopback bind
  // prints APP_URL when both name this server, and warns when the printed address is not APP_URL.
  it('a loopback bind prints a loopback APP_URL on the same port, so the printed link can sign in', () => {
    for (const url of ['http://127.0.0.1:3100', 'http://[::1]:3100', 'http://localhost:3100']) {
      const server = { url, port: 3100 }
      // `localhost` (what the skeleton writes) names a loopback bind of any spelling.
      expect(browsableUrl(server, 'http://localhost:3100')).toBe('http://localhost:3100')
      expect(appUrlMismatch(server, 'http://localhost:3100/')).toBeUndefined()
    }
    expect(
      browsableUrl({ url: 'http://127.0.0.1:3100', port: 3100 }, 'http://127.0.0.1:3100/'),
    ).toBe('http://127.0.0.1:3100')
    // Port 80 is implied by a plain-http APP_URL without a port.
    expect(browsableUrl({ url: 'http://127.0.0.1:80', port: 80 }, 'http://localhost')).toBe(
      'http://localhost',
    )
    // Never print user info, a query or a fragment from APP_URL here either.
    const withUserInfo = 'http://user:secret@localhost:3100/?token=x#y' // trufflehog:ignore
    expect(browsableUrl({ url: 'http://127.0.0.1:3100', port: 3100 }, withUserInfo)).toBe(
      'http://localhost:3100',
    )
  })

  it('two different loopback addresses are never treated as one server (another process may own the other)', () => {
    const v6 = { url: 'http://[::1]:3100', port: 3100 }
    expect(browsableUrl(v6, 'http://127.0.0.1:3100')).toBe(v6.url)
    expect(appUrlMismatch(v6, 'http://127.0.0.1:3100')).toContain('APP_URL=http://[::1]:3100')
    const v4 = { url: 'http://127.0.0.1:3100', port: 3100 }
    expect(browsableUrl(v4, 'http://[::1]:3100')).toBe(v4.url)
    expect(appUrlMismatch(v4, 'http://[::1]:3100')).toContain('APP_URL=http://localhost:3100')
  })

  it('a local APP_URL on another port keeps the bind URL and warns with the fix (A-06)', () => {
    const server = { url: 'http://127.0.0.1:3100', port: 3100 }
    expect(browsableUrl(server, 'http://localhost:3000')).toBe(server.url)
    const warning = appUrlMismatch(server, 'http://localhost:3000')
    expect(warning).toContain('APP_URL is http://localhost:3000')
    expect(warning).toContain('listens on http://127.0.0.1:3100')
    expect(warning).toContain('(403)')
    expect(warning).toContain('APP_URL=http://localhost:3100')
  })

  it('no warning for a proxy APP_URL (https or another host), without a usable APP_URL, or on a wildcard bind', () => {
    const server = { url: 'http://127.0.0.1:3100', port: 3100 }
    // Production behind nginx binds 127.0.0.1 on purpose; never advise a plain-http APP_URL there.
    for (const appUrl of [
      'https://app.example.com',
      'http://myapp.test',
      'https://localhost:3100',
    ]) {
      expect(browsableUrl(server, appUrl)).toBe(server.url)
      expect(appUrlMismatch(server, appUrl)).toBeUndefined()
    }
    for (const appUrl of [undefined, '', 'not a url', 'ftp://files.example.test'])
      expect(appUrlMismatch(server, appUrl)).toBeUndefined()
    expect(
      appUrlMismatch({ url: 'http://0.0.0.0:3002', port: 3002 }, 'http://localhost:8080'),
    ).toBe(undefined)
    expect(appUrlMismatch({ url: 'not a url', port: 1 }, 'http://localhost:1')).toBeUndefined()
  })

  it('a started app on 0.0.0.0 prints and logs APP_URL; the bind address stays in the log', async () => {
    const root = appFolder()
    const app = buildApp(root, { APP_URL: 'http://localhost:3002', APP_HOST: '0.0.0.0' })
    started = await startApplication({ root, port: 0, load: async () => app })
    expect(startedUrl(started)).toBe('http://localhost:3002')
    const logger = app.make(LoggerToken) as MemoryLogger
    const line = logger.entries.find((entry) => entry.message === 'Server started')
    expect(line?.fields).toMatchObject({
      url: 'http://localhost:3002',
      listen: started.server.url,
    })
  })

  it('a started app on 127.0.0.1 prints its listening URL', async () => {
    const root = appFolder()
    const app = buildApp(root, { APP_URL: 'https://app.example.test' })
    started = await startApplication({ root, port: 0, load: async () => app })
    expect(startedUrl(started)).toBe(started.server.url)
    expect(started.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    // An https APP_URL is a proxy in front: no advice to change it (#127).
    const logger = app.make(LoggerToken) as MemoryLogger
    expect(logger.entries.some((entry) => entry.message.startsWith('APP_URL is'))).toBe(false)
  })

  it('a started app whose local APP_URL names another port logs the fix (#127, A-06)', async () => {
    const root = appFolder()
    const app = buildApp(root, { APP_URL: 'http://localhost:1' })
    started = await startApplication({ root, port: 0, load: async () => app })
    expect(startedUrl(started)).toBe(started.server.url)
    const logger = app.make(LoggerToken) as MemoryLogger
    const warning = logger.entries.find(
      (entry) => entry.level === 'warn' && entry.message.startsWith('APP_URL is'),
    )
    expect(warning?.message).toContain(`APP_URL=http://localhost:${started.server.port}`)
  })

  it('reads APP_HOST and refuses a value that is not an address', async () => {
    const ok = buildApp(appFolder(), { APP_HOST: ' 0.0.0.0 ' })
    await ok.boot()
    expect(configuredHost(ok)).toBe('0.0.0.0')
    await ok.shutdown()
    const unset = buildApp(appFolder())
    await unset.boot()
    expect(configuredHost(unset)).toBeUndefined()
    await unset.shutdown()
    const bad = buildApp(appFolder(), { APP_HOST: 'http://0.0.0.0/' })
    await bad.boot()
    expect(() => configuredHost(bad)).toThrow(/not an address to listen on/)
    await bad.shutdown()
  })
})

describe('framework#128: node strut dev --port in a local app moves APP_URL with it, for that run only', () => {
  const local = { environment: 'local', host: '127.0.0.1' }

  it('a loopback APP_URL on another port follows --port, keeping its host form and path', () => {
    const moved = portFlagAppUrl({ ...local, appUrl: 'http://localhost:3000', port: 3100 })
    expect(moved?.appUrl).toBe('http://localhost:3100')
    // One line that says what changed, why, and that .env is untouched.
    expect(moved?.notice).toContain('APP_URL=http://localhost:3100')
    expect(moved?.notice).toContain('.env')
    expect(
      portFlagAppUrl({ ...local, appUrl: 'http://127.0.0.1:3000/admin/', port: 3100 })?.appUrl,
    ).toBe('http://127.0.0.1:3100/admin')
    // A plain-http APP_URL without a port is port 80.
    expect(portFlagAppUrl({ ...local, appUrl: 'http://localhost', port: 3100 })?.appUrl).toBe(
      'http://localhost:3100',
    )
    // Never carry user info, a query or a fragment from APP_URL into the run's URL.
    const withUserInfo = 'http://user:secret@localhost:3000/?token=x#y' // trufflehog:ignore
    expect(portFlagAppUrl({ ...local, appUrl: withUserInfo, port: 3100 })?.appUrl).toBe(
      'http://localhost:3100',
    )
  })

  it('the moved APP_URL names the started server: printed as is, and no mismatch warning', () => {
    const moved = portFlagAppUrl({ ...local, appUrl: 'http://localhost:3000', port: 3100 })
    const server = { url: 'http://127.0.0.1:3100', port: 3100 }
    expect(browsableUrl(server, moved?.appUrl)).toBe('http://localhost:3100')
    expect(appUrlMismatch(server, moved?.appUrl)).toBeUndefined()
  })

  it('nothing moves outside APP_ENV=local, for a proxy or custom-host APP_URL, on the same port, or on a non-loopback bind', () => {
    for (const environment of ['production', 'staging', 'testing', undefined])
      expect(
        portFlagAppUrl({
          environment,
          host: '127.0.0.1',
          appUrl: 'http://localhost:3000',
          port: 3100,
        }),
        String(environment),
      ).toBeUndefined()
    for (const appUrl of [
      'https://localhost:3000',
      'https://app.example.com',
      'http://myapp.test:3000',
      undefined,
      '',
      'not a url',
    ])
      expect(portFlagAppUrl({ ...local, appUrl, port: 3100 }), String(appUrl)).toBeUndefined()
    expect(
      portFlagAppUrl({ ...local, appUrl: 'http://localhost:3100', port: 3100 }),
    ).toBeUndefined()
    // In a container (APP_HOST=0.0.0.0) the published port legitimately differs from --port.
    for (const host of ['0.0.0.0', '::', '192.168.1.20'])
      expect(
        portFlagAppUrl({ environment: 'local', host, appUrl: 'http://localhost:3000', port: 3100 }),
        host,
      ).toBeUndefined()
  })
})
