/**
 * The queue's tables under tenancy (hub RFC-0042 §3.4, framework#101 item 1): the queue keeps
 * tenants apart itself (each envelope carries its signed tenant), so its tables are shared
 * framework tables, `{ internal: true, global: true }` like the cache and scheduler lock tables.
 * Without that flag the ORM's statement guard refuses the queue's own SQL on them inside a tenant
 * request or job (`tenant_scope_missing`): fail closed, but tenancy apps could not use the
 * database queue for tenant jobs.
 *
 * Covered here, on every in-process engine (and the servers when Docker is on):
 * - the `queue:table` migration creates global tables, and the queue works end to end inside
 *   tenants on them (dispatch from a tenant, process, complete, fail, retry, batch, unique lock);
 * - an app migrated before the flag (internal only) works without re-running `queue:table`,
 *   because boot marks the queue's tables global (`registerGlobalFrameworkTables`), renamed ones
 *   included; and without that marking the same app is refused (the regression this fixes);
 * - a queue table with a tenant column is never made global, and boot warns once, naming the
 *   table and the fix (`queue_table_has_tenant_column`; framework 0.7 makes it a boot error).
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Clock } from '../../src/core/clock.ts'
import type { Connection } from '../../src/database/db/connection.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { currentTenant, runWithTenant } from '../../src/database/orm/tenancy.ts'
import { tenantMode } from '../../src/database/orm/tenant-scope.ts'
import { registeredSchema, registerSchema } from '../../src/database/schema/registry.ts'
import { registerGlobalFrameworkTables } from '../../src/foundation/database.ts'
import { queueFrameworkTables } from '../../src/foundation/framework-tables.ts'
import { migrate } from '../../src/migrations/runner.ts'
import { DatabaseBatchRepository } from '../../src/queue/batches.ts'
import { DatabaseCompletedJobStore } from '../../src/queue/completed.ts'
import { DatabaseQueueDriver } from '../../src/queue/drivers/database.ts'
import { defineJob } from '../../src/queue/job.ts'
import { DatabaseFailedJobStore, DatabaseQueueLockStore } from '../../src/queue/stores.ts'
import {
  DEFAULT_QUEUE_TABLES,
  type QueueTables,
  queueTablesMigration,
} from '../../src/queue/tables.ts'
import { withGlobalFrameworkTables } from '../../src/schema/internal-tables.ts'
import type { Replay } from '../../src/schema/replay.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { schemaSnapshot } from '../../src/schema/snapshot.ts'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir.ts'
import { ENGINES, engineTitle, type OpenDatabase } from '../migrations/v2/engines.ts'
import { type Harness, harness, runWithDispatcher } from './support.ts'

const ROOT = join(import.meta.dirname, '..', '..')
const TENANT_A = '0190a000-0000-7000-8000-0000000000aa'
const TENANT_B = '0190a000-0000-7000-8000-0000000000bb'

/** The queue migration as `queue:table` wrote it before 0.6.1: internal, not global. */
function beforeTheFlag(source: string): string {
  const old = source.replaceAll('{ internal: true, global: true }', '{ internal: true }')
  expect(old).not.toContain('global')
  return old
}

/** Replay a generated migration, its package import pointed at this checkout's source. */
async function replayed(source: string): Promise<Replay> {
  const folder = makeTempDir('strut-queue-tenancy-')
  try {
    writeFileSync(
      join(folder, '2026_12_29_000000_create_queue_tables.ts'),
      source.replace(
        "'@strutvane/framework/schema'",
        `'${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'`,
      ),
    )
    return replayMigrations(await loadMigrations(discoverMigrations(folder)))
  } finally {
    removeTempDir(folder)
  }
}

