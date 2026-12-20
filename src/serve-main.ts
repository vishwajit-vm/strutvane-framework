/**
 * Process entry for `node strut dev`:
 * `node --watch-path=… serve-main.mjs <root> <port> <host> [--force-debug] [--allow-http]`.
 * Node restarts this process when project files change (Vite, mounted inside it, watches `web/`
 * itself and hot-reloads the UI without a restart).
 *
 * @module
 */
import { ServerListenError } from './runtime/serve.ts'
import { startedUrl, startProject, stopOnSignals } from './runtime/server.ts'

const [root = process.cwd(), port, hostname, ...switches] = process.argv.slice(2)
try {
  const started = await startProject({
    root,
    // The dev UI comes from the project's Vite (same port, HMR); a stale dist/web from an
    // earlier build must not shadow it.
    web: false,
    vite: true,
    ...(port ? { port: Number(port) } : {}),
    ...(hostname ? { hostname } : {}),
    ...(switches.includes('--force-debug') ? { forceDebug: true } : {}),
    ...(switches.includes('--allow-http') ? { allowHttp: true } : {}),
  })
  // A wildcard bind (APP_HOST=0.0.0.0 in Docker) is shown as APP_URL or localhost (D-14).
  process.stdout.write(`Strutvane dev server: ${startedUrl(started)}\n`)
  await stopOnSignals(started)
} catch (error) {
  // A port clash after a restart is a configuration problem: say so plainly, no stack trace.
  const text =
    error instanceof ServerListenError
      ? error.message
      : error instanceof Error
        ? (error.stack ?? error.message)
        : String(error)
  process.stderr.write(`${text}\n`)
  process.exitCode = 1
}
