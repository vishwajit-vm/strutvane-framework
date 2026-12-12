/**
 * Relations come from the model (RFC-0009, acceptance F-11, 2026-12-01).
 *
 * The acceptance run created an app from npm and found that relation names came from foreign
 * keys instead of the model: `Order.items()` (hasMany) → `?include=items` answered 422 because
 * `resources.json` named it `orderItems`; `Product.tags()` (belongsToMany) → 422, absent from
 * `resources.json`; the pivot showed up as `productTag`, which no method backs; and the pivot
 * table got its own sidebar entry.
 *
 * Proven here over HTTP on a real migrated app, on SQLite and (when Docker runs them) MySQL,
 * MariaDB and PostgreSQL:
 * 1. a hasMany named after the method (`items`) is listed and includable; the derived name
 *    (`orderItems`) is not;
 * 2. many-to-many includes work from both sides (default pivot name and keys on one side, spelled
 *    out on the other), and follow the related model's policy (403 without `viewAny`);
 * 3. `resources.json` lists exactly the declared relations, with `belongsToMany` and its pivot;
 * 4. a pure pivot table keeps its API (attach rows) but is not in the manifest, so it has no
 *    sidebar entry; a table with more columns (`order_items`) stays a normal resource;
 * 5. a request can never run a model method that is not a one-line relation (`sendInvoice`,
 *    or a relation with an extra statement): 422, and the method never ran.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import type { ResourceManifest } from '../../../src/contracts/index.ts'
import { MANIFEST_PATH } from '../../../src/contracts/index.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import {
  ResourceController,
  TRUNCATED_INCLUDES_HEADER,
} from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import type { AppMetadata } from '../../../src/schema/generate/metadata.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'
import { Category } from './fixtures/shop/models/category.ts'
import { CategoryProduct } from './fixtures/shop/models/category-product.ts'
import { Order, sideEffects } from './fixtures/shop/models/order.ts'
import { OrderItem } from './fixtures/shop/models/order-item.ts'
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
    migration(
      'products',
      `      t.id()
      t.string('name', 100)`,
    ),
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
    migration(
      'categories',
      `      t.id()
      t.string('name', 100)`,
    ),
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
    migration(
      'tags',
      `      t.id()
      t.string('name', 50)`,
    ),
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

const ADMIN_FIRST = `before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }`
const EDITOR = `(user) => user !== null && Array.isArray(user.roles) && user.roles.includes('editor')`
/**
 * Members may list everything except categories; admins may do everything. Editors may update
 * products, and tags except the one named "locked". Members and editors may both create, update
 * and delete pivot rows by the pivot's own policy, so only the parents' `update` tells them apart
 * (RFC-0009 §5).
 */
const POLICIES: Readonly<Record<string, string>> = {
  customer: `export default class CustomerPolicy { ${ADMIN_FIRST} }\n`,
  order: `export default class OrderPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null } }\n`,
  'order-item': `export default class OrderItemPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null } }\n`,
  product: `const editor = ${EDITOR}\nexport default class ProductPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  update(user) { return editor(user) } }\n`,
  category: `export default class CategoryPolicy { ${ADMIN_FIRST} }\n`,
  'category-product': `export default class CategoryProductPolicy { ${ADMIN_FIRST} }\n`,
  tag: `const editor = ${EDITOR}\nexport default class TagPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  update(user, tag) { return editor(user) && tag.name !== 'locked' } }\n`,
  'product-tag': `export default class ProductTagPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  create(user) { return user !== null }\n  update(user) { return user !== null }\n  delete(user) { return user !== null } }\n`,
}

/** The fixture models, copied as text into the app so `node strut migrate` reads them. */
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
const EDITOR_USER: AuthUser = { id: '3', type: 'user', roles: ['editor'], attrs: {} } as AuthUser

class CustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
}
class OrderController extends ResourceController<typeof Order> {
  protected readonly model = Order
}
class OrderItemController extends ResourceController<typeof OrderItem> {
  protected readonly model = OrderItem
}
class ProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
}
class CategoryController extends ResourceController<typeof Category> {
  protected readonly model = Category
}
class CategoryProductController extends ResourceController<typeof CategoryProduct> {
  protected readonly model = CategoryProduct
}
class TagController extends ResourceController<typeof Tag> {
  protected readonly model = Tag
}
class ProductTagController extends ResourceController<typeof ProductTag> {
  protected readonly model = ProductTag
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
  const root = mkdtempSync(join(tmpdir(), 'sv-relations-'))
  folders.push(root)
  for (const [file, content] of MIGRATIONS) write(root, `database/migrations/${file}`, content)
  for (const [name, content] of Object.entries(POLICIES))
    write(root, `app/policies/${name}.policy.ts`, content)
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
  return root
}

