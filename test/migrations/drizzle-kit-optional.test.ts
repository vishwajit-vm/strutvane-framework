/**
 * Issue #55 (acceptance D-20): drizzle-kit is an optional peer dependency (and a dev dependency
 * here), so a new app's `npm audit` no longer lists GHSA-67mh-4wv8-2f99 (esbuild ≤ 0.24.2 through
 * drizzle-kit 0.31's `@esbuild-kit/esm-loader`). Only the models-first (v1) planner loads it,
 * lazily; without it, the error says how to install it. Everything else works without it.
 *
 * The last test proves it in a real Node process where drizzle-kit cannot be resolved (Node's own
 * resolver, asked from an empty folder, so the error is Node's genuine `ERR_MODULE_NOT_FOUND`):
 * every entry an app imports loads, a database and hand-written migrations work, and only the v1
 * planner (and `createTestApp`) stops, with `drizzle_kit_missing` and the install command.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import {
  DRIZZLE_KIT_INSTALL,
  type DrizzleKitApi,
  isMissingModule,
  loadDrizzleKit,
} from '../../src/migrations/drizzle-kit.ts'
import { MigrationError } from '../../src/migrations/migration-error.ts'
import { planMigration } from '../../src/migrations/planner.ts'
import { models } from '../helpers/models.ts'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir.ts'

const ROOT = join(import.meta.dirname, '..', '..')

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
}

/** Node's error for a package that is not installed. */
function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' })
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTempDir(dir)
})

