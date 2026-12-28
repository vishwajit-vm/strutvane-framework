#!/usr/bin/env node
// Measure how long `node strut <command>` takes before and while a command runs (issue #35).
//
// Why a script and not a test: wall-clock numbers depend on the machine and on what else runs, so
// they are evidence for a person to read, not a pass/fail gate. (The pass/fail parts, "this command
// never loads the database drivers" and a generous time bound, are tests:
// test/console/command-boot.test.ts.)
//
// What it does:
// 1. writes a small app shaped like the one `npm create strutvane` makes (the skeleton's
//    bootstrap/app.ts, providers, config files, routes, a model, a migration and a seeder, SQLite),
//    in a temporary folder, with node_modules/@strutvane/framework linked to this repository;
// 2. runs the BUILT CLI (dist/console/bin.mjs, what an app runs) for each command, `--runs` times,
//    each in a fresh process, and prints the median, min and max wall time;
// 3. with `--trace`, runs each command once more under a module-load hook and prints how many
//    modules each package loaded, and which phase of the run they loaded in.
//
// Usage (build first: `npx tsdown`):
//   node scripts/measure-boot.mjs [--runs 5] [--trace] [--keep] [--json] [--package <dir>]
//                                 [--no-compile-cache] [command ...]
// Default commands: `list`, `route:list`, `migrate:status`, `about`, `--version`.
//
// Run it alone: other processes on the machine change the numbers more than most fixes do.
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '5' },
    trace: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    package: { type: 'string' },
    'no-compile-cache': { type: 'boolean', default: false },
  },
})
// The framework checkout to measure (its package.json and built dist/). Default: this repository.
// `--package <other checkout>` measures another build, for a before/after comparison.
const ROOT = resolve(values.package ?? join(import.meta.dirname, '..'))
const BUILT_BIN = join(ROOT, 'dist', 'console', 'bin.mjs')
const runs = Number.parseInt(values.runs, 10)
if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer')
if (!existsSync(BUILT_BIN))
  throw new Error(`${BUILT_BIN} is missing: build first with \`npx tsdown\``)
const commands =
  positionals.length > 0
    ? positionals.map((c) => c.split(' '))
    : [['list'], ['route:list'], ['migrate:status'], ['about'], ['--version']]

