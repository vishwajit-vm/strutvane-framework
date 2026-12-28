/**
 * A real app shaped like the skeleton's, and a way to run `node strut` in it from source, for the
 * boot-path tests (issue #35): `command-boot.test.ts` (which modules load) and
 * `command-boot.perf.test.ts` (how long it takes).
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appFolder, ROOT, sourceUrl, testEnv, writeFiles } from '../commands/helpers.ts'
import { makeTempDir } from '../helpers/temp-dir.ts'

/** A module-load hook writing every loaded module URL to $BOOT_TRACE_OUT at exit. */
const TRACE_HOOK = `import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
const seen = []
registerHooks({
  load(url, context, nextLoad) {
    seen.push(url)
    return nextLoad(url, context)
  },
})
process.on('exit', () => writeFileSync(process.env.BOOT_TRACE_OUT, JSON.stringify(seen)))
`

/** A skeleton-shaped app importing the framework source by file URL (the root entry, as apps do). */
export function skeletonApp(): string {
  const base = appFolder()
  writeFiles(base, {
    '.env': `${Object.entries({
      ...testEnv,
      DB_CONNECTION: 'sqlite',
      DB_DATABASE: 'database/database.sqlite',
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    'bootstrap/app.ts': `import { dirname } from 'node:path'
import { Application, defineConfig, defineRoutes, Route } from '${sourceUrl('index.ts')}'
import { defineCommand } from '${sourceUrl('console/index.ts')}'
import { UserController } from '../app/http/controllers/user.controller.ts'

const app = defineConfig((env) => ({
  name: env.string('APP_NAME', 'Boot'),
  env: env.string('APP_ENV', 'production'),
  debug: env.boolean('APP_DEBUG', false),
  url: env.string('APP_URL', 'http://localhost'),
  key: env.string('APP_KEY'),
}))
const database = defineConfig((env) => ({
  default: env.string('DB_CONNECTION', 'sqlite'),
  database: env.string('DB_DATABASE', 'database/database.sqlite'),
}))

const inspire = defineCommand({
  name: 'inspire',
  description: 'Print a quote',
  run: (ctx) => { ctx.out.line('Simplicity is the ultimate sophistication.') },
})

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig({ app, database })
  .withRouting({
    web: defineRoutes([Route.get('/', (ctx) => ctx.json({ hello: true })).name('home')]),
    api: defineRoutes([Route.get('/users', [UserController, 'index']).name('users.index')]),
    apiPrefix: '/api',
  })
  .withCommands([inspire])
  .create()
`,
    'app/models/user.ts': `import { Model } from '${sourceUrl('entries/database.ts')}'

export class User extends Model('users', { fillable: ['name', 'email'] }) {}
`,
    'app/http/controllers/user.controller.ts': `import type { HttpContext } from '${sourceUrl('index.ts')}'
import { User } from '../../models/user.ts'

export class UserController {
  async index(ctx: HttpContext): Promise<Response> {
    return ctx.json({ data: await User.query().get() })
  }
}
`,
    'trace-hook.mjs': TRACE_HOOK,
  })
  return base
}

/** A folder that is no project at all (nothing but the trace hook), removed after the test file. */
export function plainFolder(): string {
  const base = makeTempDir('strut-plain-')
  writeFiles(base, { 'trace-hook.mjs': TRACE_HOOK })
  return base
}

/** Run the CLI from source in `base` under the trace hook; return its result and loaded URLs. */
export function tracedRun(
  base: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string; loaded: string[] } {
  const out = join(base, 'trace.json')
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(join(base, 'trace-hook.mjs')).href,
      join(ROOT, 'src', 'console', 'bin.ts'),
      ...args,
    ],
    {
      cwd: base,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', BOOT_TRACE_OUT: out },
      timeout: 120_000,
    },
  )
  const loaded = result.status === null ? [] : (JSON.parse(readFileSync(out, 'utf8')) as string[])
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, loaded }
}

/** Run the CLI from source in `base` (no hook) and return its exit status and wall time in ms. */
export function timedRun(
  base: string,
  args: readonly string[],
): { status: number | null; ms: number } {
  const started = performance.now()
  const result = spawnSync(process.execPath, [join(ROOT, 'src', 'console', 'bin.ts'), ...args], {
    cwd: base,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 120_000,
  })
  return { status: result.status, ms: performance.now() - started }
}
