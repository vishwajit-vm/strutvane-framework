/**
 * RFC-0046 §5 over HTTP on a migrated app, with real policies, on SQLite and (when Docker runs
 * them) PostgreSQL, MySQL and MariaDB. The threat model's rows (§13):
 *
 * - the related list route `GET /customers/{customer}/orders`: a parent the caller may not view
 *   answers exactly like a missing one (404); the rows follow the related policy (403 without
 *   `viewAny`, its scope and `view` per row); the related index's query parameters apply;
 * - `?include=*` leaves out a relation the caller may not list, without a word, while naming it
 *   explicitly is a 403; a refused hop of a nested path is a 403; readable fields per hop;
 * - `?withCount=` counts only rows the caller could list, and needs `viewAny`;
 * - `relatedQueries = false` turns `*`, nested paths and counts off (422), one-level includes stay;
 * - the manifest names the related routes whose rows this actor may list (`relationRoutes`);
 * - boot: a relation name that would collide with a member route is refused, and an app's own
 *   route for the same path can't be registered twice.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { MANIFEST_PATH } from '../../../src/contracts/manifest.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import {
  ResourceController,
  resourceController,
} from '../../../src/http/app/resource-controller.ts'
import type { Constraint } from '../../../src/http/app/resource-model.ts'
import { defineRoutes, Route, type RouteEntry } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'
import { Category } from './fixtures/shop/models/category.ts'
import { Order } from './fixtures/shop/models/order.ts'
import { OrderItem } from './fixtures/shop/models/order-item.ts'
import { Product } from './fixtures/shop/models/product.ts'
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

const ADMIN_FIRST =
  'const has = (user, role) => user !== null && Array.isArray(user.roles) && user.roles.includes(role)\n'
/** Members list and see active customers only. */
const CUSTOMER_POLICY = `${ADMIN_FIRST}export default class CustomerPolicy {
  before(user) { return has(user, 'admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user, customer) { return user !== null && customer.status === 'active' }
  viewScope(user) { return user !== null && [{ column: 'status', equals: 'active' }] }
}
`
/** Members list and see single-item orders only. */
const ORDER_POLICY = `${ADMIN_FIRST}export default class OrderPolicy {
  before(user) { return has(user, 'admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user, order) { return user !== null && Number(order.quantity) === 1 }
  viewScope(user) { return user !== null && [{ column: 'quantity', equals: 1 }] }
}
`
/** Members see every order line, but never its product_id. */
const ORDER_ITEM_POLICY = `${ADMIN_FIRST}export default class OrderItemPolicy {
  before(user) { return has(user, 'admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
  readableFields(user) { return has(user, 'admin') ? undefined : ['id', 'order_id', 'quantity'] }
}
`
const OPEN_POLICY = (name: string): string => `export default class ${name}Policy {
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
}
`
/** Categories are admins only. */
const CATEGORY_POLICY = `${ADMIN_FIRST}export default class CategoryPolicy {
  before(user) { return has(user, 'admin') ? true : undefined }
}
`

const ADMIN: AuthUser = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER: AuthUser = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser

class CustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
}
class OrderController extends ResourceController<typeof Order> {
  protected readonly model = Order
}
class ProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
}
/** The same products with `*`, nested paths and counts turned off (RFC-0046 §6). */
class PlainProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
  protected override readonly relatedQueries = false
}

