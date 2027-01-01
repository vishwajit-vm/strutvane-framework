/**
 * Load, boot and serve a project until a shutdown signal arrives. Used by `node strut start` (in
 * process) and `node strut dev` (in a child process that Node restarts on file changes).
 *
 * Two kinds of project: an application (`bootstrap/app.ts`, {@link startApplication}) and a
 * `strutvane.config.ts` project ({@link startServer}); {@link startProject} picks the right one.
 * Both serve the UI the same way (built files in `start`, the project's Vite in `dev`).
 *
 * One port serves everything: the API, and the web UI next to it. `node strut start` serves the built UI
 * (`dist/web`, from `node strut build`); `node strut dev` mounts the project's own Vite in middleware mode
 * (`dev-ui.ts`) for requests the API does not own, with HMR on the same port. Same origin means
 * the UI's `/api/v1` fetches and auth's `trustedOrigins: [APP_URL]` work without a proxy.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import type { Server } from 'node:http'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { Logger } from '../contracts/logger.ts'
import { LoggerToken } from '../core/index.ts'
import { detectPackageManager, installCommand } from '../core/package-manager.ts'
import { isLoopbackHost } from '../database/loopback.ts'
import type { Application } from '../foundation/application.ts'
import { BootError } from '../foundation/boot-error.ts'
import { hasBootstrapApp } from '../foundation/load.ts'
import type { TrustProxy } from '../http/proxy.ts'
import { hasBuiltUi } from '../http/static-files.ts'
import { checkServeGuards, configuredAppUrl, requiresHttps } from '../security/boot-guards.ts'
import { type BootedProject, bootProject } from './boot.ts'
import {
  type ProjectVite,
  resolveProjectVite,
  startDevUi,
  type ViteDevServerLike,
} from './dev-ui.ts'
import { loadProject } from './project.ts'
import { isWildcardAddress, type RunningServer, type ServeOptions, serve } from './serve.ts'
import {
  configuredServerLimits,
  resolveServerLimits,
  ServerLimitError,
  type ServerLimits,
} from './server-limits.ts'

/** Options for {@link startServer}. */
export interface StartServerOptions {
  readonly root: string
  /** Default: `config/app.ts` `port`, else 3000. */
  readonly port?: number
  /** Default `127.0.0.1`. */
  readonly hostname?: string
  /** Override `APP_ENV`. */
  readonly env?: string
  /**
   * Serve the built UI from this folder next to the API. Default: `<root>/dist/web` when it
   * contains an `index.html` (the output of `node strut build`); `false` serves the API only.
   */
  readonly web?: string | false
  /**
   * Serve the UI through the project's own Vite (`node strut dev`): resolved from the project root, run
   * in middleware mode on this server, answering only requests the API does not own. Without a
   * `vite.config.*` or an installed `vite`, the API is served alone and an info line says why.
   * Default `false`.
   */
  readonly vite?: boolean
  /**
   * Applications only: boot even with `APP_DEBUG=true` and `APP_ENV=production` (the
   * `--force-debug` flag the `debug_in_production` hint names). Default `false`.
   */
  readonly forceDebug?: boolean
}

/** A served project. */
export interface StartedServer {
  readonly project: BootedProject
  readonly server: RunningServer
  stop(): Promise<void>
}

