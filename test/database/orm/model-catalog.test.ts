/**
 * The model catalog end to end (RFC-0029 §6.6), on a real migrated app: SQLite, and PostgreSQL
 * when Docker runs it.
 *
 * - The class a `ResourceController` serves is the one the catalog answers, so its global scope
 *   applies: a row the scope hides stays hidden through the catalog's class, while a generic class
 *   over the same table (what activity-log used to fall back to) would show it.
 * - A table served behind a route gate (`can:billing`) answers `undefined`: the API serves it to
 *   admins only, so an add-on must not authorize it under the class's own policy.
 * - A model no route serves is found once the app registers it in a provider's `register()`.
 * - The entry's policy is the one the API serves under: a controller's own `policy` wins over the
 *   policy registered for the class, and a registered-only model gets the registered one.
 * - Two classes for one table answer `undefined`, with one warning.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { hasAdminRole, type Policy } from '../../../src/auth/gate.ts'
import { PolicyRegistryToken } from '../../../src/auth/policies.ts'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { LoggerToken } from '../../../src/core/tokens.ts'
import {
  configureOrm,
  Model,
  packageModel,
  registerSchema,
  type Scopes,
} from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import { ModelCatalogToken } from '../../../src/foundation/model-catalog.ts'
import {
  ResourceController,
  resourceController,
} from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { APP_KEY, MemoryLogger } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Category } from './fixtures/shop/models/category.ts'
import { Product } from './fixtures/shop/models/product.ts'
import { Tag } from './fixtures/shop/models/tag.ts'

/** The tags the app's API serves: every tag except the hidden ones (a global scope). */
class VisibleTag extends Model('tags', { fillable: ['name'] }) {
  static readonly globalScopes = {
    visible: (query) => query.where('name', '!=', 'hidden'),
  } satisfies Scopes<'tags'>
}

/** The policy the tags controller serves under (its own `policy`). */
const CONTROLLER_POLICY: Policy<unknown> = Object.freeze({ viewAny: () => true, view: () => true })
/** A different policy registered for the class: what a second discovery would have found. */
const REGISTERED_POLICY: Policy<unknown> = Object.freeze({ viewAny: () => false })

class TagController extends ResourceController<typeof VisibleTag> {
  protected readonly model = VisibleTag
  protected override readonly policy = CONTROLLER_POLICY
}

const migration = (table: string, body: string): string =>
  `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) { schema.create('${table}', (t) => {\n${body}\n  }) },
  down(schema) { schema.dropIfExists('${table}') },
})
`

