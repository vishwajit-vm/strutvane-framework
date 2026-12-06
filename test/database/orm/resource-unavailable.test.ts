/**
 * A database that is busy or gone answers 503 `service_unavailable` with `Retry-After`, never a
 * bare 500 (gate run 2026-12-05: under heavy machine load, `DELETE /api/customers/1` on
 * PostgreSQL answered 500 `internal_error`; the run's other suites showed the process starved for
 * seconds, long enough for the pool's 5 s connect wait or the 7 s query read timeout to fire).
 *
 * A 500 tells the client "the app has a bug, don't retry"; these conditions are the opposite: the
 * same request succeeds once the database catches up. Proven over HTTP on a real PostgreSQL with
 * the app's own pool and its default timeouts:
 *
 * - every pooled connection taken (node-postgres: "timeout exceeded when trying to connect");
 * - a row lock held by another transaction past `statement_timeout` (SQLSTATE 57014);
 * - the server unreachable (`ECONNREFUSED`).
 *
 * The problem never carries the driver's message; the server log keeps it, as the cause.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import { DatabaseConnectionToken } from '../../../src/foundation/database.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import { ResourceController } from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { type TestResponse, testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'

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
const POLICY = `export default class CustomerPolicy {
  before(user) { return user !== null ? true : undefined }
}
`
const ADMIN: AuthUser = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser

class CustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
}

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-unavailable-'))
  folders.push(root)
  for (const [path, content] of [
    ['database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS],
    ['app/policies/customer.policy.ts', POLICY],
  ] as const) {
    const file = join(root, ...path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const quiet = () => undefined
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

function application(root: string, env: Readonly<Record<string, string>>): Application {
  const app = Application.configure({
    basePath: root,
    // The server log goes nowhere: the 503s below are logged as errors on purpose.
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, LOG_CHANNEL: 'null', ...env },
  })
    .withRouting({ api: defineRoutes([Route.apiResource('customers', CustomerController)]) })
    .create()
  apps.push(app)
  return app
}

/** 503 `service_unavailable`, a retry hint, and nothing from the driver. */
function assertUnavailable(response: TestResponse): void {
  response.assertProblem(503, 'service_unavailable')
  expect(response.headers.get('retry-after')).toMatch(/^\d+$/)
  expect(response.text).not.toMatch(
    /timeout exceeded|statement timeout|ECONNREFUSED|canceling|SQLSTATE|UPDATE |SELECT /i,
  )
}

/** A local TCP port nothing listens on (bound, then closed again). */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

const skipped = skipReason('postgres')

describe('a busy or unreachable PostgreSQL is a 503 Problem, never a 500', () => {
  const title = (text: string): string =>
    skipped === undefined ? text : `${text} (skipped: ${skipped})`

  test.skipIf(skipped !== undefined)(
    title('every pooled connection taken: DELETE answers 503 and succeeds once one is free'),
    async () => {
      const root = project()
      const db = await serverDatabase('postgres')
      try {
        const env = { DB_CONNECTION: 'pgsql', DB_URL: db.url }
        await migrate(root, env)
        const app = application(root, env)
        const admin = testClient(app).withoutCsrf().actingAs(ADMIN)
        const created = await admin.postJson('/api/customers', { name: 'A', email: 'a@x.test' })
        created.assertStatus(201)
        const id = String((created.json as { data: { id: number } }).data.id)

        // Hold all 10 of the app's pooled connections in open transactions.
        const connection = app.make(DatabaseConnectionToken)
        let free: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
          free = resolve
        })
        let started = 0
        const held = Array.from({ length: 10 }, () =>
          connection.transaction(async () => {
            started++
            await gate
          }),
        )
        while (started < 10) await new Promise((resolve) => setTimeout(resolve, 20))

        assertUnavailable(await admin.deleteJson(`/api/customers/${id}`))

        free()
        await Promise.all(held)
        // Nothing was written by the refused request, and the retry goes through.
        ;(await admin.getJson(`/api/customers/${id}`)).assertStatus(200)
        ;(await admin.deleteJson(`/api/customers/${id}`)).assertStatus(204)
        await app.shutdown()
      } finally {
        await db.drop()
      }
    },
  )

  test.skipIf(skipped !== undefined)(
    title('a row lock held past statement_timeout: DELETE answers 503, then succeeds'),
    async () => {
      const root = project()
      const db = await serverDatabase('postgres')
      const pg = await import('pg')
      const locker = new pg.default.Client({ connectionString: db.url })
      try {
        const env = { DB_CONNECTION: 'pgsql', DB_URL: db.url }
        await migrate(root, env)
        const app = application(root, env)
        const admin = testClient(app).withoutCsrf().actingAs(ADMIN)
        const created = await admin.postJson('/api/customers', { name: 'B', email: 'b@x.test' })
        created.assertStatus(201)
        const id = (created.json as { data: { id: number } }).data.id

        await locker.connect()
        await locker.query('BEGIN')
        await locker.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [id])

        assertUnavailable(await admin.deleteJson(`/api/customers/${String(id)}`))

        await locker.query('ROLLBACK')
        ;(await admin.deleteJson(`/api/customers/${String(id)}`)).assertStatus(204)
        await app.shutdown()
      } finally {
        await locker.end().catch(() => undefined)
        await db.drop()
      }
    },
  )

  test.skipIf(skipped !== undefined)(
    title('the server unreachable: list, show and delete answer 503'),
    async () => {
      const root = project()
      const db = await serverDatabase('postgres')
      try {
        await migrate(root, { DB_CONNECTION: 'pgsql', DB_URL: db.url })
        // Same app and schema snapshot, pointed at a port nothing listens on.
        const port = await closedPort()
        const app = application(root, {
          DB_CONNECTION: 'pgsql',
          DB_URL: `postgres://127.0.0.1:${String(port)}/gone`,
        })
        const admin = testClient(app).withoutCsrf().actingAs(ADMIN)
        assertUnavailable(await admin.getJson('/api/customers'))
        assertUnavailable(await admin.getJson('/api/customers/1'))
        assertUnavailable(await admin.deleteJson('/api/customers/1'))
        await app.shutdown()
      } finally {
        await db.drop()
      }
    },
  )
})