/** Boot the project and start listening. */
export async function startServer(options: StartServerOptions): Promise<StartedServer> {
  const loaded = await loadProject(options.root)
  const builtUi = join(options.root, 'dist', 'web')
  const web =
    options.web === false
      ? undefined
      : (options.web ?? ((await hasBuiltUi(builtUi)) ? builtUi : undefined))
  const devVite: ProjectVite | undefined = options.vite
    ? await resolveProjectVite(options.root)
    : undefined
  const viteReady = devVite?.status === 'ready' ? devVite : undefined
  const project = await bootProject(loaded, {
    ...(options.env ? { env: options.env } : {}),
    ...(web ? { web } : {}),
    ...(viteReady ? { uiFallthrough: true } : {}),
  })
  const logger = project.app.make(LoggerToken)
  reportDevVite(devVite, options.root, logger)
  let dev: ViteDevServerLike | undefined
  const appConfig = loaded.config['app'] as
    | { port?: number; publicUrl?: string; trustProxy?: TrustProxy; server?: unknown }
    | undefined
  let server: RunningServer
  try {
    // Hono receives the adapter's bindings as `c.env` (socket peer, resolved client address).
    server = await serve((request, bindings) => project.http.fetch(request, bindings), {
      port: options.port ?? appConfig?.port ?? 3000,
      ...(options.hostname ? { hostname: options.hostname } : {}),
      ...(appConfig?.publicUrl ? { publicUrl: appConfig.publicUrl } : {}),
      ...(appConfig?.trustProxy !== undefined ? { trustProxy: appConfig.trustProxy } : {}),
      limits: checkedServerLimits(appConfig?.server, (name) => process.env[name]),
      ...(viteReady
        ? viteHooks(options.root, viteReady, (started) => {
            dev = started
          })
        : {}),
      onError: (error) =>
        logger.error('Unhandled server error', {
          error: error instanceof Error ? error.message : String(error),
        }),
    })
  } catch (error) {
    await dev?.close().catch(() => undefined)
    await project.shutdown()
    throw error
  }
  logger.info('Server started', {
    ...serverStartedUrls(server, process.env['APP_URL']),
    env: project.env,
    ...(viteReady ? { ui: 'vite', vite: viteReady.entry } : web ? { ui: web } : {}),
  })
  warnAppUrlMismatch(logger, server, process.env['APP_URL'])
  let stopping: Promise<void> | undefined
  return {
    project,
    server,
    stop: () => {
      stopping ??= (async () => {
        // Vite first: it closes its watcher and the HMR sockets the HTTP server no longer tracks.
        await dev?.close().catch(() => undefined)
        await server.close()
        await project.shutdown()
      })()
      return stopping
    },
  }
}

/** Options for {@link startApplication}. */
export interface StartApplicationOptions {
  readonly root: string
  /** Default: `config('app.port')`, else 3000. */
  readonly port?: number
  /**
   * The interface to bind. Default: `config('app.host')`, else `APP_HOST` (the generated Docker
   * compose file sets `APP_HOST=0.0.0.0` inside the container), else `127.0.0.1`.
   */
  readonly hostname?: string
  /** Load the app (default: import `bootstrap/app.ts`); tests pass an app they built. */
  readonly load?: (root: string) => Promise<Application>
  /** Boot even with APP_DEBUG=true in production (`--force-debug`). Default `false`. */
  readonly forceDebug?: boolean
  /**
   * Serve the built UI from this folder next to the API. Default: `<root>/dist/web` when it holds
   * an `index.html` (the output of `node strut build`); `false` serves the API only.
   */
  readonly web?: string | false
  /**
   * Serve the UI through the project's own Vite (`node strut dev`), on the same port, for the
   * requests the app does not answer. Without a `vite.config.*` or an installed `vite`, the API is
   * served alone and an info line says why. Default `false`.
   */
  readonly vite?: boolean
}

/** A served application. */
export interface StartedApplication {
  readonly app: Application
  readonly server: RunningServer
  stop(): Promise<void>
}

/**
 * Load `bootstrap/app.ts`, boot it (every boot check runs before the port opens, so a broken
 * route or a weak key never starts serving) and serve it. The adapter hands the app the socket
 * peer (`ip`: the app applies its own trusted proxies) and `waitUntil` (deferred work and
 * terminable middleware run after the response, and `stop()` waits for them within the grace
 * period). `stop()` drains the server, then shuts the app down.
 *
 * @example
 * const started = await startApplication({ root: process.cwd(), port: 8000 })
 * await stopOnSignals(started)
 */
