/**
 * The `resource.beforeQuery` and `resource.serialize` hooks on the v2 `ResourceController`.
 *
 * Both are documented extension points (hub `docs/17-integration-map.md` §4: `@strutvane/auth`
 * strips fields the actor may not read with `auth.fieldRead` on `resource.serialize`), but until
 * this change only the v1 `createHttpApp` resource routes ran them: on a v2 app a registered
 * handler silently did nothing.
 *
 * Proven over HTTP on a real migrated app (SQLite, and PostgreSQL, MySQL and MariaDB when Docker
 * runs them), with customers (a policy that limits members to the `north` region) and their
 * orders (open to every signed-in user), and a package-like provider whose handlers act only for
 * members:
 *
 * 1. `resource.serialize` (members lose customers' `notes` and orders' `total`): the field is
 *    gone from lists, show, the records store/update/restore return, `?fields=` asking for it,
 *    and included rows on both sides of the relation; each record's payload holds its own fields
 *    only (included relations are serialised on their own, with the related resource's name);
 *    handlers run in registration order; a failing handler, or one returning no record, fails the
 *    request without the field in the body.
 * 2. `resource.beforeQuery` (members see only `active` customers and orders of quantity 1): the
 *    payload is v1's (`resource`, `action`, `actor`, and `filter` = the policy's list scope); the
 *    returned filter is ANDed with the policy's scope, so a hook returning `true`, or naming rows
 *    the policy refuses, never widens it; it can't be bypassed through `filter`, `search`,
 *    `sort`, page or `include` parameters; a row outside it answers 404 on show, update, delete
 *    and restore (nothing changes); a write moving a row out of it is a 403 rolled back; a
 *    foreign key naming a row outside it is 422 `not_found`; a failing handler, or one returning
 *    something that isn't a filter, fails the request with no rows.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import type { Actor, QueryFilter } from '../../../src/contracts/index.ts'
import { HooksToken, LoggerToken } from '../../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import { ResourceController } from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY, MemoryLogger } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'
import { Order } from './fixtures/app/models/order.ts'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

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
const CUSTOMERS = migration(
  'customers',
  `      t.id()
      t.string('name', 100)
      t.string('email').unique()
      t.enum('status', ['active', 'inactive']).default('active')
      t.string('region', 20).default('north')
      t.decimal('credit_limit', 12, 2).default(0)
      t.text('notes').nullable()
      t.string('api_token', 80).nullable()
      t.timestamps()
      t.softDeletes()`,
)
const ORDERS = migration(
  'orders',
  `      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 30).unique()
      t.decimal('total', 12, 2).default(0)
      t.integer('quantity').default(1)
      t.timestamps()`,
)
const ADMIN_CHECK =
  "user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined"
// Members reach the north region only: a list scope, and the same rule on each record.
const CUSTOMER_POLICY = `export default class CustomerPolicy {
  before(user) { return ${ADMIN_CHECK} }
  viewAny(user) { return user !== null }
  viewScope(user) { return user === null ? false : [{ column: 'region', equals: 'north' }] }
  view(user, customer) { return user !== null && customer.region === 'north' }
  create(user) { return user !== null }
  update(user, customer) { return user !== null && customer.region === 'north' }
  delete(user, customer) { return user !== null && customer.region === 'north' }
  restore(user, customer) { return user !== null && customer.region === 'north' }
}
`
const ORDER_POLICY = `export default class OrderPolicy {
  before(user) { return ${ADMIN_CHECK} }
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
  create(user) { return user !== null }
  update(user) { return user !== null }
  delete(user) { return user !== null }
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

/** What a `resource.beforeQuery` handler receives (hub docs/17 §4). */
interface BeforeQueryPayload {
  readonly resource: string
  readonly action: string
  readonly actor: Actor | null
  readonly filter: QueryFilter
}

/** What a `resource.serialize` handler receives (hub docs/17 §4). */
interface SerializePayload {
  readonly resource: string
  readonly type: string
  readonly actor: Actor | null
  readonly record: Record<string, unknown>
}

/** How the handlers behave in the current step of a test. */
interface Mode {
  query: 'narrow' | 'widen' | 'other-region' | 'throw' | 'garbage'
  serialize: 'strip' | 'throw' | 'no-record'
}

