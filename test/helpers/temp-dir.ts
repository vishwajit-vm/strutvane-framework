/**
 * Temporary folders for tests that are removed even when a test fails.
 *
 * Why: a test that makes a folder under `os.tmpdir()` and removes it at the end of its own body
 * leaks it on every failure, and a plain `rmSync` in a hook leaks it whenever Windows still holds a
 * file in it for a moment (a SQLite handle, a log stream, an antivirus scan): the call throws
 * `EBUSY`/`EPERM`, the hook fails and the rest of the list is never reached. Developer machines
 * collected thousands of such folders. So every folder made here is tracked and removed:
 *
 * - after the test file that imported this module (an `afterAll` registered when the module is
 *   evaluated: Vitest isolates each test file, so each file gets its own hook, and because it is
 *   registered before the file's own hooks it runs after them, once connections are closed);
 * - with retries ({@link REMOVE_OPTIONS}), one folder failing never stopping the others;
 * - and, for a folder that still could not be removed, once more when the worker process exits.
 *
 * Only for Vitest test files and test helpers: importing it registers a Vitest hook.
 *
 * @example
 * import { makeTempDir } from '../helpers/temp-dir.ts'
 *
 * test('writes the file', () => {
 *   const root = makeTempDir('sv-example-') // removed after this file, pass or fail
 *   writeFileSync(join(root, 'a.txt'), 'a')
 * })
 *
 * @module
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

/**
 * How every test folder is removed: recursively, ignoring a folder that is already gone, and
 * retrying for about half a second because Windows may still hold a file in it briefly.
 */
export const REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
} as const

/**
 * The folders not removed yet, shared by every copy of this module in the process (Vitest
 * evaluates it once per test file), so the exit backstop below is registered only once.
 */
interface TempDirState {
  readonly pending: Set<string>
  exitHookRegistered: boolean
}

const STATE_KEY = Symbol.for('strutvane.test.temp-dirs')

function state(): TempDirState {
  const holder = globalThis as typeof globalThis & { [STATE_KEY]?: TempDirState }
  let current = holder[STATE_KEY]
  if (current === undefined) {
    current = { pending: new Set(), exitHookRegistered: false }
    holder[STATE_KEY] = current
  }
  if (!current.exitHookRegistered) {
    current.exitHookRegistered = true
    // A last chance for folders a hook could not remove (still locked then): `exit` handlers must
    // be synchronous, which `rmSync` is. One attempt each, without the retry delays, so a worker
    // never lingers at exit; nothing can be reported from here, so failures are quiet.
    process.once('exit', () => {
      for (const dir of current.pending) tryRemove(dir, EXIT_REMOVE_OPTIONS)
    })
  }
  return current
}

/** This file's folders: removed in its `afterAll` (the process-wide set keeps the leftovers). */
const ownDirs = new Set<string>()

afterAll(() => {
  for (const dir of ownDirs) {
    if (tryRemove(dir)) state().pending.delete(dir)
  }
  ownDirs.clear()
})

/** The exit backstop's single attempt (see `state`). */
const EXIT_REMOVE_OPTIONS = { recursive: true, force: true } as const

/** Remove `dir` (with retries by default); `true` when it is gone. Never throws. */
function tryRemove(
  dir: string,
  options: typeof REMOVE_OPTIONS | typeof EXIT_REMOVE_OPTIONS = REMOVE_OPTIONS,
): boolean {
  try {
    rmSync(dir, options)
    return true
  } catch {
    return false
  }
}

/**
 * Create a fresh, empty folder under `os.tmpdir()` (or `parent`) whose name starts with `prefix`,
 * and remove it after the current test file, whether its tests pass or fail.
 *
 * @param prefix - the start of the folder's name, e.g. `'sv-orm-errors-'`: it says which suite
 *   left a folder behind if one ever survives.
 * @param parent - where to create it; defaults to `os.tmpdir()`.
 * @returns the folder's absolute path.
 *
 * @example
 * const root = makeTempDir('sv-app-')
 */
export function makeTempDir(prefix: string, parent: string = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix))
  track(dir)
  return dir
}

/**
 * Track a folder made some other way (a fixed name under `os.tmpdir()`, say) so it is removed
 * after the current test file like those from {@link makeTempDir}.
 *
 * @example
 * const dir = trackTempDir(join(tmpdir(), `sv-upload-${process.pid}`))
 * mkdirSync(dir, { recursive: true })
 */
export function trackTempDir(dir: string): string {
  track(dir)
  return dir
}

/**
 * Remove a tracked folder now (for a test that must prove something about a missing folder, or
 * frees disk early). Never throws: a folder still locked stays tracked and is retried after the
 * file and at exit.
 *
 * @returns `true` when the folder is gone.
 */
export function removeTempDir(dir: string): boolean {
  if (!tryRemove(dir)) return false
  ownDirs.delete(dir)
  state().pending.delete(dir)
  return true
}

function track(dir: string): void {
  ownDirs.add(dir)
  state().pending.add(dir)
}
