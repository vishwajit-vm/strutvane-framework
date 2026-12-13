/**
 * Every file `node strut migrate` writes must typecheck under the app's own `tsconfig.json`, in
 * every state of the app (acceptance N-05, 2026-12-13): with no resources yet,
 * `routes/resources.gen.ts` imported `Route` and never used it, so a fresh app's
 * `npm run typecheck` failed with TS6133 under `noUnusedLocals`.
 *
 * Proven here with the real compiler on three apps: none (only the identity table), one, and
 * many (a dashed path, a soft-deleting table, a foreign key with its belongsTo, an owner key). The
 * compiler options are the skeleton's `tsconfig.json`, verbatim; only `paths` is added, pointing
 * the package name at this checkout's sources (an installed app resolves it to `dist/`).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { modelStub } from '../../src/console/make/migration-stubs.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'

const TSC = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const ROOT = join(import.meta.dirname, '..', '..').replaceAll('\\', '/')
const SRC = `${ROOT}/src`
const ENV = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }

/** strutvane-skeleton `template/tsconfig.json` compilerOptions (main, 2026-12-13), verbatim. */
const APP_COMPILER_OPTIONS = {
  target: 'ES2024',
  lib: ['ES2024'],
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  moduleDetection: 'force',
  resolveJsonModule: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noPropertyAccessFromIndexSignature: true,
  useUnknownInCatchVariables: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  isolatedModules: true,
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  allowImportingTsExtensions: true,
  forceConsistentCasingInFileNames: true,
  skipLibCheck: true,
  noEmit: true,
  types: ['node'],
}

const migration = (body: string): string => `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
${body}
  },
  down() {},
})
`
const TABLES: Readonly<Record<string, string>> = {
  users: `    schema.create('users', (t) => {
      t.id()
      t.string('name')
      t.string('email').unique()
    })`,
  customers: `    schema.create('customers', (t) => {
      t.id()
      t.string('name', 100)
      t.timestamps()
      t.softDeletes()
    })`,
  order_items: `    schema.create('order_items', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.string('sku', 40)
      t.integer('quantity').default(1)
    })`,
  projects: `    schema.create('projects', (t) => {
      t.id()
      t.string('name', 120)
      t.foreignId('user_id').constrained('users').cascadeOnDelete()
      t.timestamps()
    })`,
}
const USER_MODEL = `import { Model } from '@strutvane/framework/database'

export class User extends Model('users', { fillable: ['name', 'email'] }) {}
`
const STATES: Readonly<Record<string, readonly string[]>> = {
  none: ['users'],
  one: ['users', 'customers'],
  many: ['users', 'customers', 'order_items', 'projects'],
}

const parent = mkdtempSync(join(tmpdir(), 'sv-tsc-'))
afterAll(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }))

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const modelFile = (table: string): string =>
  `app/models/${table.replace(/s$/, '').replaceAll('_', '-')}.ts`

async function migrate(root: string): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...ENV, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

describe('N-05: what migrate writes typechecks under the app tsconfig', () => {
  test('with no resources, one, and many', async () => {
    for (const [state, tables] of Object.entries(STATES)) {
      const root = join(parent, state)
      write(root, 'routes/api.ts', 'export default []\n')
      write(root, 'config/api.ts', "export default { prefix: '/api' }\n")
      tables.forEach((table, index) => {
        write(
          root,
          `database/migrations/2026_12_13_00000${index}_create_${table}_table.ts`,
          migration(TABLES[table] ?? ''),
        )
        write(root, modelFile(table), table === 'users' ? USER_MODEL : modelStub(table))
      })
      await migrate(root)
      // The state under test exists: the routes file is written even with nothing in it.
      expect(existsSync(join(root, 'routes', 'resources.gen.ts'))).toBe(true)
    }
    const framework = (entry: string): string[] => [`${SRC}/${entry}`]
    // One compile per app: each app's generated types augment the framework's registries.
    for (const state of Object.keys(STATES)) {
      const root = join(parent, state)
      // An app is an ES module package (`"type": "module"`), like the skeleton's.
      write(root, 'package.json', '{ "type": "module" }\n')
      write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            ...APP_COMPILER_OPTIONS,
            // An app has @types/node in its own node_modules; these apps borrow this checkout's.
            typeRoots: [`${ROOT}/node_modules/@types`],
            paths: {
              '@strutvane/framework': framework('index.ts'),
              '@strutvane/framework/database': framework('entries/database.ts'),
              '@strutvane/framework/schema': framework('entries/schema.ts'),
            },
          },
          // What migrate writes: the models it fills, the generated routes, the factories and
          // the generated types.
          include: ['app', 'routes/resources.gen.ts', 'database/factories', '.strutvane/types'],
        }),
      )
      const result = spawnSync(process.execPath, [TSC, '--noEmit', '-p', 'tsconfig.json'], {
        // tsc prints paths relative to its working directory.
        cwd: root,
        encoding: 'utf8',
        timeout: 300_000,
      })
      expect(result.error).toBeUndefined()
      const lines = `${result.stdout}${result.stderr}`.split('\n')
      // Only errors in the app's files count (the framework's own sources are checked by the
      // repo's typecheck), and no setup error (no file named) may hide them.
      expect({
        state,
        errors: lines.filter((line) =>
          /^(?:app|routes|database|\.strutvane)[\\/]|^error TS/.test(line),
        ),
      }).toEqual({ state, errors: [] })
    }
  }, 320_000)
})