/** A queue manager whose every store is the database one, on `tables`. */
function databaseQueue(connection: Connection, tables: QueueTables): Harness {
  return harness({
    driver: (clock: Clock) =>
      new DatabaseQueueDriver({ connection, clock, table: tables.jobs, retryAfter: 90 }),
    failed: new DatabaseFailedJobStore({ connection, table: tables.failed }),
    locks: (clock: Clock) => new DatabaseQueueLockStore({ connection, clock, table: tables.locks }),
    batches: (clock: Clock) =>
      new DatabaseBatchRepository({
        connection,
        clock,
        tables: { batches: tables.batches, members: tables.batchJobs },
      }),
    completed: (clock: Clock) =>
      new DatabaseCompletedJobStore({ connection, clock, table: tables.completed }),
  })
}

/** Dispatch from two tenants, process everything, and check what each job saw. */
async function runTenantJobs(h: Harness): Promise<void> {
  const seen: (string | undefined)[] = []
  let failuresLeft = 1
  const Work = defineJob({
    name: 'tenant-work',
    tries: 2,
    async handle(data: { n: number }) {
      seen.push(`${String(currentTenant())}:${data.n}`)
      // The first attempt of job 2 fails once: released, retried, then completed.
      if (data.n === 2 && failuresLeft-- > 0) throw new Error('first attempt fails')
    },
  })
  const Broken = defineJob({
    name: 'tenant-broken',
    tries: 1,
    async handle(_data: Record<string, never>) {
      throw new Error('always fails')
    },
  })
  const Unique = defineJob({
    name: 'tenant-unique',
    unique: { key: () => 'one', for: 600 },
    async handle(_data: Record<string, never>) {},
  })
  h.jobs.register(Work, Broken, Unique)
  let batchId = ''
  await runWithDispatcher(h.manager, async () => {
    await runWithTenant(TENANT_A, async () => {
      await Work.dispatch({ n: 1 })
      await Work.dispatch({ n: 2 })
      await Broken.dispatch({})
      expect(await Unique.dispatch({})).toBeTypeOf('string')
      expect(await Unique.dispatch({})).toBeUndefined()
      batchId = await h.manager.batch([Work.with({ n: 3 }), Work.with({ n: 4 })]).dispatch()
    })
    await runWithTenant(TENANT_B, () => Work.dispatch({ n: 5 }))
  })
  let guard = 0
  while (guard++ < 50) {
    const result = await h.manager.processNext('main', ['default'])
    if (result === undefined) {
      // A released job is due after its backoff: move the clock on and look again.
      if ((await h.driver.size('default')) === 0) break
      h.clock.advance(3_600_000)
    }
  }
  expect([...seen].sort()).toEqual(
    [
      `${TENANT_A}:1`,
      `${TENANT_A}:2`,
      `${TENANT_A}:2`,
      `${TENANT_A}:3`,
      `${TENANT_A}:4`,
      `${TENANT_B}:5`,
    ].sort(),
  )
  expect((await h.failed.all()).map((failure) => failure.job)).toEqual(['tenant-broken'])
  expect(await h.manager.findBatch(batchId)).toMatchObject({ pending: 0, finished: true })
}

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `the queue's tables under tenancy on ${engineTitle(engine)}`,
    () => {
      let db: OpenDatabase
      beforeEach(async () => {
        db = await engine.open()
        configureOrm({ tenancy: { column: 'tenant_id' } })
      })
      afterEach(async () => {
        configureOrm({ tenancy: false })
        registerSchema({ version: 1, tables: {} })
        await db.close()
      })

      test('queue:table creates internal, global tables; the queue works inside tenants', async () => {
        const replay = await replayed(queueTablesMigration())
        for (const table of replay.state.tables) {
          expect(table.internal, table.name).toBe(true)
          expect(table.global, table.name).toBe(true)
        }
        await migrate(db.connection, replay)
        registerSchema(schemaSnapshot(replay.state))
        await runTenantJobs(databaseQueue(db.connection, DEFAULT_QUEUE_TABLES))
      })

      test('an app migrated before the flag is refused without the boot marking, and works with it', async () => {
        const replay = await replayed(beforeTheFlag(queueTablesMigration()))
        await migrate(db.connection, replay)
        registerSchema(schemaSnapshot(replay.state))
        const unmarked = databaseQueue(db.connection, DEFAULT_QUEUE_TABLES)
        const Refused = defineJob({
          name: 'refused',
          async handle(_data: Record<string, never>) {},
        })
        unmarked.jobs.register(Refused)
        await expect(
          runWithDispatcher(unmarked.manager, () =>
            runWithTenant(TENANT_A, () => Refused.dispatch({})),
          ),
        ).rejects.toMatchObject({ code: 'tenant_scope_missing' })

        const warnings: unknown[] = []
        registerGlobalFrameworkTables(queueFrameworkTables(undefined), 'tenant_id', (...args) =>
          warnings.push(args),
        )
        expect(warnings).toEqual([])
        for (const name of Object.values(DEFAULT_QUEUE_TABLES))
          expect(registeredSchema()?.tables[name]?.global, name).toBe(true)
        await runTenantJobs(databaseQueue(db.connection, DEFAULT_QUEUE_TABLES))
      })

      test('renamed queue tables from config/queue.ts are marked too', async () => {
        const tables: QueueTables = {
          jobs: 'work_items',
          failed: 'work_failures',
          locks: 'work_locks',
          batches: 'work_batches',
          batchJobs: 'work_batch_members',
          outbox: 'work_outbox',
          completed: 'work_done',
        }
        const replay = await replayed(beforeTheFlag(queueTablesMigration(tables)))
        await migrate(db.connection, replay)
        registerSchema(schemaSnapshot(replay.state))
        registerGlobalFrameworkTables(
          queueFrameworkTables({
            connections: { database: { driver: 'database', table: tables.jobs } },
            failed: { table: tables.failed },
            locksTable: tables.locks,
            batching: { table: tables.batches, jobsTable: tables.batchJobs },
            outbox: { table: tables.outbox },
            completed: { table: tables.completed },
          }),
          'tenant_id',
          () => {
            throw new Error('no warning expected')
          },
        )
        await runTenantJobs(databaseQueue(db.connection, tables))
      })
    },
  )
}

