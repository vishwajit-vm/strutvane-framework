/**
 * `eachTenant()` in-process (RFC-0049): which tenants run and how (command, call, job), the
 * single-tenant and no-directory cases, one tenant failing, every directory failure, per-tenant
 * timeouts and locks, hooks, identities, log records and the message catalog. Real PostgreSQL RLS
 * is covered by test/database/orm/schedule-each-tenant.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TenantDirectory } from '../../src/contracts/tenant-directory.ts'
import { createContainer } from '../../src/core/container.ts'
import { TenantDirectoryToken } from '../../src/core/tokens.ts'
import { configureOrm, resetTenancyForTests } from '../../src/database/orm/config.ts'
import { currentTenant } from '../../src/database/orm/tenancy.ts'
import { SCHEDULE_MESSAGES_EN, scheduleText } from '../../src/schedule/catalog.ts'
import { sweepTenants, TENANT_PAGE_SIZE } from '../../src/schedule/each-tenant.ts'
import { MemoryScheduleLockStore } from '../../src/schedule/locks.ts'
import { buildSchedule, type ScheduleDefinition } from '../../src/schedule/schedule.ts'
import type { Scheduler } from '../../src/schedule/scheduler.ts'
import type { ScheduledTask, TaskHookEvent } from '../../src/schedule/task.ts'
import { cleanup, fakeApp, fakeCli, harness, tempFolder } from './support.ts'

const A = '0193a0b2-0000-7000-8000-0000000000a1'
const B = '0193a0b2-0000-7000-8000-0000000000b2'
const C = '0193a0b2-0000-7000-8000-0000000000c3'

beforeEach(() => {
  configureOrm({ tenancy: { column: 'tenant_id' } })
})
afterEach(() => {
  resetTenancyForTests()
  cleanup()
})

/** A directory over fixed ids, `size` per page (ignoring the requested limit). */
function directoryOf(ids: readonly string[], size = 2): TenantDirectory {
  return {
    async list(options) {
      const start = options?.cursor === undefined ? 0 : ids.indexOf(options.cursor) + 1
      const page = ids.slice(start, start + size)
      const last = page.at(-1)
      return start + size < ids.length && last !== undefined
        ? { ids: page, nextCursor: last }
        : { ids: page }
    },
  }
}

/** A harness whose app has `directory` bound (or none). */
function sweep(
  definitions: readonly ScheduleDefinition[],
  directory: TenantDirectory | undefined,
  options: Parameters<typeof harness>[1] = {},
) {
  const container = createContainer()
  if (directory !== undefined) container.value(TenantDirectoryToken, directory)
  return harness(definitions, { ...options, app: fakeApp({ container }) })
}

function onlyTask(scheduler: Scheduler): ScheduledTask {
  const [task] = scheduler.tasks
  if (task === undefined) throw new Error('The schedule has no task.')
  return task
}

describe('defining an eachTenant() task', () => {
  it('chains, is listed, and keeps identities apart from the same task without it', () => {
    const app = fakeApp()
    const schedule = buildSchedule(app, [
      (s) => {
        s.command('activity:prune').daily()
        s.command('activity:prune').daily().eachTenant().withoutOverlapping()
      },
    ])
    const [plain, each] = schedule.tasks
    expect(plain?.runsEachTenant).toBe(false)
    expect(each?.runsEachTenant).toBe(true)
    expect(plain?.id).not.toBe(each?.id)
    expect(each?.logFields()).toMatchObject({ eachTenant: true })
    expect(plain?.logFields()).not.toHaveProperty('eachTenant')
  })

  it('refuses exec(), a --tenant argument of its own, and a change after the build', () => {
    const app = fakeApp()
    expect(() => buildSchedule(app, [(s) => void s.exec('pg_dump').daily().eachTenant()])).toThrow(
      /can't run an external program once per tenant/,
    )
    for (const args of [['--tenant=x'], ['--tenant', 'x']])
      expect(() =>
        buildSchedule(app, [(s) => void s.command('privacy:prune', args).eachTenant()]),
      ).toThrow(/already name --tenant/)
    const [task] = buildSchedule(app, [(s) => void s.command('x')]).tasks
    expect(() => task?.eachTenant()).toThrow(/changed after the schedule was built/)
  })
})

