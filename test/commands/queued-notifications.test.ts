/**
 * Queued notifications on the framework queue (the release/0.3 integration of v2/queues and
 * v2/mail): `notify()` with a `static queue` class dispatches the job
 * `strutvane.notification.send`, a worker delivers it through `deliverQueued()` with the same
 * notification id, the class's queue and delay are honoured, `afterCommit` notifications reach the
 * queue only once the data committed (and a queue connection's own `afterCommit` default is never
 * overridden by a notification that didn't ask), a worker never builds a type it didn't register,
 * and a provider's own `NotificationQueueToken` still wins (test/commands/notifications.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { ClockToken } from '../../src/core/tokens.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { runInApplication } from '../../src/foundation/current.ts'
import { DatabaseConnectionToken } from '../../src/foundation/database.ts'
import { NOTIFICATION_JOB_NAME } from '../../src/foundation/queued-notifications.ts'
import { NotificationManagerToken } from '../../src/notifications/manager.ts'
import { notifiable } from '../../src/notifications/notifiable.ts'
import { notify } from '../../src/notifications/notify.ts'
import type { QueuedNotification } from '../../src/notifications/queue.ts'
import { QueueManagerToken } from '../../src/queue/config.ts'
import { JobCall } from '../../src/queue/job.ts'
import { createQueueTables } from '../../src/queue/tables.ts'
import { Ping } from '../notifications/helpers.ts'
import { type AppOptions, appFolder, buildApp, cleanupFolders, testConfig } from './helpers.ts'

afterEach(() => {
  cleanupFolders()
  configureOrm({ tenancy: false })
})

const CREATE = `CREATE TABLE "notifications" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "type" VARCHAR(128) NOT NULL,
  "notifiable_type" VARCHAR(64) NOT NULL,
  "notifiable_id" VARCHAR(64) NOT NULL,
  "data" TEXT NOT NULL,
  "read_at" INTEGER NULL,
  "created_at" INTEGER NOT NULL
)`

const NOW = Date.UTC(2026, 11, 1, 9, 0)

/** Queued, with no delay, on its own queue. */
class QueuedNow extends Ping {
  static override readonly type = 'queued-now'
  static override readonly queue = { queue: 'notifications' }
}

/** Queued on another queue, a minute later. */
class QueuedLater extends Ping {
  static override readonly type = 'queued-later'
  static override readonly queue = { queue: 'digests', delaySeconds: 60 }
}

/** A booted app on the `database` queue over one SQLite connection with every table. */
async function queuedApp(options: AppOptions = {}) {
  const connection = new Connection(sqliteDriver(':memory:'))
  await connection.run(trustedSql([{ kind: 'text', text: CREATE }]))
  await createQueueTables(connection)
  const { app } = buildApp(appFolder(), {
    ...options,
    env: { QUEUE_CONNECTION: 'database', ...options.env },
  })
  const clock = createTestClock(NOW)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  await app.boot()
  const manager = app.make(NotificationManagerToken)
  manager.register(QueuedNow)
  manager.register(QueuedLater)
  manager.resolveNotifiablesUsing('users', (id) => notifiable({ type: 'users', id }))
  const rows = async (): Promise<Record<string, unknown>[]> =>
    (
      await connection.run(
        trustedSql([{ kind: 'text', text: 'SELECT "id", "data" FROM "notifications"' }]),
      )
    ).rows.map((row) => ({ ...row }))
  const queue = app.make(QueueManagerToken)
  const size = async (name = 'notifications'): Promise<number | undefined> =>
    queue.connection('database').driver?.size(name)
  return { app, connection, queue, rows, size, clock }
}

