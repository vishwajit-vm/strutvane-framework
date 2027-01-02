/**
 * `eachTenant()` against real PostgreSQL row-level security (RFC-0049 §11): the scheduler runs as a
 * role that is neither owner, superuser nor BYPASSRLS, on tables with ADR-0007's RESTRICTIVE
 * policy and FORCE RLS. No SQL is mocked.
 *
 * What it proves:
 * - a daily prune declared with `eachTenant()` removes each tenant's old rows and keeps the rest,
 *   and inside every run RLS itself narrows even a bypassed query to that tenant;
 * - one failing tenant doesn't block the others, and the sweep fails (so `schedule:run` exits 1);
 * - with tenancy on and no directory bound, nothing is touched and the task fails with a fix hint;
 * - the same prune without `eachTenant()` sees nothing, which is the bug it fixes (framework#210).
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, test } from 'vitest'
import type { TenantDirectory } from '../../../src/contracts/tenant-directory.ts'
import { createContainer } from '../../../src/core/container.ts'
import { TenantDirectoryToken } from '../../../src/core/tokens.ts'
import { configureOrm, runWithTenant } from '../../../src/database/index.ts'
import { currentTenant } from '../../../src/database/orm/tenancy.ts'
import type { Scheduler } from '../../../src/schedule/scheduler.ts'
import type { ScheduledTask } from '../../../src/schedule/task.ts'
import { fakeApp, harness } from '../../schedule/support.ts'
import { Project } from './fixtures/app/models/project.ts'
import { execute } from './support/ddl.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'

const A = '0193a0b2-0000-7000-8000-0000000000a1'
const B = '0193a0b2-0000-7000-8000-0000000000b2'
const C = '0193a0b2-0000-7000-8000-0000000000c3'
const TENANTS = [A, B, C]

/** A directory over fixed ids, two per page, so the sweep really pages. */
function directoryOf(ids: readonly string[]): TenantDirectory {
  return {
    async list(options) {
      const start = options?.cursor === undefined ? 0 : ids.indexOf(options.cursor) + 1
      const page = ids.slice(start, start + 2)
      const last = page.at(-1)
      return start + 2 < ids.length && last !== undefined
        ? { ids: page, nextCursor: last }
        : { ids: page }
    },
  }
}

/** The one task of a harness's schedule. */
function onlyTask(scheduler: Scheduler): ScheduledTask {
  const [task] = scheduler.tasks
  if (task === undefined) throw new Error('The schedule has no task.')
  return task
}

/** Each tenant gets two old projects and one current one. */
async function seed(): Promise<void> {
  for (const tenant of TENANTS)
    await runWithTenant(tenant, async () => {
      await Project.create({ name: 'old', budget: '1.00' })
      await Project.create({ name: 'old', budget: '2.00' })
      await Project.create({ name: 'current', budget: '3.00' })
    })
}

/** The prune under test: delete this tenant's old projects, as an add-on's daily task would. */
async function pruneOld(): Promise<number> {
  const old = await Project.query().where('name', 'old').get()
  for (const project of old) await project.delete()
  return old.length
}

/** Rows per tenant and name, read as the superuser (outside RLS) through each tenant's scope. */
async function remaining(): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {}
  for (const tenant of TENANTS)
    result[tenant] = (await runWithTenant(tenant, () => Project.all()))
      .map((project) => project.name)
      .sort()
  return result
}