describe('which tenants run, and how', () => {
  it('a call() runs once per tenant, in order, inside the tenant, with context.tenant', async () => {
    const seen: [string | undefined, string | undefined][] = []
    const { scheduler, logger } = sweep(
      [
        (s) =>
          void s
            .call('prune', ({ tenant }) => void seen.push([tenant, currentTenant()]))
            .eachTenant(),
      ],
      directoryOf([A, B, C]),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.status).toBe('success')
    expect(seen).toEqual([
      [A, A],
      [B, B],
      [C, C],
    ])
    expect(result.outcome?.tenants).toEqual({
      visited: 3,
      succeeded: 3,
      failed: [],
      skipped: [],
      complete: true,
    })
    const finished = logger.entries.find((entry) => entry.message === 'Scheduled task finished')
    expect(finished?.fields?.['tenants']).toEqual({
      visited: 3,
      succeeded: 3,
      failed: 0,
      skipped: 0,
      complete: true,
    })
    expect(
      logger.entries.filter((entry) => entry.message === 'Scheduled tenant run finished'),
    ).toHaveLength(3)
  })

  it('a command() gets --tenant=<id> as its last argument, one child per tenant', async () => {
    const { scheduler, logger } = sweep(
      [(s) => void s.command('ok', ['--days=30']).eachTenant().logOutput()],
      directoryOf([A, B]),
      { launcher: fakeCli(tempFolder()) },
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.status, JSON.stringify(result.outcome)).toBe('success')
    const outputs = logger.entries
      .filter((entry) => entry.message === 'Scheduled tenant run finished')
      .map((entry) => [entry.fields?.['tenant'], String(entry.fields?.['output']).trim()])
    expect(outputs).toEqual([
      [A, `ok ${JSON.stringify(['--days=30', `--tenant=${A}`])}`],
      [B, `ok ${JSON.stringify(['--days=30', `--tenant=${B}`])}`],
    ])
  })

  it('a command() that fails for every tenant fails the sweep with each tenant listed', async () => {
    const { scheduler } = sweep([(s) => void s.command('fail').eachTenant()], directoryOf([A, B]), {
      launcher: fakeCli(tempFolder()),
    })
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.outcome?.code).toBe('schedule_tenant_runs_failed')
    expect(
      result.outcome?.tenants?.failed.map((failure) => [failure.tenant, failure.code]),
    ).toEqual([
      [A, 'schedule_task_failed'],
      [B, 'schedule_task_failed'],
    ])
  })

  it('a job() is dispatched inside each tenant (the queue records it there)', async () => {
    const dispatched: (string | undefined)[] = []
    const job = {
      job: { name: 'prune-tokens' },
      dispatch: async () => void dispatched.push(currentTenant()),
    }
    const { scheduler } = sweep([(s) => void s.job(job).eachTenant()], directoryOf([A, B]))
    expect((await scheduler.runNow(onlyTask(scheduler))).status).toBe('success')
    expect(dispatched).toEqual([A, B])
  })

  it('a single-tenant app runs the task once, with no tenant and no directory needed', async () => {
    configureOrm({ tenancy: false })
    const seen: (string | undefined)[] = []
    const { scheduler, logger } = sweep(
      [(s) => void s.call('prune', ({ tenant }) => void seen.push(tenant)).eachTenant()],
      undefined,
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.status).toBe('success')
    expect(seen).toEqual([undefined])
    expect(result.outcome?.tenants).toBeUndefined()
    expect(logger.messages('debug')).toContain('Single-tenant app: an eachTenant() task runs once')
  })

  it('tenancy not known yet fails closed instead of guessing single-tenant', async () => {
    resetTenancyForTests()
    let calls = 0
    const { scheduler } = sweep(
      [(s) => void s.call('prune', () => void calls++).eachTenant()],
      directoryOf([A]),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.outcome?.code).toBe('tenancy_unknown')
    expect(calls).toBe(0)
  })

  it('an id already visited is not run twice; ids are matched case-insensitively', async () => {
    const seen: (string | undefined)[] = []
    const { scheduler } = sweep(
      [(s) => void s.call('prune', ({ tenant }) => void seen.push(tenant)).eachTenant()],
      directoryOf([A, B, A.toUpperCase(), C], 1),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.status).toBe('success')
    expect(seen).toEqual([A, B, C])
  })

  it('asks the directory for pages of TENANT_PAGE_SIZE and follows its cursor', async () => {
    const requests: unknown[] = []
    const inner = directoryOf([A, B, C])
    const directory: TenantDirectory = {
      list: (options) => {
        requests.push(options)
        return inner.list(options)
      },
    }
    const { summary } = await sweepTenants(directory, async () => ({ status: 'success' }))
    expect(summary.visited).toBe(3)
    expect(requests).toEqual([{ limit: TENANT_PAGE_SIZE }, { cursor: B, limit: TENANT_PAGE_SIZE }])
  })
})