export async function startApplication(
  options: StartApplicationOptions,
): Promise<StartedApplication> {
  const load =
    options.load ??
    (async (root: string) => (await import('../foundation/load.ts')).loadApplication(root))
  const app = await load(options.root)
  if (options.forceDebug === true) app.forceDebug()
  const builtUi = join(options.root, 'dist', 'web')
  const web =
    options.web === false || options.vite === true
      ? undefined
      : (options.web ?? ((await hasBuiltUi(builtUi)) ? builtUi : undefined))
  const devVite = options.vite === true ? await resolveProjectVite(options.root) : undefined
  const viteReady = devVite?.status === 'ready' ? devVite : undefined
  if (viteReady !== undefined) app.serveUi({ fallthrough: true })
  else if (web !== undefined) app.serveUi({ files: web })
  let servingWarnings: readonly string[] = []
  try {
    await app.boot()
    // Before the port opens: production with cookies that can't be Secure is refused
    // (`app_url_not_https`, framework#61, the 0.6 default); APP_REQUIRE_HTTPS=false starts with a
    // warning instead. No configured URL is `undefined`, so the refusal says "not set".
    servingWarnings = checkServeGuards({
      environment: app.environment,
      appUrl: configuredAppUrl(app.configRepository),
      requireHttps: requiresHttps(app.env('APP_REQUIRE_HTTPS')),
    })
  } catch (error) {
    // Close what the providers that did boot opened, so a failed start exits instead of hanging
    // on an open pool or timer (acceptance N-13).
    await app.shutdown().catch(() => undefined)
    throw error
  }
  const logger = app.make(LoggerToken)
  for (const line of servingWarnings) logger.warn(line)
  reportDevVite(devVite, options.root, logger)
  const configured = app.configRepository.has('app.port')
    ? Number(app.configRepository.get('app.port'))
    : undefined
  let dev: ViteDevServerLike | undefined
  let server: RunningServer
  try {
    const hostname = options.hostname ?? configuredHost(app)
    const limits = appServerLimits(app)
    server = await serve(
      (request, bindings) =>
        app.handle(request, {
          ...(bindings.ip === undefined ? {} : { ip: bindings.ip }),
          waitUntil: bindings.waitUntil,
        }),
      {
        port: options.port ?? (Number.isInteger(configured) ? (configured as number) : 3000),
        ...(hostname === undefined ? {} : { hostname }),
        limits,
        ...(viteReady
          ? viteHooks(options.root, viteReady, (started) => {
              dev = started
            })
          : {}),
        onError: (error) =>
          logger.error('Unhandled server error', {
            error: error instanceof Error ? error.message : String(error),
          }),
      },
    )
  } catch (error) {
    await dev?.close().catch(() => undefined)
    await app.shutdown()
    throw error
  }
  logger.info('Server started', {
    ...serverStartedUrls(server, app.env('APP_URL')),
    env: app.environment,
    ...(viteReady ? { ui: 'vite', vite: viteReady.entry } : web ? { ui: web } : {}),
  })
  warnAppUrlMismatch(logger, server, app.env('APP_URL'))
  let stopping: Promise<void> | undefined
  return {
    app,
    server,
    stop: () => {
      stopping ??= (async () => {
        // Vite first: it closes its watcher and the HMR sockets the HTTP server no longer tracks.
        await dev?.close().catch(() => undefined)
        await server.close()
        await app.shutdown()
      })()
      return stopping
    },
  }
}

/**
 * The adapter hooks that mount the project's Vite on the app's own server: `prepare` starts it in
 * middleware mode (HMR on the same port) and `fallback` hands it the UI requests the app marked.
 */
function viteHooks(
  root: string,
  vite: Extract<ProjectVite, { status: 'ready' }>,
  started: (dev: ViteDevServerLike) => void,
): Pick<ServeOptions, 'prepare' | 'fallback'> {
  let dev: ViteDevServerLike | undefined
  return {
    prepare: async (httpServer: Server) => {
      dev = await startDevUi({
        root,
        vite: vite.vite,
        configFile: vite.configFile,
        server: httpServer,
      })
      started(dev)
    },
    fallback: (req, res, next) => {
      if (dev) dev.middlewares(req, res, next)
      else next()
    },
  }
}

/** Say why `node strut dev` serves the API alone (no Vite config, or Vite not installed). */
function reportDevVite(devVite: ProjectVite | undefined, root: string, logger: Logger): void {
  if (devVite?.status === 'no-config')
    logger.info('No vite.config.* in the project: serving the API only')
  else if (devVite?.status === 'not-installed')
    logger.info('Found a Vite config but "vite" is not installed: serving the API only', {
      configFile: devVite.configFile,
      hint: `install the project dependencies (${installCommand(detectPackageManager(root))})`,
    })
}

