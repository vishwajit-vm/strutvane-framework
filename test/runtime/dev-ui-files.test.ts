/**
 * What `node strut dev` lets the real Vite serve: the UI's own files and its packages, and nothing
 * else of the project. Each private kind of file (the SQLite database, storage, config, setup
 * logs, `.env`, files outside the UI root) is requested in every form Vite answers (`/@fs/…`,
 * `?raw`, `?import`, and a plain path when the UI root is the project root), and its content
 * must never come back. Runs Vite itself (a dev dependency of this repo), started exactly as
 * `startDevUi` starts it for an app, in a folder whose name holds glob characters.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as vite from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEV_UI_PRIVATE_DIRS,
  devUiServerOptions,
  globEscape,
  startDevUi,
  VITE_DEFAULT_FS_DENY,
  type ViteDevServerLike,
} from '../../src/runtime/dev-ui.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Private files and the marker their content carries. */
const PRIVATE: Readonly<Record<string, string>> = {
  'database/database.sqlite': 'SECRET-DATABASE',
  'database/database.sqlite-wal': 'SECRET-WAL',
  'data.sqlite3': 'SECRET-SQLITE-ANYWHERE',
  'storage/logs/strutvane.log': 'SECRET-LOG',
  'storage/app/private/upload.txt': 'SECRET-UPLOAD',
  'storage/framework/sessions/s1': 'SECRET-SESSION',
  'config/app.ts': 'export default "SECRET-CONFIG"\n',
  '.strutvane/local/setup.log': 'SECRET-SETUP-LOG',
  '.env': 'APP_KEY=SECRET-ENV\n', // trufflehog:ignore
  '.env.local': 'SECRET-ENV-LOCAL\n',
}

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

/** A project in a folder whose name holds glob characters; `uiRoot` is Vite's `root`. */
function project(uiRoot: string | undefined): { root: string; ui: string } {
  // The real path: Windows 8.3 short names (C:\Users\ABCDEF~1) are refused by Vite outright.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sv-dev-ui-')))
  cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(base, 'app (1) [x] {y}')
  const ui = uiRoot === undefined ? '' : `${uiRoot}/`
  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', secret: 'SECRET-PACKAGE' }),
    'vite.config.mjs': `export default { ${uiRoot === undefined ? '' : `root: '${uiRoot}', `}logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] } }\n`,
    [`${ui}index.html`]:
      '<!doctype html><html><head><title>the ui</title></head><body><script type="module" src="/main.js"></script></body></html>\n',
    [`${ui}main.js`]: "export const marker = 'UI-MAIN'\n",
    'node_modules/ui-dep/package.json': JSON.stringify({
      name: 'ui-dep',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/ui-dep/index.js': "export const dep = 'UI-DEPENDENCY'\n",
    ...PRIVATE,
  })
  return { root, ui: uiRoot === undefined ? root : join(root, uiRoot) }
}

/** Start Vite as `node strut dev` does, on a plain Node server. */
async function devServer(root: string): Promise<{ base: string; server: Server }> {
  const server = createServer()
  const dev: ViteDevServerLike = await startDevUi({
    root,
    vite,
    configFile: join(root, 'vite.config.mjs'),
    server,
  })
  server.on('request', (req, res) =>
    dev.middlewares(req, res, () => {
      res.statusCode = 404
      res.end('passed on')
    }),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(async () => {
    await dev.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })
  return { base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, server }
}

const slashes = (path: string): string => path.replace(/\\/g, '/')
const fsUrl = (root: string, path: string): string =>
  encodeURI(`/@fs/${slashes(root).replace(/^\//, '')}/${path}`)

async function get(
  base: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await fetch(`${base}${path}`, { headers })
  return { status: response.status, body: await response.text(), headers: response.headers }
}

/** Every URL form that could reach `path` through the dev server. */
function urlsFor(root: string, path: string, uiIsRoot: boolean): string[] {
  const forms = [fsUrl(root, path), `${fsUrl(root, path)}?raw`, `${fsUrl(root, path)}?import`]
  if (uiIsRoot) forms.push(encodeURI(`/${path}`), encodeURI(`/${path}?raw`))
  return forms
}

describe('devUiServerOptions', () => {
  it("keeps Vite's own denials, turns CORS off and allows only the UI root and node_modules", () => {
    const server = createServer()
    const { root, ui } = project('resources/ui')
    const options = devUiServerOptions(root, ui, server) as {
      cors: unknown
      middlewareMode: unknown
      hmr: { server: unknown }
      fs: { strict: unknown; allow: string[]; deny: string[] }
    }
    expect(options.cors).toBe(false)
    expect(options.middlewareMode).toBe(true)
    expect(options.hmr.server).toBe(server)
    expect(options.fs.strict).toBe(true)
    expect(options.fs.allow[0]).toBe(ui)
    expect(options.fs.allow).toContain(join(root, 'node_modules'))
    expect(options.fs.allow).not.toContain(root)
    for (const pattern of [...VITE_DEFAULT_FS_DENY, '*.sqlite*'])
      expect(options.fs.deny).toContain(pattern)
    for (const dir of DEV_UI_PRIVATE_DIRS)
      expect(options.fs.deny).toContain(`${globEscape(slashes(root))}/${dir}/**`)
  })

  it('escapes glob characters so a folder name matches only itself', () => {
    expect(globEscape('C:/a (1)/[b]/{c}/d*e?f!g+h@i')).toBe(
      'C:/a \\(1\\)/\\[b\\]/\\{c\\}/d\\*e\\?f\\!g\\+h\\@i',
    )
  })
})

describe('node strut dev with the real Vite: only the UI is served', () => {
  for (const [label, uiRoot] of [
    ['a UI folder (the generated layout)', 'resources/ui'],
    ['the project root as the UI root', undefined],
  ] as const) {
    it(`never returns a private file, in any URL form, with ${label}`, async () => {
      const { root } = project(uiRoot)
      const { base } = await devServer(root)

      // The UI itself, its modules and its packages keep working.
      const page = await get(base, '/')
      expect(page.status).toBe(200)
      expect(page.body).toContain('<title>the ui</title>')
      expect((await get(base, '/main.js')).body).toContain('UI-MAIN')
      const dep = await get(base, fsUrl(root, 'node_modules/ui-dep/index.js'))
      expect(dep.status).toBe(200)
      expect(dep.body).toContain('UI-DEPENDENCY')

      const leaks: string[] = []
      const files = uiRoot === undefined ? PRIVATE : { ...PRIVATE, 'package.json': '' }
      for (const path of Object.keys(files)) {
        const secret = path === 'package.json' ? 'SECRET-PACKAGE' : (PRIVATE[path] ?? '')
        const marker = /SECRET-[A-Z-]+/.exec(secret)?.[0] ?? secret
        for (const url of urlsFor(root, path, uiRoot === undefined)) {
          const response = await get(base, url)
          if (response.body.includes(marker)) leaks.push(`${url} (${String(response.status)})`)
        }
      }
      expect(leaks).toEqual([])
    }, 60_000)
  }

  it('answers no cross-origin request with CORS headers, not even from another localhost port', async () => {
    const { root } = project('resources/ui')
    const { base } = await devServer(root)
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:9999', 'https://evil.test']) {
      const response = await get(base, '/main.js', { origin })
      expect(response.headers.get('access-control-allow-origin'), origin).toBeNull()
    }
    const preflight = await fetch(`${base}/main.js`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET' },
    })
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
  }, 60_000)
})
