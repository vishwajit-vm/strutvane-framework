/**
 * Node's on-disk compile cache for the CLI (issue #35).
 *
 * Why: every `node strut <command>` compiles the same few megabytes of JavaScript again (the CLI,
 * the framework the app's `bootstrap/app.ts` imports, zod, hono). `module.enableCompileCache()`
 * keeps V8's compiled code on disk, so every run after the first reuses it instead of compiling.
 * TypeScript's `tsc` does the same. Node checks each entry against the file's current contents and
 * recompiles a file that changed, so what runs never depends on the cache being there.
 *
 * Where, and why it is safe: Node trusts the bytes in the cache (its checksums detect damage, not
 * tampering), so whoever can write the folder can run code in every later `node strut`. The folder
 * is therefore `node_modules/.cache/strutvane/compile-cache` in the `node_modules` the framework is
 * installed in: writing there needs the same access as changing the installed code itself. Node's
 * default, a folder in the shared system temp directory, is never used. And because a
 * `node_modules/.cache` is sometimes opened up to other users (a `chmod -R 777` "fix" for a tool's
 * permission error, a CI cache restored from shared storage), the folder is only used when each of
 * `.cache`, `.cache/strutvane` and `.cache/strutvane/compile-cache` is a real directory (no
 * symbolic link or junction) and, where the system has owners (not Windows), belongs to the user
 * running the command and is not writable by others (group-writable only for the user's own
 * primary group). Our two folders are created owner-only (`0700`).
 *
 * Failure scenarios, all silent (the cache is an optimisation, never a reason to fail a command):
 * - a copy that is not installed (the framework's repository, a linked checkout): no cache;
 * - `STRUTVANE_COMPILE_CACHE=off` (for example an immutable production deploy that must not write
 *   into `node_modules`), or `NODE_DISABLE_COMPILE_CACHE=1`: no cache;
 * - `NODE_COMPILE_CACHE=<dir>` is set: Node already uses that folder, chosen by the user;
 * - the folder can't be created (a read-only image, a full disk) or fails the checks above: no cache;
 * - a Node without the API: nothing happens.
 *
 * Imports only Node built-ins: `bin.ts` loads this file before anything else, and the cache only
 * covers modules loaded after it is enabled.
 *
 * @module
 */
