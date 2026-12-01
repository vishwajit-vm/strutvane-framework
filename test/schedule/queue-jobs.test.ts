/**
 * The scheduler and the queue together (the release/0.3 integration of v2/scheduler and
 * v2/queues): `schedule.job(Job.with(data))` takes a real queue `JobCall` and dispatches it as the
 * app, through the app's queue manager (here the `sync` connection, the default under
 * `APP_ENV=testing`, which runs the job at dispatch). A job the queue refuses fails the task.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { QueueManagerToken } from '../../src/queue/config.ts'
import { defineJob } from '../../src/queue/job.ts'
import { createAppScheduler } from '../../src/schedule/app.ts'
import { MemoryScheduleLockStore } from '../../src/schedule/locks.ts'
import { appFolder, buildApp, cleanupFolders } from '../commands/helpers.ts'

afterEach(() => {
  cleanupFolders()
})

const T0 = Date.UTC(2026, 10, 30, 10, 0)

describe('scheduled queue jobs', () => {
  it('schedule.job() dispatches a defineJob() call through the app queue', async () => {
    const seen: number[] = []
    const Prune = defineJob<{ n: number }>({
      name: 'scheduled-prune',
      async handle({ n }) {
        seen.push(n)
      },
    })
    const { app } = buildApp(appFolder())
    app.addSchedule((schedule) => {
      schedule.job(Prune.with({ n: 1 })).everyMinute()
      // Secret-looking keys are refused by the queue at dispatch: the task fails, loudly.
      schedule.job(Prune.with({ n: 2, token: 'x' } as never), 'leaky').everyMinute()
    })
    await app.boot()
    app.make(QueueManagerToken).jobs.register(Prune)
    const scheduler = createAppScheduler(app, { locks: new MemoryScheduleLockStore() })
    const report = await scheduler.runDue(T0)
    await scheduler.drain()
    expect(seen).toEqual([1])
    expect(report.results.map((result) => [result.task, result.status])).toEqual([
      ['job scheduled-prune', 'success'],
      ['job leaky', 'failed'],
    ])
    expect(report.results[1]?.outcome?.code).toBe('queue_payload_sensitive')
    await app.shutdown()
  })
})
