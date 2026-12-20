/**
 * Related checks use the related model's own policy (security review of 0.5.6, H-1).
 *
 * A `ResourceController` authorizes *related* models in three places: `?include=` (`viewAny`, the
 * list scope and `view` on every included row), a written foreign key (`view` on the referenced
 * row) and a pivot write (`update` on both parents). Each must use the policy the related model's
 * own API is served under, resolved like boot resolves it: the serving controller's `policy`,
 * else `app/policies`, else its `fallbackPolicy()`. A model no route serves uses `app/policies`,
 * else admins only.
 *
 * The whole class, over HTTP on a real migrated app (SQLite, and PostgreSQL, MySQL and MariaDB
 * when Docker runs them), with the role-map opt-in on and a provider that grants members
 * everything, so the generated resources are open to them. The related models (customers and
 * products) are served by hand-written controllers that keep them admin-only, in each of the
 * ways an app can: (a) an inline `policy`, (b) the `make:controller --resource` stub's
 * `fallbackPolicy()`, (c) no route at all, and (d) generated controllers (open to members by the
 * role map) behind a route gate, `can:billing`, that only admins pass: related checks can't replay
 * a route gate, so they treat the model as admins only. In every case a member is refused the
 * include, the foreign key and the pivot write, while an admin gets all three.
 *
 * Also: a failed build of the served-policies map is not cached; the next check builds it again.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { hasAdminRole, type Policy } from '../../../src/auth/gate.ts'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import type { PermissionProvider } from '../../../src/contracts/permission.ts'
import { PermissionProviderToken } from '../../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import {
  ADMIN_ONLY,
  type RecordOf,
  ResourceController,
  resourceController,
} from '../../../src/http/app/resource-controller.ts'
import { ServedPoliciesToken } from '../../../src/http/app/served-policies.ts'
import { defineRoutes, Route, type RouteEntry } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'
import { Order } from './fixtures/shop/models/order.ts'
import { Product } from './fixtures/shop/models/product.ts'
import { ProductTag } from './fixtures/shop/models/product-tag.ts'
import { Tag } from './fixtures/shop/models/tag.ts'

const migration = (
  table: string,
  body: string,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
${body}
    })
  },
  down(schema) { schema.dropIfExists('${table}') },
})
`

const MIGRATIONS: readonly (readonly [string, string])[] = [
  [
    '2026_01_01_000000_create_customers_table.ts',
    migration(
      'customers',
      `      t.id()
      t.string('name', 100)
      t.string('email').unique()
      t.enum('status', ['active', 'inactive']).default('active')
      t.decimal('credit_limit', 12, 2).default(0)
      t.text('notes').nullable()
      t.string('api_token', 80).nullable()
      t.timestamps()
      t.softDeletes()`,
    ),
  ],
  [
    '2026_01_02_000000_create_orders_table.ts',
    migration(
      'orders',
      `      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 30).unique()
      t.decimal('total', 12, 2).default(0)
      t.integer('quantity').default(1)
      t.timestamps()`,
    ),
  ],
  [
    '2026_01_03_000000_create_products_table.ts',
    migration('products', `      t.id()\n      t.string('name', 100)`),
  ],
  [
    '2026_01_04_000000_create_order_items_table.ts',
    migration(
      'order_items',
      `      t.id()
      t.foreignId('order_id').constrained().cascadeOnDelete()
      t.foreignId('product_id').constrained()
      t.integer('quantity').default(1)`,
    ),
  ],
  [
    '2026_01_05_000000_create_categories_table.ts',
    migration('categories', `      t.id()\n      t.string('name', 100)`),
  ],
  [
    '2026_01_06_000000_create_category_product_table.ts',
    migration(
      'category_product',
      `      t.id()
      t.foreignId('category_id').constrained().cascadeOnDelete()
      t.foreignId('product_id').constrained().cascadeOnDelete()
      t.unique(['category_id', 'product_id'])`,
    ),
  ],
  [
    '2026_01_07_000000_create_tags_table.ts',
    migration('tags', `      t.id()\n      t.string('name', 50)`),
  ],
  [
    '2026_01_08_000000_create_product_tag_table.ts',
    migration(
      'product_tag',
      `      t.id()
      t.foreignId('product_id').constrained().cascadeOnDelete()
      t.foreignId('tag_id').constrained().cascadeOnDelete()
      t.unique(['product_id', 'tag_id'])`,
    ),
  ],
]

const MODEL_FILES = [
  'order',
  'order-item',
  'product',
  'category',
  'category-product',
  'tag',
  'product-tag',
] as const
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

const ADMIN: AuthUser = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER: AuthUser = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser

/** A provider that grants members every permission: generated resources are open to them. */
const GRANT_MEMBERS: PermissionProvider = {
  async can(actor) {
    const allowed = actor?.roles.includes('member') === true
    return { allowed, reason: allowed ? 'test:member' : 'default-deny' }
  },
  async filterFor(actor) {
    return actor?.roles.includes('member') === true ? { op: 'true' } : { op: 'false' }
  },
}