/**
 * The server limits an application configured (`config('app.server')`, else the
 * `SERVER_*` variables; `server-limits.ts`), checked before the port opens. A value that is not
 * a whole number stops the start with `invalid_server_limit` naming the key, because a typo must
 * never silently remove a limit.
 *
 * @example
 * appServerLimits(app) // { maxConnections: 4096 } with SERVER_MAX_CONNECTIONS=4096
 */
export function appServerLimits(app: Pick<Application, 'configRepository' | 'env'>): ServerLimits {
  const config = app.configRepository.has('app.server')
    ? app.configRepository.get('app.server')
    : undefined
  return checkedServerLimits(config, (name) => app.env(name))
}

/**
 * The configured server limits (`config.app.server`, else the `SERVER_*` variables), checked:
 * one path for applications and `strutvane.config.ts` projects, so both stop the start with
 * `BootError('invalid_server_limit')` and its hint (exit code 3 in the CLI) instead of a bare
 * `ServerLimitError`.
 *
 * @example
 * checkedServerLimits(undefined, (name) => process.env[name]) // {} when nothing is set
 */
export function checkedServerLimits(
  config: unknown,
  env: (name: string) => string | undefined,
): ServerLimits {
  try {
    const limits = configuredServerLimits(config, env)
    resolveServerLimits(limits)
    return limits
  } catch (error) {
    if (!(error instanceof ServerLimitError)) throw error
    throw new BootError(
      'invalid_server_limit',
      error.message,
      'Set it in .env (SERVER_HEADERS_TIMEOUT_MS, SERVER_REQUEST_TIMEOUT_MS, SERVER_MAX_HEADERS, SERVER_MAX_CONNECTIONS) or config/app.ts server, as a whole number; 0 turns a limit off.',
    )
  }
}

/** A plain host name (`localhost`, `app.internal`): letters, digits, dots and hyphens. */
const BIND_NAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

/**
 * The interface to bind when no `--host` was given: `config('app.host')`, else the `APP_HOST`
 * environment variable, else `undefined` (the adapter's `127.0.0.1`). Inside a container the
 * server must listen on every interface (`0.0.0.0`) or the published port reaches nothing; the
 * trusted-hosts check still refuses any `Host` that is not loopback, the `APP_URL` host or a
 * configured trusted host, so a wider bind never widens which names the app answers to.
 *
 * @example
 * configuredHost(app) // '0.0.0.0' with APP_HOST=0.0.0.0
 */
export function configuredHost(
  app: Pick<Application, 'configRepository' | 'env'>,
): string | undefined {
  const fromConfig = app.configRepository.has('app.host')
    ? app.configRepository.get('app.host')
    : undefined
  const raw = typeof fromConfig === 'string' ? fromConfig : app.env('APP_HOST')
  const value = raw?.trim() ?? ''
  if (value === '') return undefined
  if (isIP(value) !== 0 || BIND_NAME.test(value)) return value
  throw new BootError(
    'invalid_app_host',
    `APP_HOST (or config app.host) is "${value.slice(0, 64)}", which is not an address to listen on.`,
    'Use an IP address such as 127.0.0.1 (this machine only) or 0.0.0.0 (every interface, for containers), or a host name such as localhost.',
  )
}

/**
 * Start whatever lives at `options.root`: an application when it has `bootstrap/app.ts` and no
 * `strutvane.config.ts`, else a `strutvane.config.ts` project.
 *
 * @example
 * const started = await startProject({ root: process.cwd() })
 */
export function startProject(
  options: StartServerOptions,
): Promise<StartedServer | StartedApplication> {
  if (isApplicationProject(options.root))
    return startApplication({
      root: options.root,
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
      ...(options.forceDebug === true ? { forceDebug: true } : {}),
      ...(options.web === undefined ? {} : { web: options.web }),
      ...(options.vite === true ? { vite: true } : {}),
    })
  return startServer(options)
}

/**
 * Is the project at `root` an application (`bootstrap/app.ts`, no `strutvane.config.ts`)? One
 * rule for `start`, `dev` and `build`, so they never disagree about which loader to use.
 *
 * @example
 * isApplicationProject(process.cwd()) // true for an app made by create-strutvane 0.2
 */
