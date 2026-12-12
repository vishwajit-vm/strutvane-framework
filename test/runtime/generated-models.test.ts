/**
 * Issue #13 (end-to-end run, 2026-12-01, everything from npm): an app with `customers` and
 * `orders` (`foreignId('customer_id').constrained()`) never served its CRUD API.
 *
 * 1. The models `make:migration` wrote had `fillable: []`, so every create was 422
 *    `unknown_field` while the UI offered the fields.
 * 2. After the developer listed `fillable` (with `is_active`) and added
 *    `customer() { return this.belongsTo(Customer, 'customer_id') }`, the boot still failed with
 *    "Order has no relation that says which model that is". The relation was there: resolving it
 *    validated `Customer`, whose `fillable` lists the privilege-like `is_active` without
 *    `allowSensitive`, and that error was swallowed into "no relation".
 *
 * Proven here on the app's exact setup (its migrations, its models, `node strut migrate`, the
 * generated `routes/resources.gen.ts`, a real boot and real requests on SQLite): the boot names
 * the real problem; with it fixed, the relation satisfies the check; and untouched model stubs are
 * filled by migrate so the API works without editing anything.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** The repro app's two migrations, verbatim (`_e2e/shop/database/migrations`). */
const CUSTOMERS = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('customers', (t) => {
      t.id()
      t.string('name')
      t.string('email').unique()
      t.boolean('is_active').default(true)
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('customers')
  },
})
`
const ORDERS = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.decimal('total', 10, 2)
      t.integer('quantity').default(1)
      t.date('ordered_on').nullable()
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('orders')
  },
})
`
/** The repro app's hand-edited models, verbatim apart from the package import. */
const EDITED_CUSTOMER = (
  extra = '',
): string => `import { Model } from '@strutvane/framework/database'

export class Customer extends Model('customers', {
  fillable: ['name', 'email', 'is_active'],${extra}
}) {}
`
const EDITED_ORDER = `import { Model } from '@strutvane/framework/database'
import { Customer } from './customer.ts'

export class Order extends Model('orders', {
  fillable: ['customer_id', 'total', 'quantity', 'ordered_on'],
}) {
  customer() {
    return this.belongsTo(Customer, 'customer_id')
  }
}
`
const API_ROUTES = `import { defineRoutes } from '@strutvane/framework'

export default defineRoutes([])
`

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

function read(root: string, path: string): string {
  return readFileSync(join(root, ...path.split('/')), 'utf8')
}

/** The shop app as `make:migration` left it: migrations, untouched model stubs, routes/api.ts. */
function shop(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-shop-'))
  folders.push(root)
  write(root, 'routes/api.ts', API_ROUTES)
  write(root, 'config/api.ts', "export default { prefix: '/api' }\n")
  write(root, 'database/migrations/2026_12_01_114944_create_customers_table.ts', CUSTOMERS)
  write(root, 'database/migrations/2026_12_01_114945_create_orders_table.ts', ORDERS)
  write(root, 'app/models/customer.ts', modelStub('customers'))
  write(root, 'app/models/order.ts', modelStub('orders'))
  return root
}

interface Output {
  readonly info: string[]
  readonly warn: string[]
}

async function run(root: string, name: 'migrate' | 'sync'): Promise<Output> {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) throw new Error(`no ${name} command`)
  const output: Output = { info: [], warn: [] }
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

/**
 * Boot the app the way `node strut dev` does: the generated routes file and the models it
 * imports, loaded from disk, with the package name pointed at this checkout. Each call loads
 * fresh copies (a query string), so one test can boot the app again after editing a model.
 */
