/**
 * `node strut dev` restarting the server by **polling** instead of Node's `--watch-path`
 * (acceptance D-03, 2026-12-13). Node's watch mode relies on file-system events (inotify on
 * Linux); on a Docker Desktop bind mount from Windows or macOS those events never arrive, so in
 * Docker mode an edit, or the files `node strut migrate` writes, never restarted the server. The
 * generated compose file sets `STRUT_WATCH_POLLING=1` for exactly this; Vite (chokidar) already
 * polls there.
 *
 * **How:** every `intervalMs` the watched paths are walked and each file's size and mtime are
 * compared with the last walk. A change (a new, edited or removed file) restarts the child: it is
 * sent SIGTERM, and once it has exited (or after `graceMs`, SIGKILL) a new one starts. Several
 * files written at once (one `migrate`) give one restart, because a restart waits for the walk
 * after the last change to be quiet.
 *
 * **Like Node's watch mode:** a child that exits on its own (a crash, a syntax error) is not
 * restarted until a file changes, and the supervisor keeps running; it ends only when `signal`
 * aborts (Ctrl+C / SIGTERM), after stopping the child.
 *
 * **Cost:** the watched folders are the app's own (`app`, `bootstrap`, `config`, `routes`,
 * `.strutvane`, `.env`), never `node_modules`; symbolic links are not followed. A file that
 * vanishes during a walk counts as removed.
 *
 * @module
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `true` when the dev server must poll: `STRUT_WATCH_POLLING` is `1`, `true` or `yes` (any case).
 *
 * @example
 * usePollingWatch({ STRUT_WATCH_POLLING: '1' }) // true
 */
export function usePollingWatch(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env['STRUT_WATCH_POLLING']?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/** Each file under `paths` (files or folders), with a fingerprint that changes when it does. */
export function snapshotFiles(paths: readonly string[]): Map<string, string> {
  const files = new Map<string, string>()
  const visit = (path: string): void => {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      return // gone between the listing and the stat: a removal, seen as such
    }
    if (stat.isSymbolicLink()) return
    if (stat.isDirectory()) {
      let names: string[]
      try {
        names = readdirSync(path)
      } catch {
        return
      }
      for (const name of names) visit(join(path, name))
      return
    }
    if (stat.isFile()) files.set(path, `${stat.size}:${stat.mtimeMs}`)
  }
  for (const path of paths) visit(path)
  return files
}

/**
 * The first file that differs between two snapshots (added, changed or removed), or `undefined`.
 *
 * @example
 * changedFile(before, snapshotFiles(paths)) // '/srv/app/app/models/post.ts'
 */
export function changedFile(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string | undefined {
  for (const [file, print] of after) if (before.get(file) !== print) return file
  for (const file of before.keys()) if (!after.has(file)) return file
  return undefined
}

/** What {@link superviseWithPolling} runs and watches. */
export interface PollingSupervisorOptions {
  /** Arguments for `node` (the server entry and its arguments; no `--watch-path`). */
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  /** Absolute files and folders to watch. */
  readonly paths: readonly string[]
  /** Aborting stops the child and ends the supervisor (the dev command wires Ctrl+C/SIGTERM). */
  readonly signal: AbortSignal
  /** How often to walk the paths. Default 1000 ms. */
  readonly intervalMs?: number
  /** How long a stopping child may take before SIGKILL. Default 5000 ms. */
  readonly graceMs?: number
  /** Where restarts are reported. */
  readonly log?: (message: string) => void
  /** Starts the child; default `node <args>` with inherited stdio. Tests may pipe it. */
  readonly start?: (args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => ChildProcess
}

const startNode = (args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): ChildProcess =>
  spawn(process.execPath, [...args], { cwd, stdio: 'inherit', ...(env ? { env } : {}) })

/**
 * Run the dev server child and restart it whenever a watched file changes (see the module docs).
 * Resolves with the exit code to use: 130 after SIGINT-style aborts, 143 for SIGTERM (the abort
 * reason `'SIGTERM'`), the child's own code otherwise.
 *
 * @example
 * const code = await superviseWithPolling({ args: [main, root], cwd: root, paths, signal })
 */
export function superviseWithPolling(options: PollingSupervisorOptions): Promise<number> {
  const intervalMs = options.intervalMs ?? 1000
  const graceMs = options.graceMs ?? 5000
  const start = options.start ?? startNode
  const log = options.log ?? ((): void => undefined)
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    let lastExit = 0
    let snapshot = snapshotFiles(options.paths)
    let pending: string | undefined
    let restarting = false
    let finished = false

    const launch = (): void => {
      const current = start(options.args, options.cwd, options.env)
      child = current
      // A child that cannot start emits `error` (maybe without `exit`): treat it as exit 1.
      current.on('error', () => onExit(current, 1))
      current.on('exit', (code, signal) =>
        onExit(current, code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)),
      )
    }
    const onExit = (which: ChildProcess, code: number): void => {
      if (child !== which) return
      child = undefined
      lastExit = code
      if (finished || restarting) return
      log(`The server exited (code ${code}). Waiting for a file change before starting it again.`)
    }
    const stopChild = async (): Promise<void> => {
      const current = child
      if (current === undefined || current.exitCode !== null || current.signalCode !== null) return
      const exited = new Promise<void>((done) => current.once('exit', () => done()))
      current.kill('SIGTERM')
      const timer = setTimeout(() => current.kill('SIGKILL'), graceMs)
      await exited
      clearTimeout(timer)
    }
    const restart = async (file: string): Promise<void> => {
      restarting = true
      log(`Restarting: ${file} changed`)
      await stopChild()
      restarting = false
      if (!finished) launch()
    }
    const tick = (): void => {
      if (finished || restarting) return
      const next = snapshotFiles(options.paths)
      const changed = changedFile(snapshot, next)
      snapshot = next
      if (changed !== undefined) {
        // Wait for a quiet walk, so one migrate's many files give one restart.
        pending = changed
        return
      }
      if (pending !== undefined) {
        const file = pending
        pending = undefined
        void restart(file)
      }
    }
    const timer = setInterval(tick, intervalMs)
    const finish = async (): Promise<void> => {
      if (finished) return
      finished = true
      clearInterval(timer)
      options.signal.removeEventListener('abort', onAbort)
      await stopChild()
      const reason: unknown = options.signal.reason
      resolve(reason === 'SIGTERM' ? 143 : reason === 'SIGINT' ? 130 : lastExit)
    }
    const onAbort = (): void => void finish()
    if (options.signal.aborted) {
      void finish()
      return
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    launch()
  })
}