export function isApplicationProject(root: string): boolean {
  return hasBootstrapApp(root) && !existsSync(join(root, 'strutvane.config.ts'))
}

/**
 * The URL to show people when the server starts: the address that works in a browser, sign-in
 * included. One rule for `node strut dev` and `node strut start` (D-14, framework#127):
 *
 * - **A wildcard bind** (`0.0.0.0` or `::`, as `APP_HOST=0.0.0.0` does inside a Docker container):
 *   nobody can open `http://0.0.0.0:3002` from Windows, so it is `APP_URL` when that is an absolute
 *   http(s) URL (the address the app is published at, port included), else
 *   `http://localhost:<port>`.
 * - **A loopback bind** (`127.0.0.1`, `[::1]`, `localhost`) when `APP_URL` is a plain-http loopback
 *   URL on the same port: `APP_URL`. Both spellings reach the same server, but sign-in and every
 *   other cookie-carrying write accept only `APP_URL`'s origin (auth compares `Origin` with it), so
 *   printing `http://127.0.0.1:3000` for an app whose `APP_URL` is `http://localhost:3000` handed
 *   people a link whose sign-in failed with 403 (acceptance A-05).
 * - **Anything else** (another port, another host, https): the listening URL, unchanged;
 *   {@link appUrlMismatch} says why sign-in will be refused there.
 *
 * Only the origin and path of `APP_URL` are shown: user info, query and fragment are dropped, so
 * a credential pasted into it is never printed.
 *
 * @example
 * browsableUrl({ url: 'http://0.0.0.0:3002', port: 3002 }, 'http://localhost:8080')   // 'http://localhost:8080'
 * browsableUrl({ url: 'http://[::]:3002', port: 3002 }, undefined)                 // 'http://localhost:3002'
 * browsableUrl({ url: 'http://127.0.0.1:3000', port: 3000 }, 'http://localhost:3000') // 'http://localhost:3000'
 * browsableUrl({ url: 'http://127.0.0.1:3000', port: 3000 }, 'https://app.test')     // 'http://127.0.0.1:3000'
 */
export function browsableUrl(
  server: Pick<RunningServer, 'url' | 'port'>,
  appUrl: string | undefined,
): string {
  if (!URL.canParse(server.url)) return server.url
  const bound = new URL(server.url)
  const configured = httpAppUrl(appUrl)
  if (isWildcardAddress(bound.hostname))
    return configured === undefined ? `http://localhost:${server.port}` : shownUrl(configured)
  if (configured !== undefined && sameLoopbackServer(bound, configured, server.port))
    return shownUrl(configured)
  return server.url
}

/**
 * A warning for the "Server started" log when this is a local setup (`APP_URL` a plain-http
 * loopback URL) and the printed URL is not `APP_URL`'s origin, else `undefined`. Why: auth
 * accepts a sign-in only from a page at `APP_URL`'s origin or the address it posts to, so after
 * `--port 3100` with `APP_URL` still on 3000 the UI's sign-in is refused with 403; this names the
 * fix before anyone tries. Never for an https or non-loopback `APP_URL`: that is a proxy in front
 * (production behind nginx binds `127.0.0.1` on purpose), and advice to point `APP_URL` at a
 * plain-http loopback address there would make the session cookie lose `Secure`. Never for a
 * wildcard bind either: inside a container the published port legitimately differs.
 *
 * @example
 * appUrlMismatch({ url: 'http://127.0.0.1:3100', port: 3100 }, 'http://localhost:3000')
 * // 'APP_URL is http://localhost:3000, but this server listens on http://127.0.0.1:3100: …'
 */