/** Everything the handlers saw, in the order they ran. */
interface Seen {
  readonly queries: BeforeQueryPayload[]
  readonly serialized: { readonly handler: string; readonly payload: SerializePayload }[]
}

const isMember = (actor: Actor | null): boolean => actor?.roles?.includes('member') === true

/**
 * A package like `@strutvane/auth`: registers its handlers on `HooksToken` in `boot()`. They act
 * only for members, so an admin's requests show what is stored.
 */
function hookingProvider(seen: Seen, mode: Mode) {
  return {
    name: 'test.read-hooks',
    register: () => undefined,
    boot: (app: Application) => {
      const hooks = app.make(HooksToken)
      hooks.on(
        'resource.beforeQuery',
        (raw) => {
          const payload = raw as BeforeQueryPayload
          seen.queries.push(payload)
          if (!isMember(payload.actor)) return undefined
          if (mode.query === 'throw') throw new Error('beforeQuery handler bug')
          if (mode.query === 'garbage') return { ...payload, filter: 'everything' } as never
          if (mode.query === 'widen') return { ...payload, filter: { op: 'true' } }
          if (mode.query === 'other-region')
            return { ...payload, filter: { op: 'eq', field: 'region', value: 'south' } }
          const mine: QueryFilter =
            payload.resource === 'Customer'
              ? { op: 'eq', field: 'status', value: 'active' }
              : { op: 'eq', field: 'quantity', value: 1 }
          return { ...payload, filter: { op: 'and', filters: [payload.filter, mine] } }
        },
        { name: 'test.scope' },
      )
      hooks.on(
        'resource.serialize',
        (raw) => {
          const payload = raw as SerializePayload
          seen.serialized.push({ handler: 'fieldRead', payload })
          if (!isMember(payload.actor)) return undefined
          if (mode.serialize === 'throw') throw new Error('serialize handler bug')
          if (mode.serialize === 'no-record') return { ...payload, record: undefined } as never
          const hidden = payload.resource === 'Customer' ? 'notes' : 'total'
          const { [hidden]: _dropped, ...record } = payload.record
          return { ...payload, record }
        },
        { name: 'test.fieldRead' },
      )
      hooks.on(
        'resource.serialize',
        (raw) => {
          seen.serialized.push({ handler: 'after', payload: raw as SerializePayload })
          return undefined
        },
        { name: 'test.after' },
      )
    },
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
  const root = mkdtempSync(join(tmpdir(), 'sv-read-hooks-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'database/migrations/2026_01_02_000000_create_orders_table.ts', ORDERS)
  // The model files: their relations decide what may be included.
  for (const name of ['customer', 'order'])
    write(
      root,
      `app/models/${name}.ts`,
      readFileSync(join(FIXTURES, 'app', 'models', `${name}.ts`), 'utf8'),
    )
  write(root, 'app/policies/customer.policy.ts', CUSTOMER_POLICY)
  write(root, 'app/policies/order.policy.ts', ORDER_POLICY)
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

async function bootedApp(
  root: string,
  env: Readonly<Record<string, string>>,
  seen: Seen,
  mode: Mode,
): Promise<Application> {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([hookingProvider(seen, mode)])
    .withRouting({
      api: defineRoutes([
        Route.apiResource('customers', CustomerController),
        Route.post('/customers/{customer}/restore', [CustomerController, 'restore'])
          .withTrashed()
          .name('customers.restore'),
        Route.apiResource('orders', OrderController),
      ]),
    })
    .withMiddleware((middleware) => {
      middleware.rateLimiter('api', { maxAttempts: 100_000, decaySeconds: 60 })
    })
    .create()
  apps.push(app)
  app.container.value(LoggerToken, new MemoryLogger())
  await app.boot()
  return app
}

type Seeded = { readonly id: number | string }
const forceCreate = (model: unknown, values: object): Promise<Seeded> =>
  (model as { forceCreate(input: object): Promise<Seeded> }).forceCreate(values)

/**
 * Acme (north, active), Bolt (north, inactive: hidden from members only by the hook) and Cato
 * (south, active: hidden from members by the policy). Acme has orders of quantity 1 and 2, Bolt
 * one of quantity 1.
 */
async function seed() {
  const acme = await forceCreate(Customer, {
    name: 'Acme',
    email: 'ops@acme.test',
    notes: 'acme-secret-note',
  })
  const bolt = await forceCreate(Customer, {
    name: 'Bolt',
    email: 'hi@bolt.test',
    status: 'inactive',
    notes: 'bolt-secret-note',
  })
  const cato = await forceCreate(Customer, {
    name: 'Cato',
    email: 'cato@cato.test',
    region: 'south',
    notes: 'cato-secret-note',
  })
  const one = await forceCreate(Order, {
    customer_id: acme.id,
    number: 'A-1',
    total: '11.00',
    quantity: 1,
  })
  const two = await forceCreate(Order, {
    customer_id: acme.id,
    number: 'A-2',
    total: '22.00',
    quantity: 2,
  })
  const boltOrder = await forceCreate(Order, {
    customer_id: bolt.id,
    number: 'B-1',
    total: '33.00',
    quantity: 1,
  })
  return {
    acme: String(acme.id),
    bolt: String(bolt.id),
    cato: String(cato.id),
    one: String(one.id),
    two: String(two.id),
    boltOrder: String(boltOrder.id),
  }
}

type Row = Record<string, unknown>
const rows = (json: unknown): Row[] => (json as { data: Row[] }).data
const one = (json: unknown): Row => (json as { data: Row }).data
const names = (json: unknown): string[] =>
  rows(json)
    .map((row) => String(row['name']))
    .sort()
const numbers = (list: unknown): string[] =>
  (list as Row[]).map((row) => String(row['number'])).sort()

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

describe.each(ENGINES)('v2 read hooks on $name', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  /** A migrated, booted, seeded app for one test; `drop` removes the server database. */
  async function setUp() {
    const root = appFolder()
    const { env, drop } = await engine.database()
    try {
      await migrate(root, env)
      const seen: Seen = { queries: [], serialized: [] }
      const mode: Mode = { query: 'narrow', serialize: 'strip' }
      const app = await bootedApp(root, env, seen, mode)
      // Seeded through the app's own connection, as a seeder would be.
      const ids = await app.run(() => seed())
      const client = testClient(app).withoutCsrf()
      return {
        seen,
        mode,
        ids,
        admin: client.actingAs(ADMIN),
        member: client.actingAs(MEMBER),
        drop,
      }
    } catch (error) {
      await drop()
      throw error
    }
  }

  test.skipIf(engine.skipped !== undefined)(
    title('resource.serialize: a removed field is gone from every response, includes too'),
    async () => {
      const { seen, mode, ids, admin, member, drop } = await setUp()
      try {
        mode.query = 'widen' // the policy alone decides rows here
        // The admin sees what is stored: the handlers leave admins alone.
        const stored = await admin.getJson(`/api/customers/${ids.acme}`)
        stored.assertStatus(200)
        expect(one(stored.json)['notes']).toBe('acme-secret-note')

        // List: no row carries the field, and nothing of it is in the body.
        seen.serialized.length = 0
        const list = await member.getJson('/api/customers')
        list.assertStatus(200)
        expect(names(list.json)).toEqual(['Acme', 'Bolt'])
        for (const row of rows(list.json)) expect(row).not.toHaveProperty('notes')
        expect(list.text).not.toContain('secret-note')
        // Registration order, each handler seeing the one before it, with the v1 payload.
        expect(seen.serialized.map((entry) => entry.handler)).toEqual([
          'fieldRead',
          'after',
          'fieldRead',
          'after',
        ])
        expect(seen.serialized[0]?.payload).toMatchObject({
          resource: 'Customer',
          type: 'customer',
        })
        expect(seen.serialized[0]?.payload.actor?.id).toBe(MEMBER.id)
        expect(seen.serialized[0]?.payload.record['notes']).toBeDefined()
        expect(seen.serialized[1]?.payload.record).not.toHaveProperty('notes')
        // Hidden columns are removed before the handlers ever see the record.
        expect(seen.serialized[0]?.payload.record).not.toHaveProperty('api_token')

        // Show, and asking for the field by name with ?fields=.
        const shown = await member.getJson(`/api/customers/${ids.acme}`)
        shown.assertStatus(200)
        expect(one(shown.json)).not.toHaveProperty('notes')
        expect(one(shown.json)['name']).toBe('Acme')
        const asked = await member.getJson(`/api/customers/${ids.acme}?fields=id,name,notes`)
        asked.assertStatus(200)
        expect(asked.text).not.toContain('secret-note')
        const askedList = await member.getJson('/api/customers?fields=id,notes')
        askedList.assertStatus(200)
        expect(askedList.text).not.toContain('secret-note')

        // Includes, both sides: each included row goes through the related resource's handlers,
        // and the parent's payload holds its own fields only.
        seen.serialized.length = 0
        const withOrders = await member.getJson(`/api/customers/${ids.acme}?include=orders`)
        withOrders.assertStatus(200)
        const orders = one(withOrders.json)['orders'] as Row[]
        expect(numbers(orders)).toEqual(['A-1', 'A-2'])
        for (const order of orders) expect(order).not.toHaveProperty('total')
        expect(one(withOrders.json)).not.toHaveProperty('notes')
        const customerPayload = seen.serialized.find(
          (entry) => entry.payload.resource === 'Customer',
        )?.payload
        expect(customerPayload?.record).not.toHaveProperty('orders')
        expect(
          seen.serialized
            .filter((entry) => entry.handler === 'fieldRead')
            .map((entry) => entry.payload.resource),
        ).toEqual(['Customer', 'Order', 'Order'])
        expect(seen.serialized.find((e) => e.payload.resource === 'Order')?.payload.type).toBe(
          'order',
        )
        const listWithOrders = await member.getJson('/api/customers?include=orders')
        listWithOrders.assertStatus(200)
        expect(listWithOrders.text).not.toContain('secret-note')
        for (const row of rows(listWithOrders.json))
          for (const order of row['orders'] as Row[]) expect(order).not.toHaveProperty('total')
        const ordersWithCustomer = await member.getJson('/api/orders?include=customer')
        ordersWithCustomer.assertStatus(200)
        expect(ordersWithCustomer.text).not.toContain('secret-note')
        for (const order of rows(ordersWithCustomer.json)) {
          expect(order).not.toHaveProperty('total')
          expect(order['customer']).not.toBeUndefined()
        }
        // The admin's includes are untouched.
        const adminOrders = await admin.getJson(`/api/customers/${ids.acme}?include=orders`)
        expect(
          (one(adminOrders.json)['orders'] as Row[]).every((order) => order['total'] !== undefined),
        ).toBe(true)

        // Write responses: store, update and restore.
        const created = await member.postJson('/api/customers', {
          name: 'Dune',
          email: 'dune@dune.test',
          notes: 'dune-secret-note',
        })
        created.assertStatus(201)
        expect(one(created.json)).not.toHaveProperty('notes')
        expect(created.text).not.toContain('secret-note')
        const updated = await member.patchJson(`/api/customers/${ids.acme}`, { name: 'Acme Ltd' })
        updated.assertStatus(200)
        expect(one(updated.json)).not.toHaveProperty('notes')
        expect(one(updated.json)['name']).toBe('Acme Ltd')
        const updatedWithOrders = await member.patchJson(
          `/api/customers/${ids.acme}?include=orders`,
          { name: 'Acme' },
        )
        updatedWithOrders.assertStatus(200)
        for (const order of one(updatedWithOrders.json)['orders'] as Row[])
          expect(order).not.toHaveProperty('total')
        ;(await admin.deleteJson(`/api/customers/${ids.acme}`)).assertStatus(204)
        const restored = await member.postJson(`/api/customers/${ids.acme}/restore`, {})
        restored.assertStatus(200)
        expect(one(restored.json)).not.toHaveProperty('notes')
        expect(restored.text).not.toContain('secret-note')
        // The field is still stored: the handler shapes responses, it doesn't change data.
        const again = await admin.getJson(`/api/customers/${ids.acme}`)
        expect(one(again.json)['notes']).toBe('acme-secret-note')

        // Fail closed: a failing handler, or one returning no record, is a 500 with no data.
        mode.serialize = 'throw'
        for (const path of [
          '/api/customers',
          `/api/customers/${ids.acme}`,
          `/api/orders?include=customer`,
        ]) {
          const failed = await member.getJson(path)
          failed.assertStatus(500)
          expect(failed.text).not.toContain('secret-note')
          expect(failed.text).not.toContain('Acme')
        }
        const failedWrite = await member.patchJson(`/api/customers/${ids.acme}`, { name: 'X' })
        failedWrite.assertStatus(500)
        expect(failedWrite.text).not.toContain('secret-note')
        mode.serialize = 'no-record'
        const empty = await member.getJson(`/api/customers/${ids.acme}`)
        empty.assertStatus(500)
        expect(empty.text).not.toContain('secret-note')
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title('resource.beforeQuery: ANDed with the policy, never wider, and not bypassable'),
    async () => {
      const { seen, mode, ids, admin, member, drop } = await setUp()
      try {
        // Without narrowing, members see the policy's rows: the north region (Acme and Bolt).
        mode.query = 'widen'
        const policyOnly = await member.getJson('/api/customers')
        policyOnly.assertStatus(200)
        // A hook returning `true` changes nothing: the policy still hides Cato.
        expect(names(policyOnly.json)).toEqual(['Acme', 'Bolt'])
        // A hook naming only rows the policy refuses narrows to nothing, never to them.
        mode.query = 'other-region'
        const otherRegion = await member.getJson('/api/customers')
        otherRegion.assertStatus(200)
        expect(names(otherRegion.json)).toEqual([])
        ;(await member.getJson(`/api/customers/${ids.cato}`)).assertStatus(404)

        // Narrowing: members see active north customers only.
        mode.query = 'narrow'
        seen.queries.length = 0
        const list = await member.getJson('/api/customers')
        list.assertStatus(200)
        expect(names(list.json)).toEqual(['Acme'])
        // v1's payload: the model name, the list action, the actor, the policy's list scope.
        expect(seen.queries).toHaveLength(1)
        expect(seen.queries[0]).toMatchObject({
          resource: 'Customer',
          action: 'viewAny',
          filter: { op: 'and', filters: [{ op: 'eq', field: 'region', value: 'north' }] },
        })
        expect(seen.queries[0]?.actor?.id).toBe(MEMBER.id)
        expect(Object.isFrozen(seen.queries[0]?.filter)).toBe(true)
        // The admin is not narrowed (the handler returns nothing for admins).
        expect(names((await admin.getJson('/api/customers')).json)).toEqual([
          'Acme',
          'Bolt',
          'Cato',
        ])

        // Bypass attempts through the list parameters: Bolt never shows up.
        for (const path of [
          '/api/customers?filter[status]=inactive',
          '/api/customers?filter[status][eq]=inactive',
          '/api/customers?filter[name]=Bolt',
          '/api/customers?search=Bolt',
          '/api/customers?sort=-name',
          '/api/customers?sort=status',
          '/api/customers?page[size]=100',
          '/api/customers?page[number]=2&page[size]=1',
          '/api/customers?include=orders',
          '/api/customers?fields=id,name,status',
        ]) {
          const response = await member.getJson(path)
          expect([200, 422], path).toContain(response.status)
          expect(response.text, path).not.toContain('Bolt')
        }
        // Single records outside the scope answer like missing ones, and nothing changes.
        ;(await member.getJson(`/api/customers/${ids.bolt}`)).assertProblem(404, 'not_found')
        ;(await member.getJson(`/api/customers/${ids.bolt}?include=orders`)).assertStatus(404)
        ;(await member.patchJson(`/api/customers/${ids.bolt}`, { name: 'Hijacked' })).assertStatus(
          404,
        )
        ;(await member.deleteJson(`/api/customers/${ids.bolt}`)).assertStatus(404)
        const bolt = await admin.getJson(`/api/customers/${ids.bolt}`)
        bolt.assertStatus(200)
        expect(one(bolt.json)['name']).toBe('Bolt')
        expect(one(bolt.json)['deleted_at'] ?? null).toBeNull()
        ;(await admin.deleteJson(`/api/customers/${ids.bolt}`)).assertStatus(204)
        ;(await member.postJson(`/api/customers/${ids.bolt}/restore`, {})).assertStatus(404)
        // The admin's restore still works: the hook only narrows members.
        ;(await admin.postJson(`/api/customers/${ids.bolt}/restore`, {})).assertStatus(200)
        // In scope: show works.
        ;(await member.getJson(`/api/customers/${ids.acme}`)).assertStatus(200)

        // A write that moves a row out of the scope is refused and rolled back.
        const moved = await member.patchJson(`/api/customers/${ids.acme}`, { status: 'inactive' })
        moved.assertStatus(403)
        expect(one((await admin.getJson(`/api/customers/${ids.acme}`)).json)['status']).toBe(
          'active',
        )
        const outside = await member.postJson('/api/customers', {
          name: 'Eve',
          email: 'eve@eve.test',
          status: 'inactive',
        })
        outside.assertStatus(403)
        expect(names((await admin.getJson('/api/customers')).json)).not.toContain('Eve')
        const inside = await member.postJson('/api/customers', {
          name: 'Finn',
          email: 'finn@finn.test',
        })
        inside.assertStatus(201)

        // Orders: members see quantity 1 only, in lists, shows and includes.
        expect(numbers(rows((await member.getJson('/api/orders')).json))).toEqual(['A-1', 'B-1'])
        ;(await member.getJson(`/api/orders/${ids.two}`)).assertStatus(404)
        const acmeOrders = await member.getJson(`/api/customers/${ids.acme}?include=orders`)
        acmeOrders.assertStatus(200)
        expect(numbers(one(acmeOrders.json)['orders'])).toEqual(['A-1'])
        const listOrders = await member.getJson('/api/customers?include=orders')
        const acmeRow = rows(listOrders.json).find((row) => row['name'] === 'Acme')
        expect(numbers(acmeRow?.['orders'])).toEqual(['A-1'])
        // Bolt's order is visible, its customer is not: the include shows nothing.
        const boltOrder = await member.getJson(`/api/orders/${ids.boltOrder}?include=customer`)
        boltOrder.assertStatus(200)
        expect(one(boltOrder.json)['customer']).toBeNull()
        expect(boltOrder.text).not.toContain('Bolt')
        const orderList = await member.getJson('/api/orders?include=customer')
        orderList.assertStatus(200)
        expect(orderList.text).not.toContain('Bolt')

        // A foreign key naming a customer outside the scope: 422 not_found, nothing stored.
        const refused = await member.postJson('/api/orders', {
          customer_id: Number(ids.bolt),
          number: 'X-1',
          quantity: 1,
        })
        refused.assertProblem(422, 'validation_failed')
        expect(refused.text).toContain('customer_id')
        const allowed = await member.postJson('/api/orders', {
          customer_id: Number(ids.acme),
          number: 'X-2',
          quantity: 1,
        })
        allowed.assertStatus(201)
        // A created order outside the order scope (quantity 2) is refused and rolled back.
        ;(
          await member.postJson('/api/orders', {
            customer_id: Number(ids.acme),
            number: 'X-3',
            quantity: 2,
          })
        ).assertStatus(403)
        expect(numbers(rows((await admin.getJson('/api/orders')).json))).not.toContain('X-3')

        // Fail closed: a failing handler, or one returning something that isn't a filter.
        for (const failing of ['throw', 'garbage'] as const) {
          mode.query = failing
          for (const path of [
            '/api/customers',
            `/api/customers/${ids.acme}`,
            `/api/orders?include=customer`,
          ]) {
            const failed = await member.getJson(path)
            expect(failed.status, `${failing} ${path}`).toBe(500)
            expect(failed.text).not.toContain('Acme')
          }
          ;(await member.patchJson(`/api/customers/${ids.acme}`, { name: 'Z' })).assertStatus(500)
        }
        mode.query = 'narrow'
        expect(one((await admin.getJson(`/api/customers/${ids.acme}`)).json)['name']).toBe('Acme')
      } finally {
        await drop()
      }
    },
  )
})