/** The app, shaped like the skeleton's template (create-strutvane) without the add-on packages. */
const APP_FILES = {
  'package.json': JSON.stringify(
    {
      name: 'boot-measure',
      version: '0.1.0',
      private: true,
      type: 'module',
      dependencies: { '@strutvane/framework': '*' },
    },
    null,
    2,
  ),
  '.env': [
    'APP_NAME=Boot Measure',
    'APP_ENV=local',
    `APP_KEY=base64:${Buffer.alloc(32, 7).toString('base64')}`,
    'APP_DEBUG=true',
    'APP_URL=http://localhost:3000',
    'DB_CONNECTION=sqlite',
    'DB_DATABASE=database/database.sqlite',
    'LOG_CHANNEL=stack',
    'LOG_STACK=single',
    '',
  ].join('\n'),
  'bootstrap/app.ts': `import { dirname } from 'node:path'
import { Application } from '@strutvane/framework'
import config from '../config/index.ts'
import api from '../routes/api.ts'
import web from '../routes/web.ts'
import providers from './providers.ts'

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig(config)
  .withProviders(providers)
  .withRouting({ web, api, apiPrefix: '/api', health: '/up' })
  .create()
`,
  'bootstrap/providers.ts': `import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]
export default providers
`,
  'config/index.ts': `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'
import cache from './cache.ts'
import database from './database.ts'
import filesystems from './filesystems.ts'
import logging from './logging.ts'

export default { app, cache, database, filesystems, logging } satisfies ConfigFiles
`,
  'config/app.ts': `import { APP_ENVIRONMENTS, defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  name: env.string('APP_NAME', 'Boot Measure'),
  env: env.oneOf('APP_ENV', APP_ENVIRONMENTS, 'production'),
  debug: env.boolean('APP_DEBUG', false),
  url: env.url('APP_URL', 'http://localhost:3000'),
  port: env.integer('APP_PORT', 3000),
  trustProxy: env.integer('TRUST_PROXY', 0),
  key: env.string('APP_KEY'),
  previous_keys: env.string('APP_PREVIOUS_KEYS', ''),
}))
`,
  'config/database.ts': `import { defineConfig } from '@strutvane/framework'

const CONNECTIONS = ['mysql', 'mariadb', 'pgsql', 'postgres', 'sqlite'] as const

export default defineConfig((env) => ({
  default: env.oneOf('DB_CONNECTION', CONNECTIONS, 'sqlite'),
  host: env.string('DB_HOST', '127.0.0.1'),
  port: env.optional('DB_PORT'),
  database: env.string('DB_DATABASE', 'database/database.sqlite'),
  username: env.string('DB_USERNAME', ''),
  connections: {},
  migrations: { table: 'migrations', lock_timeout: env.string('DB_MIGRATION_LOCK_TIMEOUT', '10s') },
}))
`,
  'config/cache.ts': `import { type CacheConfig, defineConfig } from '@strutvane/framework'

export default defineConfig(
  (env) =>
    ({
      default: env.string('CACHE_STORE', 'file'),
      stores: { file: { driver: 'file', path: 'storage/framework/cache' }, memory: { driver: 'memory' } },
    }) satisfies CacheConfig,
)
`,
  'config/filesystems.ts': `import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  default: env.string('FILESYSTEM_DISK', 'local'),
  disks: { local: { driver: 'local', root: 'storage/app/private', visibility: 'private' } },
}))
`,
  'config/logging.ts': `import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  default: env.string('LOG_CHANNEL', 'stack'),
  path: 'storage/logs',
  level: 'debug',
  channels: {
    stack: { driver: 'stack', channels: [env.string('LOG_STACK', 'single')] },
    single: { driver: 'single', path: 'storage/logs/strutvane.log', level: 'debug' },
    null: { driver: 'null' },
  },
}))
`,
  'routes/api.ts': `import { defineRoutes, Route } from '@strutvane/framework'
import { HealthController } from '../app/http/controllers/health.controller.ts'

export default defineRoutes([Route.get('/health', HealthController).name('api.health')])
`,
  'routes/web.ts': `import { defineRoutes } from '@strutvane/framework'
import { WelcomeController } from '../app/http/controllers/welcome.controller.ts'

export default defineRoutes((router) => [router.get('/', WelcomeController).name('welcome')], [])
`,
  'app/http/controllers/health.controller.ts': `import type { HttpContext } from '@strutvane/framework'

export class HealthController {
  __invoke(ctx: HttpContext): Response {
    return ctx.json({ status: 'ok' })
  }
}
`,
  'app/http/controllers/welcome.controller.ts': `import { config, type HttpContext } from '@strutvane/framework'

export class WelcomeController {
  __invoke(ctx: HttpContext): Response {
    return ctx.html(\`<h1>\${String(config('app.name'))}</h1>\`)
  }
}
`,
  'app/providers/app.provider.ts': `import { type Application, ServiceProvider } from '@strutvane/framework'

export class AppServiceProvider extends ServiceProvider {
  override register(_app: Application): void {}
  override boot(_app: Application): void {}
}
`,
  'app/models/user.ts': `import { Model } from '@strutvane/framework/database'

export class User extends Model('users', { fillable: ['name', 'email'], hidden: ['password'] }) {}
`,
  'database/migrations/0001_01_01_000000_create_users_table.ts': `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('users', (t) => {
      t.id()
      t.string('name')
      t.string('email').unique()
      t.string('password').nullable()
      t.timestamps()
    }, { global: true })
  },
  down(schema) {
    schema.dropIfExists('users')
  },
})
`,
  'database/seeders/database.seeder.ts': `import { defineSeeder } from '@strutvane/framework/database'

export default defineSeeder({ async run() {} })
`,
  'storage/logs/.gitkeep': '',
  'storage/framework/cache/.gitkeep': '',
  'storage/app/private/.gitkeep': '',
}

/**
 * A module-load hook: records every module URL with the time it was loaded (ms since process
 * start) and the phase the CLI was in, written to $BOOT_TRACE_OUT when the process exits.
 */
const TRACE_HOOK = `import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
const seen = []
registerHooks({
  load(url, context, nextLoad) {
    const started = performance.now()
    const result = nextLoad(url, context)
    seen.push([url, Math.round(started), Math.round((performance.now() - started) * 10) / 10])
    return result
  },
})
process.on('exit', () => writeFileSync(process.env.BOOT_TRACE_OUT, JSON.stringify(seen)))
`

