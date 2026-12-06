/**
 * The web UI in `node strut dev`: the project's own Vite, mounted in middleware mode on the app's HTTP
 * server, so one port serves the API and the UI with hot reload (docs/05 §1). The UI's fetches to
 * `/api/v1` and auth's `trustedOrigins: [APP_URL]` then work without a proxy or CORS.
 *
 * Why the project's Vite, resolved at runtime: the framework must not depend on Vite (an API-only
 * project has none, and the UI toolchain belongs to the app, ADR-0002 boundaries), and the version
 * the project pinned is the one its `vite.config.*` and plugins were written for. So Vite is
 * resolved from the project's `node_modules` (and its parents'), never from this package.
 *
 * Failure scenarios, named:
 * - no `vite.config.*` → `{ status: 'no-config' }`: the API preset, served API-only;
 * - a config but Vite not installed → `{ status: 'not-installed' }`: served API-only, with a hint;
 * - Vite installed but unusable (no `createServer`, a broken install, a config that throws) →
 *   an error naming the cause: a broken UI toolchain must not look like an API-only project.
 *
 * @module
 */
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Config file names Vite itself looks for, in its order. */
export const VITE_CONFIG_FILES: readonly string[] = Object.freeze([
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.cjs',
  'vite.config.mts',
  'vite.config.cts',
])

/** The part of a Vite dev server the framework uses. */
export interface ViteDevServerLike {
  readonly middlewares: (
    req: IncomingMessage,
    res: ServerResponse,
    next: (error?: unknown) => void,
  ) => void
  close(): Promise<void>
}

/** The part of the `vite` module the framework uses. */
export interface ViteModuleLike {
  createServer(config: Record<string, unknown>): Promise<ViteDevServerLike>
  loadConfigFromFile?(
    env: { readonly command: 'serve'; readonly mode: string },
    configFile: string,
    configRoot: string,
  ): Promise<{ readonly config: { readonly root?: unknown } } | null>
}

/** The outcome of looking for the project's Vite. */
export type ProjectVite =
  | {
      readonly status: 'ready'
      readonly configFile: string
      /** Where `vite` was resolved from (for the startup line). */
      readonly entry: string
      readonly vite: ViteModuleLike
    }
  | { readonly status: 'no-config' }
  | { readonly status: 'not-installed'; readonly configFile: string }

/** The project's Vite config file, if any. */
export function findViteConfig(root: string): string | undefined {
  for (const name of VITE_CONFIG_FILES) {
    const file = join(root, name)
    if (existsSync(file)) return file
  }
  return undefined
}

/**
 * The ESM entry of a package from its `exports` (`"."`) or `module`/`main`. Handles a string and
 * nested condition objects, preferring `import`, then `node`, then `default`.
 */
export function esmEntry(pkg: Readonly<Record<string, unknown>>): string | undefined {
  const pick = (target: unknown): string | undefined => {
    if (typeof target === 'string') return target
    if (typeof target !== 'object' || target === null || Array.isArray(target)) return undefined
    const conditions = target as Record<string, unknown>
    for (const key of ['import', 'node', 'default']) {
      const found = pick(conditions[key])
      if (found !== undefined) return found
    }
    return undefined
  }
  const exportsField = pkg['exports']
  if (exportsField !== undefined) {
    const root =
      typeof exportsField === 'object' &&
      exportsField !== null &&
      !Array.isArray(exportsField) &&
      Object.keys(exportsField).some((k) => k.startsWith('.'))
        ? (exportsField as Record<string, unknown>)['.']
        : exportsField
    return pick(root)
  }
  const fallback = pkg['module'] ?? pkg['main']
  return typeof fallback === 'string' ? fallback : undefined
}

/**
 * The `package.json` of a package installed for the project: Node's `node_modules` lookup from
 * the project root up through its parents (a workspace root may hold it), and nothing else.
 * Global folders (`NODE_PATH`, which some package managers point at their own store) are deliberately not
 * searched: they could hand back some other tool's copy. Symlinked installs (pnpm) count, since
 * the link lives in the project's `node_modules`.
 */