/** Admins only, written inline the way an app writes `protected readonly policy = …`. */
class InlineAdminPolicy implements Policy<unknown> {
  before(user: AuthUser | null): boolean | undefined {
    return hasAdminRole(user) ? true : undefined
  }
}

// (a) an inline policy on the controller
class InlineCustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
  protected override readonly policy = new InlineAdminPolicy() as Policy<RecordOf<typeof Customer>>
}
class InlineProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
  protected override readonly policy = new InlineAdminPolicy() as Policy<RecordOf<typeof Product>>
}
// (b) the make:controller --resource stub: no policy, fallbackPolicy() is ADMIN_ONLY
class StubCustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
  override fallbackPolicy(): Policy<RecordOf<typeof Customer>> {
    return ADMIN_ONLY as Policy<RecordOf<typeof Customer>>
  }
}
class StubProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
  override fallbackPolicy(): Policy<RecordOf<typeof Product>> {
    return ADMIN_ONLY as Policy<RecordOf<typeof Product>>
  }
}

type Variant = 'inline policy' | 'stub fallbackPolicy' | 'no route' | 'route gate'

/** How customers and products are served in each variant (generated resources stay the same). */
function relatedRoutes(variant: Variant): RouteEntry[] {
  if (variant === 'no route') return []
  if (variant === 'route gate')
    return [
      Route.apiResource('customers', resourceController(Customer)).middleware('can:billing'),
      Route.apiResource('products', resourceController(Product)).middleware('can:billing'),
    ]
  const [customers, products] =
    variant === 'inline policy'
      ? [InlineCustomerController, InlineProductController]
      : [StubCustomerController, StubProductController]
  return [Route.apiResource('customers', customers), Route.apiResource('products', products)]
}

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-related-'))
  folders.push(root)
  for (const [file, content] of MIGRATIONS) write(root, `database/migrations/${file}`, content)
  for (const name of MODEL_FILES)
    write(
      root,
      `app/models/${name}.ts`,
      readFileSync(join(FIXTURES, 'shop', 'models', `${name}.ts`), 'utf8'),
    )
  write(
    root,
    'app/models/customer.ts',
    readFileSync(join(FIXTURES, 'app', 'models', 'customer.ts'), 'utf8'),
  )
  // The opt-in: policy-less generated resources follow the role map.
  write(root, 'config/auth.ts', "export default { generatedResources: 'role-map' }\n")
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
  variant: Variant,
): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([
      {
        name: 'test.permissions',
        register: (registering: Application) => {
          registering.container.value(PermissionProviderToken, GRANT_MEMBERS)
        },
      },
    ])
    .withRouting({
      api: defineRoutes([
        // What routes/resources.gen.ts declares for models without their own controller.
        Route.apiResource('orders', resourceController(Order)),
        Route.apiResource('tags', resourceController(Tag)),
        Route.apiResource('product-tag', resourceController(ProductTag), {
          parameter: 'product_tag',
        }),
        ...relatedRoutes(variant),
      ]),
    })
    .withMiddleware((middleware) => {
      middleware.rateLimiter('api', { maxAttempts: 100_000, decaySeconds: 60 })
      middleware.defineAbility('billing', (user) => hasAdminRole(user))
    })
    .create()
  apps.push(app)
  return app
}

interface EngineCase {
  readonly name: 'sqlite' | 'postgres' | 'mysql' | 'mariadb'
  readonly skipped: string | undefined
  database(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }>
}

const server =
  (engine: 'postgres' | 'mysql' | 'mariadb'): EngineCase['database'] =>
  async () => {
    const db = await serverDatabase(engine)
    const connection = engine === 'postgres' ? 'pgsql' : engine
    return { env: { DB_CONNECTION: connection, DB_URL: db.url }, drop: () => db.drop() }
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
  { name: 'postgres', skipped: skipReason('postgres'), database: server('postgres') },
  { name: 'mysql', skipped: skipReason('mysql'), database: server('mysql') },
  { name: 'mariadb', skipped: skipReason('mariadb'), database: server('mariadb') },
]

const VARIANTS: readonly Variant[] = [
  'inline policy',
  'stub fallbackPolicy',
  'no route',
  'route gate',
]