import { lstatSync, mkdirSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The cache folder, relative to the `node_modules` folder that holds the framework. */
const CACHE_PATH: readonly string[] = ['.cache', 'strutvane', 'compile-cache']

/**
 * The compile-cache folder for a CLI file at `fileUrl`: inside the `node_modules` folder that
 * holds `@strutvane/framework`, or `undefined` when the file is not inside an installed copy.
 *
 * @example
 * compileCacheDir('file:///app/node_modules/@strutvane/framework/dist/console/bin.mjs')
 * // '/app/node_modules/.cache/strutvane/compile-cache'
 */
export function compileCacheDir(fileUrl: string): string | undefined {
  const nodeModules = installRoot(fileUrl)
  return nodeModules === undefined ? undefined : join(nodeModules, ...CACHE_PATH)
}

/** The `node_modules` folder holding the installed framework that `fileUrl` is part of. */
function installRoot(fileUrl: string): string | undefined {
  let dir = dirname(fileURLToPath(fileUrl))
  for (;;) {
    const parent = dirname(dir)
    if (
      basename(dir) === 'framework' &&
      basename(parent) === '@strutvane' &&
      basename(dirname(parent)) === 'node_modules'
    ) {
      return dirname(parent)
    }
    if (parent === dir) return undefined
    dir = parent
  }
}

/** What {@link enableCompileCache} did, for tests and diagnostics. */
export type CompileCacheOutcome =
  | { readonly enabled: true; readonly directory: string }
  | {
      readonly enabled: false
      readonly reason: 'not-installed' | 'opted-out' | 'unsupported' | 'unsafe' | 'refused'
    }

/** The facts about one folder the safety check needs (a subset of `fs.Stats`). */
export interface FolderFacts {
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
  readonly uid: number
  readonly gid: number
  readonly mode: number
}

/** Everything {@link enableCompileCache} touches, injectable so tests never use the real cache. */
export interface CompileCacheDeps {
  readonly enableCompileCache?: (directory: string) => { status: number; directory?: string }
  readonly constants?: { readonly compileCacheStatus?: Readonly<Record<string, number>> }
  readonly env: Readonly<Record<string, string | undefined>>
  /** Create a folder and its parents (`mkdirSync(path, { recursive: true, mode })`). */
  readonly makeDirectory: (path: string, mode: number) => void
  /** Facts about a path without following a final symbolic link (`lstat`). */
  readonly inspect: (path: string) => FolderFacts
  /** The user and primary group running the process; `undefined` where there are none (Windows). */
  readonly user: { readonly uid: number; readonly gid: number } | undefined
}

/** The real dependencies: `node:module`, `node:fs` and this process. */
export function nodeCompileCacheDeps(): CompileCacheDeps {
  const api = nodeModule as Pick<CompileCacheDeps, 'enableCompileCache' | 'constants'>
  return {
    ...(api.enableCompileCache === undefined ? {} : { enableCompileCache: api.enableCompileCache }),
    ...(api.constants === undefined ? {} : { constants: api.constants }),
    env: process.env,
    makeDirectory: (path, mode) => {
      mkdirSync(path, { recursive: true, mode })
    },
    inspect: (path) => {
      const stats = lstatSync(path)
      return {
        isDirectory: stats.isDirectory(),
        isSymbolicLink: stats.isSymbolicLink(),
        uid: stats.uid,
        gid: stats.gid,
        mode: stats.mode,
      }
    },
    user:
      typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? { uid: process.getuid(), gid: process.getgid() }
        : undefined,
  }
}

const GROUP_WRITE = 0o020
const OTHER_WRITE = 0o002

/**
 * May this folder hold code this process will run? A real directory, and where owners exist: ours,
 * not writable by others, and group-writable only for our own primary group.
 */
export function isPrivateFolder(facts: FolderFacts, user: CompileCacheDeps['user']): boolean {
  if (facts.isSymbolicLink || !facts.isDirectory) return false
  if (user === undefined) return true
  if (facts.uid !== user.uid) return false
  if ((facts.mode & OTHER_WRITE) !== 0) return false
  return (facts.mode & GROUP_WRITE) === 0 || facts.gid === user.gid
}

/**
 * Turn on Node's compile cache for this process when the CLI runs from an installed copy and the
 * cache folder is private to the user (see the module documentation). Never throws.
 *
 * @param fileUrl - `import.meta.url` of the CLI entry file.
 * @example
 * enableCompileCache(import.meta.url) // { enabled: true, directory: '…/node_modules/.cache/strutvane/compile-cache' }
 */
export function enableCompileCache(
  fileUrl: string,
  deps: CompileCacheDeps = nodeCompileCacheDeps(),
): CompileCacheOutcome {
  const nodeModules = installRoot(fileUrl)
  if (nodeModules === undefined) return { enabled: false, reason: 'not-installed' }
  const optedOut =
    deps.env['STRUTVANE_COMPILE_CACHE']?.trim().toLowerCase() === 'off' ||
    (deps.env['NODE_DISABLE_COMPILE_CACHE'] ?? '') !== ''
  // Turned off: create nothing in node_modules either.
  if (optedOut) return { enabled: false, reason: 'opted-out' }
  if (typeof deps.enableCompileCache !== 'function')
    return { enabled: false, reason: 'unsupported' }
  const directory = join(nodeModules, ...CACHE_PATH)
  const status = deps.constants?.compileCacheStatus ?? {}
  const outcome = (result: { status: number; directory?: string }): CompileCacheOutcome =>
    result.status === status['ENABLED'] || result.status === status['ALREADY_ENABLED']
      ? { enabled: true, directory: result.directory ?? directory }
      : { enabled: false, reason: 'refused' }
  try {
    // NODE_COMPILE_CACHE: Node already uses the folder the user chose (ALREADY_ENABLED); ours is
    // neither created nor checked.
    if ((deps.env['NODE_COMPILE_CACHE'] ?? '') !== '')
      return outcome(deps.enableCompileCache(directory))
    deps.makeDirectory(directory, 0o700)
    // Check every level we rely on, top down; Node writes below the last one.
    for (let depth = 1; depth <= CACHE_PATH.length; depth++) {
      const level = join(nodeModules, ...CACHE_PATH.slice(0, depth))
      if (!isPrivateFolder(deps.inspect(level), deps.user)) {
        return { enabled: false, reason: 'unsafe' }
      }
    }
    return outcome(deps.enableCompileCache(directory))
  } catch {
    // A folder that can't be created or inspected (read-only, full disk), or an unexpected throw
    // from Node: run without a cache.
    return { enabled: false, reason: 'refused' }
  }
}