async function boot(root: string, generation: string): Promise<Application> {
  for (const file of ['customer', 'order']) {
    const source = read(root, `app/models/${file}.ts`)
      .replaceAll("'@strutvane/framework/database'", `'${SRC}/database/index.ts'`)
      .replaceAll(`from './customer.ts'`, `from './customer.${generation}.ts'`)
      .replaceAll(`from './order.ts'`, `from './order.${generation}.ts'`)
    write(root, `app/models/${file}.${generation}.ts`, source)
  }
  const routes = read(root, 'routes/resources.gen.ts')
    .replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`)
    .replaceAll(/models\/(customer|order)\.ts'/g, `models/$1.${generation}.ts'`)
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

describe('issue #13: a belongsTo named like the column satisfies the boot check', () => {
  test("the app's own models: the boot names the related model's real problem, not 'no relation'", async () => {
    const root = shop()
    write(root, 'app/models/customer.ts', EDITED_CUSTOMER())
    write(root, 'app/models/order.ts', EDITED_ORDER)
    await run(root, 'migrate')
    const app = await boot(root, 'g1')
    const failure = await app.boot().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ name: 'BootError', code: 'unresolved_reference' })
    const message = (failure as Error).message
    expect(message).toContain('OrderController lets clients write Order.customer_id')
    expect(message).toContain('Order.customer() can')
    // The real reason, with its fix: Customer lists is_active without allowSensitive.
    expect(message).toContain('"is_active"')
    expect(message).toContain('allowSensitive')
    expect(message).not.toContain('has no relation')
  })

  test('a relation named like the column but pointing at another table is named as such', async () => {
    const root = shop()
    write(root, 'app/models/customer.ts', EDITED_CUSTOMER("\n  allowSensitive: ['is_active'],"))
    write(
      root,
      'app/models/order.ts',
      EDITED_ORDER.replace('this.belongsTo(Customer,', 'this.belongsTo(Order,'),
    )
    await run(root, 'migrate')
    const app = await boot(root, 'g4')
    const failure = await app.boot().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ name: 'BootError', code: 'unresolved_reference' })
    expect((failure as Error).message).toContain(
      'Order.customer() points at "orders" (Order), but orders.customer_id references "customers"',
    )
  })

  test('with the related model fixed, the relation satisfies the check and the API serves orders', async () => {
    const root = shop()
    write(root, 'app/models/customer.ts', EDITED_CUSTOMER("\n  allowSensitive: ['is_active'],"))
    write(root, 'app/models/order.ts', EDITED_ORDER)
    await run(root, 'migrate')
    const app = await boot(root, 'g2')
    await app.boot()
    const admin = testClient(app).withoutCsrf().actingAs(ADMIN)
    const customer = await admin.postJson('/api/customers', {
      name: 'Acme',
      email: 'buyer@acme.test',
      is_active: false,
    })
    customer.assertStatus(201)
    const customerId = (customer.json as { data: { id: number } }).data.id
    ;(
      await admin.postJson('/api/orders', { customer_id: customerId, total: '19.99' })
    ).assertStatus(201)
  })
})

