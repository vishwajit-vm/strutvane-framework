/**
 * The 0.4 acceptance shop (2026-12-06, `ACCEPTANCE-2026-12-06-0.4.md`), end to end: its six
 * migrations, the untouched model stubs `make:migration` writes, one `node strut migrate`, a real
 * boot and real requests on SQLite.
 *
 * - **H-01:** migrate wrote only `belongsTo`, so `?include=orderItems`, `?include=tags`,
 *   `?include=products` and `?include=orders` answered 422 until four methods were written by
 *   hand. Now the parent side is generated (hasMany per foreign key, belongsToMany on both sides
 *   of the pure pivot) and every include works after the first migrate.
 * - **H-03:** deleting a referenced customer said "This customers is still referenced…".
 * - **H-04:** a duplicate pivot pair gave two per-column `unique` issues.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { modelStub } from '../../src/console/make/migration-stubs.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { Application } from '../../src/foundation/application.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import { defineRoutes, type RouteEntry } from '../../src/routing/route.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src')).href
const ENV = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
const ADMIN = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser

const migration = (
  table: string,
  body: string,
): string => `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
      t.id()
${body}
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('${table}')
  },
})
`

/** The acceptance app's migrations (`e2e-0.4/demo04/database/migrations`), columns verbatim. */
const MIGRATIONS: readonly (readonly [string, string])[] = [
  ['customers', "      t.string('name')\n      t.string('email').unique()"],
  [
    'products',
    "      t.string('name', 120)\n      t.string('sku', 40).unique()\n      t.decimal('price', 10, 2)\n      t.integer('stock').default(0)",
  ],
  ['tags', "      t.string('name', 50).unique()"],
  [
    'product_tag',
    "      t.foreignId('product_id').constrained().cascadeOnDelete()\n      t.foreignId('tag_id').constrained().cascadeOnDelete()\n      t.unique(['product_id', 'tag_id'])",
  ],
  [
    'orders',
    "      t.foreignId('customer_id').constrained().restrictOnDelete()\n      t.decimal('total', 10, 2)",
  ],
  [
    'order_items',
    "      t.foreignId('order_id').constrained().cascadeOnDelete()\n      t.foreignId('product_id').constrained()\n      t.integer('quantity').default(1)\n      t.decimal('unit_price', 10, 2)",
  ],
]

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

const read = (root: string, path: string): string =>
  readFileSync(join(root, ...path.split('/')), 'utf8')

function shop(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-shop04-'))
  folders.push(root)
  write(
    root,
    'routes/api.ts',
    "import { defineRoutes } from '@strutvane/framework'\n\nexport default defineRoutes([])\n",
  )
  write(root, 'config/api.ts', "export default { prefix: '/api' }\n")
  MIGRATIONS.forEach(([table, body], index) => {
    write(
      root,
      `database/migrations/2026_12_06_1356${String(index).padStart(2, '0')}_create_${table}_table.ts`,
      migration(table, body),
    )
    write(root, `app/models/${table.replace(/s$/, '').replace(/_/g, '-')}.ts`, modelStub(table))
  })
  return root
}

async function migrate(root: string): Promise<{ info: string[]; warn: string[] }> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const output = { info: [] as string[], warn: [] as string[] }
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...ENV, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: (text: string) => output.info.push(text),
      warn: (text: string) => output.warn.push(text),
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  return output
}

/** Boot from disk like `node strut dev`, the package name pointed at this checkout. */
async function boot(root: string, generation: string): Promise<Application> {
  const models = readdirSync(join(root, 'app', 'models')).filter((file) =>
    /^[a-z-]+\.ts$/.test(file),
  )
  for (const file of models) {
    const source = read(root, `app/models/${file}`)
      .replaceAll("'@strutvane/framework/database'", `'${SRC}/database/index.ts'`)
      .replaceAll(/from '\.\/([a-z-]+)\.ts'/g, `from './$1.${generation}.ts'`)
    write(root, `app/models/${file.replace(/\.ts$/, `.${generation}.ts`)}`, source)
  }
  const routes = read(root, 'routes/resources.gen.ts')
    .replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`)
    .replaceAll(/models\/([a-z-]+)\.ts'/g, `models/$1.${generation}.ts'`)
  write(root, `routes/resources.${generation}.ts`, routes)
  const loaded = (await import(
    pathToFileURL(join(root, 'routes', `resources.${generation}.ts`)).href
  )) as { default: readonly RouteEntry[] }
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_KEY, ...ENV },
  })
    .withRouting({ api: defineRoutes([...loaded.default]) })
    .create()
  apps.push(app)
  return app
}