/** Order lines, with the controller's own list narrowed to single-item lines. */
class NarrowItemController extends ResourceController<typeof OrderItem> {
  protected readonly model = OrderItem
  protected override indexConstraints(): Constraint[] {
    return [{ column: 'quantity', equals: 1 }]
  }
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
  const root = mkdtempSync(join(tmpdir(), 'sv-related-q-'))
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
  write(root, 'app/policies/customer.policy.ts', CUSTOMER_POLICY)
  write(root, 'app/policies/order.policy.ts', ORDER_POLICY)
  write(root, 'app/policies/order-item.policy.ts', ORDER_ITEM_POLICY)
  write(root, 'app/policies/product.policy.ts', OPEN_POLICY('Product'))
  write(root, 'app/policies/tag.policy.ts', OPEN_POLICY('Tag'))
  write(root, 'app/policies/category.policy.ts', CATEGORY_POLICY)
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

const ROUTES: readonly RouteEntry[] = [
  Route.apiResource('customers', CustomerController, { relations: ['orders'] }),
  Route.apiResource('orders', OrderController, { relations: ['items'] }),
  Route.apiResource('products', ProductController, { relations: ['tags', 'categories'] }),
  Route.apiResource('plain-products', PlainProductController, {
    parameter: 'product',
    only: ['index', 'show'],
  }),
  Route.apiResource('order-items', resourceController(OrderItem), { parameter: 'order_item' }),
  Route.apiResource('tags', resourceController(Tag)),
  Route.apiResource('categories', resourceController(Category)),
]

function application(
  root: string,
  env: Readonly<Record<string, string>>,
  routes: readonly RouteEntry[] = ROUTES,
): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withRouting({ api: defineRoutes([...routes]) })
    .withMiddleware((middleware) => {
      middleware.rateLimiter('api', { maxAttempts: 100_000, decaySeconds: 60 })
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

type Json = Record<string, unknown>
const rows = (response: { json: unknown }): Json[] => (response.json as { data: Json[] }).data
const field = (list: readonly Json[], key: string): unknown[] => list.map((row) => row[key])

/** The seeded shop, ids by name. */
interface Shop {
  readonly acme: number
  readonly dormant: number
  readonly widget: number
}

/**
 * Acme (active): A-1 (1 item), A-2 (3 items). Dormant (inactive): D-1 (1 item). Widget: tags
 * sale + new, category Tools. Every order has one line of Widget.
 */
async function seed(app: Application): Promise<Shop> {
  return app.run(async () => {
    const acme = await Customer.forceCreate({ name: 'Acme', email: 'acme@example.test' })
    const dormant = await Customer.forceCreate({
      name: 'Dormant',
      email: 'dormant@example.test',
      status: 'inactive',
    })
    const widget = await Product.forceCreate({ name: 'Widget' })
    const sale = await Tag.forceCreate({ name: 'sale' })
    const fresh = await Tag.forceCreate({ name: 'new' })
    const tools = await Category.forceCreate({ name: 'Tools' })
    await widget.tags().attach([sale.id, fresh.id])
    await widget.categories().attach([tools.id])
    for (const [customer, number, quantity] of [
      [acme, 'A-1', 1],
      [acme, 'A-2', 3],
      [dormant, 'D-1', 1],
    ] as const) {
      const order = await Order.forceCreate({ customer_id: customer.id, number, quantity })
      await OrderItem.forceCreate({ order_id: order.id, product_id: widget.id, quantity })
    }
    return { acme: Number(acme.id), dormant: Number(dormant.id), widget: Number(widget.id) }
  })
}

describe.each(ENGINES)('related queries over HTTP on $name (RFC-0046 §5)', (engine) => {
  const run = (
    title: string,
    body: (ctx: Context) => Promise<void>,
    routes: readonly RouteEntry[] = ROUTES,
  ): void => {
    test.skipIf(engine.skipped !== undefined)(title, async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env, routes)
        await app.boot()
        const shop = await seed(app)
        const anonymous = testClient(app).withoutCsrf()
        await body({
          app,
          shop,
          anonymous,
          admin: anonymous.actingAs(ADMIN),
          member: anonymous.actingAs(MEMBER),
        })
      } finally {
        await drop()
      }
    })
  }

  run('the related list route: parent view or 404, rows by the related policy', async (t) => {
    const { shop, admin, member, anonymous } = t
    const mine = await member.getJson(`/api/customers/${shop.acme}/orders`)
    mine.assertStatus(200)
    // The member's order scope (single-item orders), and only Acme's.
    expect(field(rows(mine), 'number')).toEqual(['A-1'])
    const all = await admin.getJson(`/api/customers/${shop.acme}/orders?sort=-number`)
    expect(field(rows(all), 'number')).toEqual(['A-2', 'A-1'])
    // A parent the member may not view answers exactly like one that doesn't exist.
    const hidden = await member.getJson(`/api/customers/${shop.dormant}/orders`)
    const missing = await member.getJson('/api/customers/999999/orders')
    hidden.assertStatus(404)
    missing.assertStatus(404)
    const bare = (body: unknown): Json => {
      const { traceId: _trace, instance: _instance, ...rest } = body as Json
      return rest
    }
    expect(bare(hidden.json)).toEqual(bare(missing.json))
    expect(hidden.text).not.toContain('D-1')
    // A guest learns nothing either (these routes carry no `auth`: the policy refuses `view`).
    const guest = await anonymous.getJson(`/api/customers/${shop.acme}/orders`)
    guest.assertStatus(404)
    expect(bare(guest.json)).toEqual(bare(missing.json))
    // The member route still answers show.
    ;(await member.getJson(`/api/customers/${shop.acme}`)).assertStatus(200)
  })

  run(
    'the related list route takes the related index’s query, and refuses unknown names',
    async (t) => {
      const { shop, admin } = t
      const paged = await admin.getJson(
        `/api/customers/${shop.acme}/orders?sort=number&page[size]=1&page[total]=true&include=customer`,
      )
      paged.assertStatus(200)
      expect(field(rows(paged), 'number')).toEqual(['A-1'])
      expect((paged.json as { meta: { page: Json } }).meta.page).toMatchObject({
        total: 2,
        hasMore: true,
      })
      expect(((rows(paged)[0]?.['customer'] ?? {}) as Json)['name']).toBe('Acme')
      const filtered = await admin.getJson(
        `/api/customers/${shop.acme}/orders?filter[quantity][eq]=3`,
      )
      expect(field(rows(filtered), 'number')).toEqual(['A-2'])
      const counted = await admin.getJson(
        `/api/products/${shop.widget}/tags?withCount=products&sort=name`,
      )
      expect(rows(counted).map((row) => [row['name'], row['products_count']])).toEqual([
        ['new', 1],
        ['sale', 1],
      ])
      ;(await admin.getJson(`/api/customers/${shop.acme}/orders?nope=1`)).assertProblem(
        422,
        'validation_failed',
      )
    },
  )

  run('belongsToMany related routes go through the pivot; viewAny or 403', async (t) => {
    const { shop, admin, member } = t
    const tags = await member.getJson(`/api/products/${shop.widget}/tags?sort=name`)
    tags.assertStatus(200)
    expect(field(rows(tags), 'name')).toEqual(['new', 'sale'])
    const refused = await member.getJson(`/api/products/${shop.widget}/categories`)
    refused.assertStatus(403)
    expect(refused.text).not.toContain('Tools')
    const allowed = await admin.getJson(`/api/products/${shop.widget}/categories`)
    expect(field(rows(allowed), 'name')).toEqual(['Tools'])
  })

  run('`*` leaves out what the caller may not list; naming it is a 403', async (t) => {
    const { shop, admin, member } = t
    const wildcard = await member.getJson(`/api/products/${shop.widget}?include=*`)
    wildcard.assertStatus(200)
    const product = (wildcard.json as { data: Json }).data
    expect(Object.keys(product)).toContain('tags')
    expect(Object.keys(product)).not.toContain('categories')
    expect(wildcard.text).not.toContain('Tools')
    const listed = await member.getJson('/api/products?include=*')
    expect(Object.keys(rows(listed)[0] ?? {})).not.toContain('categories')
    ;(await member.getJson('/api/products?include=categories')).assertStatus(403)
    const all = await admin.getJson('/api/products?include=*')
    expect(Object.keys(rows(all)[0] ?? {})).toEqual(expect.arrayContaining(['tags', 'categories']))
  })

  run('nested includes: every hop checked, readable fields and scope per hop', async (t) => {
    const { shop, member } = t
    // A refused hop under an allowed one.
    const refused = await member.getJson('/api/tags?include=products.categories')
    refused.assertStatus(403)
    expect(refused.text).not.toContain('Tools')
    // Allowed: items and their order; the member never reads an item's product_id.
    const orders = await member.getJson('/api/orders?include=items.order&sort=number')
    orders.assertStatus(200)
    expect(field(rows(orders), 'number')).toEqual(['A-1', 'D-1'])
    const item = ((rows(orders)[0]?.['items'] ?? []) as Json[])[0] ?? {}
    expect(Object.keys(item).sort()).toEqual(['id', 'order', 'order_id', 'quantity'])
    expect((item['order'] as Json)['number']).toBe('A-1')
    // Products are also served by a controller with relatedQueries = false: the new forms can't
    // reach them through another resource either (admins only), while a one-level include can.
    ;(await member.getJson('/api/orders?include=items.product')).assertStatus(403)
    ;(await t.admin.getJson('/api/orders?include=items.product')).assertStatus(200)
    ;(await member.getJson('/api/order-items?include=product')).assertStatus(200)
    // A nested hop into orders keeps the member's order scope.
    const customers = await member.getJson(`/api/customers/${shop.acme}?include=orders.customer`)
    const placed = (customers.json as { data: { orders: Json[] } }).data.orders
    expect(field(placed, 'number')).toEqual(['A-1'])
    expect(((placed[0]?.['customer'] ?? {}) as Json)['name']).toBe('Acme')
    ;(await member.getJson('/api/orders?include=items.product.tags')).assertProblem(
      422,
      'validation_failed',
    )
  })

  run(
    'a model whose own controller narrows its lists is admins only for the related forms',
    async (t) => {
      const { admin, member } = t
      const listed = await admin.getJson('/api/orders?sort=number')
      const a1 = rows(listed).find((row) => row['number'] === 'A-1')?.['id']
      // The order lines controller adds indexConstraints(): nothing that can't replay it may list
      // order lines more widely than /api/order-items does.
      for (const path of [
        `/api/orders/${String(a1)}/items`,
        '/api/orders?include=items.order',
        '/api/orders?withCount=items',
      ]) {
        ;(await member.getJson(path)).assertStatus(403)
        ;(await admin.getJson(path)).assertStatus(200)
      }
      const wildcard = await member.getJson('/api/orders?include=*')
      wildcard.assertStatus(200)
      expect(Object.keys(rows(wildcard)[0] ?? {})).not.toContain('items')
      // A plain one-level include keeps its documented rule: the related policy.
      ;(await member.getJson('/api/orders?include=items')).assertStatus(200)
      // The controller's own list is narrowed as it says.
      expect(rows(await member.getJson('/api/order-items')).map((row) => row['quantity'])).toEqual([
        1, 1,
      ])
    },
    ROUTES.map((entry) =>
      entry === ROUTES[4]
        ? Route.apiResource('order-items', NarrowItemController, { parameter: 'order_item' })
        : entry,
    ),
  )

  run('withCount counts only what the caller could list, and needs viewAny', async (t) => {
    const { admin, member } = t
    const counted = await member.getJson('/api/customers?withCount=orders')
    expect(rows(counted).map((row) => [row['name'], row['orders_count']])).toEqual([['Acme', 1]])
    const full = await admin.getJson('/api/customers?withCount=orders&sort=name')
    expect(rows(full).map((row) => [row['name'], row['orders_count']])).toEqual([
      ['Acme', 2],
      ['Dormant', 1],
    ])
    ;(await member.getJson('/api/products?withCount=categories')).assertStatus(403)
    ;(await member.getJson('/api/orders?withCount=customer')).assertProblem(
      422,
      'validation_failed',
    )
  })

  run(
    'relatedQueries = false: `*`, nested paths and counts are 422, one level stays',
    async (t) => {
      const { member } = t
      for (const query of ['include=*', 'include=tags.products', 'withCount=tags'])
        (await member.getJson(`/api/plain-products?${query}`)).assertProblem(
          422,
          'validation_failed',
        )
      ;(await member.getJson('/api/plain-products?include=tags')).assertStatus(200)
    },
  )

  run('the manifest names the related routes this actor may list', async (t) => {
    const { admin, member } = t
    const routesOf = async (client: typeof admin): Promise<Record<string, unknown>> => {
      const manifest = (await client.getJson(MANIFEST_PATH)).json as {
        resources: { path: string; relationRoutes?: string[] }[]
      }
      return Object.fromEntries(
        manifest.resources.map((resource) => [resource.path, resource.relationRoutes]),
      )
    }
    const forAdmin = await routesOf(admin)
    expect(forAdmin['customers']).toEqual(['orders'])
    expect(forAdmin['orders']).toEqual(['items'])
    expect(forAdmin['products']).toEqual(['categories', 'tags'])
    expect(forAdmin['tags']).toBeUndefined()
    const forMember = await routesOf(member)
    expect(forMember['products']).toEqual(['tags'])
  })

  run(
    'the manifest leaves out a related route whose target is admins only for the related forms',
    async (t) => {
      const manifest = (await t.admin.getJson(MANIFEST_PATH)).json as {
        resources: { path: string; relationRoutes?: string[] }[]
      }
      const orders = manifest.resources.find((resource) => resource.path === 'orders')
      // Order lines' own controller narrows its lists: no tab that would answer 403 to members.
      expect(orders?.relationRoutes).toBeUndefined()
    },
    ROUTES.map((entry) =>
      entry === ROUTES[4]
        ? Route.apiResource('order-items', NarrowItemController, { parameter: 'order_item' })
        : entry,
    ),
  )

  test.skipIf(engine.skipped !== undefined)(
    'boot: an app’s own route for the same path is a duplicate',
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env, [
          ...ROUTES,
          Route.get('/customers/{customer}/orders', () => new Response('mine')),
        ])
        await expect(app.boot()).rejects.toMatchObject({ code: 'duplicate_route' })
      } finally {
        await drop()
      }
    },
  )
})

