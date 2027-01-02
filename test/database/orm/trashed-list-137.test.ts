/**
 * Deleted rows in the list (#137): `GET /api/customers?trashed=with|only`.
 *
 * 0.6.1 offers `restore` in the manifest (A-16) and serves `POST …/{id}/restore`, but the list
 * can't ask for soft-deleted rows, so the admin has nothing to restore from. These tests describe
 * the behaviour of the list-query note in this PR; they fail until it is accepted and built.
 *
 * - `trashed=only` lists only deleted rows, `trashed=with` lists both; the default stays "without".
 * - Only on a soft-deleting resource, and only when the actor may restore (the policy decides,
 *   not the URL): otherwise the parameter is refused like any unknown one.
 * - An unknown value is a 422 that lists `with` and `only`.
 * - The manifest says whether the UI may ask (`capabilities.trashed`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { MANIFEST_PATH } from '../../../src/contracts/index.ts'
import { LoggerToken } from '../../../src/core/tokens.ts'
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

const CUSTOMERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('customers', (t) => {
      t.id()
      t.string('name', 100)
      t.string('email').unique()
      t.enum('status', ['active', 'inactive']).default('active')
      t.decimal('credit_limit', 12, 2).default(0)
      t.text('notes').nullable()
      t.string('api_token', 80).nullable()
      t.timestamps()
      t.softDeletes()
    })
  },
  down(schema) { schema.dropIfExists('customers') },
})
`
const ORDERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 30).unique()
      t.decimal('total', 12, 2).default(0)
      t.integer('quantity').default(1)
      t.timestamps()
    })
  },
  down(schema) { schema.dropIfExists('orders') },
})
`
// Admins may do everything (restore included); members may list and delete, but not restore.
const CUSTOMER_POLICY = `export default class CustomerPolicy {
  before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
  delete(user) { return user !== null }
}
`
const ORDER_POLICY = `export default class OrderPolicy {
  before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }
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
  const root = mkdtempSync(join(tmpdir(), 'sv-trashed-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'database/migrations/2026_01_02_000000_create_orders_table.ts', ORDERS)
  write(root, 'app/policies/customer.policy.ts', CUSTOMER_POLICY)
  write(root, 'app/policies/order.policy.ts', ORDER_POLICY)
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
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
      warn: () => undefined,
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

function application(root: string, env: Readonly<Record<string, string>>): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withRouting({
      api: defineRoutes([
        Route.apiResource('customers', CustomerController),
        Route.post('/customers/{customer}/restore', [CustomerController, 'restore'])
          .withTrashed()
          .name('customers.restore'),
        Route.apiResource('orders', OrderController),
      ]),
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

type Page = { data: { id: number | string; name: string }[] }
type Manifest = { resources: { name: string; capabilities: Record<string, unknown> }[] }

describe.each(ENGINES)('deleted rows in the list on $name (#137)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('trashed=with|only for an actor who may restore; refused otherwise'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env)
        app.container.value(LoggerToken, new MemoryLogger())
        await app.boot()
        const client = testClient(app).withoutCsrf()
        const admin = client.actingAs(ADMIN)
        const member = client.actingAs(MEMBER)

        const ids: Record<string, string> = {}
        for (const name of ['Acme', 'Bolt', 'Crane']) {
          const created = await admin.postJson('/api/customers', {
            name,
            email: `${name.toLowerCase()}@x.test`,
          })
          created.assertStatus(201)
          ids[name] = String((created.json as { data: { id: number | string } }).data.id)
        }
        ;(await admin.deleteJson(`/api/customers/${ids['Bolt']}`)).assertStatus(204)

        const names = async (path: string): Promise<string[]> => {
          const response = await admin.getJson(path)
          response.assertStatus(200)
          return (response.json as Page).data.map((row) => row.name).sort()
        }

        // The manifest tells the UI it may ask for deleted rows (same condition as restore).
        const capabilities = async (
          actor: typeof admin,
          name: string,
        ): Promise<Record<string, unknown> | undefined> =>
          ((await actor.getJson(MANIFEST_PATH)).json as Manifest).resources.find(
            (resource) => resource.name === name,
          )?.capabilities
        expect((await capabilities(admin, 'Customer'))?.['trashed']).toBe(true)
        expect((await capabilities(admin, 'Order'))?.['trashed']).toBe(false)
        expect((await capabilities(member, 'Customer'))?.['trashed']).toBe(false)

        // Default stays "without"; only / with as named.
        expect(await names('/api/customers')).toEqual(['Acme', 'Crane'])
        expect(await names('/api/customers?trashed=only')).toEqual(['Bolt'])
        expect(await names('/api/customers?trashed=with')).toEqual(['Acme', 'Bolt', 'Crane'])
        // It combines with filters like any other list key.
        expect(await names('/api/customers?trashed=with&filter[name][eq]=Bolt')).toEqual(['Bolt'])

        // An unknown value: 422 naming the allowed values.
        const bad = await admin.getJson('/api/customers?trashed=all')
        bad
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.path', ['query', 'trashed'])
        expect(JSON.stringify(bad.json)).toContain('with')
        expect(JSON.stringify(bad.json)).toContain('only')

        // A table that doesn't soft-delete, and an actor who may not restore: refused like any
        // unknown parameter (the URL can't widen what the policy allows).
        ;(await admin.getJson('/api/orders?trashed=with'))
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.code', 'unknown_parameter')
        const denied = await member.getJson('/api/customers?trashed=only')
        expect([403, 422]).toContain(denied.status)
        expect(denied.text).not.toContain('Bolt')

        // Restore, then the row is back in the default list and gone from "only".
        ;(await admin.postJson(`/api/customers/${ids['Bolt']}/restore`, {})).assertStatus(200)
        expect(await names('/api/customers')).toEqual(['Acme', 'Bolt', 'Crane'])
        expect(await names('/api/customers?trashed=only')).toEqual([])

        await app.shutdown()
      } finally {
        await drop()
      }
    },
  )
})