export function appUrlMismatch(
  server: Pick<RunningServer, 'url' | 'port'>,
  appUrl: string | undefined,
): string | undefined {
  if (!URL.canParse(server.url)) return undefined
  const bound = new URL(server.url)
  if (isWildcardAddress(bound.hostname)) return undefined
  const configured = httpAppUrl(appUrl)
  if (
    configured === undefined ||
    configured.protocol !== 'http:' ||
    !isLoopbackHost(configured.hostname)
  )
    return undefined
  if (sameLoopbackServer(bound, configured, server.port)) return undefined
  // `localhost` names a loopback bind of any spelling (sameLoopbackServer); `[::1]` only itself.
  const suggested = bound.hostname === '[::1]' ? bound.origin : `http://localhost:${server.port}`
  return `APP_URL is ${configured.origin}, but this server listens on ${bound.origin}: sign-in from the page you open is refused (403) unless it is at APP_URL. Set APP_URL=${suggested} in .env, or start the server on APP_URL's port.`
}

/** {@link portFlagAppUrl}'s result: the run's `APP_URL` and the one line that says so. */
export interface PortFlagAppUrl {
  /** `APP_URL` for this run: `.env`'s value with `--port`'s port (origin and path only). */
  readonly appUrl: string
  /** What changed and why, for the dev command's output. `.env` itself is never written. */
  readonly notice: string
}

/**
 * The `APP_URL` a local `node strut dev --port N` run uses, or `undefined` to keep `.env`'s.
 * Why (framework#128): sign-in and every other cookie-carrying write accept only `APP_URL`'s
 * origin, so `--port 3100` with `APP_URL=http://localhost:3000` served a UI whose sign-in failed
 * with 403. The Docker path already moves `APP_URL` with the port (the skeleton's `strut.js`);
 * this is the same rule for the no-Docker run, for that process only.
 *
 * It moves only a plain-http loopback `APP_URL` (the local setup the skeleton writes), keeping its
 * host form and path, and only when `APP_ENV=local` and the server binds a loopback address. An
 * https or custom-host `APP_URL` is a proxy in front and is never rewritten; a wildcard bind is a
 * container, whose published port legitimately differs from the one it listens on.
 *
 * @example
 * portFlagAppUrl({ environment: 'local', host: '127.0.0.1', appUrl: 'http://localhost:3000', port: 3100 })
 * // { appUrl: 'http://localhost:3100', notice: '--port 3100: this run uses APP_URL=http://localhost:3100 …' }
 */
export function portFlagAppUrl(input: {
  readonly environment: string | undefined
  readonly host: string
  readonly appUrl: string | undefined
  readonly port: number
}): PortFlagAppUrl | undefined {
  if (input.environment !== 'local' || !isLoopbackHost(input.host)) return undefined
  const configured = httpAppUrl(input.appUrl)
  if (
    configured === undefined ||
    configured.protocol !== 'http:' ||
    !isLoopbackHost(configured.hostname)
  )
    return undefined
  const configuredPort = configured.port === '' ? 80 : Number(configured.port)
  if (configuredPort === input.port) return undefined
  const moved = new URL(shownUrl(configured))
  moved.port = String(input.port)
  const appUrl = shownUrl(moved)
  return {
    appUrl,
    notice: `--port ${input.port}: this run uses APP_URL=${appUrl} (APP_URL in .env is ${configured.origin}), so sign-in works on this port. .env is unchanged.`,
  }
}

/** `APP_URL` as a URL when it is an absolute http(s) URL, else `undefined`. */
function httpAppUrl(appUrl: string | undefined): URL | undefined {
  const configured = appUrl?.trim() ?? ''
  if (!URL.canParse(configured)) return undefined
  const parsed = new URL(configured)
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined
}

