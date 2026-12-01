/**
 * Notifications in a booted app: `config/notifications.ts` checked at boot, add-on channels
 * registered in `register()`, the `Notification` facade, and the commands `notifications:table`
 * (tenant-aware migration, refuses to write twice) and `notifications:prune`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventBusToken } from '../../src/core/tokens.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { Notification } from '../../src/facades/index.ts'
import { Application } from '../../src/foundation/application.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { runInApplication } from '../../src/foundation/current.ts'
import { DatabaseConnectionToken } from '../../src/foundation/database.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { MailManagerToken } from '../../src/mail/contract.ts'
import { NotificationBroadcasterToken } from '../../src/notifications/broadcast.ts'
import {
  type NotificationChannel,
  NotificationChannelRegistryToken,
} from '../../src/notifications/channels.ts'
import { NotificationsConfigToken } from '../../src/notifications/config.ts'
import { MailNotification } from '../../src/notifications/mail-message.ts'
import { NotificationManagerToken } from '../../src/notifications/manager.ts'
import { notifiable } from '../../src/notifications/notifiable.ts'
import { defineNotification } from '../../src/notifications/notification.ts'
import { notify } from '../../src/notifications/notify.ts'
import { NotificationQueueToken } from '../../src/notifications/queue.ts'
import { MemoryQueue, Ping, QueuedPing } from '../notifications/helpers.ts'
import { appFolder, buildApp, cleanupFolders, NOW, strut, testConfig } from './helpers.ts'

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

describe('notifications in an app', () => {
  it('binds the manager and the checked config; the facade sends through it', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      await connection.run(trustedSql([{ kind: 'text', text: CREATE }]))
      const { app } = buildApp(appFolder())
      app.container.value(DatabaseConnectionToken, connection)
      await app.boot()
      expect(app.make(NotificationsConfigToken).bell.perPage).toBe(20)
      const events: unknown[] = []
      app.make(EventBusToken).on('notification.sent', (event) => void events.push(event.payload))
      const result = await runInApplication(app, () =>
        Notification.send(notifiable({ type: 'users', id: '1' }), new Ping({ n: 1 })),
      )
      expect(result.reports[0]?.channels).toEqual([{ channel: 'database', status: 'sent' }])
      expect(events).toEqual([
        {
          type: 'ping',
          channel: 'database',
          id: result.reports[0]?.id,
          notifiable: 'users:1',
        },
      ])
      const fake = runInApplication(app, () => Notification.fake())
      await runInApplication(app, () =>
        Notification.route('mail', 'ops@example.com').notify(new Ping({ n: 2 })),
      )
      fake.assertSentOnDemand(Ping)
      const sent = await runInApplication(app, () =>
        Notification.sendNow(notifiable({ type: 'users', id: '1' }), new Ping({ n: 3 })),
      )
      expect(sent.reports).toHaveLength(1)
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it('reaches mail, the queue, a broadcaster and the transaction through the container', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      await connection.run(trustedSql([{ kind: 'text', text: CREATE }]))
      const { app } = buildApp(appFolder(), { env: { MAIL_MAILER: 'array' } })
      const queue = new MemoryQueue()
      const broadcasts: string[] = []
      app.container.value(DatabaseConnectionToken, connection)
      app.container.value(NotificationQueueToken, queue)
      app.container.value(NotificationBroadcasterToken, {
        broadcast: async (item) => void broadcasts.push(item.channel),
      })
      await app.boot()
      const manager = app.make(NotificationManagerToken)
      manager.resolveNotifiablesUsing('users', (id) => notifiable({ type: 'users', id }))
      const Everything = defineNotification({
        type: 'everything',
        via: () => ['mail', 'database', 'broadcast'],
        toMail: () => new MailNotification().subject('Hi').line('x'),
        toDatabase: () => ({ ok: true }),
        toBroadcast: () => ({ data: { ok: true } }),
      })
      const user = notifiable({ type: 'users', id: '7', routes: { mail: 'u7@example.com' } })
      const mails = app.make(MailManagerToken).fake()
      const sent = await runInApplication(app, () => notify(user, Everything.with({})))
      expect(sent.reports[0]?.channels.map((outcome) => outcome.status)).toEqual([
        'sent',
        'sent',
        'sent',
      ])
      expect(mails.sent).toHaveLength(1)
      expect(broadcasts).toEqual(['notifications.users.7'])
      await runInApplication(app, () => notify(user, new QueuedPing({ n: 1 })))
      expect(queue.jobs.map((job) => job.type)).toEqual(['queued-ping'])
      await connection.transaction(async () => {
        const deferred = await runInApplication(app, () =>
          notify(user, new Ping({ n: 2 }).afterCommit()),
        )
        expect(deferred.deferred).toBe(true)
      })
      await app.shutdown()
    } finally {
      await connection.close()
    }
  })

  it('without usable database settings there is no transaction to wait for', async () => {
    const { app } = buildApp(appFolder(), {
      env: { MAIL_MAILER: 'array', DB_CONNECTION: 'not-a-database' },
    })
    await app.boot()
    const Mailed = defineNotification({
      type: 'mailed',
      via: () => ['mail'],
      toMail: () => new MailNotification().line('x'),
    })
    const result = await runInApplication(app, () =>
      notify(
        notifiable({ type: 'users', id: '1', routes: { mail: 'a@example.com' } }),
        Mailed.with({}).afterCommit(),
      ),
    )
    expect(result.deferred).toBe(false)
    expect(result.reports[0]?.channels).toEqual([{ channel: 'mail', status: 'sent' }])
    await app.shutdown()
  })

  it('stops the boot on a bad config/notifications.ts, naming the key', async () => {
    const notifications = defineConfig(() => ({ bell: { per_page: 0 } }))
    const { app } = buildApp(appFolder(), { config: { ...testConfig, notifications } })
    const error = await app.boot().catch((caught: unknown) => caught)
    expect(isBootError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('invalid_notifications_config')
    expect((error as Error).message).toContain('notifications.bell.per_page')
  })

  it('an add-on registers a channel in register(); later registration is refused', async () => {
    const sent: string[] = []
    const sms: NotificationChannel = {
      name: 'sms',
      send: async (_notifiable, notification) => {
        sent.push(notification.notificationType)
        return { status: 'sent' }
      },
    }
    class SmsProvider extends ServiceProvider {
      override register(app: Application): void {
        app.make(NotificationChannelRegistryToken).extend('sms', () => sms)
      }
    }
    const app = Application.configure({
      basePath: appFolder(),
      env: { APP_ENV: 'testing', APP_KEY: `base64:${Buffer.alloc(32, 3).toString('base64')}` },
    })
      .withConfig(testConfig)
      .withProviders([SmsProvider])
      .create()
    await app.boot()
    await runInApplication(app, () =>
      app
        .make(NotificationManagerToken)
        .sendNow(notifiable({ type: 'users', id: '1' }), new Ping({ n: 1 }), ['sms']),
    )
    expect(sent).toEqual(['ping'])
    expect(() => app.make(NotificationChannelRegistryToken).extend('push', () => sms)).toThrow(
      /after the notification manager was built/,
    )
    await app.shutdown()
  })
})

describe('notifications:table', () => {
  it('writes the migration once (tenancy off), and again only with --force', async () => {
    const base = appFolder()
    const first = await strut(['notifications:table', '--json'], { cwd: base })
    expect(first.code, first.stderr).toBe(0)
    expect(first.json().data).toMatchObject({ table: 'notifications', tenant: null })
    const files = readdirSync(join(base, 'database', 'migrations'))
    expect(files).toHaveLength(1)
    const source = readFileSync(join(base, 'database', 'migrations', files[0] ?? ''), 'utf8')
    expect(source).toContain("schema.create('notifications'")
    expect(source).toContain("t.uuid('id').primary()")
    expect(source).not.toContain('t.tenant(')
    const again = await strut(['notifications:table', '--json'], { cwd: base })
    expect(again.code).not.toBe(0)
    expect(again.json().error?.code).toBe('migration_exists')
    const forced = await strut(['notifications:table', '--force'], { cwd: base })
    expect(forced.code, forced.stderr).toBe(0)
  })

  it('is tenant-scoped when tenancy is on, with the configured column and table', async () => {
    const base = appFolder()
    const config = {
      ...testConfig,
      tenancy: defineConfig(() => ({ enabled: true, column: 'team_id' })),
      notifications: defineConfig(() => ({ table: 'inbox' })),
    }
    const result = await strut(['notifications:table', '--json'], {
      cwd: base,
      app: () => buildApp(base, { config }).app,
    })
    expect(result.code, result.stderr).toBe(0)
    expect(result.json().data).toMatchObject({ table: 'inbox', tenant: 'team_id' })
    const [file] = readdirSync(join(base, 'database', 'migrations'))
    const source = readFileSync(join(base, 'database', 'migrations', file ?? ''), 'utf8')
    expect(source).toContain("t.tenant('team_id')")
    expect(source).toContain("schema.create('inbox'")
  })
})

describe('notifications:prune', () => {
  it('deletes old notifications (or only read ones), and checks --days', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      await connection.run(trustedSql([{ kind: 'text', text: CREATE }]))
      const day = 86_400_000
      const rows: readonly [string, number, number | null][] = [
        ['00000000-0000-4000-8000-000000000001', NOW - 100 * day, null],
        ['00000000-0000-4000-8000-000000000002', NOW - 100 * day, NOW - 99 * day],
        ['00000000-0000-4000-8000-000000000003', NOW - 40 * day, NOW - 39 * day],
        ['00000000-0000-4000-8000-000000000004', NOW - 1 * day, null],
      ]
      for (const [id, created, read] of rows)
        await connection.run(
          trustedSql([
            {
              kind: 'text',
              text: `INSERT INTO "notifications" VALUES ('${id}', 'ping', 'users', '1', '{}', ${read ?? 'NULL'}, ${created})`,
            },
          ]),
        )
      const base = appFolder()
      const make = (): Application => {
        const { app } = buildApp(base)
        app.container.value(DatabaseConnectionToken, connection)
        return app
      }
      const bad = await strut(['notifications:prune', '--days=abc', '--json'], {
        cwd: base,
        app: make,
      })
      expect(bad.code).not.toBe(0)
      expect(bad.json().error?.code).toBe('invalid_flag')
      const read = await strut(['notifications:prune', '--days=30', '--read', '--json'], {
        cwd: base,
        app: make,
      })
      expect(read.code, read.stderr).toBe(0)
      expect(read.json().data).toEqual({ deleted: 2, days: 30, readOnly: true })
      const all = await strut(['notifications:prune'], { cwd: base, app: make })
      expect(all.code, all.stderr).toBe(0)
      expect(all.stdout).toContain('Deleted 1 notification older than 90 days')
      const left = await connection.run(
        trustedSql([{ kind: 'text', text: 'SELECT "id" FROM "notifications"' }]),
      )
      expect(left.rows.map((row) => row['id'])).toEqual(['00000000-0000-4000-8000-000000000004'])
    } finally {
      await connection.close()
    }
  })
})
