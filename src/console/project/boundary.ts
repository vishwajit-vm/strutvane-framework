/**
 * Which folders may be treated as a Strutvane project.
 *
 * Treating a folder as the project means importing code from its `node_modules` (contributed
 * commands, installers) and reading its `.env`. So a folder only counts when:
 * - it is a project: its package.json declares `@strutvane/cli` (dependencies or devDependencies)
 *   or it contains `strutvane.config.ts`;
 * - it is not a file-system or drive root, not the OS temp directory itself and not a folder above
 *   the user's home directory: anyone able to write there (other users, extracted archives) could
 *   otherwise plant a project that applies to every folder below it;
 * - on POSIX, it is owned by the current user. One exception: inside the Strutvane dev container
 *   (`STRUTVANE_IN_CONTAINER=1`, set by the app's `docker/compose.yaml`) a folder owned by root is
 *   accepted too. Docker Desktop on Windows and macOS shows a bind-mounted project as owned by
 *   root, and that cannot be changed, while the container runs as the unprivileged `node` user.
 *   A container has no other users who could plant a project, so the planting risk this rule
 *   guards against does not exist there. Outside the container a root-owned folder is still
 *   refused: on a shared Linux host it may be writable by everyone.
 *
 * The `strutvane` launcher applies the same rules before delegating (its `launcher.ts`; it has no
 * dependencies, so the rules are mirrored there rather than imported). Keep the two in step.
 *
 * @module
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

/** Facts the rules depend on (injectable, so tests can place "home" and "temp" anywhere). */
export interface BoundaryFacts {
  readonly home: string
  readonly temp: string
  /** The current uid on POSIX; `undefined` where ownership is not checked (Windows). */
  readonly uid: number | undefined
  /**
   * Whether this process runs inside the Strutvane dev container (`STRUTVANE_IN_CONTAINER=1`).
   * Only then is a root-owned project folder accepted (see the module comment).
   */
  readonly inContainer?: boolean
}

/** The boundary facts of this process. */
export function processBoundary(): BoundaryFacts {
  return {
    home: homedir(),
    temp: tmpdir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    inContainer: process.env['STRUTVANE_IN_CONTAINER'] === '1',
  }
}

function spellings(path: string): string[] {
  const out = [resolve(path)]
  try {
    out.push(realpathSync(path))
  } catch {
    // a missing path has only its given spelling
  }
  return out
}

function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin'
  const norm = (p: string): string => (fold ? resolve(p).toLowerCase() : resolve(p))
  return norm(a) === norm(b)
}

function isStrictAncestor(ancestor: string, path: string): boolean {
  const rel = relative(ancestor, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** A file-system or drive root, the temp directory itself, or a folder above home. */
export function isForbiddenProjectDir(dir: string, facts: BoundaryFacts): boolean {
  for (const d of spellings(dir)) {
    if (dirname(d) === d) return true
    for (const temp of spellings(facts.temp)) if (samePath(d, temp)) return true
    for (const home of spellings(facts.home)) if (isStrictAncestor(d, home)) return true
  }
  return false
}

/**
 * Whether a folder owned by `ownerUid` may be treated as this user's project: it is the current
 * user's, or it is root's and this process runs inside the Strutvane dev container (where Docker
 * Desktop shows every bind-mounted file as owned by root).
 *
 * @example
 * ```ts
 * isAllowedOwner(1000, { home, temp, uid: 1000 })                   // true
 * isAllowedOwner(0, { home, temp, uid: 1000 })                      // false: root's, on a host
 * isAllowedOwner(0, { home, temp, uid: 1000, inContainer: true })   // true: a bind mount
 * ```
 */
export function isAllowedOwner(ownerUid: number, facts: BoundaryFacts): boolean {
  if (facts.uid === undefined) return true
  if (ownerUid === facts.uid) return true
  return ownerUid === 0 && facts.inContainer === true
}

/** POSIX only: whether `dir` is owned by an allowed user (always `true` without a uid). */
export function isOwnedByCurrentUser(dir: string, facts: BoundaryFacts): boolean {
  if (facts.uid === undefined) return true
  try {
    return isAllowedOwner(statSync(dir).uid, facts)
  } catch {
    return false
  }
}

/**
 * Packages whose presence in dependencies or devDependencies marks a project: the framework, which
 * ships the CLI, and `@strutvane/cli`, so projects created before the consolidation are still
 * found (and `node strut doctor` can then tell them to remove it).
 */
const CLI_PACKAGES: readonly string[] = ['@strutvane/framework', '@strutvane/cli']

/** Whether a package.json object declares the CLI's package in dependencies or devDependencies. */
export function declaresCli(manifest: unknown): boolean {
  if (typeof manifest !== 'object' || manifest === null) return false
  return ['dependencies', 'devDependencies'].some((field) => {
    const deps = (manifest as Record<string, unknown>)[field]
    return (
      typeof deps === 'object' &&
      deps !== null &&
      CLI_PACKAGES.some(
        (name) =>
          Object.hasOwn(deps, name) && typeof (deps as Record<string, unknown>)[name] === 'string',
      )
    )
  })
}

/** Read `<dir>/package.json` leniently (any failure: `undefined`). */
export function readManifest(dir: string): unknown {
  try {
    const text = readFileSync(resolve(dir, 'package.json'), 'utf8')
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    return undefined
  }
}
