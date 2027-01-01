/**
 * RFC-0046 resource extras over real ORM models, on SQLite and (when Docker runs them) MySQL,
 * MariaDB and PostgreSQL, over HTTP on a migrated app:
 *
 * - `options`: `{ id, title }` pages, the title only when readable, the same scope as `index`;
 * - `count`: the index total for the same filters, never counting rows outside the scope;
 * - `export`: needs the policy's `export`, readable fields only, CSV injection neutralised, the
 *   row cap answered before the first byte;
 * - bulk create / update / delete: all or nothing, per-item issue paths, a refused item is a 403
 *   naming it, duplicates inside a batch, `Idempotency-Key` replays;
 * - trash: the trashed list, restore many, force delete, behind `restore` / `forceDelete`;
 * - attack tests: a hidden or other-tenant id in a batch answers exactly like a missing one, a
 *   count never reveals hidden rows, no extra is captured by `/{id}`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { HTTP_HOOKS, type HttpRequestHookPayload } from '../../../src/contracts/http-hooks.ts'
import { HooksToken } from '../../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import type { HttpContext } from '../../../src/http/app/context.ts'
import { ResourceController } from '../../../src/http/app/resource-controller.ts'
import { RESOURCE_EXTRAS } from '../../../src/routing/resource-extras.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'
import { Order } from './fixtures/app/models/order.ts'
import { Task } from './fixtures/app/models/task.ts'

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
const TASKS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('tasks', (t) => {
      t.id()
      t.tenant()
      t.uuid('project_id')
      t.string('title', 200)
      t.boolean('done').default(false)
    })
  },
  down(schema) { schema.dropIfExists('tasks') },
})
`
// Admins may do everything. Members list and see active customers, and nothing else. Auditors
// see every customer, may export, and may read neither the name nor the notes.
const CUSTOMER_POLICY = `const has = (user, role) => user !== null && Array.isArray(user.roles) && user.roles.includes(role)
export default class CustomerPolicy {
  before(user) { return has(user, 'admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user, customer) { return has(user, 'auditor') || (user !== null && customer.status === 'active') }
  viewScope(user) { return has(user, 'auditor') ? true : user !== null && [{ column: 'status', equals: 'active' }] }
  export(user) { return has(user, 'auditor') }
  readableFields(user) { return has(user, 'auditor') ? ['id', 'email', 'status', 'credit_limit', 'created_at', 'updated_at', 'deleted_at'] : undefined }
}
`
const ORDER_POLICY = `export default class OrderPolicy {
  before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }
}
`
const TASK_POLICY = `export default class TaskPolicy {
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
  create(user) { return user !== null }
  update(user) { return user !== null }
  delete(user) { return user !== null }
  export(user) { return user !== null }
}
`

const ADMIN: AuthUser = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER: AuthUser = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser
const AUDITOR: AuthUser = { id: '3', type: 'user', roles: ['auditor'], attrs: {} } as AuthUser
const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'
const PROJECT = '0193a0b2-0000-7000-8000-0000000000ff'

class CustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
}
class OrderController extends ResourceController<typeof Order> {
  protected readonly model = Order
  /** A lower batch limit for this resource (RFC-0046 §6.4). */
  protected override bulkLimit(): number {
    return 3
  }
}
class TaskController extends ResourceController<typeof Task> {
  protected readonly model = Task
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

function appFolder(tenancy: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-extras-'))
  folders.push(root)
  if (tenancy) {
    write(root, 'database/migrations/2026_01_01_000000_create_tasks_table.ts', TASKS)
    write(root, 'config/tenancy.ts', "export default { enabled: true, column: 'tenant_id' }\n")
    write(root, 'app/policies/task.policy.ts', TASK_POLICY)
  } else {
    write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
    write(root, 'database/migrations/2026_01_02_000000_create_orders_table.ts', ORDERS)
    write(root, 'app/policies/customer.policy.ts', CUSTOMER_POLICY)
    write(root, 'app/policies/order.policy.ts', ORDER_POLICY)
  }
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

const tenantFromHeader = {
  name: 'test.tenant',
  register: () => undefined,
  boot: (app: Application) => {
    app.make(HooksToken).on(
      HTTP_HOOKS.request,
      (payload) => {
        const request = payload as HttpRequestHookPayload
        const id = request.request.headers.get('x-tenant')
        return id === null ? undefined : { ...request, tenant: { id, strategy: 'column' as const } }
      },
      { name: 'test.tenant' },
    )
  },
}

function application(root: string, env: Readonly<Record<string, string>>, tenancy = false) {
  const routes = tenancy
    ? defineRoutes([Route.apiResource('tasks', TaskController, { extras: RESOURCE_EXTRAS })])
    : defineRoutes([
        Route.apiResource('customers', CustomerController, { extras: RESOURCE_EXTRAS }),
        Route.apiResource('orders', OrderController, { extras: ['bulk', 'count'] }),
      ])
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([tenantFromHeader])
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

interface Row {
  readonly id: number
  readonly [key: string]: unknown
}
const dataOf = (json: unknown): Row[] => (json as { data: Row[] }).data
const issuesOf = (json: unknown) =>
  (json as { issues: { path: (string | number)[]; code: string }[] }).issues.map((issue) => ({
    path: issue.path,
    code: issue.code,
  }))

describe.each(ENGINES)('resource extras (RFC-0046) on $name', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('options, count, export, bulk writes and the trash, with every rule enforced'),
    async () => {
      const root = appFolder(false)
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env)
        await app.boot()
        const anonymous = testClient(app).withoutCsrf()
        const admin = anonymous.actingAs(ADMIN)
        const member = anonymous.actingAs(MEMBER)
        const auditor = anonymous.actingAs(AUDITOR)

        // Deny by default on every extra.
        for (const path of ['options', 'count', 'export', 'trashed'])
          expect((await anonymous.getJson(`/api/customers/${path}`)).status, path).toBe(403)
        expect((await anonymous.postJson('/api/customers/bulk', { data: [{}] })).status).toBe(403)

        // Bulk create: all or nothing, with issues addressed per item.
        const refused = await admin.postJson('/api/customers/bulk', {
          data: [
            { name: 'Acme', email: 'ops@acme.test' },
            { name: 'Dup', email: 'ops@acme.test' },
            { email: 'x@x.test', status: 'gone' },
          ],
        })
        refused.assertProblem(422, 'validation_failed')
        expect(issuesOf(refused.json)).toEqual(
          expect.arrayContaining([
            { path: ['data', 1, 'email'], code: 'unique' },
            expect.objectContaining({ path: ['data', 2, 'name'] }),
            expect.objectContaining({ path: ['data', 2, 'status'] }),
          ]),
        )
        expect(dataOf((await admin.getJson('/api/customers')).json)).toEqual([])

        const created = await admin.postJson('/api/customers/bulk', {
          data: [
            { name: 'Acme', email: 'ops@acme.test', credit_limit: '-12.50' },
            { name: '=HYPERLINK("http://evil")', email: 'evil@x.test', notes: '@SUM(A1)' },
            { name: 'Bolt', email: 'hi@bolt.test', status: 'inactive' },
            { name: 'Crane', email: 'crane@x.test' },
          ],
        })
        created.assertStatus(201)
        const customers = dataOf(created.json)
        expect(customers.map((row) => row['name'])).toEqual([
          'Acme',
          '=HYPERLINK("http://evil")',
          'Bolt',
          'Crane',
        ])
        expect(customers[0]).not.toHaveProperty('api_token')
        const [acme, evil, bolt, crane] = customers.map((row) => row.id) as [
          number,
          number,
          number,
          number,
        ]
        // A member may not create, even in bulk: one 403 before any item is read.
        ;(
          await member.postJson('/api/customers/bulk', { data: [{ name: 'M', email: 'm@x.test' }] })
        ).assertProblem(403, 'forbidden')

        // Limits: empty and oversized batches, a malformed body.
        ;(await admin.postJson('/api/orders/bulk', { data: [] }))
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.code', 'batch_empty')
        ;(
          await admin.postJson('/api/orders/bulk', {
            data: [{}, {}, {}, {}],
          })
        )
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.code', 'batch_too_large')
          .assertJsonPath('issues.0.params.max', 3)
        ;(await admin.postJson('/api/orders/bulk', [{ number: 'x' }]))
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.code', 'invalid_body')

        // options: id + title; members see active rows only; an auditor can't read `name`, so
        // the title falls back to the id (a picker never leaks an unreadable field).
        const options = await admin.getJson('/api/customers/options?search=a')
        options.assertStatus(200)
        expect(dataOf(options.json)).toEqual(
          expect.arrayContaining([
            { id: acme, title: 'Acme' },
            { id: crane, title: 'Crane' },
          ]),
        )
        expect(
          dataOf((await member.getJson('/api/customers/options')).json).map((row) => row.id),
        ).not.toContain(bolt)
        expect(dataOf((await auditor.getJson('/api/customers/options')).json)).toEqual(
          expect.arrayContaining([{ id: acme, title: String(acme) }]),
        )
        ;(await admin.getJson('/api/customers/options?include=orders')).assertProblem(
          422,
          'validation_failed',
        )
        ;(await admin.getJson('/api/customers/options?page[size]=51')).assertProblem(
          422,
          'validation_failed',
        )

        // count: the index total, scoped; a member never counts the inactive row.
        ;(await admin.getJson('/api/customers/count')).assertJsonPath('data.count', 4)
        ;(await member.getJson('/api/customers/count')).assertJsonPath('data.count', 3)
        ;(await member.getJson('/api/customers/count?filter[status]=inactive')).assertJsonPath(
          'data.count',
          0,
        )
        ;(await admin.getJson('/api/customers/count?sort=name')).assertProblem(
          422,
          'validation_failed',
        )
        // A filter on a field the caller can't read is refused, as on index.
        ;(await auditor.getJson('/api/customers/count?filter[name]=Acme')).assertProblem(
          422,
          'validation_failed',
        )

        // export: needs the policy's export; readable fields only; CSV injection neutralised.
        ;(await member.getJson('/api/customers/export')).assertStatus(403)
        const csv = await auditor.getJson('/api/customers/export?sort=id')
        csv.assertStatus(200)
        expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8')
        expect(csv.headers.get('content-disposition')).toMatch(
          /^attachment; filename="customers-\d{4}-\d{2}-\d{2}\.csv"$/,
        )
        expect(csv.headers.get('cache-control')).toBe('no-store')
        const lines = csv.text.trimEnd().split('\r\n')
        expect(lines[0]).toBe('id,email,status,credit_limit,created_at,updated_at,deleted_at')
        expect(lines).toHaveLength(5)
        expect(csv.text).not.toMatch(/HYPERLINK|Acme|SUM/)
        expect(lines[1]).toContain(',-12.50,')
        const adminCsv = await admin.getJson('/api/customers/export?fields=id,name,notes&sort=id')
        expect(adminCsv.text).toContain(`\r\n${evil},"'=HYPERLINK(""http://evil"")",'@SUM(A1)\r\n`)
        expect(adminCsv.text).not.toMatch(/api_token/)
        const json = await admin.getJson('/api/customers/export?format=json&filter[status]=active')
        json.assertStatus(200)
        expect((JSON.parse(json.text) as { data: Row[] }).data.map((row) => row.id).sort()).toEqual(
          [acme, evil, crane].sort(),
        )
        ;(await admin.getJson('/api/customers/export?format=xml')).assertProblem(
          422,
          'validation_failed',
        )
        ;(await admin.getJson('/api/customers/export?include=orders')).assertProblem(
          422,
          'validation_failed',
        )
        ;(await admin.getJson('/api/customers/export?fields=api_token')).assertProblem(
          422,
          'validation_failed',
        )
        configureOrm({ maxExportRows: 3 })
        try {
          ;(await admin.getJson('/api/customers/export')).assertProblem(422, 'export_too_large')
          ;(await admin.getJson('/api/customers/export?filter[status]=active')).assertStatus(200)
        } finally {
          configureOrm({ maxExportRows: 10_000 })
        }

        // Bulk update: per-item checks, hidden rows answer like missing ones, duplicates refused.
        const updates = await member.patchJson('/api/customers/bulk', {
          data: [{ id: acme, name: 'x' }],
        })
        updates.assertProblem(403, 'bulk_forbidden')
        expect(updates.text).toContain('item 0 of the batch')
        const hidden = await member.patchJson('/api/customers/bulk', {
          data: [
            { id: bolt, name: 'x' },
            { id: 999_999, name: 'y' },
          ],
        })
        hidden.assertProblem(422, 'validation_failed')
        expect(issuesOf(hidden.json)).toEqual([
          { path: ['data', 0, 'id'], code: 'not_found' },
          { path: ['data', 1, 'id'], code: 'not_found' },
        ])
        const mixed = await admin.patchJson('/api/customers/bulk', {
          data: [
            { id: acme, status: 'inactive' },
            { id: acme, status: 'active' },
            { id: crane, email: 'hi@bolt.test' },
            { name: 'no id' },
          ],
        })
        expect(issuesOf(mixed.json)).toEqual([
          { path: ['data', 1, 'id'], code: 'duplicate_item' },
          { path: ['data', 2, 'email'], code: 'unique' },
          { path: ['data', 3, 'id'], code: 'required' },
        ])
        const updated = await admin.patchJson('/api/customers/bulk', {
          data: [
            { id: acme, notes: 'first' },
            { id: crane, notes: 'second' },
          ],
        })
        updated.assertStatus(200)
        expect(dataOf(updated.json).map((row) => row['notes'])).toEqual(['first', 'second'])

        // A unique race inside the batch: the second write collides with the first → nothing.
        const swap = await admin.patchJson('/api/customers/bulk', {
          data: [
            { id: acme, email: 'same@x.test' },
            { id: crane, email: 'same@x.test' },
          ],
        })
        expect(issuesOf(swap.json)).toEqual([{ path: ['data', 1, 'email'], code: 'unique' }])
        ;(await admin.getJson(`/api/customers/${acme}`)).assertJsonPath(
          'data.email',
          'ops@acme.test',
        )

        // Orders: a referenced customer can't be deleted; the whole batch rolls back.
        const order = await admin.postJson('/api/orders/bulk', {
          data: [{ customer_id: acme, number: 'A-1' }],
        })
        order.assertStatus(201)
        const unseen = await admin.postJson('/api/orders/bulk', {
          data: [{ customer_id: 999_999, number: 'A-2' }],
        })
        expect(issuesOf(unseen.json)).toEqual([
          { path: ['data', 0, 'customer_id'], code: 'not_found' },
        ])

        // Idempotency-Key: a retried batch replays the first answer instead of writing twice.
        const keyed = admin.withHeaders({ 'idempotency-key': 'batch-1' })
        const first = await keyed.postJson('/api/orders/bulk', {
          data: [{ customer_id: crane, number: 'C-1' }],
        })
        first.assertStatus(201)
        const again = await keyed.postJson('/api/orders/bulk', {
          data: [{ customer_id: crane, number: 'C-1' }],
        })
        again.assertStatus(201)
        expect(again.text).toBe(first.text)
        ;(await admin.getJson('/api/orders/count')).assertJsonPath('data.count', 2)

        // Bulk delete: soft; a row with no delete right is a 403 naming it; no partial deletes.
        ;(await member.postJson('/api/customers/bulk/delete', { ids: [crane] })).assertProblem(
          403,
          'bulk_forbidden',
        )
        ;(await admin.postJson('/api/customers/bulk/delete', { ids: [bolt, 999_999] }))
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.path', ['ids', 1])
        ;(await admin.getJson(`/api/customers/${bolt}`)).assertStatus(200)
        ;(await admin.postJson('/api/customers/bulk/delete', { ids: [bolt, evil] })).assertStatus(
          204,
        )
        ;(await admin.getJson(`/api/customers/${bolt}`)).assertStatus(404)
        ;(await admin.getJson('/api/customers/count')).assertJsonPath('data.count', 2)

        // Trash: listed for whoever may restore or force-delete; a member may do neither.
        ;(await member.getJson('/api/customers/trashed')).assertProblem(403, 'forbidden')
        const trash = await admin.getJson('/api/customers/trashed?sort=id&page[total]=true')
        trash.assertStatus(200)
        // Never a total: it would count trashed rows this user may neither restore nor delete.
        expect((trash.json as { meta: { page: object } }).meta.page).not.toHaveProperty('total')
        expect(dataOf(trash.json).map((row) => row.id)).toEqual([evil, bolt].sort((a, b) => a - b))
        ;(await admin.postJson('/api/customers/bulk/restore', { ids: [bolt, acme] })).assertStatus(
          200,
        )
        ;(await admin.getJson(`/api/customers/${bolt}`)).assertStatus(200)
        // Force delete: binds trashed rows; a referenced row is a 409.
        ;(await admin.deleteJson(`/api/customers/${evil}/force`)).assertStatus(204)
        ;(await admin.getJson('/api/customers/trashed')).assertJsonPath('data', [])
        ;(await admin.deleteJson(`/api/customers/${acme}/force`)).assertProblem(
          409,
          'record_in_use',
        )
        ;(await member.deleteJson(`/api/customers/${crane}/force`)).assertProblem(403, 'forbidden')
        ;(await member.deleteJson(`/api/customers/${bolt}/force`)).assertStatus(404)

        // GET has no bulk route, so /bulk reaches show as the id "bulk": a plain 404, not a list.
        ;(await admin.getJson('/api/customers/bulk')).assertStatus(404)
        await app.shutdown()
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title(
      "tenancy: another tenant's ids in a batch are not_found, and counts and exports never cross",
    ),
    async () => {
      const root = appFolder(true)
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env, true)
        const client = testClient(app).withoutCsrf().actingAs(MEMBER)
        const asA = client.withHeaders({ 'x-tenant': A })
        const asB = client.withHeaders({ 'x-tenant': B })
        const created = await asA.postJson('/api/tasks/bulk', {
          data: [
            { project_id: PROJECT, title: 'A1' },
            { project_id: PROJECT, title: 'A2' },
          ],
        })
        created.assertStatus(201)
        const [a1, a2] = dataOf(created.json).map((row) => row.id) as [number, number]
        ;(
          await asB.postJson('/api/tasks/bulk', { data: [{ project_id: PROJECT, title: 'B1' }] })
        ).assertStatus(201)
        // The tenant column is never the client's to set, in a batch either.
        ;(
          await asA.postJson('/api/tasks/bulk', {
            data: [{ project_id: PROJECT, title: 'x', tenant_id: B }],
          })
        )
          .assertProblem(422, 'validation_failed')
          .assertJsonPath('issues.0.path', ['data', 0, 'tenant_id'])

        const stolen = await asB.patchJson('/api/tasks/bulk', {
          data: [{ id: a1, title: 'stolen' }],
        })
        expect(issuesOf(stolen.json)).toEqual([{ path: ['data', 0, 'id'], code: 'not_found' }])
        const missing = await asB.patchJson('/api/tasks/bulk', {
          data: [{ id: 987_654, title: 'x' }],
        })
        // Word for word the same as a missing id: no oracle for other tenants' ids.
        expect(stolen.text.replace(/"traceId":"[^"]*"/, '')).toBe(
          missing.text.replace(/"traceId":"[^"]*"/, ''),
        )
        ;(await asB.postJson('/api/tasks/bulk/delete', { ids: [a1, a2] })).assertProblem(
          422,
          'validation_failed',
        )
        ;(await asB.getJson('/api/tasks/count')).assertJsonPath('data.count', 1)
        ;(await asA.getJson('/api/tasks/count')).assertJsonPath('data.count', 2)
        const exported = await asB.getJson('/api/tasks/export?format=json')
        expect(
          (JSON.parse(exported.text) as { data: Row[] }).data.map((row) => row['title']),
        ).toEqual(['B1'])
        const picker = await asB.getJson('/api/tasks/options')
        expect(dataOf(picker.json).map((row) => row['title'])).toEqual(['B1'])
        ;(await asA.getJson(`/api/tasks/${a1}`)).assertJsonPath('data.title', 'A1')
        // No tenant: refused (fail closed), never an unscoped count or export.
        ;(await client.getJson('/api/tasks/count')).assertProblem(403, 'tenant_required')
        ;(await client.getJson('/api/tasks/export')).assertProblem(403, 'tenant_required')
        // Tasks don't soft-delete: no trash.
        ;(await asA.getJson('/api/tasks/trashed')).assertStatus(404)
        await app.shutdown()
      } finally {
        await drop()
      }
    },
  )
})

/** An app's own controller that adds a rule in destroy() (RFC-0046 §3.10). */
class LockedCustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
  override async destroy(ctx: HttpContext): Promise<Response> {
    return await super.destroy(ctx)
  }
}

describe('an extra never skips a rule the controller added to the action it extends', () => {
  test('boot refuses bulk delete on a controller that overrides destroy() only', async () => {
    const root = appFolder(false)
    const env = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
    await migrate(root, env)
    const boot = (extras: readonly ('bulk' | 'count' | 'trash')[]) => {
      const app = Application.configure({
        basePath: root,
        env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
      })
        .withRouting({
          api: defineRoutes([Route.apiResource('customers', LockedCustomerController, { extras })]),
        })
        .create()
      apps.push(app)
      return app.boot()
    }
    await expect(boot(['bulk'])).rejects.toMatchObject({ code: 'extra_skips_override' })
    await expect(boot(['trash'])).rejects.toThrow(/overrides destroy\(\) but not forceDestroy\(\)/)
    // An extra that extends another action is fine.
    await expect(boot(['count'])).resolves.toBeUndefined()
  })
})