describe('drizzle-kit is not shipped to apps (#55)', () => {
  test('it is an optional peer and a dev dependency, never a runtime dependency', () => {
    expect(pkg.dependencies['drizzle-kit']).toBeUndefined()
    expect(pkg.peerDependencies['drizzle-kit']).toBe('>=0.31.11 <0.32')
    expect(pkg.peerDependenciesMeta['drizzle-kit']).toEqual({ optional: true })
    // The planner's prompt guard (assertPromptFree) is written against 0.31's differ, and the
    // install command in the hint names the same line.
    expect(pkg.devDependencies['drizzle-kit']).toMatch(/^0\.31\./)
    expect(DRIZZLE_KIT_INSTALL).toBe(
      `npm install --save-dev drizzle-kit@${pkg.devDependencies['drizzle-kit']}`,
    )
  })

  test('only the loader imports drizzle-kit, and only on demand', () => {
    const loader = readFileSync(join(ROOT, 'src', 'migrations', 'drizzle-kit.ts'), 'utf8')
    expect(loader).toContain("import('drizzle-kit/api')")
    const planner = readFileSync(join(ROOT, 'src', 'migrations', 'planner.ts'), 'utf8')
    expect(planner).not.toContain("import('drizzle-kit")
    expect(planner).toContain('loadDrizzleKit()')
  })

  test('the planner still diffs with drizzle-kit installed (dev)', async () => {
    const plan = await planMigration({ dialect: 'sqlite', previous: [], next: models })
    expect(plan.statements.join('\n')).toMatch(/CREATE TABLE/)
  })

  test('a missing drizzle-kit is told apart from a broken one', () => {
    const missing = notFound(
      "Cannot find package 'drizzle-kit' imported from /app/node_modules/@strutvane/framework/dist/x.mjs",
    )
    expect(isMissingModule(missing, 'drizzle-kit')).toBe(true)
    expect(isMissingModule(notFound("Cannot find module 'drizzle-kit/api'"), 'drizzle-kit')).toBe(
      true,
    )
    expect(
      isMissingModule(
        Object.assign(new Error("Cannot find module 'drizzle-kit'"), { code: 'MODULE_NOT_FOUND' }),
        'drizzle-kit',
      ),
    ).toBe(true)
    // drizzle-kit is there, one of ITS dependencies is not: installing drizzle-kit is not the fix.
    const transitive = notFound(
      "Cannot find package 'esbuild' imported from /app/node_modules/drizzle-kit/api.mjs",
    )
    expect(isMissingModule(transitive, 'drizzle-kit')).toBe(false)
    // A look-alike package name is not drizzle-kit.
    expect(isMissingModule(notFound("Cannot find package 'drizzle-kit-x'"), 'drizzle-kit')).toBe(
      false,
    )
    expect(isMissingModule(new SyntaxError("'drizzle-kit' is broken"), 'drizzle-kit')).toBe(false)
    expect(isMissingModule('drizzle-kit', 'drizzle-kit')).toBe(false)
  })

  test('a missing drizzle-kit becomes drizzle_kit_missing with the install command', async () => {
    const cause = notFound("Cannot find package 'drizzle-kit' imported from /app/x.mjs")
    const error = await loadDrizzleKit(() => Promise.reject(cause)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationError)
    expect(error).toMatchObject({
      name: 'MigrationError',
      code: 'drizzle_kit_missing',
      hint: `Install it in this project: ${DRIZZLE_KIT_INSTALL}`,
      cause,
    })
    expect((error as MigrationError).message).toContain('optional peer dependency')
  })

  test('a broken drizzle-kit is rethrown unchanged, and a working one is returned', async () => {
    const broken = notFound(
      "Cannot find package 'esbuild' imported from /app/node_modules/drizzle-kit/api.mjs",
    )
    await expect(loadDrizzleKit(() => Promise.reject(broken))).rejects.toBe(broken)
    const syntax = new SyntaxError('Unexpected token')
    await expect(loadDrizzleKit(() => Promise.reject(syntax))).rejects.toBe(syntax)
    const api = {} as DrizzleKitApi
    await expect(loadDrizzleKit(() => Promise.resolve(api))).resolves.toBe(api)
  })

  test('without drizzle-kit, an app loads and runs; only the v1 planner asks for it', () => {
    const dir = makeTempDir('sv-no-drizzle-kit-')
    dirs.push(dir)
    // Resolve every drizzle-kit specifier from an empty folder: Node's own resolver then fails
    // exactly as in an app that never installed it.
    const outside = pathToFileURL(join(dir, 'outside.mjs')).href
    const hook = join(dir, 'hook.mjs')
    writeFileSync(
      hook,
      `import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'drizzle-kit' || specifier.startsWith('drizzle-kit/'))
      return next(specifier, { ...context, parentURL: ${JSON.stringify(outside)} })
    return next(specifier, context)
  },
})
`,
    )
    const src = (path: string): string =>
      JSON.stringify(pathToFileURL(join(ROOT, 'src', path)).href)
    const script = join(dir, 'app.mjs')
    writeFileSync(
      script,
      `const out = {}
// Every entry an app's bootstrap, models, migrations and tests import.
for (const entry of [${['index.ts', 'entries/database.ts', 'entries/schema.ts', 'entries/provider.ts', 'entries/http.ts', 'testing/index.ts', 'commands.ts', 'console/index.ts'].map(src).join(', ')}])
  await import(entry)
out.loaded = true
// A database with hand-written migrations: the migrations-first path never plans with drizzle-kit.
const { connectDatabase } = await import(${src('database/connect.ts')})
const { migrate } = await import(${src('migrations/migrator.ts')})
const { migrationSource } = await import(${src('migrations/files.ts')})
const db = await connectDatabase({ driver: 'sqlite', url: ':memory:' })
await migrate(db, [migrationSource('0001_tags', ['CREATE TABLE tags (id integer primary key, name text not null)'])])
await db.execute('INSERT INTO tags (name) VALUES (?)', ['a'])
out.rows = (await db.query('SELECT name FROM tags')).length
await db.close()
const report = (error) => ({ name: error?.name, code: error?.code, hint: error?.hint, cause: error?.cause?.code, causeMessage: String(error?.cause?.message ?? '') })
const { planMigration } = await import(${src('migrations/planner.ts')})
out.plan = await planMigration({ dialect: 'sqlite', previous: [], next: [] }).then(() => 'planned', report)
const { createTestApp } = await import(${src('testing/index.ts')})
out.testApp = await createTestApp({ resources: [] }).then(() => 'created', report)
process.stdout.write(JSON.stringify(out))
`,
    )
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(run.stderr).not.toMatch(/Error/)
    expect(run.status).toBe(0)
    const out = JSON.parse(run.stdout) as {
      loaded: boolean
      rows: number
      plan: unknown
      testApp: unknown
    }
    expect(out.loaded).toBe(true)
    expect(out.rows).toBe(1)
    const missing = {
      name: 'MigrationError',
      code: 'drizzle_kit_missing',
      hint: `Install it in this project: ${DRIZZLE_KIT_INSTALL}`,
      // Node's genuine resolver error, not one this test made up.
      cause: 'ERR_MODULE_NOT_FOUND',
      causeMessage: expect.stringContaining("'drizzle-kit'"),
    }
    expect(out.plan).toEqual(missing)
    expect(out.testApp).toEqual(missing)
  })
})
