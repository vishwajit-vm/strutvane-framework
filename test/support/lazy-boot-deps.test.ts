/**
 * Boot-graph regression test for issue #35: every `node strut <command>` imports the CLI's command
 * modules, so a static value import of a heavy package anywhere in `src/` puts it back on every
 * run. These packages are needed by a few commands only and are loaded on first use
 * (`src/support/lazy.ts`, or `await import()` in async code). Type-only imports are fine: they
 * vanish at build time.
 *
 * Deterministic on purpose: a source scan, no timing. `scripts/smoke-dist.mjs` checks the same
 * list against the built CLI (`list` in a real process with a module-load hook).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Packages that must never be imported for their values at module load (their subpaths, such as
 * `drizzle-orm/pg-core`, count too). drizzle-orm is used only by v1 migration planning, and the
 * database drivers only once a connection opens; the root entry reaches both, so a static import
 * would load them for every app and every command.
 */
const LAZY_PACKAGES: readonly string[] = [
  '@clack/prompts',
  '@electric-sql/pglite',
  '@libsql/client',
  'busboy',
  'diff',
  'drizzle-kit',
  'drizzle-orm',
  'magicast',
  'mysql2',
  'node-diff3',
  'oxc-parser',
  'pg',
]

const SRC = join(import.meta.dirname, '..', '..', 'src')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(ts|mts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : []
  })
}

/**
 * Static import/export declarations naming `pkg` that load it at runtime: anything but
 * `import type …` / `export type …`. `import { type A, b }` still loads the package, so only the
 * declaration-level `type` keyword counts. The clause may not contain `(`, `=` or a backtick, so a
 * match never runs from one statement into the next (or into a doc comment's example).
 */
function staticValueImports(source: string, pkg: string): string[] {
  const quoted = `['"]${pkg.replace(/[/.]/g, (c) => `\\${c}`)}(?:/[^'"]*)?['"]`
  const declaration = new RegExp(
    `^\\s*(?:import|export)\\s+(?!type\\s)(?:[^;'"()=\`]*?\\sfrom\\s+)?${quoted}`,
    'gm',
  )
  return source.match(declaration) ?? []
}

describe('heavy dependencies stay off the boot path (issue #35)', () => {
  it('the scanner tells value imports from type-only imports', () => {
    expect(staticValueImports("import { parseSync } from 'oxc-parser'", 'oxc-parser')).toHaveLength(
      1,
    )
    expect(staticValueImports("import busboy from 'busboy'", 'busboy')).toHaveLength(1)
    expect(
      staticValueImports("import * as c from '@clack/prompts'", '@clack/prompts'),
    ).toHaveLength(1)
    expect(staticValueImports("import 'diff'", 'diff')).toHaveLength(1)
    expect(staticValueImports("export { x } from 'diff'", 'diff')).toHaveLength(1)
    expect(
      staticValueImports("import {\n  a,\n  type B,\n} from 'node-diff3'", 'node-diff3'),
    ).toHaveLength(1)
    expect(staticValueImports("import type * as Oxc from 'oxc-parser'", 'oxc-parser')).toEqual([])
    expect(staticValueImports("import type busboy from 'busboy'", 'busboy')).toEqual([])
    expect(staticValueImports("export type { X } from 'diff'", 'diff')).toEqual([])
    expect(staticValueImports("import { a } from 'diff-match'", 'diff')).toEqual([])
    expect(
      staticValueImports("import * as pg from 'drizzle-orm/pg-core'", 'drizzle-orm'),
    ).toHaveLength(1)
    expect(
      staticValueImports("import type * as Pg from 'drizzle-orm/pg-core'", 'drizzle-orm'),
    ).toEqual([])
    expect(staticValueImports("import pg from 'pg'", 'pg')).toHaveLength(1)
    expect(staticValueImports("import { Pool } from 'pg-pool'", 'pg')).toEqual([])
    expect(staticValueImports("await import('oxc-parser')", 'oxc-parser')).toEqual([])
    // A declaration followed by a doc comment that mentions the package is not an import of it.
    const docAfterCode = "export function f(): void {}\n/**\n * import x from 'oxc-parser'\n */"
    expect(staticValueImports(docAfterCode, 'oxc-parser')).toEqual([])
  })

  it('no file in src/ statically imports a lazily loaded package for its values', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(SRC)) {
      const source = readFileSync(file, 'utf8')
      for (const pkg of LAZY_PACKAGES) {
        if (staticValueImports(source, pkg).length > 0) {
          offenders.push(`${relative(SRC, file).replaceAll('\\', '/')}: ${pkg}`)
        }
      }
    }
    expect(
      offenders,
      'load these with lazyRequire() from src/support/lazy.ts (sync code) or await import() (async code)',
    ).toEqual([])
  })
})