async function migrate(
  root: string,
  env: Readonly<Record<string, string>>,
  warnings: string[] = [],
): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: (message: string) => {
        warnings.push(message)
      },
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

function application(root: string, env: Readonly<Record<string, string>>): Application {
  const routes = defineRoutes([
    Route.apiResource('customers', CustomerController),
    Route.apiResource('orders', OrderController),
    Route.apiResource('order-items', OrderItemController, { parameter: 'order_item' }),
    Route.apiResource('products', ProductController),
    Route.apiResource('categories', CategoryController),
    Route.apiResource('category-product', CategoryProductController, {
      parameter: 'category_product',
    }),
    Route.apiResource('tags', TagController),
    Route.apiResource('product-tag', ProductTagController, { parameter: 'product_tag' }),
  ])
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withRouting({ api: routes })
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

const idOf = (response: { json: unknown }): number =>
  Number((response.json as { data: { id: unknown } }).data.id)

describe.each(ENGINES)('relations come from the model on $name (F-11)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('named hasMany, many-to-many both ways, pivot without a screen, no method run'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        const warnings: string[] = []
        await migrate(root, env, warnings)
        // migrate says why each relation-like method is not includable (RFC-0009 §7).
        const skippedWarnings = warnings.filter((w) => w.includes("can't be included"))
        expect(skippedWarnings).toHaveLength(3)
        expect(skippedWarnings).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/Order\.audited\(\) .*: its body is not exactly one/),
            expect.stringMatching(/Product\.latestTags\(\) .*: a call is chained after/),
            expect.stringMatching(/^Tag\.featured\(\) .*: the schema does not back it/),
          ]),
        )

        // 3. resources.json lists exactly the declared relations.
        const metadata = JSON.parse(
          readFileSync(join(root, '.strutvane', 'resources.json'), 'utf8'),
        ) as AppMetadata
        const resource = (table: string) => metadata.resources.find((r) => r.table === table)
        expect(resource('orders')?.relations.map((r) => [r.name, r.kind, r.resource])).toEqual([
          ['customer', 'belongsTo', 'customers'],
          ['items', 'hasMany', 'order_items'],
        ])
        expect(resource('products')?.relations).toEqual([
          {
            name: 'categories',
            kind: 'belongsToMany',
            resource: 'categories',
            foreignKey: 'product_id',
            ownerKey: 'id',
            pivot: { table: 'category_product', relatedKey: 'category_id' },
          },
          {
            name: 'tags',
            kind: 'belongsToMany',
            resource: 'tags',
            foreignKey: 'product_id',
            ownerKey: 'id',
            pivot: { table: 'product_tag', relatedKey: 'tag_id' },
          },
        ])
        // F-11: no relation named after the pivot; the chained relation is skipped, with why.
        expect(resource('products')?.relations.map((r) => r.name)).not.toContain('productTag')
        expect(resource('products')?.skippedRelations).toEqual([
          { name: 'latestTags', reason: 'chained' },
        ])
        expect(resource('orders')?.skippedRelations).toEqual([{ name: 'audited', reason: 'shape' }])
        expect(resource('tags')?.skippedRelations).toEqual([{ name: 'featured', reason: 'schema' }])
        expect(resource('product_tag')).toMatchObject({ pivot: true, sidebar: { hidden: true } })
        expect(resource('categories')?.relations.map((r) => r.name)).toEqual(['products'])
        // 4. The pure pivot is flagged and hidden; order_items (it has a quantity) is not.
        expect(resource('category_product')).toMatchObject({
          pivot: true,
          sidebar: { hidden: true },
        })
        expect(resource('order_items')?.pivot).toBeUndefined()
        expect(resource('order_items')?.sidebar.hidden).toBe(false)

        const app = application(root, env)
        await app.boot()
        const anonymous = testClient(app).withoutCsrf()
        const admin = anonymous.actingAs(ADMIN)
        const member = anonymous.actingAs(MEMBER)

        const customer = await admin.postJson('/api/customers', {
          name: 'Acme',
          email: 'a@acme.test',
        })
        customer.assertStatus(201)
        const order = await admin.postJson('/api/orders', {
          customer_id: idOf(customer),
          number: 'N-1',
        })
        order.assertStatus(201)
        const widget = await admin.postJson('/api/products', { name: 'Widget' })
        const gadget = await admin.postJson('/api/products', { name: 'Gadget' })
        for (const product of [widget, gadget])
          (
            await admin.postJson('/api/order-items', {
              order_id: idOf(order),
              product_id: idOf(product),
              quantity: 2,
            })
          ).assertStatus(201)

        // 1. The hasMany is named after the method.
        const withItems = await admin.getJson(`/api/orders/${idOf(order)}?include=items`)
        withItems.assertStatus(200)
        expect((withItems.json as { data: { items: unknown[] } }).data.items).toHaveLength(2)
        ;(await admin.getJson(`/api/orders/${idOf(order)}?include=orderItems`)).assertProblem(
          422,
          'validation_failed',
        )

        // 4. The pivot keeps its API: attach rows through it; a duplicate pair is a 422.
        const tools = await admin.postJson('/api/categories', { name: 'Tools' })
        const toys = await admin.postJson('/api/categories', { name: 'Toys' })
        for (const [category, product] of [
          [tools, widget],
          [toys, widget],
          [tools, gadget],
        ] as const)
          (
            await admin.postJson('/api/category-product', {
              category_id: idOf(category),
              product_id: idOf(product),
            })
          ).assertStatus(201)
        ;(
          await admin.postJson('/api/category-product', {
            category_id: idOf(tools),
            product_id: idOf(widget),
          })
        ).assertProblem(422, 'validation_failed')

        // 2. Many-to-many from both sides, list and show.
        const products = await admin.getJson('/api/products?include=categories&sort=name')
        products.assertStatus(200)
        const listed = (
          products.json as { data: { name: string; categories: { name: string }[] }[] }
        ).data
        expect(listed.map((row) => [row.name, row.categories.map((c) => c.name).sort()])).toEqual([
          ['Gadget', ['Tools']],
          ['Widget', ['Tools', 'Toys']],
        ])
        const category = await admin.getJson(`/api/categories/${idOf(tools)}?include=products`)
        category.assertStatus(200)
        expect(
          (category.json as { data: { products: { name: string }[] } }).data.products
            .map((p) => p.name)
            .sort(),
        ).toEqual(['Gadget', 'Widget'])
        // The pivot's own include name is not a relation of products.
        ;(await admin.getJson('/api/products?include=categoryProduct')).assertProblem(
          422,
          'validation_failed',
        )
        // The related policy decides: members may list products, not categories.
        ;(await member.getJson('/api/products')).assertStatus(200)
        expect((await member.getJson('/api/products?include=categories')).status).toBe(403)

        // 4. The manifest: products, categories and order items have screens; the pivot has none.
        const manifest = (await admin.getJson(MANIFEST_PATH)).json as ResourceManifest
        const paths = manifest.resources.map((r) => r.path)
        expect(paths).toEqual(expect.arrayContaining(['products', 'categories', 'order-items']))
        expect(paths).not.toContain('category-product')

        // F-11 with the acceptance run's own names: ?include=tags through product_tag.
        const sale = await admin.postJson('/api/tags', { name: 'sale' })
        const locked = await admin.postJson('/api/tags', { name: 'locked' })
        const editor = anonymous.actingAs(EDITOR_USER)
        // 6. Pivot writes need update on both parents (RFC-0009 §5).
        const link = (product: typeof widget, tag: typeof sale) => ({
          product_id: idOf(product),
          tag_id: idOf(tag),
        })
        const linkCount = async (): Promise<number> =>
          ((await admin.getJson('/api/product-tag')).json as { data: unknown[] }).data.length
        // The member passes the pivot's own policy but may not update the product: 403.
        ;(await member.postJson('/api/product-tag', link(widget, sale))).assertStatus(403)
        // The editor may update the product, but not the "locked" tag: 403, nothing written.
        ;(await editor.postJson('/api/product-tag', link(widget, locked))).assertStatus(403)
        expect(await linkCount()).toBe(0)
        const saleLink = await editor.postJson('/api/product-tag', link(widget, sale))
        saleLink.assertStatus(201)
        const lockedLink = await admin.postJson('/api/product-tag', link(gadget, locked))
        lockedLink.assertStatus(201)
        // Moving a link onto (or away from) a parent the caller can't update: 403.
        ;(
          await editor.patchJson(`/api/product-tag/${idOf(saleLink)}`, { tag_id: idOf(locked) })
        ).assertStatus(403)
        ;(
          await editor.patchJson(`/api/product-tag/${idOf(lockedLink)}`, { tag_id: idOf(sale) })
        ).assertStatus(403)
        ;(await editor.deleteJson(`/api/product-tag/${idOf(lockedLink)}`)).assertStatus(403)
        ;(await member.deleteJson(`/api/product-tag/${idOf(saleLink)}`)).assertStatus(403)
        expect(await linkCount()).toBe(2)
        ;(await admin.postJson('/api/product-tag', link(widget, locked))).assertStatus(201)
        // H-04, on every engine: the duplicate pair is one issue for the combination, never one
        // "already taken" per column (neither column is unique on its own).
        const duplicatePair = await admin.postJson('/api/product-tag', link(widget, locked))
        duplicatePair.assertProblem(422, 'validation_failed')
        expect((duplicatePair.json as { issues: unknown[] }).issues).toEqual([
          expect.objectContaining({
            path: [],
            code: 'unique_combination',
            params: { fields: 'product_id, tag_id', attributes: 'Product and Tag' },
          }),
        ])
        expect(duplicatePair.text).not.toMatch(/UNIQUE constraint|duplicate key|Duplicate entry/i)

        const tagged = await admin.getJson(`/api/products/${idOf(widget)}?include=tags`)
        tagged.assertStatus(200)
        expect(
          (tagged.json as { data: { tags: { name: string }[] } }).data.tags
            .map((t) => t.name)
            .sort(),
        ).toEqual(['locked', 'sale'])
        expect(tagged.headers.get(TRUNCATED_INCLUDES_HEADER)).toBeNull()
        const fromTag = await admin.getJson(`/api/tags/${idOf(locked)}?include=products`)
        expect(
          (fromTag.json as { data: { products: { name: string }[] } }).data.products
            .map((p) => p.name)
            .sort(),
        ).toEqual(['Gadget', 'Widget'])
        for (const name of ['productTag', 'latestTags'])
          (await admin.getJson(`/api/products?include=${name}`)).assertProblem(
            422,
            'validation_failed',
          )
        // The per-parent cap (RFC-0009 §7): a cut is reported, on one record and on a list.
        configureOrm({ maxIncludedPerParent: 1 })
        try {
          const cut = await admin.getJson(`/api/products/${idOf(widget)}?include=tags`)
          expect((cut.json as { data: { tags: unknown[] } }).data.tags).toHaveLength(1)
          expect(cut.headers.get(TRUNCATED_INCLUDES_HEADER)).toBe('tags')
          const cutList = await admin.getJson('/api/products?include=tags')
          expect((cutList.json as { meta: { truncated?: string[] } }).meta.truncated).toEqual([
            'tags',
          ])
        } finally {
          configureOrm({ maxIncludedPerParent: 100 })
        }
        // 4. No screen for either pivot.
        const manifestAfter = (await admin.getJson(MANIFEST_PATH)).json as ResourceManifest
        expect(manifestAfter.resources.map((r) => r.path)).toEqual(
          expect.arrayContaining(['products', 'tags']),
        )
        expect(manifestAfter.resources.map((r) => r.path)).not.toContain('product-tag')

        // 5. A request never runs a method that is not a one-line relation.
        sideEffects.length = 0
        for (const name of ['sendInvoice', 'audited', 'constructor', 'save', 'toJSON']) {
          const response = await admin.getJson(`/api/orders/${idOf(order)}?include=${name}`)
          response.assertProblem(422, 'validation_failed')
          expect(response.json).toMatchObject({
            issues: [{ code: 'include_not_allowed', params: { relation: name } }],
          })
        }
        expect(sideEffects).toEqual([])
      } finally {
        await drop()
      }
    },
    120_000,
  )
})