describe('issue #13: migrate fills new models, so the generated API works untouched', () => {
  test('the stubs get fillable (no privilege-like columns) and the belongsTo, once', async () => {
    const root = shop()
    const output = await run(root, 'migrate')
    expect(output.info).toEqual(
      expect.arrayContaining([
        'Filled app/models/customer.ts from its migration (fillable and belongsTo relations)',
        'Filled app/models/order.ts from its migration (fillable and belongsTo relations)',
      ]),
    )
    const customer = read(root, 'app/models/customer.ts')
    expect(customer).toContain("fillable: ['name', 'email'],")
    expect(customer).toContain('//   is_active: privilege-like')
    // H-01: the parent side is written too, in RFC-0009's one-line shape.
    expect(customer).toContain("import { Order } from './order.ts'")
    expect(customer).toContain("  orders() {\n    return this.hasMany(Order, 'customer_id')\n  }")
    expect(output.info).toContain(
      'Added Customer.orders() to app/models/customer.ts (hasMany), so ?include=orders works',
    )
    const order = read(root, 'app/models/order.ts')
    expect(order).toContain("import { Customer } from './customer.ts'")
    expect(order).toContain("fillable: ['customer_id', 'total', 'quantity', 'ordered_on'],")
    expect(order).toContain(
      "  customer() {\n    return this.belongsTo(Customer, 'customer_id')\n  }",
    )
    // resources.json agrees with the models (the UI offers exactly what the API accepts).
    const resources = JSON.parse(read(root, '.strutvane/resources.json')) as {
      resources: {
        table: string
        fields: { name: string; fillable: boolean }[]
        relations: { name: string; kind: string }[]
      }[]
    }
    // The allow-list lists the new hasMany in the same migrate: no second run needed.
    expect(
      resources.resources.find((resource) => resource.table === 'customers')?.relations,
    ).toEqual([expect.objectContaining({ name: 'orders', kind: 'hasMany' })])
    const fillableOf = (table: string): string[] =>
      (resources.resources.find((resource) => resource.table === table)?.fields ?? [])
        .filter((field) => field.fillable)
        .map((field) => field.name)
    expect(fillableOf('customers')).toEqual(['name', 'email'])
    expect(fillableOf('orders')).toEqual(['customer_id', 'total', 'quantity', 'ordered_on'])

    // Idempotent, and an edited model is the developer's: neither migrate nor sync rewrites it.
    const again = await run(root, 'migrate')
    expect(again.info.join('\n')).not.toContain('Filled')
    expect(again.info.join('\n')).not.toContain('Added')
    expect(read(root, 'app/models/customer.ts')).toBe(customer)
    expect(read(root, 'app/models/order.ts')).toBe(order)
    const edited = customer.replace("fillable: ['name', 'email'],", "fillable: ['name'],")
    write(root, 'app/models/customer.ts', edited)
    const synced = await run(root, 'sync')
    expect(synced.info.join('\n')).not.toContain('Filled')
    expect(read(root, 'app/models/customer.ts')).toBe(edited)
  })

  test('the filled models boot and serve CRUD: include, 409 on a referenced delete, 422s', async () => {
    const root = shop()
    await run(root, 'migrate')
    const app = await boot(root, 'g3')
    await app.boot()
    const admin = testClient(app).withoutCsrf().actingAs(ADMIN)

    const created = await admin.postJson('/api/customers', { name: 'Acme', email: 'a@acme.test' })
    created.assertStatus(201)
    const customerId = (created.json as { data: { id: number } }).data.id
    const order = await admin.postJson('/api/orders', {
      customer_id: customerId,
      total: '42.50',
      quantity: 2,
      ordered_on: '2026-12-01',
    })
    order.assertStatus(201)
    const orderId = (order.json as { data: { id: number } }).data.id

    // H-01: the parent side is includable without any hand edit.
    const withOrders = await admin.getJson(`/api/customers/${customerId}?include=orders`)
    withOrders.assertStatus(200)
    expect(withOrders.json).toMatchObject({ data: { id: customerId, orders: [{ id: orderId }] } })

    const shown = await admin.getJson(`/api/orders/${orderId}?include=customer`)
    shown.assertStatus(200)
    expect(shown.json).toMatchObject({
      data: { id: orderId, customer_id: customerId, customer: { id: customerId, name: 'Acme' } },
    })

    // A privilege-like column the model left out is refused, never stored.
    ;(
      await admin.postJson('/api/customers', { name: 'B', email: 'b@b.test', is_active: false })
    ).assertStatus(422)
    // An id that names no customer is refused like one the caller may not see.
    ;(await admin.postJson('/api/orders', { customer_id: 999_999, total: '1.00' })).assertStatus(
      422,
    )
    // Duplicate email: 422 on the unique column.
    ;(await admin.postJson('/api/customers', { name: 'Again', email: 'a@acme.test' })).assertStatus(
      422,
    )
    // decimal(10, 2): 9 digits before the point is one too many.
    ;(
      await admin.postJson('/api/orders', { customer_id: customerId, total: '123456789.00' })
    ).assertStatus(422)
    // A customer an order still points at can't be deleted.
    ;(await admin.deleteJson(`/api/customers/${customerId}`)).assertStatus(409)
  })
})