function suite(engine: Engine): void {
  const connection = useEngine(engine)

  afterEach(() => {
    configureOrm({ tenancy: { column: 'tenant_id' } })
  })

  /** ADR-0007 on `projects`, then `fn` as a non-owner, NOBYPASSRLS role on one pinned connection. */
  async function asRuntimeRole(fn: () => Promise<void>): Promise<void> {
    const db = connection()
    const role = `sv_sched_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const policy = "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid"
    for (const statement of [
      `CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`,
      'ALTER TABLE projects ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE projects FORCE ROW LEVEL SECURITY',
      `CREATE POLICY tenant_isolation ON projects AS RESTRICTIVE FOR ALL USING (${policy}) WITH CHECK (${policy})`,
      'CREATE POLICY tenant_access ON projects AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)',
    ])
      await execute(db, statement)
    try {
      await db.session(async () => {
        await execute(db, `SET ROLE "${role}"`)
        try {
          await fn()
        } finally {
          await execute(db, 'RESET ROLE')
        }
      })
    } finally {
      await execute(db, 'DROP POLICY tenant_isolation ON projects')
      await execute(db, 'DROP POLICY tenant_access ON projects')
      await execute(db, 'ALTER TABLE projects NO FORCE ROW LEVEL SECURITY')
      await execute(db, 'ALTER TABLE projects DISABLE ROW LEVEL SECURITY')
      await execute(db, `DROP OWNED BY "${role}"`)
      await execute(db, `DROP ROLE "${role}"`)
    }
  }

  function appWithDirectory(directory: TenantDirectory | undefined) {
    const container = createContainer()
    if (directory !== undefined) container.value(TenantDirectoryToken, directory)
    return fakeApp({ container })
  }

  test('each tenant prunes its own old rows under RLS; current rows stay', async () => {
    await seed()
    const pruned: Record<string, number> = {}
    const visibleThroughBypass: Record<string, number> = {}
    const { scheduler } = harness(
      [
        (schedule) =>
          void schedule
            .call('prune-old-projects', async ({ tenant }) => {
              expect(currentTenant()).toBe(tenant)
              // RLS, not only the ORM scope: even a bypassed query sees one tenant's rows.
              visibleThroughBypass[tenant ?? 'none'] = await Project.query()
                .unsafeWithoutTenancy('RLS check in a scheduled tenant run')
                .count()
              pruned[tenant ?? 'none'] = await pruneOld()
            })
            .daily()
            .eachTenant()
            .withoutOverlapping(),
      ],
      { app: appWithDirectory(directoryOf(TENANTS)) },
    )
    await asRuntimeRole(async () => {
      const result = await scheduler.runNow(onlyTask(scheduler))
      expect(result.status, JSON.stringify(result.outcome)).toBe('success')
      expect(result.outcome?.tenants).toEqual({
        visited: 3,
        succeeded: 3,
        failed: [],
        skipped: [],
        complete: true,
      })
    })
    expect(pruned).toEqual({ [A]: 2, [B]: 2, [C]: 2 })
    expect(visibleThroughBypass).toEqual({ [A]: 3, [B]: 3, [C]: 3 })
    expect(await remaining()).toEqual({ [A]: ['current'], [B]: ['current'], [C]: ['current'] })
  })

  test('one failing tenant does not block the others, and the sweep fails', async () => {
    await seed()
    const { scheduler, logger } = harness(
      [
        (schedule) =>
          void schedule
            .call('prune-old-projects', async ({ tenant }) => {
              if (tenant === B) throw new Error('disk full while pruning')
              await pruneOld()
            })
            .daily()
            .eachTenant(),
      ],
      { app: appWithDirectory(directoryOf(TENANTS)) },
    )
    await asRuntimeRole(async () => {
      const result = await scheduler.runNow(onlyTask(scheduler))
      // A failed task is what makes schedule:run exit 1 (test/commands/schedule.test.ts).
      expect(result.status).toBe('failed')
      expect(result.outcome?.code).toBe('schedule_tenant_runs_failed')
      expect(result.outcome?.message).toContain(B)
      expect(result.outcome?.tenants?.failed).toEqual([
        { tenant: B, code: 'schedule_task_failed', message: 'disk full while pruning' },
      ])
      expect(result.outcome?.tenants?.succeeded).toBe(2)
    })
    // A and C (after B, on the second page) were pruned; B kept everything.
    expect(await remaining()).toEqual({
      [A]: ['current'],
      [B]: ['current', 'old', 'old'],
      [C]: ['current'],
    })
    const failedRecord = logger.entries.find((entry) => entry.message === 'Scheduled task failed')
    expect(failedRecord?.fields?.['failedTenants']).toEqual([B])
  })

  test('no directory in a tenancy app: nothing is touched and the task fails with a hint', async () => {
    await seed()
    let calls = 0
    const { scheduler } = harness(
      [
        (schedule) =>
          void schedule
            .call('prune-old-projects', async () => {
              calls++
              await pruneOld()
            })
            .daily()
            .eachTenant(),
      ],
      { app: appWithDirectory(undefined) },
    )
    await asRuntimeRole(async () => {
      const result = await scheduler.runNow(onlyTask(scheduler))
      expect(result.status).toBe('failed')
      expect(result.outcome?.code).toBe('schedule_tenant_directory_missing')
      expect(result.outcome?.message).toContain('TenantDirectoryToken')
    })
    expect(calls).toBe(0)
    expect(await remaining()).toEqual({
      [A]: ['current', 'old', 'old'],
      [B]: ['current', 'old', 'old'],
      [C]: ['current', 'old', 'old'],
    })
  })

  test('framework#210: the same prune without eachTenant() sees no tenant under RLS', async () => {
    await seed()
    let seen: number | undefined
    const { scheduler } = harness(
      [
        (schedule) =>
          void schedule
            .call('prune-old-projects', async () => {
              // What activity-log's prune did before: a bypass outside any tenant, refused under
              // RLS (framework#188) instead of silently counting 0.
              seen = await Project.query().unsafeWithoutTenancy('cross-tenant prune').count()
            })
            .daily(),
      ],
      { app: appWithDirectory(directoryOf(TENANTS)) },
    )
    await asRuntimeRole(async () => {
      const result = await scheduler.runNow(onlyTask(scheduler))
      expect(result.status).toBe('failed')
      expect(result.outcome?.code).toBe('tenant_bypass_blocked_by_rls')
    })
    expect(seen).toBeUndefined()
  })
}

describe.each(engines.filter((engine) => engine.dialect === 'postgres'))(
  'eachTenant() under row-level security on $name',
  (engine) => {
    describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
  },
)
