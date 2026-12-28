/**
 * Load a heavy dependency the first time it is used, not when the module that needs it loads.
 *
 * Why: every `node strut <command>` imports the CLI's command modules, and through them helpers
 * that statically imported large packages (`oxc-parser` with its native binding, `magicast` with
 * `@babel/parser`, `@clack/prompts`, `diff`, `node-diff3`, `busboy`). Most commands never call
 * those helpers, yet every run paid for loading them (issue #35). Deferring the load to the first
 * call keeps the helpers' synchronous signatures (no public API change) and makes `list`, `--help`
 * and most commands start faster.
 *
 * Failure scenarios:
 * - The package is missing or broken: the first call throws Node's own error (for example
 *   `ERR_MODULE_NOT_FOUND`), at the place that needs it, with the same message a static import
 *   would have printed at startup.
 * - A failed load is **not** remembered: the next call tries again, so a transient failure (a file
 *   locked by an antivirus scan, a package installed while the process runs) heals on retry.
 *
 * This file is a leaf: it imports nothing of ours, so every layer (devkit, console, the framework's
 * own modules) may use it without breaking the dependency direction.
 *
 * @module
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/**
 * `require` resolving from this package. Every file of `@strutvane/framework` (source or bundled
 * `dist/`) resolves its dependencies from the same `node_modules` chain, so one resolver is enough.
 * Node 24+ (our minimum) loads ES modules through `require()` synchronously when they have no
 * top-level `await`, and shares the instance with `import`, so nothing is loaded twice.
 */
const requireFromHere = createRequire(import.meta.url)

/**
 * Memoize a synchronous loader: run `load` on the first call, return its value on every later
 * call. A throwing `load` is not cached, so the next call runs it again.
 *
 * @example
 * ```ts
 * const parser = lazy(() => buildExpensiveParser())
 * parser().parse(text) // built here, once
 * ```
 */
export function lazy<T>(load: () => T): () => T {
  let loaded: { readonly value: T } | undefined
  return () => {
    if (loaded === undefined) loaded = { value: load() }
    return loaded.value
  }
}

/**
 * A memoized loader for a package, for synchronous callers that cannot `await import()`.
 *
 * Pair it with a type-only import so the static import graph stays free of the package:
 *
 * @example
 * ```ts
 * import type * as Oxc from 'oxc-parser'
 * import { lazyRequire } from '../support/lazy.ts'
 *
 * const oxc = lazyRequire<typeof Oxc>('oxc-parser')
 * const program = oxc().parseSync('a.ts', source).program // oxc-parser loads on this first call
 * ```
 *
 * @param specifier - A bare package specifier this package depends on (resolved from here).
 */
export function lazyRequire<T>(specifier: string): () => T {
  return lazy(() => requireFromHere(specifier) as T)
}

/**
 * Like {@link lazyRequire}, but loads the package's **ES module build** (the file its `exports`
 * map gives `import`), for a dual package (both an `import` and a `require` entry) that other code
 * loads with `import`.
 *
 * Why: `require('drizzle-orm')` resolves the `require` entry, a second copy of the package next to
 * the ES module build that `import` (and drizzle-kit, and an app) loads. Two copies cost twice the
 * load time and break `instanceof` and identity checks between objects made by one and checked by
 * the other. Resolving with the `import` conditions and then `require()`-ing that file gives the
 * very same module instance as `import` (Node 24+ loads an ES module through `require()`
 * synchronously when its graph has no top-level `await`).
 *
 * Failure scenarios: a missing package throws `ERR_MODULE_NOT_FOUND` from the resolver at the
 * first call (not cached, like {@link lazyRequire}); a package whose ES module graph uses top-level
 * `await` throws `ERR_REQUIRE_ASYNC_MODULE`, which a test of each such call site would show at once.
 *
 * @example
 * ```ts
 * import type * as PgCore from 'drizzle-orm/pg-core'
 * import { lazyImport } from '../support/lazy.ts'
 *
 * const pgCore = lazyImport<typeof PgCore>('drizzle-orm/pg-core')
 * const table = pgCore().pgTable('users', { id: pgCore().uuid('id') }) // loads here, once
 * ```
 *
 * @param specifier - A bare package specifier this package depends on (resolved from here).
 */
export function lazyImport<T>(specifier: string): () => T {
  return lazy(() => requireFromHere(fileURLToPath(import.meta.resolve(specifier))) as T)
}
