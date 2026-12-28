/**
 * Running one piece of scheduled work: a child process, or a function in this process, each with
 * an optional timeout. Neither ever rejects: every failure (a program that doesn't exist, EMFILE,
 * a throwing callback, a timeout) comes back as a result, so one bad task can't stop the others
 * or crash `schedule:run`.
 *
 * Child processes are spawned **without a shell**, with arguments as an array: nothing in a task's
 * arguments is ever interpreted (no globbing, no `;`, no `$()`).
 *
 * @module
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import type { WriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { openRegularFile } from '../support/safe-file.ts'
import { windowsSystemTool } from './system-tool.ts'
import type { OutputTarget } from './task.ts'

/**
 * A program to run.
 *
 * @example
 * const spec: ProcessSpec = { file: process.execPath, args: ['strut.js', 'reports:send'], cwd: root }
 */
export interface ProcessSpec {
  readonly file: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
}

/** Options for {@link runProcess}. */
export interface ProcessRunOptions {
  /** After this long, SIGTERM; after {@link killGraceMs} more, SIGKILL. */
  readonly timeoutMs?: number
  /** Between SIGTERM and SIGKILL (default 10 s). */
  readonly killGraceMs?: number
  /** Also stream the output to this file. */
  readonly output?: OutputTarget
  /** How much of the output to keep in memory for logs and hooks (default 4 KB, the tail). */
  readonly captureBytes?: number
  /**
   * After the process exits, how long to wait for its pipes to close (default 2 s). A detached
   * grandchild that inherited them keeps them open; past this the run ends anyway. Internal: tests
   * widen it so "a timeout after the exit is no timeout" doesn't depend on machine load.
   */
  readonly pipeDrainMs?: number
}

/**
 * How a child process ended.
 *
 * @example
 * const result: ProcessResult = { exitCode: 0, signal: null, timedOut: false, output: 'done\n' }
 */
export interface ProcessResult {
  /** `null` when it was ended by a signal or never started. */
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly timedOut: boolean
  /** Set when the program couldn't start or its pipes failed (`ENOENT`, `EACCES`, `EMFILE`). */
  readonly error?: { readonly code: string; readonly message: string }
  /**
   * Set when the output file couldn't be opened (the run itself goes on): a permission problem,
   * or a symbolic link or non-regular file in its place (`file_is_symlink`, `file_not_regular`).
   */
  readonly outputError?: { readonly code: string; readonly message: string }
  /** The tail of stdout and stderr, interleaved as they arrived. */
  readonly output: string
}

/** Default SIGTERM → SIGKILL grace. */
export const DEFAULT_KILL_GRACE_MS = 10_000

/** Default output kept in memory. */
export const DEFAULT_CAPTURE_BYTES = 4096

/** After `exit`, how long to wait for the pipes to close (a grandchild may hold them open). */
const PIPE_DRAIN_MS = 2000

/** Keeps the last `limit` bytes of a stream of chunks. */
class Tail {
  readonly #limit: number
  #chunks: Buffer[] = []
  #size = 0

  constructor(limit: number) {
    this.#limit = Math.max(0, limit)
  }