describe('related list routes at definition', () => {
  test('names and URLs: customers.related.orders, kebab-case segments', () => {
    const entry = Route.apiResource('customers', CustomerController, {
      relations: ['orders', 'lineItems'],
    })
    expect(entry.routes.map((route) => [route.action, route.path, route.name])).toEqual(
      expect.arrayContaining([
        ['related', '/customers/{customer}/orders', 'related.orders'],
        ['related', '/customers/{customer}/line-items', 'related.lineItems'],
      ]),
    )
  })

  test('with the extras: collection routes first, then member routes, related routes last', () => {
    const entry = Route.apiResource('customers', CustomerController as never, {
      extras: ['count', 'trash'],
      relations: ['orders'],
    })
    const paths = entry.routes.map((route) => `${route.methods.join(',')} ${route.path}`)
    expect(paths.indexOf('GET /customers/count')).toBeLessThan(
      paths.indexOf('GET /customers/{customer}'),
    )
    expect(paths.at(-1)).toBe('GET /customers/{customer}/orders')
    expect(paths).toContain('DELETE /customers/{customer}/force')
  })

  test('related routes follow show', () => {
    const entry = Route.apiResource('customers', CustomerController, {
      relations: ['orders'],
      except: ['show'],
    })
    expect(entry.routes.some((route) => route.action === 'related')).toBe(false)
  })

  test('names that collide with member routes, or are not method names, are refused', () => {
    for (const relation of ['restore', 'force', 'edit', 'Orders', 'line-items', '', '__proto__'])
      expect(() =>
        Route.apiResource('customers', CustomerController, { relations: [relation] }),
      ).toThrow(expect.objectContaining({ code: 'invalid_resource_relations' }))
    expect(() =>
      Route.apiResource('customers', CustomerController, {
        relations: 'orders' as unknown as readonly string[],
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid_resource_relations' }))
  })
})

interface Context {
  readonly app: Application
  readonly shop: Shop
  readonly anonymous: ReturnType<typeof testClient>
  readonly admin: ReturnType<typeof testClient>
  readonly member: ReturnType<typeof testClient>
}
