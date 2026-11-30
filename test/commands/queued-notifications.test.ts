/**
 * Queued notifications on the framework queue (the release/0.3 integration of v2/queues and
 * v2/mail): `notify()` with a `static queue` class dispatches the job
 * `strutvane.notification.send`, a worker delivers it through `deliverQueued()` with the same
 * notification id, `afterCommit` notifications reach the queue only once the data committed, and
 * a provider's own `NotificationQueueToken` still wins (test/commands/notifications.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { runInApplication } from '../../src/foundation/current.ts'
import { DatabaseConnectionToken } from '../../src/foundation/database.ts'
import { NOTIFICATION_JOB_NAME } from '../../src/foundation/queued-notifications.ts'
import { NotificationManagerToken } from '../../src/notifications/manager.ts'
import { notifiable } from '../../src/notifications/notifiable.ts'
import { notify } from '../../src/notifications/notify.ts'
import { QueueManagerToken } from '../../src/queue/config.ts'
import { createQueueTables } from '../../src/queue/tables.ts'
import { Ping } from '../notifications/helpers.ts'
import { appFolder, buildApp, cleanupFolders } from './helpers.ts'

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

/** Queued, with no delay, on its own queue. */
class QueuedNow extends Ping {
  static override readonly type = 'queued-now'
  static override readonly queue = { queue: 'notifications' }
}

/** A booted app on the `database` queue over one SQLite connection with every table. */
async function queuedApp() {
  const connection = new Connection(sqliteDriver(':memory:'))
  await connection.run(trustedSql([{ kind: 'text', text: CREATE }]))
  await createQueueTables(connection)
  const { app } = buildApp(appFolder(), { env: { QUEUE_CONNECTION: 'database' } })
  app.container.value(DatabaseConnectionToken, connection)
  await app.boot()
  const manager = app.make(NotificationManagerToken)
  manager.register(QueuedNow)
  manager.resolveNotifiablesUsing('users', (id) => notifiable({ type: 'users', id }))
  const rows = async (): Promise<Record<string, unknown>[]> =>
    (
      await connection.run(
        trustedSql([{ kind: 'text', text: 'SELECT "id", "data" FROM "notifications"' }]),
      )
    ).rows.map((row) => ({ ...row }))
  return { app, connection, queue: app.make(QueueManagerToken), rows }
}

describe('queued notifications on the framework queue', () => {
  it('dispatch the strutvane.notification.send job; a worker delivers it with the same id', async () => {
    const { app, connection, queue, rows } = await queuedApp()
    try {
      expect(queue.jobs.names()).toContain(NOTIFICATION_JOB_NAME)
      const user = notifiable({ type: 'users', id: '7' })
      const result = await runInApplication(app, () => notify(user, new QueuedNow({ n: 1 })))
      expect(result.reports[0]?.channels).toEqual([{ channel: 'database', status: 'queued' }])
      // Queued, not delivered: nothing in the table until a worker runs the job.
      expect(await rows()).toEqual([])
      expect(await queue.connection('database').driver?.size('notifications')).toBe(1)
      const processed = await queue.processNext('database', ['notifications'])
      expect(processed?.outcome).toBe('processed')
      expect(await rows()).toEqual([{ id: result.reports[0]?.id, data: '{"n":1}' }])
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it('an afterCommit notification reaches the queue only once the transaction commits', async () => {
    const { app, connection, queue } = await queuedApp()
    try {
      const user = notifiable({ type: 'users', id: '8' })
      const size = async (): Promise<number | undefined> =>
        queue.connection('database').driver?.size('notifications')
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
})