const MIGRATIONS: readonly (readonly [string, string])[] = [
  [
    '2026_01_01_000000_create_products_table.ts',
    migration('products', "t.id()\nt.string('name', 100)"),
  ],
  [
    '2026_01_02_000000_create_categories_table.ts',
    migration('categories', "t.id()\nt.string('name', 100)"),
  ],
  [
    '2026_01_03_000000_create_category_product_table.ts',
    migration(
      'category_product',
      "t.id()\nt.foreignId('category_id').constrained().cascadeOnDelete()\nt.foreignId('product_id').constrained().cascadeOnDelete()",
    ),
  ],
  ['2026_01_04_000000_create_tags_table.ts', migration('tags', "t.id()\nt.string('name', 50)")],
  [
    '2026_01_05_000000_create_product_tag_table.ts',
    migration(
      'product_tag',
      "t.id()\nt.foreignId('product_id').constrained().cascadeOnDelete()\nt.foreignId('tag_id').constrained().cascadeOnDelete()",
    ),
  ],
]
const MODEL_FILES = ['product', 'category', 'category-product', 'tag', 'product-tag'] as const
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'shop', 'models')

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-model-catalog-'))
  folders.push(root)
  const write = (path: string, content: string): void => {
    const file = join(root, ...path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  for (const [file, content] of MIGRATIONS) write(`database/migrations/${file}`, content)
  for (const name of MODEL_FILES)
    write(`app/models/${name}.ts`, readFileSync(join(FIXTURES, `${name}.ts`), 'utf8'))
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const quiet = (): undefined => undefined
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: { line: quiet, success: quiet, info: quiet, warn: quiet, table: quiet },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

function application(
  root: string,
  env: Readonly<Record<string, string>>,
  register: readonly { readonly name: string; readonly table: string; readonly options: object }[],
): { readonly app: Application; readonly logger: MemoryLogger } {
  const logger = new MemoryLogger()
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([
      {
        name: 'test.models',
        register: (registering: Application) => {
          for (const model of register) registering.make(ModelCatalogToken).register(model)
        },
        // The policy registry is bound at kernel boot: register the class policies there.
        boot: (booting: Application) => {
          const policies = booting.make(PolicyRegistryToken)
          policies.register(VisibleTag, REGISTERED_POLICY)
          policies.register(Category, REGISTERED_POLICY)
        },
      },
    ])
    .withRouting({
      api: defineRoutes([
        Route.apiResource('tags', TagController),
        Route.apiResource('products', resourceController(Product)).middleware('can:billing'),
      ]),
    })
    .withMiddleware((middleware) => {
      middleware.defineAbility('billing', (user) => hasAdminRole(user))
    })
    .create()
  app.container.value(LoggerToken, logger)
  apps.push(app)
  return { app, logger }
}

interface EngineCase {
  readonly name: string
  readonly skipped: string | undefined
  database(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }>
}

const ENGINES: readonly EngineCase[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    database: async () => ({
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' },
      drop: async () => undefined,
    }),
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    database: async () => {
      const db = await serverDatabase('postgres')
      return { env: { DB_CONNECTION: 'pgsql', DB_URL: db.url }, drop: () => db.drop() }
    },
  },
]

describe.each(ENGINES)('the model catalog on a real app ($name)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('served class with its global scope; gated table refused; registered model found'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const { app } = application(root, env, [Category])
        await app.boot()
        const catalog = app.make(ModelCatalogToken)
        const hidden = await app.run(async () => {
          await Tag.forceCreate({ name: 'shown' })
          return Number((await Tag.forceCreate({ name: 'hidden' })).id)
        })

        const tags = await catalog.forTable('tags')
        expect(tags?.model).toBe(VisibleTag)
        // The controller's own policy, not the one registered for the class.
        expect(tags?.policy).toBe(CONTROLLER_POLICY)
        const viaCatalog = await app.run(() => tags?.model.query().find(hidden))
        const viaGeneric = await app.run(() => packageModel('tags').query().find(hidden))
        expect(viaCatalog).toBeUndefined() // the served class's global scope hides it ...
        expect(viaGeneric?.['name']).toBe('hidden') // ... a generic class would have shown it
        expect(await app.run(() => tags?.model.query().count())).toBe(1)

        // Served to admins only (a route gate): no class, so an add-on refuses the table.
        expect(await catalog.forTable('products')).toBeUndefined()
        // No route serves categories, but the app registered the class.
        const categories = await catalog.forTable('categories')
        expect(categories?.model).toBe(Category)
        expect(categories?.policy).toBe(REGISTERED_POLICY)
        expect(await catalog.forTable('product_tag')).toBeUndefined()
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title('two classes for one table: undefined, and one warning naming both'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const { app, logger } = application(root, env, [Tag])
        await app.boot()
        const catalog = app.make(ModelCatalogToken)
        expect(await catalog.forTable('tags')).toBeUndefined()
        expect(await catalog.forTable('tags')).toBeUndefined()
        const warnings = logger.entries.filter((entry) => entry.message.includes('model catalog'))
        expect(warnings).toHaveLength(1)
        expect(warnings[0]?.message).toContain('VisibleTag (table tags) and Tag (table tags)')
      } finally {
        await drop()
      }
    },
  )
})
