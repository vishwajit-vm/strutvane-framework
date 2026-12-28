/**
 * What `node strut <command>` loads before and while a command runs (issue #35), in a real process
 * and a real app shaped like the skeleton's: `bootstrap/app.ts` imports the framework's root entry
 * (as `@strutvane/framework` does), a controller imports a model from the database entry.
 *
 * Commands that never touch a database must not load the ORM's schema compiler (drizzle-orm), the
 * migration differ (drizzle-kit), any database driver, or the helpers only a few commands need.
 * Each of those is loaded on first use (`src/support/lazy.ts`, or `await import()`); a static value
 * import anywhere on the path puts it back on every run, and this test names the package.
 *
 * Deterministic: it records which modules a process loads (a module-load hook), never how long it
 * takes. The time budget is `command-boot.perf.test.ts` (`npm run test:perf`), and
 * `scripts/measure-boot.mjs` measures the built CLI for a before/after comparison.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupFolders, ROOT } from '../commands/helpers.ts'
import { plainFolder, skeletonApp, tracedRun } from './boot-helpers.ts'

afterEach(cleanupFolders)

/**
 * Packages a command that opens no database and generates nothing must never load. Matched as a
 * `node_modules/<name>/` path segment, so a package's subpaths count too.
 */
const NEVER_ON_THE_BOOT_PATH: readonly string[] = [
  'drizzle-orm',
  'drizzle-kit',
  'pg',
  'pg-pool',
  'mysql2',
  '@libsql/client',
  '@electric-sql/pglite',
  'oxc-parser',
  'magicast',
  '@clack/prompts',
  'busboy',
  'diff',
  'node-diff3',
]

/** The packages of {@link NEVER_ON_THE_BOOT_PATH} that `loaded` contains. */
function heavyPackages(loaded: readonly string[]): string[] {
  const found = new Set<string>()
  for (const url of loaded) {
    const path = url.replaceAll('\\', '/')
    for (const name of NEVER_ON_THE_BOOT_PATH) {
      if (path.includes(`/node_modules/${name}/`)) found.add(name)
    }
  }
  return [...found].sort()
}

describe('node strut loads no database or generator code it does not use (issue #35)', () => {
  it.each([
    ['list', ['list']],
    ['route:list', ['route:list']],
    ['an app command', ['inspire']],
    ['--version', ['--version']],
    ['help for a built-in', ['make:model', '--help']],
  ])('%s', (_label, args) => {
    const base = skeletonApp()
    const run = tracedRun(base, args)
    expect(run.stderr).not.toContain('error')
    expect(run.status).toBe(0)
    expect(
      heavyPackages(run.loaded),
      'load these on first use (src/support/lazy.ts) instead of importing them at module load',
    ).toEqual([])
  })

  it('the app really was loaded (the check above is not vacuous)', () => {
    const base = skeletonApp()
    const list = tracedRun(base, ['list'])
    expect(list.stdout).toContain('inspire')
    expect(list.loaded.some((url) => url.endsWith('/bootstrap/app.ts'))).toBe(true)
    expect(list.loaded.some((url) => url.endsWith('/app/models/user.ts'))).toBe(true)
    const routes = tracedRun(base, ['route:list'])
    expect(routes.stdout).toContain('users.index')
  })

  it('the matcher finds a package and its subpaths, never a look-alike name', () => {
    const at = (path: string): string => `${pathToFileURL(ROOT).href}/node_modules/${path}`
    expect(heavyPackages([at('drizzle-orm/index.js'), at('drizzle-orm/pg-core/index.js')])).toEqual(
      ['drizzle-orm'],
    )
    expect(heavyPackages([at('pg/lib/index.js'), at('@libsql/client/lib-esm/node.js')])).toEqual([
      '@libsql/client',
      'pg',
    ])
    expect(heavyPackages([at('pg-cursor/index.js'), at('diff-sequences/build/index.js')])).toEqual(
      [],
    )
  })
})

/**
 * The modules of `src/console/commands/` that building the command registry loads: the manifest,
 * the stand-ins and the loaders (`sources.ts` holds only `import()` calls), and the
 * `install:<name>` rules the runner applies to every command line that is not an exact built-in.
 * Every other module there is a command's implementation.
 */
const REGISTRY_MODULES: readonly string[] = [
  'builtins.ts',
  'install-commands.ts',
  'lazy-command.ts',
  'manifest.ts',
  'sources.ts',
]

/**
 * The command implementation modules in `loaded` (source paths relative to `src/`): anything under
 * `console/commands/` but the registry's own modules and `allowed`, the generators
 * (`console/make/`), and the devkit barrel (the installer, the staged file system and its zod
 * journal). Single devkit modules are fine: `--env` checks use `devkit/env-editor.ts`.
 *
 * Not checked for `list` in an app: the app itself may import `@strutvane/framework/console`
 * (as this test's app does for its `inspire` command), whose barrel exports the generators.
 */
function commandCode(loaded: readonly string[], allowed: readonly string[] = []): string[] {
  const src = `${pathToFileURL(join(ROOT, 'src')).href}/`
  return loaded
    .filter((url) => url.startsWith(src))
    .map((url) => url.slice(src.length))
    .filter((path) => {
      if (allowed.includes(path)) return false
      if (path.startsWith('console/commands/')) {
        return !REGISTRY_MODULES.includes(path.slice('console/commands/'.length))
      }
      return path.startsWith('console/make/') || path === 'devkit/index.ts'
    })
    .sort()
}

/** Whether `loaded` contains zod (95 modules at the time of issue #35). */
const loadsZod = (loaded: readonly string[]): boolean =>
  loaded.some((url) => url.replaceAll('\\', '/').includes('/node_modules/zod/'))

describe('commands that load no app load no command code and no zod (issue #35)', () => {
  it.each([
    ['--version', ['--version'], []],
    ['about', ['about'], ['console/commands/about.ts']],
    ['help', ['help'], []],
    ['help for a built-in', ['help', 'make:model'], []],
    ['an unknown command', ['nope'], []],
  ])('%s, outside any project', (_label, args, allowed) => {
    const run = tracedRun(plainFolder(), args)
    expect(run.status).toBe(args[0] === 'nope' ? 2 : 0)
    expect(commandCode(run.loaded, allowed), 'import it from sources.ts when it runs').toEqual([])
    expect(loadsZod(run.loaded), 'zod loaded: something on the registry path imports it').toBe(
      false,
    )
  })

  it.each([
    ['--version', ['--version'], []],
    ['about', ['about'], ['console/commands/about.ts']],
    ['help for a built-in', ['make:model', '--help'], []],
  ])('%s, in an app (exact built-ins never import the app)', (_label, args, allowed) => {
    const run = tracedRun(skeletonApp(), args)
    expect(run.stderr).not.toContain('error')
    expect(run.status).toBe(0)
    expect(commandCode(run.loaded, allowed)).toEqual([])
    expect(loadsZod(run.loaded)).toBe(false)
  })

  it('a command that runs loads its own implementation (the checks above are not vacuous)', () => {
    const run = tracedRun(skeletonApp(), ['about'])
    expect(run.status).toBe(0)
    expect(commandCode(run.loaded)).toEqual(['console/commands/about.ts'])
    const make = tracedRun(skeletonApp(), ['make:model', 'Post', '--dry-run'])
    expect(make.status).toBe(0)
    expect(commandCode(make.loaded)).toContain('console/commands/make.ts')
    expect(loadsZod(make.loaded)).toBe(true)
  })
})
