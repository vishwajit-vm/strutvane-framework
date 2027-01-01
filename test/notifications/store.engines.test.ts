/**
 * The `notifications` table on every engine (SQLite, PGlite, PostgreSQL 18, MySQL 8.4, MariaDB
 * 11.4): the migration `notifications:table` writes, applied by the v2 migrator, then the store
 * attack-style: no cross-user and no cross-tenant read or write through any method, byte-exact
 * owner matching on MySQL, malformed ids that never reach SQL, keyset pagination across equal
 * timestamps, idempotent inserts, the capped count, pruning, and PostgreSQL row-level security as
 * a non-owner role (ADR-0007).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import type { Connection } from '../../src/database/db/connection.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { TenantRequiredError } from '../../src/database/orm/errors.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { runWithoutTenant, TenantScopeMissingError } from '../../src/database/orm/tenant-scope.ts'
import { registerSchema } from '../../src/database/schema/registry.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { migrate, rollback } from '../../src/migrations/runner.ts'
import { decodeCursor, encodeCursor } from '../../src/notifications/cursor.ts'
import type { NotifiableKey } from '../../src/notifications/notifiable.ts'
import {
  DatabaseNotificationStore,
  NotificationCursorError,
} from '../../src/notifications/store.ts'
import { notificationsTableMigration } from '../../src/notifications/tables.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { schemaSnapshot } from '../../src/schema/snapshot.ts'
import {
  ENGINES,
  engineTitle,
  type OpenDatabase,
  query as rawQuery,
} from '../migrations/v2/engines.ts'
import { NOW, Ping, TENANT_A, TENANT_B, TestUser, testManager } from './helpers.ts'

/**
 * The test's own hand-written SQL (cleanup, roles, policies). Since 0.2.0-next.3 the ORM refuses
 * raw SQL on tenant tables with no tenant active unless the work declares it has none on purpose
 * (`runWithoutTenant`); inside `runWithTenant` the normal checks still apply, so the guard tests
 * below are unchanged.
 */
const query = (connection: Connection, text: string): Promise<Record<string, unknown>[]> =>
  runWithoutTenant('notifications store test setup', () => rawQuery(connection, text))

const ROOT = join(import.meta.dirname, '..', '..')
const ada: NotifiableKey = { type: 'users', id: '1' }
const bob: NotifiableKey = { type: 'users', id: '2' }
const team1: NotifiableKey = { type: 'teams', id: '1' }