/** Origin and path only: never user info, a query or a fragment someone put in `APP_URL`. */
function shownUrl(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * `true` when a loopback bind and a plain-http loopback `APP_URL` name the same server: same
 * port, and the same host, or `APP_URL` says `localhost` (the name the skeleton writes, which the
 * browser resolves to this machine's loopback). Two different addresses (`127.0.0.1` and `[::1]`)
 * are never the same: another local process can listen on the other family's port. https is
 * excluded: this server speaks plain http, so an https `APP_URL` is a proxy in front.
 */
function sameLoopbackServer(bound: URL, configured: URL, port: number): boolean {
  if (configured.protocol !== 'http:') return false
  if (!isLoopbackHost(bound.hostname) || !isLoopbackHost(configured.hostname)) return false
  const host = configured.hostname.toLowerCase()
  if (host !== 'localhost' && host !== bound.hostname.toLowerCase()) return false
  const configuredPort = configured.port === '' ? 80 : Number(configured.port)
  return configuredPort === port
}

/** The "Server started" log fields: the URL to open, plus the bind address when it differs. */
function serverStartedUrls(
  server: RunningServer,
  appUrl: string | undefined,
): { url: string; listen?: string } {
  const url = browsableUrl(server, appUrl)
  return url === server.url ? { url } : { url, listen: server.url }
}

/** Log {@link appUrlMismatch}'s warning, when there is one, right after "Server started". */
function warnAppUrlMismatch(
  logger: Logger,
  server: RunningServer,
  appUrl: string | undefined,
): void {
  const warning = appUrlMismatch(server, appUrl)
  if (warning !== undefined) logger.warn(warning)
}

/**
 * {@link browsableUrl} for a started project: `APP_URL` comes from the application's environment
 * (`.env` and the process), or, for a `strutvane.config.ts` project, from the process environment
 * its loader filled from `.env`.
 *
 * @example
 * process.stdout.write(`Strutvane dev server: ${startedUrl(started)}\n`)
 */
export function startedUrl(started: StartedServer | StartedApplication): string {
  const appUrl = 'project' in started ? process.env['APP_URL'] : started.app.env('APP_URL')
  return browsableUrl(started.server, appUrl)
}

/** The environment a started server runs in (for the "Listening on …" line). */
export function startedEnv(started: StartedServer | StartedApplication): string {
  return 'project' in started ? started.project.env : started.app.environment
}

/** Why the server stopped (see {@link stopOnSignals}). */
export type StopReason = 'SIGINT' | 'SIGTERM' | 'shutdown-message'

/**
 * The IPC message that asks for a graceful shutdown (the PM2 convention). On Windows an external
 * `SIGTERM` terminates the process without running any handler (ADR-0015), so process managers
 * and `node strut` that start the app with an IPC channel send this message instead.
 */
export const SHUTDOWN_MESSAGE = 'shutdown'

/** Where signals and IPC messages come from (the process; replaceable in tests). */
export interface ShutdownSource {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  on(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
  /** Present when the process has an IPC channel (started with `fork` or `stdio: 'ipc'`). */
  readonly send?: unknown
}

/** Exit code for a stop reason: 128 + the signal number (143 for SIGTERM), 0 for a request. */
export function exitCodeForStop(reason: StopReason): number {
  return reason === 'SIGTERM' ? 143 : reason === 'SIGINT' ? 130 : 0
}

/**
 * Stop gracefully on SIGINT/SIGTERM, or on the {@link SHUTDOWN_MESSAGE} IPC message when the
 * process has an IPC channel. Resolves with the reason once stopped (in-flight requests drained,
 * providers shut down). A failing stop is logged, never swallowed. After the first trigger the
 * listeners are removed, so a second Ctrl+C or SIGTERM gets Node's default: exit immediately.
 */
export function stopOnSignals(
  started: StartedServer | StartedApplication,
  options: { readonly source?: ShutdownSource } = {},
): Promise<StopReason> {
  const source: ShutdownSource = options.source ?? process
  const ipc = typeof source.send === 'function'
  return new Promise((resolve) => {
    const onSigint = (): void => trigger('SIGINT')
    const onSigterm = (): void => trigger('SIGTERM')
    const onMessage = (message: unknown): void => {
      if (message === SHUTDOWN_MESSAGE) trigger('shutdown-message')
    }
    const trigger = (reason: StopReason): void => {
      source.off('SIGINT', onSigint)
      source.off('SIGTERM', onSigterm)
      if (ipc) source.off('message', onMessage)
      started.stop().then(
        () => resolve(reason),
        (error: unknown) => {
          try {
            const app = 'project' in started ? started.project.app : started.app
            app.make(LoggerToken).error('Graceful shutdown failed', { error })
          } catch {
            // The logger itself is gone: the exit code still reports the stop.
          }
          resolve(reason)
        },
      )
    }
    source.on('SIGINT', onSigint)
    source.on('SIGTERM', onSigterm)
    if (ipc) source.on('message', onMessage)
  })
}