describe('a queue table with a tenant column', () => {
  afterEach(() => {
    configureOrm({ tenancy: false })
    registerSchema({ version: 1, tables: {} })
  })

  /** The migration with a tenant column added to the jobs table (an app edited it). */
  function withTenantJobs(column: string, declared: boolean): string {
    const add = declared ? `t.tenant('${column}')` : `t.uuid('${column}')`
    const source = beforeTheFlag(queueTablesMigration()).replace(
      "t.string('queue', 64)",
      `t.string('queue', 64)\n      ${add}`,
    )
    expect(source).toContain(add)
    return source
  }

  test.each([
    ['declared with t.tenant()', true],
    ['named like the tenant column', false],
  ])('%s: left as it is, and boot warns once naming the table and the fix', async (_, declared) => {
    const replay = await replayed(withTenantJobs('tenant_id', declared))
    registerSchema(schemaSnapshot(replay.state))
    const warnings: { message: string; fields: { code: string; table: string } }[] = []
    registerGlobalFrameworkTables(queueFrameworkTables(undefined), 'tenant_id', (message, fields) =>
      warnings.push({ message, fields }),
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.fields).toEqual({ code: 'queue_table_has_tenant_column', table: 'jobs' })
    expect(warnings[0]?.message).toContain('"jobs" has a tenant column (tenant_id)')
    expect(warnings[0]?.message).toContain('drop the tenant_id column from it in a new migration')
    expect(warnings[0]?.message).toContain('give the queue other table names in config/queue.ts')
    expect(registeredSchema()?.tables['jobs']?.global).toBeUndefined()
    // The other queue tables are still marked.
    expect(registeredSchema()?.tables['failed_jobs']?.global).toBe(true)
  })

  test('an app table that only shares a queue name is never made global, nor warned about', async () => {
    // An app's own `jobs` table (a job board), with or without a tenant column. It is not the
    // queue's table (other columns), so it keeps the tenant guard's normal rules: without a
    // tenant column it stays unscopable and every statement on it is refused.
    const source = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('jobs', (t) => {
      t.uuid('id').primary()
      t.string('title', 200)
      t.uuid('project_id')
    })
    schema.create('failed_jobs', (t) => {
      t.uuid('id').primary()
      t.tenant()
      t.string('reason', 200)
    })
  },
  down(schema) {
    schema.dropIfExists('failed_jobs')
    schema.dropIfExists('jobs')
  },
})
`
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const replay = await replayed(source)
    registerSchema(schemaSnapshot(replay.state))
    const warnings: unknown[] = []
    registerGlobalFrameworkTables(queueFrameworkTables(undefined), 'tenant_id', (...args) =>
      warnings.push(args),
    )
    expect(warnings).toEqual([])
    expect(registeredSchema()?.tables['jobs']?.global).toBeUndefined()
    expect(registeredSchema()?.tables['failed_jobs']?.global).toBeUndefined()
    expect(tenantMode('jobs')).toBe('unscopable')
    expect(tenantMode('failed_jobs')).toBe('scoped')
    // The schema commands' path applies the same rule.
    const generated = withGlobalFrameworkTables(replay.state, queueFrameworkTables(undefined))
    expect(generated.tables.find((table) => table.name === 'jobs')?.global).toBeUndefined()
  })

  test('the schema commands leave a queue table with a same-named tenant column un-marked', async () => {
    const replay = await replayed(withTenantJobs('tenant_id', false))
    const generated = withGlobalFrameworkTables(
      replay.state,
      queueFrameworkTables(undefined),
      'tenant_id',
    )
    expect(generated.tables.find((table) => table.name === 'jobs')?.global).toBeUndefined()
    expect(generated.tables.find((table) => table.name === 'failed_jobs')?.global).toBe(true)
  })

  test('without a registered schema there is nothing to mark or warn about', () => {
    registerSchema({ version: 1, tables: {} })
    const warnings: unknown[] = []
    registerGlobalFrameworkTables(queueFrameworkTables(undefined), 'tenant_id', (...args) =>
      warnings.push(args),
    )
    expect(warnings).toEqual([])
  })
})

describe('queueFrameworkTables: the names the queue module really uses', () => {
  test('defaults when config/queue.ts sets nothing', () => {
    expect([...queueFrameworkTables(undefined).keys()].sort()).toEqual(
      Object.values(DEFAULT_QUEUE_TABLES).sort(),
    )
  })

  test('configured names replace the defaults', () => {
    const names = queueFrameworkTables({
      connections: { database: { driver: 'database', table: 'work_items' } },
      failed: { table: 'work_failures' },
      locksTable: 'work_locks',
      batching: { table: 'work_batches', jobsTable: 'work_batch_members' },
      outbox: { table: 'work_outbox' },
      completed: { table: 'work_done' },
    })
    expect([...names.keys()].sort()).toEqual(
      [
        'work_batch_members',
        'work_batches',
        'work_done',
        'work_failures',
        'work_items',
        'work_locks',
        'work_outbox',
      ].sort(),
    )
  })

  test('no jobs table when no connection uses the database driver; no failed table on memory', () => {
    const names = queueFrameworkTables({
      connections: { database: { driver: 'redis' } },
      failed: { driver: 'memory' },
    })
    expect(names.has('jobs')).toBe(false)
    expect(names.has('failed_jobs')).toBe(false)
    expect(names.has('queue_completed')).toBe(true)
  })

  test('every database connection contributes its table; invalid names name no table', () => {
    const names = queueFrameworkTables({
      connections: {
        emails: { driver: 'database', table: 'email_jobs' },
        bad: { driver: 'database', table: 'no spaces; allowed' },
      },
      locksTable: 42,
    })
    expect(names.has('jobs')).toBe(true)
    expect(names.has('email_jobs')).toBe(true)
    expect([...names.keys()].some((name) => name.includes(' '))).toBe(false)
    expect(names.has('queue_locks')).toBe(false)
  })
})