function writeApp(root) {
  for (const [path, content] of Object.entries(APP_FILES)) {
    const target = join(root, ...path.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  // The installed package, laid out as npm installs it: package.json and dist/ copied (the CLI
  // refuses contributions that resolve outside the package folder, so a link to this repository
  // would not do), and its own node_modules linked to this repository's, so its dependencies
  // resolve exactly as in an install. A junction needs no privileges on Windows.
  const pkg = join(root, 'node_modules', '@strutvane', 'framework')
  mkdirSync(pkg, { recursive: true })
  cpSync(join(ROOT, 'package.json'), join(pkg, 'package.json'))
  cpSync(join(ROOT, 'dist'), join(pkg, 'dist'), { recursive: true })
  symlinkSync(join(ROOT, 'node_modules'), join(pkg, 'node_modules'), 'junction')
}

function run(root, args, extraNodeArgs = [], env = {}) {
  const started = process.hrtime.bigint()
  const result = spawnSync(
    process.execPath,
    [
      ...extraNodeArgs,
      join(root, 'node_modules', '@strutvane', 'framework', 'dist', 'console', 'bin.mjs'),
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', ...env },
    },
  )
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { ms, status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** The package a module URL belongs to (`node:` built-ins and the app's own files grouped). */
function packageOf(url) {
  if (url.startsWith('node:')) return '(node built-ins)'
  const path = url.replaceAll('\\', '/')
  const nm = path.lastIndexOf('/node_modules/')
  if (nm !== -1) {
    const rest = path.slice(nm + '/node_modules/'.length).split('/')
    return rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]
  }
  if (path.includes('/dist/')) return '@strutvane/framework (dist)'
  return '(app files)'
}

const dir = mkdtempSync(join(tmpdir(), 'strut-boot-'))
const results = []
try {
  writeApp(dir)
  // Warm the file cache once, so the first measured run is not the only cold one.
  run(dir, ['list'])
  for (const args of commands) {
    const times = []
    let last
    for (let i = 0; i < runs; i++) {
      // --no-compile-cache: every run starts without the compile cache (node_modules/.cache), as
      // the first run after an install does.
      if (values['no-compile-cache'])
        rmSync(join(dir, 'node_modules', '.cache'), { recursive: true, force: true })
      last = run(dir, args)
      times.push(last.ms)
    }
    const entry = {
      command: args.join(' '),
      status: last.status,
      medianMs: Math.round(median(times)),
      minMs: Math.round(Math.min(...times)),
      maxMs: Math.round(Math.max(...times)),
      runsMs: times.map((t) => Math.round(t)),
    }
    if (last.status !== 0) entry.stderr = last.stderr.slice(0, 2000)
    if (values.trace) {
      const hook = join(dir, 'trace-hook.mjs')
      const out = join(dir, 'trace.json')
      writeFileSync(hook, TRACE_HOOK)
      run(dir, args, ['--import', pathToFileURL(hook).href], { BOOT_TRACE_OUT: out })
      const seen = JSON.parse(readFileSync(out, 'utf8'))
      const byPackage = new Map()
      for (const [url, , loadMs] of seen) {
        const name = packageOf(url)
        const current = byPackage.get(name) ?? { modules: 0, loadMs: 0 }
        current.modules += 1
        current.loadMs += loadMs
        byPackage.set(name, current)
      }
      entry.modules = seen.length
      entry.lastModuleAtMs = seen.length === 0 ? 0 : seen[seen.length - 1][1]
      entry.packages = [...byPackage]
        .sort((a, b) => b[1].modules - a[1].modules)
        .map(([name, v]) => ({ name, modules: v.modules, loadMs: Math.round(v.loadMs) }))
    }
    results.push(entry)
  }
} finally {
  if (values.keep) process.stdout.write(`app kept at ${dir}\n`)
  else rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

if (values.json) {
  process.stdout.write(
    `${JSON.stringify({ node: process.version, platform: process.platform, runs, results }, null, 2)}\n`,
  )
} else {
  process.stdout.write(
    `node ${process.version} on ${process.platform}, ${runs} runs per command\n\n`,
  )
  process.stdout.write(
    '| command | median ms | min | max | modules | exit |\n|---|---|---|---|---|---|\n',
  )
  for (const r of results) {
    process.stdout.write(
      `| \`${r.command}\` | ${r.medianMs} | ${r.minMs} | ${r.maxMs} | ${r.modules ?? ''} | ${r.status} |\n`,
    )
  }
  for (const r of results) {
    if (r.stderr !== undefined) process.stdout.write(`\n${r.command} failed:\n${r.stderr}\n`)
    if (r.packages === undefined) continue
    process.stdout.write(`\n${r.command}: modules by package\n`)
    for (const p of r.packages.slice(0, 15)) {
      process.stdout.write(`  ${String(p.modules).padStart(5)}  ${p.name} (load ${p.loadMs} ms)\n`)
    }
  }
}