describe('failures', () => {
  it('no directory in a tenancy app: nothing runs, the task fails with a fix hint', async () => {
    let calls = 0
    const { scheduler } = sweep(
      [(s) => void s.call('prune', () => void calls++).eachTenant()],
      undefined,
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.status).toBe('failed')
    expect(result.outcome?.code).toBe('schedule_tenant_directory_missing')
    expect(result.outcome?.message).toContain("can't run once per tenant")
    expect(result.outcome?.message).toContain('→ Install or upgrade @strutvane/auth')
    expect(calls).toBe(0)
  })

  it('one tenant failing does not stop the others; the sweep fails and names it', async () => {
    const ran: string[] = []
    const { scheduler, logger } = sweep(
      [
        (s) =>
          void s
            .call('prune', ({ tenant }) => {
              if (tenant === B) throw Object.assign(new Error('boom'), { code: 'prune_failed' })
              ran.push(tenant ?? '')
            })
            .eachTenant(),
      ],
      directoryOf([A, B, C]),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(ran).toEqual([A, C])
    expect(result.status).toBe('failed')
    expect(result.outcome?.code).toBe('schedule_tenant_runs_failed')
    expect(result.outcome?.message).toContain(`1 of 3 tenant run(s) of "call prune" failed: ${B}.`)
    expect(result.outcome?.tenants?.failed).toEqual([
      { tenant: B, code: 'prune_failed', message: 'boom' },
    ])
    const failedRun = logger.entries.find(
      (entry) => entry.message === 'Scheduled tenant run failed',
    )
    expect(failedRun?.fields).toMatchObject({ tenant: B, code: 'prune_failed', message: 'boom' })
    const failed = logger.entries.find((entry) => entry.message === 'Scheduled task failed')
    expect(failed?.fields).toMatchObject({
      code: 'schedule_tenant_runs_failed',
      failedTenants: [B],
      tenants: { visited: 3, succeeded: 2, failed: 1, skipped: 0, complete: true },
    })
  })

  it('names at most 20 failed tenants in the message and 50 in the log record', async () => {
    const ids = Array.from(
      { length: 60 },
      (_, i) => `0193a0b2-0000-7000-8000-${String(i).padStart(12, '0')}`,
    )
    const { scheduler, logger } = sweep(
      [
        (s) =>
          void s
            .call('prune', () => {
              throw new Error('nope')
            })
            .eachTenant(),
      ],
      directoryOf(ids, 100),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.outcome?.message).toContain('and 40 more')
    expect(result.outcome?.tenants?.failed).toHaveLength(60)
    const failed = logger.entries.find((entry) => entry.message === 'Scheduled task failed')
    expect(failed?.fields?.['failedTenants']).toHaveLength(50)
  })

  const broken: readonly [string, TenantDirectory, RegExp][] = [
    [
      'list() throws on the second page',
      {
        list: async (options) => {
          if (options?.cursor !== undefined) throw new Error('teams table is gone')
          return { ids: [A, B], nextCursor: B }
        },
      },
      /list\(\) failed \(teams table is gone\)/,
    ],
    [
      'a page without an ids array',
      { list: async () => ({ tenants: [A] }) as never },
      /not a page/,
    ],
    [
      'a non-string cursor',
      { list: async () => ({ ids: [A], nextCursor: 7 }) as never },
      /not a page/,
    ],
    [
      'a cursor it returned before',
      {
        list: async (options) =>
          options?.cursor === undefined
            ? { ids: [A], nextCursor: 'same' }
            : { ids: [B], nextCursor: 'same' },
      },
      /a cursor it had already returned/,
    ],
  ]
  for (const [name, directory, detail] of broken)
    it(`a broken directory stops the sweep: ${name}`, async () => {
      const { scheduler } = sweep(
        [(s) => void s.call('prune', () => undefined).eachTenant()],
        directory,
      )
      const result = await scheduler.runNow(onlyTask(scheduler))
      expect(result.status).toBe('failed')
      expect(result.outcome?.code).toBe('schedule_tenant_directory_failed')
      expect(result.outcome?.message).toMatch(detail)
      expect(result.outcome?.tenants?.complete).toBe(false)
    })

  it('an invalid id stops the sweep before any tenant of that page runs, and is not echoed', async () => {
    const ran: (string | undefined)[] = []
    const secretish = 'acme-corp; DROP TABLE teams'
    const { scheduler, logger } = sweep(
      [(s) => void s.call('prune', ({ tenant }) => void ran.push(tenant)).eachTenant()],
      directoryOf([A, B, C, secretish], 2),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(ran).toEqual([A, B])
    expect(result.outcome?.code).toBe('schedule_tenant_directory_failed')
    expect(result.outcome?.message).toContain('id number 2 of page 2 is not a tenant id')
    expect(result.outcome?.tenants).toMatchObject({ visited: 2, succeeded: 2, complete: false })
    expect(JSON.stringify(result)).not.toContain('DROP TABLE')
    expect(JSON.stringify(logger.entries)).not.toContain('DROP TABLE')
  })

  it('a directory binding that throws when resolved fails the task', async () => {
    const container = createContainer()
    container.singleton(TenantDirectoryToken, () => {
      throw new Error('auth store not booted')
    })
    const { scheduler } = harness([(s) => void s.call('prune', () => undefined).eachTenant()], {
      app: fakeApp({ container }),
    })
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(result.outcome?.code).toBe('schedule_tenant_directory_failed')
    expect(result.outcome?.message).toContain('could not be resolved (auth store not booted)')
  })

  it('a runOne that throws counts as that tenant failing', async () => {
    const { summary } = await sweepTenants(directoryOf([A, B]), async (tenant) => {
      if (tenant === A) throw new Error('unexpected')
      return { status: 'success' }
    })
    expect(summary.failed).toEqual([
      { tenant: A, code: 'schedule_task_failed', message: 'unexpected' },
    ])
    expect(summary.succeeded).toBe(1)
  })
})

describe('timeouts and locks', () => {
  it('.timeout() applies per tenant; the other tenants still run', async () => {
    const ran: string[] = []
    const { scheduler } = sweep(
      [
        (s) =>
          void s
            .call('prune', async ({ tenant, signal }) => {
              if (tenant === A)
                await new Promise<void>((resolve) =>
                  signal.addEventListener('abort', () => resolve()),
                )
              else ran.push(tenant ?? '')
            })
            .eachTenant()
            .timeout(1),
      ],
      directoryOf([A, B]),
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(ran).toEqual([B])
    expect(
      result.outcome?.tenants?.failed.map((failure) => [failure.tenant, failure.code]),
    ).toEqual([[A, 'schedule_task_timeout']])
  })

  it('a stuck tenant keeps only its own lock: the next sweep skips it and runs the rest', async () => {
    let release = (): void => undefined
    const stuck = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    const ran: string[] = []
    const locks = new MemoryScheduleLockStore()
    const { scheduler, logger } = sweep(
      [
        (s) =>
          void s
            .call('prune', async ({ tenant }) => {
              if (tenant === A && first) {
                first = false
                await stuck // ignores its signal
              }
              ran.push(tenant ?? '')
            })
            .eachTenant()
            .withoutOverlapping()
            .timeout(1),
      ],
      directoryOf([A, B]),
      { locks, stuckGraceMs: 10 },
    )
    const task = onlyTask(scheduler)
    const one = await scheduler.runNow(task)
    expect(one.outcome?.code).toBe('schedule_tenant_runs_failed')
    expect(ran).toEqual([B])
    // The sweep lock was released at the end; only A's tenant lock is still held.
    const two = await scheduler.runNow(task)
    expect(two.status).toBe('success')
    expect(two.outcome?.tenants).toMatchObject({ visited: 2, succeeded: 1, skipped: [A] })
    expect(ran).toEqual([B, B])
    expect(
      logger.entries.find((entry) => entry.message === 'Scheduled tenant run skipped')?.fields,
    ).toMatchObject({ tenant: A, reason: 'overlapping' })
    release()
    await scheduler.drain()
    const three = await scheduler.runNow(task)
    expect(three.outcome?.tenants).toMatchObject({ succeeded: 2, skipped: [] })
  })

  it('a lock store that fails fails that tenant, never runs it unlocked', async () => {
    let calls = 0
    const store = new MemoryScheduleLockStore()
    const failing = {
      acquire: async (key: string, owner: string, ttl: number) => {
        if (key.includes(':tenant:')) throw new Error('lock table missing')
        return store.acquire(key, owner, ttl)
      },
      release: (key: string, owner: string) => store.release(key, owner),
    }
    const { scheduler } = sweep(
      [
        (s) =>
          void s
            .call('prune', () => void calls++)
            .eachTenant()
            .withoutOverlapping(),
      ],
      directoryOf([A]),
      { locks: failing },
    )
    const result = await scheduler.runNow(onlyTask(scheduler))
    expect(calls).toBe(0)
    expect(result.outcome?.tenants?.failed[0]?.code).toBe('schedule_locks_unavailable')
  })
})

describe('hooks and output', () => {
  it('hooks run once per sweep, with the summary', async () => {
    const events: TaskHookEvent[] = []
    const { scheduler } = sweep(
      [
        (s) =>
          void s
            .call('prune', () => undefined)
            .eachTenant()
            .before((event) => void events.push(event))
            .after((event) => void events.push(event))
            .onSuccess((event) => void events.push(event)),
      ],
      directoryOf([A, B, C]),
    )
    await scheduler.runNow(onlyTask(scheduler))
    expect(events).toHaveLength(3)
    expect(events[1]?.outcome?.tenants?.visited).toBe(3)
  })
})

describe('the catalog', () => {
  it('has a sentence and a hint for every new code, and renders its placeholders', () => {
    for (const code of [
      'schedule_tenant_directory_missing',
      'schedule_tenant_directory_failed',
      'schedule_tenant_runs_failed',
    ]) {
      expect(SCHEDULE_MESSAGES_EN.messages[`schedule.error.${code}`]).toBeTypeOf('string')
      expect(SCHEDULE_MESSAGES_EN.messages[`schedule.hint.${code}`]).toBeTypeOf('string')
    }
    expect(
      scheduleText('schedule.error.schedule_tenant_directory_missing', { task: 'node strut x' }),
    ).toBe(
      'This app has tenancy and nothing lists its tenants, so "node strut x" can\'t run once per tenant. Nothing ran.',
    )
    expect(scheduleText('schedule.no_such_key')).toBe('schedule.no_such_key')
  })
})
