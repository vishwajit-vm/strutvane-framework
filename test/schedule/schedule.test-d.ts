// Type-level tests for the scheduler's public API: what a definition receives, what tasks accept,
// and misuse that must not compile.
import { describe, expectTypeOf, test } from 'vitest'
import {
  type DispatchableJob,
  defineSchedule,
  type ScheduleApp,
  type ScheduledTask,
  type TaskContext,
  type TaskOutcome,
  type TenantRunFailure,
  type TenantSweepSummary,
} from '../../src/entries/schedule.ts'
import type { Application } from '../../src/foundation/application.ts'

describe('defineSchedule', () => {
  test('the definition gets the schedule and the app; methods chain', () => {
    defineSchedule((schedule, app) => {
      expectTypeOf(app).toEqualTypeOf<ScheduleApp>()
      const task = schedule.command('reports:send', ['--force']).weekdays().at('08:00')
      expectTypeOf(task).toEqualTypeOf<ScheduledTask>()
      schedule.call('prune', ({ signal, log, app: current }) => {
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
        expectTypeOf(log.info).toBeFunction()
        expectTypeOf(current).toEqualTypeOf<ScheduleApp>()
      })
    })
  })

  test('an Application is a ScheduleApp', () => {
    expectTypeOf<Application>().toExtend<ScheduleApp>()
  })

  test('misuse does not compile', () => {
    defineSchedule((schedule) => {
      // @ts-expect-error a call() task needs a name first
      schedule.call(() => undefined)
      // @ts-expect-error command arguments are an array of strings, never one shell string
      schedule.command('backup', '--all')
      // @ts-expect-error numbers are not arguments
      schedule.command('backup', [1])
      // @ts-expect-error a job needs dispatch()
      schedule.job({ job: { name: 'x' } })
      // @ts-expect-error times are strings ('2:30')
      schedule.command('backup').dailyAt(230)
      // @ts-expect-error days are numbers (0 = Sunday)
      schedule.command('backup').days(['monday'])
      // @ts-expect-error a timeout is in seconds, a number
      schedule.command('backup').timeout('10m')
    })
  })

  test('hooks see the task and the outcome', () => {
    defineSchedule((schedule) => {
      schedule.command('backup').onFailure(({ task, outcome }) => {
        expectTypeOf(task).toEqualTypeOf<ScheduledTask>()
        expectTypeOf(outcome).toEqualTypeOf<TaskOutcome | undefined>()
      })
    })
  })

  test('a queue JobCall-like object is a DispatchableJob', () => {
    const call = {
      job: { name: 'prune' },
      data: {},
      dispatch: async (): Promise<string | undefined> => 'id',
    }
    expectTypeOf(call).toExtend<DispatchableJob>()
    expectTypeOf<TaskContext['signal']>().toEqualTypeOf<AbortSignal>()
  })

  test('eachTenant() chains, and a run sees its tenant and the sweep summary (RFC-0049)', () => {
    defineSchedule((schedule) => {
      const task = schedule.command('activity:prune').daily().eachTenant().withoutOverlapping()
      expectTypeOf(task).toEqualTypeOf<ScheduledTask>()
      expectTypeOf(task.runsEachTenant).toEqualTypeOf<boolean>()
      schedule
        .call('prune', ({ tenant }) => {
          expectTypeOf(tenant).toEqualTypeOf<string | undefined>()
        })
        .eachTenant()
        .after(({ outcome }) => {
          expectTypeOf(outcome?.tenants).toEqualTypeOf<TenantSweepSummary | undefined>()
        })
      // @ts-expect-error eachTenant() takes no options in this version
      schedule.command('x').eachTenant({ concurrency: 2 })
    })
    expectTypeOf<TenantSweepSummary['failed'][number]>().toEqualTypeOf<TenantRunFailure>()
    const summary = {} as TenantSweepSummary
    // @ts-expect-error the summary is read-only
    summary.visited = 1
  })
})