describe('queued notifications on the framework queue', () => {
  it('dispatch the strutvane.notification.send job; a worker delivers it with the same id', async () => {
    const { app, connection, queue, rows, size } = await queuedApp()
    try {
      expect(queue.jobs.names()).toContain(NOTIFICATION_JOB_NAME)
      const user = notifiable({ type: 'users', id: '7' })
      const result = await runInApplication(app, () => notify(user, new QueuedNow({ n: 1 })))
      expect(result.reports[0]?.channels).toEqual([{ channel: 'database', status: 'queued' }])
      // Queued, not delivered: nothing in the table until a worker runs the job.
      expect(await rows()).toEqual([])
      expect(await size()).toBe(1)
      const processed = await queue.processNext('database', ['notifications'])
      expect(processed?.outcome).toBe('processed')
      expect(await rows()).toEqual([{ id: result.reports[0]?.id, data: '{"n":1}' }])
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it("use the class's queue and delay", async () => {
    const { app, connection, queue, rows, size, clock } = await queuedApp()
    try {
      const user = notifiable({ type: 'users', id: '9' })
      await runInApplication(app, () => notify(user, new QueuedLater({ n: 4 })))
      expect(await size('notifications')).toBe(0)
      // Not due yet: the worker finds nothing on the class's queue.
      expect(await queue.processNext('database', ['digests'])).toBeUndefined()
      clock.advance(61_000)
      expect((await queue.processNext('database', ['digests']))?.outcome).toBe('processed')
      expect((await rows()).map((row) => row['data'])).toEqual(['{"n":4}'])
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it('an afterCommit notification reaches the queue only once the transaction commits', async () => {
    const { app, connection, size } = await queuedApp()
    try {
      const user = notifiable({ type: 'users', id: '8' })
      await expect(
        connection.transaction(async () => {
          await runInApplication(app, () => notify(user, new QueuedNow({ n: 2 }).afterCommit()))
          throw new Error('roll back')
        }),
      ).rejects.toThrow('roll back')
      expect(await size()).toBe(0)
      await connection.transaction(async () => {
        const deferred = await runInApplication(app, () =>
          notify(user, new QueuedNow({ n: 3 }).afterCommit()),
        )
        expect(deferred.deferred).toBe(true)
        expect(await size()).toBe(0)
      })
      expect(await size()).toBe(1)
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it("keep a queue connection's afterCommit default when the notification didn't ask", async () => {
    // The connection waits for commits; the notification has no afterCommit of its own. Passing
    // `afterCommit: false` through would push inside the transaction (to Redis, say) for data
    // that may still roll back: the job must wait like any other job on that connection.
    const { app, connection, size } = await queuedApp({
      config: {
        ...testConfig,
        queue: defineConfig(() => ({
          default: 'database',
          connections: { database: { driver: 'database', afterCommit: true } },
        })),
      },
    })
    try {
      const user = notifiable({ type: 'users', id: '10' })
      await connection.transaction(async () => {
        const sent = await runInApplication(app, () => notify(user, new QueuedNow({ n: 5 })))
        expect(sent.deferred).toBe(false)
        // Read on the transaction's own connection: not even an uncommitted row exists yet.
        expect(await size()).toBe(0)
      })
      expect(await size()).toBe(1)
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it('a worker never builds a type it did not register: the job fails, nothing is delivered', async () => {
    const { app, connection, queue, rows } = await queuedApp()
    try {
      const job = queue.jobs.get(NOTIFICATION_JOB_NAME)
      if (job === undefined) throw new Error('the notification job is registered at boot')
      const payload: QueuedNotification = {
        id: '0193a0b2-0000-7000-8000-0000000000ff',
        type: 'never-registered',
        data: { n: 6 },
        channel: 'database',
        notifiable: { kind: 'key', type: 'users', id: '11' },
        afterCommit: false,
        options: {},
      }
      await runInApplication(app, () =>
        queue.dispatch(new JobCall(job, payload, { queue: 'notifications' })),
      )
      const result = await queue.processNext('database', ['notifications'])
      expect(['failed', 'released']).toContain(result?.outcome)
      expect(await rows()).toEqual([])
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })
})
