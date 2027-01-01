// Smoke test of the BUILT package (run after `tsdown`, part of `npm run ci`): the F-06 replay
// sandbox must start dist/replay-worker.mjs in a child process, map @strutvane/framework/schema to
// dist/schema.mjs, replay a migration, and refuse one that reads process.env. Unit tests run the
// worker from src/, so only this catches a bundling change that breaks the published sandbox.
//
// It also runs the built CLI's `list`, and imports the entries an app's bootstrap/app.ts and models
// import (the root entry, /database, /schema), with a module-load hook, and fails if a package
// that is meant to load on first use (issue #35) is loaded at startup: the bundler could hoist a
// lazy load back into a shared chunk, which the source scan in test/support cannot see.
//
// And it checks RFC-0029 §3.4 on the bundles: the root and /database export the same
// TenantRequiredError constructor, and the ORM's tenancy state lives in one chunk, so
// tenantColumn() read through /database sees what the root Application configured.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Keep in step with LAZY_PACKAGES in test/support/lazy-boot-deps.test.ts. */
const LAZY_PACKAGES = [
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

/** A module-load hook that records which packages a process loads (written to $TRACE_OUT). */
const TRACE_HOOK = `import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
const seen = new Set()
registerHooks({
  load(url, context, next) {
    const at = url.lastIndexOf('/node_modules/')
    if (at >= 0) {
      const parts = url.slice(at + '/node_modules/'.length).split('/')
      seen.add(parts[0].startsWith('@') ? parts[0] + '/' + parts[1] : parts[0])
    }
    return next(url, context)
  },
})
process.on('exit', () => writeFileSync(process.env.TRACE_OUT, JSON.stringify([...seen])))
`

const { replayInSandbox } = await import(new URL('../dist/database.mjs', import.meta.url).href)
const dir = mkdtempSync(join(tmpdir(), 'sv-dist-smoke-'))
try {
  const migrations = join(dir, 'database', 'migrations')
  mkdirSync(migrations, { recursive: true })
  const header = "import { migration } from '@strutvane/framework/schema'\n"
  // A CommonJS package scope above the folder must not change how migrations load (always ESM),
  // and the child's second barrier must hold: console hands out no stream, no process global.
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(
    join(migrations, '2026_01_01_000000_create_tags_table.ts'),
    `${header}const leaks = [(console as any)._stderr, (console as any)._stdout, typeof Buffer === "undefined" ? undefined : 1].filter((x) => x !== undefined)\nif (leaks.length > 0) throw new Error('the sandbox leaked a capability')\nexport default migration({ up(schema) { schema.create('tags', (t) => { t.id(); t.string('name') }) }, down(schema) { schema.drop('tags') } })\n`,
  )
  const replay = await replayInSandbox(migrations)
  const tables = replay.state.tables.map((table) => table.name).join(',')
  if (tables !== 'tags') throw new Error(`expected the tags table, got "${tables}"`)
  writeFileSync(
    join(migrations, '2026_01_02_000000_steal.ts'),
    `${header}const key = process.env.APP_KEY\nexport default migration({ up() { void key }, down() {} })\n`,
  )
  let refused = false
  try {
    await replayInSandbox(migrations)
  } catch (error) {
    refused = typeof error === 'object' && error !== null && 'code' in error
  }
  if (!refused) throw new Error('the built sandbox ran a migration that reads process.env')
  process.stdout.write('dist smoke test: the replay sandbox works from dist/\n')

  // Boot graph of `strutvane list` outside any project (the built-in commands only).
  const hook = join(dir, 'trace-hook.mjs')
  const out = join(dir, 'trace.json')
  writeFileSync(hook, TRACE_HOOK)
  const bin = fileURLToPath(new URL('../dist/console/bin.mjs', import.meta.url))
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, bin, 'list'], {
    cwd: dir,
    env: { ...process.env, TRACE_OUT: out, NO_COLOR: '1' },
    encoding: 'utf8',
  })
  if (run.status !== 0) throw new Error(`strutvane list failed (${run.status}): ${run.stderr}`)
  const loaded = new Set(JSON.parse(readFileSync(out, 'utf8')))
  const eager = LAZY_PACKAGES.filter((pkg) => loaded.has(pkg))
  if (eager.length > 0) {
    throw new Error(`strutvane list loaded ${eager.join(', ')} at startup; load them on first use`)
  }
  process.stdout.write(`dist smoke test: list starts without ${LAZY_PACKAGES.join(', ')}\n`)

  // What an app loads before any command runs: the entries bootstrap/app.ts and models import.
  const entries = join(dir, 'entries.mjs')
  writeFileSync(
    entries,
    ['index.mjs', 'database.mjs', 'schema.mjs']
      .map((file) => `import '${new URL(`../dist/${file}`, import.meta.url).href}'\n`)
      .join(''),
  )
  const entriesRun = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, entries], {
    cwd: dir,
    env: { ...process.env, TRACE_OUT: out },
    encoding: 'utf8',
  })
  if (entriesRun.status !== 0)
    throw new Error(`importing the entries failed (${entriesRun.status}): ${entriesRun.stderr}`)
  const loadedByApp = new Set(JSON.parse(readFileSync(out, 'utf8')))
  const eagerInApp = LAZY_PACKAGES.filter((pkg) => loadedByApp.has(pkg))
  if (eagerInApp.length > 0) {
    throw new Error(
      `importing the root, database and schema entries loaded ${eagerInApp.join(', ')}`,
    )
  }
  process.stdout.write('dist smoke test: the root, database and schema entries load none of them\n')

  // RFC-0029 §3.4: one TenantRequiredError, one copy of the ORM's tenancy state.
  const root = await import(new URL('../dist/index.mjs', import.meta.url).href)
  const database = await import(new URL('../dist/database.mjs', import.meta.url).href)
  if (root.TenantRequiredError !== database.TenantRequiredError)
    throw new Error('the root and /database export different TenantRequiredError classes')
  const app = root.Application.configure({
    basePath: join(dir, 'tenancy-app'),
    env: { APP_ENV: 'testing', APP_KEY: `base64:${randomBytes(32).toString('base64')}` },
  })
    .withConfig({ tenancy: root.defineConfig(() => ({ enabled: true, column: 'team_id' })) })
    .create()
  await app.boot()
  try {
    const column = database.tenantColumn()
    if (column !== 'team_id')
      throw new Error(`tenantColumn() through /database read ${column}, not the app's team_id`)
  } finally {
    await app.shutdown()
  }
  process.stdout.write('dist smoke test: one TenantRequiredError, one tenancy state\n')

  // drizzle-kit is an optional peer (#55): an app that never installed it must load every entry
  // and run commands, and only the v1 planner may ask for it. drizzle-kit is resolved from an
  // empty folder, so Node's own resolver fails exactly as in such an app.
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  const noKit = join(dir, 'no-drizzle-kit.mjs')
  writeFileSync(
    noKit,
    `import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'drizzle-kit' || specifier.startsWith('drizzle-kit/'))
      return next(specifier, { ...context, parentURL: ${JSON.stringify(pathToFileURL(join(outside, 'x.mjs')).href)} })
    return next(specifier, context)
  },
})
`,
  )
  const listed = spawnSync(process.execPath, ['--import', pathToFileURL(noKit).href, bin, 'list'], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
  })
  if (listed.status !== 0)
    throw new Error(
      `strutvane list failed without drizzle-kit (${listed.status}): ${listed.stderr}`,
    )
  const withoutKit = join(dir, 'without-kit.mjs')
  const dist = (file) => JSON.stringify(new URL(`../dist/${file}`, import.meta.url).href)
  writeFileSync(
    withoutKit,
    `${[
      'database.mjs',
      'schema.mjs',
      'provider.mjs',
      'http.mjs',
      'commands.mjs',
      'testing/index.mjs',
      'console/index.mjs',
    ]
      .map((file) => `await import(${dist(file)})\n`)
      .join('')}const { planMigration } = await import(${dist('index.mjs')})
const code = await planMigration({ dialect: 'sqlite', previous: [], next: [] }).then(() => 'planned', (error) => error?.code)
process.stdout.write(String(code))
`,
  )
  const planned = spawnSync(process.execPath, ['--import', pathToFileURL(noKit).href, withoutKit], {
    cwd: dir,
    encoding: 'utf8',
  })
  if (planned.status !== 0 || planned.stdout !== 'drizzle_kit_missing')
    throw new Error(
      `without drizzle-kit, expected the entries to load and the planner to answer drizzle_kit_missing, got (${planned.status}) ${planned.stdout} ${planned.stderr}`,
    )
  process.stdout.write(
    'dist smoke test: without drizzle-kit every entry loads, list runs, and the v1 planner says how to install it\n',
  )
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