  push(chunk: Buffer): void {
    if (this.#limit === 0) return
    this.#chunks.push(chunk)
    this.#size += chunk.length
    while (this.#size - (this.#chunks[0]?.length ?? 0) >= this.#limit && this.#chunks.length > 1) {
      this.#size -= this.#chunks[0]?.length ?? 0
      this.#chunks.shift()
    }
  }

  toString(): string {
    const all = Buffer.concat(this.#chunks)
    let start = all.length > this.#limit ? all.length - this.#limit : 0
    // Don't start in the middle of a UTF-8 character (continuation bytes are 10xxxxxx).
    while (start > 0 && start < all.length && ((all[start] ?? 0) & 0xc0) === 0x80) start++
    return all.subarray(start).toString('utf8')
  }
}

/** The output file's stream, or why there is none. */
interface OpenedOutput {
  readonly stream?: WriteStream
  readonly error?: { readonly code: string; readonly message: string }
}

/** How to fix a refused output file: part of the error message. */
const OUTPUT_FILE_HINT =
  'Replace it with a regular file (or remove it), or send the output to another path.'

/**
 * Open the task's output file. Never rejects: a full disk or a permission problem must not stop
 * the run (its outcome is decided by the process, and the logs still get the output tail). The
 * file is opened through `support/safe-file.ts`: a symbolic link or anything but a regular file in
 * its place is refused, and `sendOutputTo` empties the file only after those checks.
 */
async function openOutput(target: OutputTarget | undefined): Promise<OpenedOutput> {
  if (target === undefined) return {}
  try {
    await mkdir(dirname(target.path), { recursive: true })
    const handle = await openRegularFile(target.path, target.append ? 'append' : 'truncate', {
      label: 'task output file',
      hint: OUTPUT_FILE_HINT,
    })
    const stream = handle.createWriteStream()
    stream.on('error', () => undefined)
    return { stream }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return {
      error: {
        code: typeof code === 'string' ? code : 'output_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

function closeOutput(stream: WriteStream | undefined): Promise<void> {
  if (stream === undefined || stream.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    stream.end(() => resolve())
    stream.once('error', () => resolve())
  })
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'spawn_failed'
}

/**
 * Run a program to completion (or its timeout). Never rejects.
 *
 * @example
 * const result = await runProcess({ file: 'pg_dump', args: ['--file', 'b.sql'], cwd: root }, { timeoutMs: 600_000 })
 */
export async function runProcess(
  spec: ProcessSpec,
  options: ProcessRunOptions = {},
): Promise<ProcessResult> {
  const tail = new Tail(options.captureBytes ?? DEFAULT_CAPTURE_BYTES)
  const opened = await openOutput(options.output)
  const output = opened.stream
  return new Promise<ProcessResult>((resolve) => {
    let timedOut = false
    let failure: { code: string; message: string } | undefined
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
    let settled = false
    const timers: NodeJS.Timeout[] = []
    const finish = (): void => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      void closeOutput(output).then(() =>
        resolve({
          exitCode: exit?.code ?? null,
          signal: exit?.signal ?? null,
          timedOut,
          ...(failure === undefined ? {} : { error: failure }),
          ...(opened.error === undefined ? {} : { outputError: opened.error }),
          output: tail.toString(),
        }),
      )
    }
    let child: ChildProcess
    try {
      child = spawn(spec.file, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // POSIX: its own process group, so a timeout stops everything it started
        // (`sh -c`, a backup script's workers), not only the direct child.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      failure = { code: errorCode(error), message: String((error as Error).message ?? error) }
      finish()
      return
    }
    const onData = (chunk: Buffer): void => {
      tail.push(chunk)
      output?.write(chunk)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (error) => {
      failure ??= { code: errorCode(error), message: error.message }
      // A child that never started emits `error` and nothing else.
      if (child.pid === undefined) finish()
    })
    child.on('exit', (code, signal) => {
      exit = { code, signal }
      // `close` follows once the pipes end; if a grandchild keeps them open, don't wait forever.
      const drain = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish()
      }, options.pipeDrainMs ?? PIPE_DRAIN_MS)
      timers.push(drain)
    })
    child.on('close', () => finish())
    if (options.timeoutMs !== undefined) {
      const term = setTimeout(() => {
        // Already exited (only its pipes are still open): not a timeout.
        if (exit !== undefined) return
        timedOut = true
        killTree(child, 'SIGTERM')
        const kill = setTimeout(() => {
          if (exit === undefined) killTree(child, 'SIGKILL')
        }, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
        timers.push(kill)
      }, options.timeoutMs)
      timers.push(term)
    }
  })
}

/**
 * Stop a child and everything it started. POSIX: signal its process group (it was spawned
 * `detached`, so it leads one). Windows has no signals: `taskkill /T /F` ends the whole tree at
 * once, run without a shell and by its absolute path (a bare name would be looked up in the task's
 * working directory first: see `system-tool.ts`). Errors are ignored: the process may already be
 * gone.
 */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    const taskkill = windowsSystemTool('taskkill.exe')
    execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // Fall back to the direct child if taskkill is unavailable. Never retry by bare name: that
      // would bring back the working-directory lookup the absolute path avoids.
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    })
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    child.kill(signal)
  }
}

/**
 * How an in-process run ended. `settled` resolves when the work really finished, which after a
 * timeout can be later than the result (JavaScript can't stop a function that ignores its
 * signal), or never.
 */
export interface InProcessResult {
  readonly ok: boolean
  readonly timedOut: boolean
  readonly error?: unknown
  readonly settled: Promise<void>
}

/**
 * Run `work` with an abort signal that fires after `timeoutMs`. Resolves when the work settles
 * or the timeout passes, whichever is first. Never rejects.
 *
 * @example
 * const result = await runInProcess((signal) => prune(signal), 60_000)
 */
export function runInProcess(
  work: (signal: AbortSignal) => unknown,
  timeoutMs?: number,
): Promise<InProcessResult> {
  const controller = new AbortController()
  let running: Promise<unknown>
  try {
    running = Promise.resolve(work(controller.signal))
  } catch (error) {
    running = Promise.reject(error)
  }
  const settled = running.then(
    () => undefined,
    () => undefined,
  )
  const outcome = running.then(
    (): InProcessResult => ({ ok: true, timedOut: false, settled }),
    (error: unknown): InProcessResult => ({ ok: false, timedOut: false, error, settled }),
  )
  if (timeoutMs === undefined) return outcome
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      controller.abort()
      resolve({ ok: false, timedOut: true, settled })
    }, timeoutMs)
    void outcome.then((result) => {
      clearTimeout(timer)
      resolve(result)
    })
  })
}