/** The generated migration, with its package import pointed at this checkout's source. */
async function replayFor(tenantColumn: string | undefined) {
  const folder = mkdtempSync(join(tmpdir(), 'strut-notifications-'))
  try {
    const source = notificationsTableMigration({ table: 'notifications', tenantColumn }).replace(
      "'@strutvane/framework/schema'",
      `'${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'`,
    )
    writeFileSync(join(folder, '2026_11_29_000000_create_notifications_table.ts'), source)
    return replayMigrations(await loadMigrations(discoverMigrations(folder)))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Insert one notification (the channel's job) and return its id. */
async function add(
  store: DatabaseNotificationStore,
  owner: NotifiableKey,
  data: Record<string, unknown> = {},
  type = 'invoice-paid',
): Promise<string> {
  const id = randomUUID()
  await store.insert({ id, type, notifiable: owner, json: JSON.stringify(data) })
  return id
}

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `notifications store on ${engineTitle(engine)} (single tenant)`,
    () => {
      let db: OpenDatabase
      const clock = createTestClock(NOW)
      let store: DatabaseNotificationStore

      beforeAll(async () => {
        configureOrm({ tenancy: false })
        db = await engine.open()
        const replay = await replayFor(undefined)
        expect((await migrate(db.connection, replay)).ran).toHaveLength(1)
        store = new DatabaseNotificationStore({
          connection: () => db.connection,
          clock,
          table: 'notifications',
          tenantColumn: undefined,
        })
      })
      afterAll(async () => {
        await db.close()
      })
      beforeEach(async () => {
        await query(db.connection, 'DELETE FROM "notifications"')
        clock.set(NOW)
      })

      test('stores, reads back and marks read and unread', async () => {
        const id = await add(store, ada, {
          invoiceId: 'inv_1',
          amount: '12.00',
          nested: { n: [1, 2] },
        })
        const [row] = (await store.list(ada, { status: 'all', limit: 10 })).items
        expect(row).toEqual({
          id,
          type: 'invoice-paid',
          notifiable: ada,
          data: { invoiceId: 'inv_1', amount: '12.00', nested: { n: [1, 2] } },
          readAt: null,
          createdAt: NOW,
        })
        clock.advance(5000)
        expect((await store.markRead(ada, id))?.readAt).toBe(NOW + 5000)
        clock.advance(5000)
        // Reading twice keeps the first read time.
        expect((await store.markRead(ada, id))?.readAt).toBe(NOW + 5000)
        expect((await store.list(ada, { status: 'unread', limit: 10 })).items).toEqual([])
        expect((await store.list(ada, { status: 'read', limit: 10 })).items).toHaveLength(1)
        expect((await store.markUnread(ada, id))?.readAt).toBeNull()
        expect(await store.countUnread(ada, 100)).toEqual({ count: 1, capped: false })
      })

      test('an insert with an existing id (a retried delivery) keeps the first row', async () => {
        const id = randomUUID()
        expect(await store.insert({ id, type: 'a', notifiable: ada, json: '{"v":1}' })).toBe(true)
        expect(await store.insert({ id, type: 'a', notifiable: ada, json: '{"v":2}' })).toBe(false)
        const items = (await store.list(ada, { status: 'all', limit: 10 })).items
        expect(items.map((item) => item.data)).toEqual([{ v: 1 }])
      })

      test('pages newest first with a keyset cursor, also across equal timestamps', async () => {
        const ids: string[] = []
        for (let index = 0; index < 7; index++) {
          if (index % 3 === 0) clock.advance(1000)
          ids.push(await add(store, ada, { index }))
        }
        await add(store, bob, { other: true })
        const seen: number[] = []
        let cursor: string | undefined
        let pages = 0
        do {
          const page = await store.list(ada, {
            status: 'all',
            limit: 3,
            ...(cursor === undefined ? {} : { cursor }),
          })
          seen.push(...page.items.map((item) => Number(item.data['index'])))
          cursor = page.nextCursor
          pages++
        } while (cursor !== undefined)
        expect(pages).toBe(3)
        expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5, 6])
        expect(new Set(seen).size).toBe(7)
        // Newest first: the last batch (timestamp 3) before the first one (timestamp 1).
        expect(seen.slice(0, 1)).toEqual([6])
        expect(seen.slice(-3).sort()).toEqual([0, 1, 2])
        await expect(
          store.list(ada, { status: 'all', limit: 3, cursor: 'bad cursor' }),
        ).rejects.toBeInstanceOf(NotificationCursorError)
      })

      test('a cursor never reaches outside the owner (a forged one only moves inside it)', async () => {
        const bobId = await add(store, bob, { secret: false })
        clock.advance(1000)
        await add(store, ada)
        const forged = encodeCursor({
          createdAt: NOW + 10_000_000,
          id: 'ffffffff-ffff-4fff-bfff-ffffffffffff',
        })
        const page = await store.list(ada, { status: 'all', limit: 50, cursor: forged })
        expect(page.items.map((item) => item.notifiable)).toEqual([ada])
        expect(page.items.some((item) => item.id === bobId)).toBe(false)
        expect(decodeCursor(forged)).toBeDefined()
      })

      test('no method reads or changes another notifiable’s notifications', async () => {
        const bobId = await add(store, bob, { private: 'bob' })
        const teamId = await add(store, team1, { private: 'team' })
        expect((await store.list(ada, { status: 'all', limit: 50 })).items).toEqual([])
        // A team and a user with the same id never share an inbox.
        expect(
          (await store.list({ type: 'users', id: '1' }, { status: 'all', limit: 50 })).items,
        ).toEqual([])
        expect(await store.find(ada, bobId)).toBeUndefined()
        expect(await store.find(ada, teamId)).toBeUndefined()
        expect(await store.markRead(ada, bobId)).toBeUndefined()
        expect(await store.markUnread(ada, bobId)).toBeUndefined()
        expect(await store.delete(ada, bobId)).toBe(false)
        expect(await store.markAllRead(ada)).toBe(0)
        expect(await store.countUnread(ada, 100)).toEqual({ count: 0, capped: false })
        const bobs = (await store.list(bob, { status: 'unread', limit: 50 })).items
        expect(bobs.map((item) => [item.id, item.readAt])).toEqual([[bobId, null]])
        expect(await store.find(team1, teamId)).toMatchObject({ data: { private: 'team' } })
      })

      test('owner matching is exact (MySQL collations fold case)', async () => {
        const upper = await add(store, { type: 'users', id: 'ABC' })
        const lower: NotifiableKey = { type: 'users', id: 'abc' }
        expect((await store.list(lower, { status: 'all', limit: 10 })).items).toEqual([])
        expect(await store.markAllRead(lower)).toBe(0)
        expect(await store.delete(lower, upper)).toBe(false)
        expect(
          (await store.list({ type: 'USERS', id: 'ABC' }, { status: 'all', limit: 10 })).items,
        ).toEqual([])
        expect(await store.countUnread({ type: 'users', id: 'ABC' }, 10)).toEqual({
          count: 1,
          capped: false,
        })
      })

      test('malformed ids never reach SQL', async () => {
        for (const id of [
          "1' OR '1'='1",
          'not-a-uuid',
          '',
          'A'.repeat(36),
          randomUUID().toUpperCase(),
        ]) {
          expect(await store.find(ada, id)).toBeUndefined()
          expect(await store.markRead(ada, id)).toBeUndefined()
          expect(await store.delete(ada, id)).toBe(false)
        }
      })

      test('marks all read, counts up to a cap, deletes and prunes', async () => {
        for (let index = 0; index < 5; index++) await add(store, ada, { index })
        await add(store, bob)
        expect(await store.countUnread(ada, 3)).toEqual({ count: 3, capped: true })
        expect(await store.countUnread(ada, 5)).toEqual({ count: 5, capped: false })
        expect(await store.markAllRead(ada)).toBe(5)
        expect(await store.markAllRead(ada)).toBe(0)
        expect(await store.countUnread(bob, 10)).toEqual({ count: 1, capped: false })
        const [first] = (await store.list(ada, { status: 'all', limit: 1 })).items
        expect(await store.delete(ada, first?.id ?? '')).toBe(true)
        expect(await store.delete(ada, first?.id ?? '')).toBe(false)
        clock.advance(10_000)
        const fresh = await add(store, ada)
        expect(await store.prune({ before: NOW + 1, readOnly: true })).toBe(4)
        expect(await store.prune({ before: NOW + 1 })).toBe(1)
        const left = (await store.list(ada, { status: 'all', limit: 10 })).items.map(
          (item) => item.id,
        )
        expect(left).toEqual([fresh])
      })

      test('the migration rolls back', async () => {
        const other = await engine.open()
        try {
          const replay = await replayFor(undefined)
          await migrate(other.connection, replay)
          await rollback(other.connection, replay)
          await expect(query(other.connection, 'SELECT * FROM "notifications"')).rejects.toThrow()
        } finally {
          await other.close()
        }
      })
    },
  )

  describe.skipIf(engine.skipped !== undefined)(
    `notifications store on ${engineTitle(engine)} (tenancy on)`,
    () => {
      let db: OpenDatabase
      const clock = createTestClock(NOW)
      let store: DatabaseNotificationStore
      const asA = <T>(work: () => Promise<T>): Promise<T> => runWithTenant(TENANT_A, work)
      const asB = <T>(work: () => Promise<T>): Promise<T> => runWithTenant(TENANT_B, work)

      beforeAll(async () => {
        configureOrm({ tenancy: { column: 'tenant_id' }, onUnsafeTenancy: () => undefined })
        db = await engine.open()
        const replay = await replayFor('tenant_id')
        await migrate(db.connection, replay)
        // The app's snapshot: the ORM's statement guard now knows notifications is a tenant table.
        registerSchema(schemaSnapshot(replay.state))
        store = new DatabaseNotificationStore({
          connection: () => db.connection,
          clock,
          table: 'notifications',
          tenantColumn: 'tenant_id',
        })
      })
      afterAll(async () => {
        configureOrm({ tenancy: false, onUnsafeTenancy: () => undefined })
        await db.close()
      })
      beforeEach(async () => {
        await query(db.connection, 'DELETE FROM "notifications"')
      })

      test('no tenant, no notifications: every method fails closed', async () => {
        await expect(add(store, ada)).rejects.toBeInstanceOf(TenantRequiredError)
        await expect(store.list(ada, { status: 'all', limit: 5 })).rejects.toBeInstanceOf(
          TenantRequiredError,
        )
        await expect(store.countUnread(ada, 5)).rejects.toBeInstanceOf(TenantRequiredError)
        await expect(store.markAllRead(ada)).rejects.toBeInstanceOf(TenantRequiredError)
        await expect(store.find(ada, randomUUID())).rejects.toBeInstanceOf(TenantRequiredError)
      })

      test('the same user in two tenants has two separate inboxes', async () => {
        const inA = await asA(() => add(store, ada, { tenant: 'A' }))
        const inB = await asB(() => add(store, ada, { tenant: 'B' }))
        const listA = await asA(() => store.list(ada, { status: 'all', limit: 10 }))
        expect(listA.items.map((item) => item.data)).toEqual([{ tenant: 'A' }])
        expect(await asA(() => store.find(ada, inB))).toBeUndefined()
        expect(await asA(() => store.markRead(ada, inB))).toBeUndefined()
        expect(await asA(() => store.delete(ada, inB))).toBe(false)
        expect(await asA(() => store.markAllRead(ada))).toBe(1)
        expect(await asB(() => store.countUnread(ada, 10))).toEqual({ count: 1, capped: false })
        expect(await asB(() => store.find(ada, inB))).toMatchObject({ readAt: null })
        expect(await asA(() => store.find(ada, inA))).toMatchObject({ data: { tenant: 'A' } })
        // A retried delivery can't move a row to another tenant either.
        await asB(() =>
          store.insert({ id: inA, type: 'x', notifiable: ada, json: '{"moved":true}' }),
        )
        expect(await asA(() => store.find(ada, inA))).toMatchObject({ data: { tenant: 'A' } })
        expect(await asB(() => store.find(ada, inA))).toBeUndefined()
      })

      test('hand-written SQL on the table is refused inside a tenant (the ORM guard)', async () => {
        await expect(
          asA(() => db.connection.run(sql`SELECT * FROM ${sql.id('notifications')}`)),
        ).rejects.toBeInstanceOf(TenantScopeMissingError)
      })

      test('prune: inside a tenant only its rows; outside, every tenant (audited)', async () => {
        const audited: string[] = []
        configureOrm({ onUnsafeTenancy: (event) => void audited.push(event.reason) })
        try {
          await asA(() => add(store, ada))
          await asB(() => add(store, ada))
          expect(await asA(() => store.prune({ before: NOW + 1 }))).toBe(1)
          expect(await asB(() => store.countUnread(ada, 10))).toEqual({ count: 1, capped: false })
          expect(await store.prune({ before: NOW + 1 })).toBe(1)
          expect(audited).toEqual(['notifications:prune (old notifications of every tenant)'])
        } finally {
          configureOrm({ onUnsafeTenancy: () => undefined })
        }
      })

      test('a deferred (afterCommit) notification is written as the tenant notify() ran under', async () => {
        // Not the tenant of whoever opened the transaction, and never "no tenant" after the commit.
        const { manager } = testManager({ store, transactions: () => db.connection })
        const user = new TestUser('1', 'ada@example.com')
        const send = () =>
          runWithTenant(TENANT_B, () => manager.send(user, new Ping({ n: 1 }).afterCommit()))
        await asA(() =>
          db.connection.transaction(async () => {
            await store.countUnread(ada, 1) // the transaction now belongs to tenant A
            expect((await send()).deferred).toBe(true)
          }),
        )
        await db.connection.transaction(async () => {
          expect((await send()).deferred).toBe(true)
        })
        expect(await asB(() => store.countUnread(ada, 10))).toEqual({ count: 2, capped: false })
        expect(await asA(() => store.countUnread(ada, 10))).toEqual({ count: 0, capped: false })
      })

      if (engine.name === 'postgres' || engine.name === 'pglite')
        test('PostgreSQL row-level security is the second layer (non-owner role)', async () => {
          const role = `sv_notify_${randomBytes(4).toString('hex')}`
          const connection: Connection = db.connection
          const policies = await query(
            connection,
            `SELECT policyname, permissive FROM pg_policies WHERE tablename = 'notifications' ORDER BY policyname`,
          )
          expect(policies).toContainEqual({
            policyname: 'tenant_isolation',
            permissive: 'RESTRICTIVE',
          })
          await query(connection, `CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`)
          await query(
            connection,
            `GRANT SELECT, INSERT, UPDATE, DELETE ON "notifications" TO "${role}"`,
          )
          try {
            await asA(() => add(store, ada, { tenant: 'A' }))
            await asB(() => add(store, ada, { tenant: 'B' }))
            await connection.session(async () => {
              await query(connection, `SET ROLE "${role}"`)
              try {
                // The store as the app role works per tenant…
                const seen = await asA(() => store.list(ada, { status: 'all', limit: 10 }))
                expect(seen.items.map((item) => item.data)).toEqual([{ tenant: 'A' }])
                // …and even an unscoped statement in A's transaction sees only A's rows.
                const raw = await connection.transaction(
                  () => query(connection, 'SELECT "data" FROM "notifications"'),
                  { tenantId: TENANT_A },
                )
                expect(raw).toEqual([{ data: '{"tenant":"A"}' }])
                // Without a tenant, RLS would show nothing: the cross-tenant prune is refused
                // loudly instead of "pruning" 0 rows (framework#188). Prune per tenant instead.
                await expect(store.prune({ before: NOW + 1 })).rejects.toMatchObject({
                  code: 'tenant_bypass_blocked_by_rls',
                  tables: ['notifications'],
                })
              } finally {
                await query(connection, 'RESET ROLE')
              }
            })
            expect(await store.prune({ before: NOW + 1 })).toBe(2)
            // A deferred notification as the app role: the transaction belongs to tenant A, the
            // notification to B; after the commit RLS accepts the row only as tenant B.
            const { manager } = testManager({ store, transactions: () => connection })
            const user = new TestUser('1', 'ada@example.com')
            await connection.session(async () => {
              await query(connection, `SET ROLE "${role}"`)
              try {
                await asA(() =>
                  connection.transaction(async () => {
                    await store.countUnread(ada, 1)
                    await runWithTenant(TENANT_B, () =>
                      manager.send(user, new Ping({ n: 2 }).afterCommit()),
                    )
                  }),
                )
                const inB = await asB(() => store.list(ada, { status: 'all', limit: 10 }))
                expect(inB.items.map((item) => item.data)).toEqual([{ n: 2 }])
                expect(await asA(() => store.countUnread(ada, 10))).toEqual({
                  count: 0,
                  capped: false,
                })
              } finally {
                await query(connection, 'RESET ROLE')
              }
            })
          } finally {
            await query(connection, `DROP OWNED BY "${role}"`)
            await query(connection, `DROP ROLE "${role}"`)
          }
        })
    },
  )
}