const idOf = (response: { json: unknown }): number =>
  Number((response.json as { data: { id: unknown } }).data.id)

describe.each(ENGINES)('related checks use the related model’s own policy ($name)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined).each(VARIANTS)(
    title('customers and products admin-only by %s: a member gets no include, key or pivot write'),
    async (variant) => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env, variant)
        await app.boot()
        const anonymous = testClient(app).withoutCsrf()
        const admin = anonymous.actingAs(ADMIN)
        const member = anonymous.actingAs(MEMBER)

        // Rows the related resources hold, written by the ORM (variant "no route" has no API).
        const { customer, product } = await app.run(async () => ({
          customer: Number(
            (await Customer.forceCreate({ name: 'Acme', email: 'acme@example.test' })).id,
          ),
          product: Number((await Product.forceCreate({ name: 'Widget' })).id),
        }))

        // The generated resources are open to members (the role map grants everything) ...
        ;(await member.getJson('/api/orders')).assertStatus(200)
        // ... and the gated ones' own API refuses them (the route gate), as it should.
        if (variant === 'route gate') {
          ;(await member.getJson('/api/customers')).assertStatus(403)
          ;(await admin.getJson('/api/customers')).assertStatus(200)
        }
        const tag = await member.postJson('/api/tags', { name: 'sale' })
        tag.assertStatus(201)

        // ... but the related models stay admin-only, in every related check.
        // 1. A foreign key to a row the member may not view: 422, nothing written.
        const order = { customer_id: customer, number: 'A-1' }
        const refused = await member.postJson('/api/orders', order)
        refused.assertProblem(422, 'validation_failed')
        expect(JSON.stringify(refused.json)).not.toContain('Acme')
        const placed = await admin.postJson('/api/orders', order)
        placed.assertStatus(201)

        // 2. Including the related rows: refused for the member, shown to the admin.
        for (const path of [
          `/api/orders?include=customer`,
          `/api/orders/${idOf(placed)}?include=customer`,
          `/api/tags/${idOf(tag)}?include=products`,
          '/api/tags?include=products',
        ]) {
          const included = await member.getJson(path)
          expect(included.status, path).toBe(403)
          expect(included.text, path).not.toContain('Acme')
          expect(included.text, path).not.toContain('Widget')
        }
        const shown = await admin.getJson(`/api/orders/${idOf(placed)}?include=customer`)
        shown.assertStatus(200).assertJsonPath('data.customer.name', 'Acme')

        // 3. A pivot write needs view and update on a product the member may not touch: refused
        //    for attach, move and detach alike; the admin's link stands.
        const link = { product_id: product, tag_id: idOf(tag) }
        // Attaching: the product is not even visible to the member, so the key is refused first.
        const attach = await member.postJson('/api/product-tag', link)
        attach.assertProblem(422, 'validation_failed').assertJsonPath('issues.0.code', 'not_found')
        const linked = await admin.postJson('/api/product-tag', link)
        linked.assertStatus(201)
        const other = await admin.postJson('/api/tags', { name: 'new' })
        ;(
          await member.patchJson(`/api/product-tag/${idOf(linked)}`, { tag_id: idOf(other) })
        ).assertStatus(403)
        ;(await member.deleteJson(`/api/product-tag/${idOf(linked)}`)).assertStatus(403)
        const links = (await admin.getJson('/api/product-tag')).json as {
          data: { tag_id: unknown }[]
        }
        expect(links.data.map((row) => Number(row.tag_id))).toEqual([idOf(tag)])
      } finally {
        await drop()
      }
    },
  )
})

class FlakyCustomerController extends ResourceController<typeof Customer> {
  static failNext = false
  protected readonly model = Customer
  protected override readonly policy = new InlineAdminPolicy() as Policy<RecordOf<typeof Customer>>
  constructor() {
    super()
    if (FlakyCustomerController.failNext) {
      FlakyCustomerController.failNext = false
      throw new Error('controller construction failed once')
    }
  }
}

describe('the served-policies map', () => {
  test('a failed build is not kept: the next related check builds it again', async () => {
    const root = appFolder()
    const env = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
    await migrate(root, env)
    const app = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
    })
      .withRouting({
        api: defineRoutes([Route.apiResource('customers', FlakyCustomerController)]),
      })
      .create()
    apps.push(app)
    await app.boot()
    const served = app.make(ServedPoliciesToken)
    FlakyCustomerController.failNext = true
    await expect(served.policyFor(Customer)).rejects.toThrow('controller construction failed once')
    // Not a cached rejection: the map is built again, and the model resolves.
    expect(await served.policyFor(Customer)).toBeInstanceOf(InlineAdminPolicy)
  })
})