export function projectPackageManifest(root: string, name: string): string | undefined {
  let dir = resolve(root)
  for (;;) {
    const manifest = join(dir, 'node_modules', ...name.split('/'), 'package.json')
    if (existsSync(manifest)) return manifest
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Resolve the `vite` package the project installed (never this package's). */
export async function resolveProjectVite(root: string): Promise<ProjectVite> {
  const configFile = findViteConfig(root)
  if (configFile === undefined) return { status: 'no-config' }
  const manifest = projectPackageManifest(root, 'vite')
  if (manifest === undefined) return { status: 'not-installed', configFile }
  const pkg = JSON.parse(await readFile(manifest, 'utf8')) as Record<string, unknown>
  const relative = esmEntry(pkg)
  if (relative === undefined) throw new Error(`Cannot find the entry point of ${manifest}`)
  const entry = resolve(dirname(manifest), relative)
  const loaded = (await import(pathToFileURL(entry).href)) as Partial<ViteModuleLike>
  if (typeof loaded.createServer !== 'function')
    throw new Error(`${entry} has no createServer(): is "vite" in package.json the real Vite?`)
  return { status: 'ready', configFile, entry, vite: loaded as ViteModuleLike }
}

/**
 * Vite's own `server.fs.deny` defaults (Vite 8). Setting `deny` replaces Vite's list instead of
 * adding to it, so the list is repeated here; it is a superset of what older Vite versions deny.
 */
export const VITE_DEFAULT_FS_DENY: readonly string[] = Object.freeze([
  '.env',
  '.env.*',
  '*.{crt,pem,key,p12,pfx,cer,der}',
  '.npmrc',
  '.yarnrc.yml',
  '**/.git/**',
])

/**
 * App folders the dev server never serves, relative to the project root: the database files,
 * storage (uploads, logs, cache, sessions), configuration, and the setup logs. They are denied by
 * absolute path, so a `database/` folder inside the UI's own sources is unaffected.
 */
export const DEV_UI_PRIVATE_DIRS: readonly string[] = Object.freeze([
  'database',
  'storage',
  'config',
  '.strutvane/local',
])

/** File names the dev server never serves, wherever they are (SQLite files and their journals). */
export const DEV_UI_PRIVATE_FILES: readonly string[] = Object.freeze(['*.sqlite*'])

/**
 * The `server` options `node strut dev` gives Vite: middleware mode with HMR on the app's own
 * server, and file serving limited to what the UI needs.
 *
 * **Why:** without `server.fs.allow`, Vite allows its "workspace root", which for a generated app
 * is the project root, so any file in the project (the SQLite database, storage, config) could be
 * fetched through `/@fs/…` from the dev server. Here:
 *
 * - `fs.strict: true` and `fs.allow`: the UI root and the `node_modules` folders Node would
 *   resolve the UI's packages from (the project's and its parents', for workspaces). Vite adds its
 *   own client folder by itself.
 * - `fs.deny`: Vite's defaults, SQLite files anywhere, and {@link DEV_UI_PRIVATE_DIRS} by
 *   absolute path (and by real path when the project is reached through a link), so they stay
 *   private even when the UI root is the project root.
 * - `cors: false`: the UI and the API share one origin, so the dev server needs no CORS at all
 *   (Vite's default answers other `localhost` origins).
 *
 * A project's own `vite.config.*` can still add to `fs.allow` and `fs.deny` (Vite concatenates
 * lists from the config file and these options), but not turn `strict` or CORS back on.
 *
 * @example
 * devUiServerOptions('/srv/blog', '/srv/blog/resources/ui', httpServer)
 * // { middlewareMode: true, hmr: { server }, cors: false, fs: { strict: true, allow: [...], deny: [...] } }
 */
export function devUiServerOptions(
  root: string,
  uiRoot: string,
  server: Server,
): Record<string, unknown> {
  const roots = new Set([resolve(root)])
  try {
    roots.add(realpathSync.native(root))
  } catch {
    // A root that can't be resolved has no second spelling to deny.
  }
  const privateDirs = [...roots].flatMap((base) =>
    DEV_UI_PRIVATE_DIRS.map((dir) => `${globEscape(toSlashes(base))}/${dir}/**`),
  )
  return {
    middlewareMode: true,
    hmr: { server },
    cors: false,
    fs: {
      strict: true,
      allow: [uiRoot, ...nodeModulesDirs(root)],
      deny: [...VITE_DEFAULT_FS_DENY, ...DEV_UI_PRIVATE_FILES, ...privateDirs],
    },
  }
}

/** Every existing `node_modules` folder from `root` up to the filesystem root (Node's lookup). */
function nodeModulesDirs(root: string): string[] {
  const found: string[] = []
  let dir = resolve(root)
  for (;;) {
    const candidate = join(dir, 'node_modules')
    if (existsSync(candidate)) found.push(candidate)
    const parent = dirname(dir)
    if (parent === dir) return found
    dir = parent
  }
}

const toSlashes = (path: string): string => path.replace(/\\/g, '/')

/**
 * Escape glob characters in a literal path, so a folder named `app (1)` or `[old]` matches
 * itself and nothing else in Vite's deny patterns.
 *
 * @example
 * globEscape('C:/Users/me/app (1)') // 'C:/Users/me/app \\(1\\)'
 */
export function globEscape(path: string): string {
  return path.replace(/[*?[\]{}()!+@|^$]/g, '\\$&')
}

/**
 * Start Vite in middleware mode on `server`: HMR over the same port (`hmr.server`), the SPA
 * HTML fallback (`appType: 'spa'`), the project's config file, and the file-serving limits of
 * {@link devUiServerOptions}.
 *
 * Vite resolves a relative `root` (`root: 'web'` in the generated config) against the working
 * directory; it is resolved against the project root here instead, so the result does not depend
 * on where the process was started.
 */
export async function startDevUi(options: {
  readonly root: string
  readonly vite: ViteModuleLike
  readonly configFile: string
  readonly server: Server
}): Promise<ViteDevServerLike> {
  const env = { command: 'serve', mode: 'development' } as const
  const loaded = await options.vite.loadConfigFromFile?.(env, options.configFile, options.root)
  const configured = loaded?.config.root
  const uiRoot = resolve(options.root, typeof configured === 'string' ? configured : '.')
  const dev = await options.vite.createServer({
    configFile: options.configFile,
    root: uiRoot,
    mode: 'development',
    appType: 'spa',
    clearScreen: false,
    server: devUiServerOptions(options.root, uiRoot, options.server),
  })
  if (typeof dev?.middlewares !== 'function' || typeof dev.close !== 'function')
    throw new Error('vite.createServer() returned no middlewares: unsupported Vite version')
  return dev
}
