/**
 * Ending a child process and everything it started: the one implementation behind the scheduler's
 * timeouts and any package that runs programs (backup's `pg_dump`, agent-tools' `node strut`),
 * which used to carry their own copies (RFC-0029 §5.2).
 *
 * A shared leaf: it imports only Node built-ins and `system-tool.ts` (another leaf), so every layer
 * may use it and `/core` stays free of `node:child_process`.
 *
 * @module
 */
import { type ChildProcess, execFile } from 'node:child_process'
import { windowsSystemTool } from './system-tool.ts'

/** Options for {@link killProcessTree}. */
export interface KillProcessTreeOptions {
  /** How long after SIGTERM to wait before SIGKILL. Default 5000 ms. */
  readonly graceMs?: number
}

/** Default SIGTERM → SIGKILL grace. */
export const DEFAULT_KILL_GRACE_MS = 5_000

/** How often to check whether the tree is gone during the grace period. */
const POLL_MS = 50

/**
 * Stop `child` and everything it started. POSIX signals the child's process group, so spawn it
 * with `detached: true` (it then leads one); a child that leads no group is signalled alone.
 * Windows has no signals: `taskkill /T /F` ends the whole tree at once, run without a shell from
 * the system folder (a bare name would be looked up in the working directory first).
 *
 * SIGTERM first; then, after `graceMs`, SIGKILL to whatever is left of the group, including a
 * grandchild that ignored SIGTERM after its parent exited. Best effort and idempotent: it never
 * throws, a child that already exited or never started is not an error, and calling it twice is
 * safe. It resolves once the tree is gone or the grace period is over (after the SIGKILL is sent);
 * callers keep their own timeouts.
 *
 * **A child that already exited gets no signal at all**, not even to its old group: once Node has
 * reaped it, its id may belong to another process (or group) of the machine. Group signals are
 * only sent after a SIGTERM that reached the child while it was alive (the group then still has
 * the id). So call it while the child runs, and clear your timer when the child exits.
 *
 * @example
 * const child = spawn('pg_dump', args, { detached: process.platform !== 'win32' })
 * const timer = setTimeout(() => void killProcessTree(child, { graceMs: 2_000 }), 60_000)
 * child.once('exit', () => clearTimeout(timer))
 */
export async function killProcessTree(
  child: ChildProcess,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  const pid = child.pid
  // Never started, or already exited: its id may now be another process's, so signal nothing.
  if (pid === undefined || !running(child)) return
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_KILL_GRACE_MS)
  try {
    if (process.platform === 'win32') {
      await taskkill(pid)
      // taskkill unavailable or refused: end the direct child at least. Never retry taskkill by
      // bare name: that would bring back the working-directory lookup the absolute path avoids.
      if (running(child)) child.kill('SIGTERM')
      await waitFor(() => running(child), graceMs)
      if (running(child)) child.kill('SIGKILL')
      return
    }
    // The SIGTERM reaches the group while the child (its leader) is alive, so the group id is
    // still this tree's; it stays so while any member is left, which is all the poll watches.
    if (!signalTree(child, pid, 'SIGTERM')) {
      // The child leads no group (not spawned `detached`), so it got the SIGTERM alone. It still
      // gets the SIGKILL after the grace, as promised above; only its own descendants are out of
      // reach, which is why callers should spawn it `detached`.
      await waitFor(() => running(child), graceMs)
      if (running(child)) child.kill('SIGKILL')
      return
    }
    await waitFor(() => running(child) || groupAlive(pid), graceMs)
    if (running(child) || groupAlive(pid)) signalTree(child, pid, 'SIGKILL')
  } catch {
    // Best effort: the process may be gone, or the platform may refuse; never throw.
  }
}

/** Has the child neither exited nor been ended by a signal (as far as Node has seen)? */
function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/**
 * POSIX: signal the group the child leads; fall back to the child alone. `true` when the group
 * was signalled (it leads one, so later group checks are about this tree), `false` otherwise.
 */
function signalTree(child: ChildProcess, pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    if (running(child)) child.kill(signal)
    return false
  }
}

/**
 * POSIX: does any process of the group `pid` leads still exist? Signal 0 checks without sending;
 * `EPERM` means it exists but belongs to someone else (count it as alive: fail closed).
 */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Windows: `taskkill /pid <pid> /T /F` by absolute path; resolves when it finishes, never rejects. */
function taskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile(
        windowsSystemTool('taskkill.exe'),
        ['/pid', String(pid), '/T', '/F'],
        { windowsHide: true },
        () => resolve(),
      )
    } catch {
      resolve()
    }
  })
}

/** Wait until `alive()` is false or `ms` has passed, checking every {@link POLL_MS}. */
async function waitFor(alive: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (alive() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, deadline - Date.now())))
}