const idOf = (json: unknown): number => (json as { data: { id: number } }).data.id

describe('the 0.4 acceptance shop after one migrate, no hand edits', () => {
  test('H-01: the parent models get hasMany and belongsToMany in the one-line shape', async () => {
    const root = shop()
    const output = await migrate(root)
    expect(output.warn.filter((line) => line.startsWith('Did not add'))).toEqual([])
    const customer = read(root, 'app/models/customer.ts')
    expect(customer).toContain("  orders() {\n    return this.hasMany(Order, 'customer_id')\n  }")
    const order = read(root, 'app/models/order.ts')
    expect(order).toContain("return this.belongsTo(Customer, 'customer_id')")
    expect(order).toContain("  orderItems() {\n    return this.hasMany(OrderItem, 'order_id')\n  }")
    expect(order).toContain("import { OrderItem } from './order-item.ts'")
    const product = read(root, 'app/models/product.ts')
    expect(product).toContain("return this.hasMany(OrderItem, 'product_id')")
    expect(product).toContain(
      "  tags() {\n    return this.belongsToMany(Tag, 'product_tag', 'product_id', 'tag_id')\n  }",
    )
    // The pivot gets no hasMany on its parents: belongsToMany replaces it.
    expect(product).not.toContain('productTag')
    const tag = read(root, 'app/models/tag.ts')
    expect(tag).toContain(
      "  products() {\n    return this.belongsToMany(Product, 'product_tag', 'tag_id', 'product_id')\n  }",
    )
    expect(output.info).toEqual(
      expect.arrayContaining([
        'Added Order.orderItems() to app/models/order.ts (hasMany), so ?include=orderItems works',
        'Added Product.tags() to app/models/product.ts (belongsToMany), so ?include=tags works',
        'Added Tag.products() to app/models/tag.ts (belongsToMany), so ?include=products works',
      ]),
    )
    const resources = JSON.parse(read(root, '.strutvane/resources.json')) as {
      resources: { table: string; relations: { name: string; kind: string }[] }[]
    }
    const names = (table: string): string[] =>
      (resources.resources.find((resource) => resource.table === table)?.relations ?? []).map(
        (relation) => `${relation.name}:${relation.kind}`,
      )
    expect(names('customers')).toEqual(['orders:hasMany'])
    expect(names('orders')).toEqual(['customer:belongsTo', 'orderItems:hasMany'])
    expect(names('products').sort()).toEqual(['orderItems:hasMany', 'tags:belongsToMany'])
    expect(names('tags')).toEqual(['products:belongsToMany'])

    // A second migrate adds nothing and changes nothing.
    const again = await migrate(root)
    expect(again.info.join('\n')).not.toContain('Added')
    expect(read(root, 'app/models/product.ts')).toBe(product)
  })

  // Root ignores file permissions on Linux and macOS, so the check can't be made there.
  test.skipIf(process.getuid?.() === 0)(
    'a read-only parent model: migrate still succeeds, warns with the method to add, file unchanged',
    async () => {
      const root = shop()
      const customer = `import { Model } from '@strutvane/framework/database'
export class Customer extends Model('customers', { fillable: ['name', 'email'] }) {}
`
      write(root, 'app/models/customer.ts', customer)
      const file = join(root, 'app', 'models', 'customer.ts')
      chmodSync(file, 0o444)
      try {
        // Before the fix the write threw after the migration had committed, and no warning printed.
        const output = await migrate(root)
        expect(output.warn).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              /^Did not add orders\(\) to app\/models\/customer\.ts: app\/models\/customer\.ts could not be written: E(?:ACCES|PERM)\. To include it, add a one-line method/,
            ),
          ]),
        )
        expect(read(root, 'app/models/customer.ts')).toBe(customer)
        // Everything after the skipped file still happened.
        expect(read(root, 'app/models/order.ts')).toContain('orderItems() {')
        expect(read(root, '.strutvane/resources.json')).toContain('"order_items"')
      } finally {
        chmodSync(file, 0o644)
      }
    },
  )

  test('a parent model with a member of the planned name: the warning suggests a free name', async () => {
    const root = shop()
    write(
      root,
      'app/models/customer.ts',
      `import { Model } from '@strutvane/framework/database'
export class Customer extends Model('customers', { fillable: ['name', 'email'] }) {
  orders(): number {
    return 0
  }
}
`,
    )
    const output = await migrate(root)
    const warning = output.warn.find((line) => line.startsWith('Did not add orders()'))
    expect(warning).toBe(
      "Did not add orders() to app/models/customer.ts: Customer already has a member named orders. To include it, add a one-line method under a free name, e.g. ordersRows() { return this.hasMany(Order, 'customer_id') }, then run node strut migrate.",
    )
  })

  test('H-03: a label that differs from the table is the one record_in_use names', async () => {
    const root = shop()
    // Table `customers`, label "Client": only the controller's own label can say "client"; the
    // generic mapping derives "customer" from the table. Removing the try/catch in
    // ResourceController.destroy makes this answer "This customer is still referenced…".
    write(
      root,
      'app/models/customer.ts',
      `import { Model } from '@strutvane/framework/database'
export class Customer extends Model('customers', { fillable: ['name', 'email'] }) {
  static override metadata() {
    return { ...super.metadata(), label: { singular: 'Client', plural: 'Clients' } }
  }
}
`,
    )
    await migrate(root)
    const app = await boot(root, 's2')
    await app.boot()
    const admin = testClient(app).withoutCsrf().actingAs(ADMIN)
    const customerId = idOf(
      (await admin.postJson('/api/customers', { name: 'Acme', email: 'a@acme.test' })).json,
    )
    ;(
      await admin.postJson('/api/orders', { customer_id: customerId, total: '25.00' })
    ).assertStatus(201)
    const inUse = await admin.deleteJson(`/api/customers/${customerId}`)
    inUse.assertStatus(409)
    expect(inUse.json).toMatchObject({
      code: 'record_in_use',
      detail: 'This client is still referenced by other records.',
    })
  })

  test('every include works, a duplicate pivot pair is one issue, and in-use names the label', async () => {
    const root = shop()
    await migrate(root)
    const app = await boot(root, 's1')
    await app.boot()
    const admin = testClient(app).withoutCsrf().actingAs(ADMIN)

    const customerId = idOf(
      (await admin.postJson('/api/customers', { name: 'Acme', email: 'a@acme.test' })).json,
    )
    const productId = idOf(
      (await admin.postJson('/api/products', { name: 'Widget', sku: 'W-1', price: '12.50' })).json,
    )
    const tagId = idOf((await admin.postJson('/api/tags', { name: 'red' })).json)
    ;(
      await admin.postJson('/api/product-tag', { product_id: productId, tag_id: tagId })
    ).assertStatus(201)
    const orderId = idOf(
      (await admin.postJson('/api/orders', { customer_id: customerId, total: '25.00' })).json,
    )
    ;(
      await admin.postJson('/api/order-items', {
        order_id: orderId,
        product_id: productId,
        unit_price: '12.50',
      })
    ).assertStatus(201)

    const orders = await admin.getJson(`/api/customers/${customerId}?include=orders`)
    orders.assertStatus(200)
    expect(orders.json).toMatchObject({ data: { orders: [{ id: orderId }] } })
    const items = await admin.getJson(`/api/orders/${orderId}?include=orderItems,customer`)
    items.assertStatus(200)
    expect(items.json).toMatchObject({
      data: { customer: { id: customerId }, orderItems: [{ product_id: productId }] },
    })
    const tags = await admin.getJson(`/api/products/${productId}?include=tags`)
    tags.assertStatus(200)
    expect(tags.json).toMatchObject({ data: { tags: [{ id: tagId, name: 'red' }] } })
    const products = await admin.getJson(`/api/tags/${tagId}?include=products`)
    products.assertStatus(200)
    expect(products.json).toMatchObject({ data: { products: [{ id: productId }] } })

    // A refused include: the short catalog message for every client (the developer's fix hint is
    // logged once per model instead; relation-allow-list.test.ts).
    const refused = await admin.getJson(`/api/orders/${orderId}?include=lines`)
    refused.assertStatus(422)
    expect(refused.json).toMatchObject({
      issues: [
        {
          code: 'include_not_allowed',
          params: { relation: 'lines' },
          message: 'Including "lines" is not allowed.',
        },
      ],
    })

    // H-04: one issue for the composite unique pair, not "Product id" and "Tag id" separately.
    const duplicate = await admin.postJson('/api/product-tag', {
      product_id: productId,
      tag_id: tagId,
    })
    duplicate.assertStatus(422)
    const issues = (
      duplicate.json as { issues: { code: string; path: unknown[]; message: string }[] }
    ).issues
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      code: 'unique_combination',
      path: [],
      params: { fields: 'product_id, tag_id' },
      message: 'This combination of Product and Tag is already taken.',
    })

    // H-03: the model's singular label, not the table name.
    const inUse = await admin.deleteJson(`/api/customers/${customerId}`)
    inUse.assertStatus(409)
    expect(inUse.json).toMatchObject({
      code: 'record_in_use',
      detail: 'This customer is still referenced by other records.',
    })
  })
})
