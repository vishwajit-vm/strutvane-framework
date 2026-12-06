/**
 * The manager: channels per notifiable, independent channels and the delivery-failed report,
 * on-demand notifiables, locales, the rate limit, afterCommit on a real transaction, queued
 * sending through the queue interface and the worker's `deliverQueued()` (rebuilt by type name,
 * loaders checked), the broadcast interface, add-on channels, the fake, events and logs.
 */
import { AssertionError } from 'node:assert'
import { describe, expect, it } from 'vitest'
import { runWithContext } from '../../src/core/context.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { Mailable, type MailContent, type MailEnvelope } from '../../src/mail/mailable.ts'
import type { NotificationBroadcast } from '../../src/notifications/broadcast.ts'
import type { NotificationChannel } from '../../src/notifications/channels.ts'
import type { NotificationData } from '../../src/notifications/data.ts'
import type { NotificationError } from '../../src/notifications/errors.ts'
import { MailNotification } from '../../src/notifications/mail-message.ts'
import { AnonymousNotifiable, notifiable } from '../../src/notifications/notifiable.ts'
import {
  defineNotification,
  Notification,
  type NotificationContext,
} from '../../src/notifications/notification.ts'
import {
  InvoicePaid,
  MemoryQueue,
  Ping,
  QueuedPing,
  rejection,
  TENANT_A,
  TENANT_B,
  TestUser,
  testManager,
} from './helpers.ts'

const ada = new TestUser('1', 'ada@example.com', 'Ada')
const bob = new TestUser('2', 'bob@example.com', 'Bob', 'hi')
const paid = () => new InvoicePaid({ invoiceId: 'inv_1', amount: '12.00' })

describe('sending', () => {
  it('delivers every channel of every notifiable, one id per notifiable', async () => {
    const { manager, store, transport, events, logger } = testManager()
    const result = await manager.send([ada, bob], paid())
    expect(result.deferred).toBe(false)
    expect(result.reports).toHaveLength(2)
    const [first, second] = result.reports
    expect(first?.notifiable).toBe('users:1')
    expect(first?.channels).toEqual([
      { channel: 'mail', status: 'sent' },
      { channel: 'database', status: 'sent' },
    ])
    expect(first?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(first?.id).not.toBe(second?.id)
    expect(store.rows.map((row) => [row.id, row.notifiable.id, row.type])).toEqual([
      [first?.id, '1', 'invoice-paid'],
      [second?.id, '2', 'invoice-paid'],
    ])
    expect(store.rows[0]?.data).toEqual({ invoiceId: 'inv_1', amount: '12.00' })
    const mails = transport.messages
    expect(mails.map((mail) => mail.message.to.map((to) => to.address))).toEqual([
      ['ada@example.com'],
      ['bob@example.com'],
    ])
    expect(mails[0]?.message.subject).toBe('Invoice inv_1 paid')
    expect(events.map((event) => [event.type, event.payload['channel']])).toEqual([
      ['notification.sent', 'mail'],
      ['notification.sent', 'database'],
      ['notification.sent', 'mail'],
      ['notification.sent', 'database'],
    ])
    expect(events[0]?.payload).toEqual({
      type: 'invoice-paid',
      channel: 'mail',
      id: first?.id,
      notifiable: 'users:1',
    })
    // Logs name the delivery, never the data or the address.
    const logged = JSON.stringify(logger.entries)
    expect(logged).toContain('invoice-paid')
    // Not a plain substring check: the logged Message-ID is `<random-uuid@example.com>`, and a
    // UUID ending in hex "…ada" made `ada@example.com` appear in about 1 run in 4,000.
    expect(logged).not.toMatch(/(^|[^0-9a-f-])ada@example\.com/)
    expect(logged).not.toContain('12.00')
  })

  it('renders in the notifiable locale, else the notification one, else the request one', async () => {
    const { manager, transport } = testManager()
    await manager.send(bob, paid())
    expect(transport.messages[0]?.message.text).toContain('नमस्ते!')
    expect(transport.messages[0]?.message.text).toContain('सादर,')
    await manager.send(bob, paid().locale('en'))
    expect(transport.messages[1]?.message.text).toContain('Hello!')
    await runWithContext({ locale: 'hi' }, () => manager.send(ada, paid()))
    expect(transport.messages[2]?.message.text).toContain('नमस्ते!')
    let seen: string | undefined
    class Spy extends Ping {
      static override readonly type = 'spy'
      override toDatabase(_notifiable: object, ctx: NotificationContext): NotificationData {
        seen = ctx.locale
        return {}
      }
    }
    await manager.send(bob, new Spy({ n: 1 }))
    expect(seen).toBe('hi')
  })

  it('sendNow() takes explicit channels and refuses bad ones', async () => {
    const { manager, store, transport } = testManager()
    await manager.sendNow(ada, paid(), ['database'])
    expect(store.rows).toHaveLength(1)
    expect(transport.messages).toHaveLength(0)
    expect((await rejection(manager.sendNow(ada, paid(), ['Not A Channel']))).reason).toBe(
      'invalid_channels',
    )
    expect((await rejection(manager.sendNow(ada, paid(), ['sms']))).code).toBe(
      'unknown_notification_channel',
    )
  })

  it('checks every notifiable and via() before delivering', async () => {
    const { manager, store } = testManager()
    const error = await rejection<NotificationError>(manager.send([ada, { id: 3 }], paid()))
    expect(error.reason).toBe('notifiable_key_missing')
    expect(store.rows).toHaveLength(0)
    class BadVia extends Ping {
      static override readonly type = 'bad-via'
      override via(): readonly string[] {
        return 'database' as unknown as readonly string[]
      }
    }
    expect((await rejection(manager.send(ada, new BadVia({ n: 1 })))).reason).toBe(
      'invalid_channels',
    )
    class Untyped extends Notification {
      override via(): readonly string[] {
        return ['database']
      }
    }
    expect((await rejection(manager.send(ada, new Untyped({})))).reason).toBe('type_missing')
  })

  it('dedupes channels and honours shouldSend()', async () => {
    class Picky extends Ping {
      static override readonly type = 'picky'
      override via(): readonly string[] {
        return ['database', 'database', 'mail']
      }
      override shouldSend(_notifiable: object, channel: string): boolean {
        return channel === 'database'
      }
    }
    const { manager, store } = testManager()
    const result = await manager.send(ada, new Picky({ n: 1 }))
    expect(result.reports[0]?.channels).toEqual([
      { channel: 'database', status: 'sent' },
      { channel: 'mail', status: 'skipped', reason: 'should_send' },
    ])
    expect(store.rows).toHaveLength(1)
  })

  it('skips a channel without a route, and on-demand notifiables for the database', async () => {
    const { manager, store } = testManager()
    const noMail = notifiable({ type: 'users', id: '9' })
    const result = await manager.send(noMail, paid())
    expect(result.reports[0]?.channels).toEqual([
      { channel: 'mail', status: 'skipped', reason: 'no_route' },
      { channel: 'database', status: 'sent' },
    ])
    const onDemand = await manager.route('mail', 'ops@example.com').notify(paid())
    expect(onDemand).toMatchObject({
      reports: [
        {
          notifiable: 'on-demand',
          channels: [
            { channel: 'mail', status: 'sent' },
            { channel: 'database', status: 'skipped', reason: 'on_demand' },
          ],
        },
      ],
    })
    expect(store.rows).toHaveLength(1)
  })

  it('takes any Mailable from toMail(), and refuses other values', async () => {
    class Custom extends Mailable {
      override envelope(): MailEnvelope {
        return { subject: 'Custom' }
      }
      override content(): MailContent {
        return { text: 'custom body' }
      }
    }
    const Raw = defineNotification({
      type: 'raw-mail',
      via: () => ['mail'],
      toMail: () => new Custom(),
    })
    const Broken = defineNotification({
      type: 'broken-mail',
      via: () => ['mail'],
      toMail: () => 'hello' as unknown as MailNotification,
    })
    const { manager, transport } = testManager()
    await manager.send(ada, Raw.with({}))
    expect(transport.messages[0]?.message.subject).toBe('Custom')
    expect(transport.messages[0]?.message.to[0]?.address).toBe('ada@example.com')
    const error = await rejection<NotificationError>(manager.send(ada, Broken.with({})))
    expect(error.code).toBe('notification_delivery_failed')
    expect((error.cause as NotificationError).reason).toBe('invalid_message')
  })

  it('uses the mailer the message names and the humanised type as the default subject', async () => {
    const Named = defineNotification({
      type: 'weekly.report',
      via: () => ['mail'],
      toMail: () => new MailNotification().mailer('other').line('x'),
    })
    const { manager, transport } = testManager()
    await manager.send(ada, Named.with({}))
    expect(transport.messages[0]?.mailer).toBe('other')
    expect(transport.messages[0]?.message.subject).toBe('Weekly report')
  })

  it('refuses bad mail routes', async () => {
    const { manager } = testManager()
    for (const route of [42, [], { name: 'x' }, ['ok@example.com', 7]]) {
      const error = await rejection<NotificationError>(
        manager.send(notifiable({ type: 'users', id: '5', routes: { mail: route } }), paid()),
      )
      expect((error.cause as NotificationError).reason).toBe('invalid_route')
    }
    const header = await rejection<NotificationError>(
      manager.send(
        notifiable({
          type: 'users',
          id: '5',
          routes: { mail: 'a@example.com\r\nBcc: x@evil.test' },
        }),
        paid(),
      ),
    )
    expect((header.cause as { code: string }).code).toBe('mail_invalid_message')
  })
})

describe('failures', () => {
  it('one failing channel does not stop the others; the error carries every report', async () => {
    const failing: NotificationChannel = {
      name: 'sms',
      send: async () => {
        throw Object.assign(new Error('gateway down: +44 7700 900123'), {
          code: 'sms_gateway_down',
        })
      },
    }
    class Both extends Ping {
      static override readonly type = 'both'
      override via(): readonly string[] {
        return ['sms', 'database']
      }
    }
    const { manager, store, events, logger } = testManager({
      channels: new Map([['sms', () => failing]]),
    })
    const error = await rejection<NotificationError>(manager.send([ada, bob], new Both({ n: 1 })))
    expect(error.code).toBe('notification_delivery_failed')
    expect(error.reason).toBe('channel_failed')
    expect(error.params).toMatchObject({ type: 'both', failed: 2 })
    expect(error.hint).toContain('sms: sms_gateway_down')
    expect(error.reports.map((report) => report.channels)).toEqual([
      [
        { channel: 'sms', status: 'failed', reason: 'sms_gateway_down' },
        { channel: 'database', status: 'sent' },
      ],
      [
        { channel: 'sms', status: 'failed', reason: 'sms_gateway_down' },
        { channel: 'database', status: 'sent' },
      ],
    ])
    expect(error.cause).toBeInstanceOf(AggregateError)
    expect(store.rows).toHaveLength(2)
    expect(events.filter((event) => event.type === 'notification.failed')).toHaveLength(2)
    expect(JSON.stringify(logger.entries)).not.toContain('7700')
  })

  it('a failing event listener never fails a delivered notification', async () => {
    const { manager, store, logger } = testManager({
      events: async () => {
        throw new Error('listener bug')
      },
    })
    await manager.send(ada, new Ping({ n: 1 }))
    expect(store.rows).toHaveLength(1)
    expect(logger.messages('warn')).toContain('notification event listener failed')
  })

  it('codes in reports never carry an error message', async () => {
    const weird: NotificationChannel = {
      name: 'weird',
      send: async () => {
        throw 'a plain string with a secret'
      },
    }
    class W extends Ping {
      static override readonly type = 'w'
      override via(): readonly string[] {
        return ['weird']
      }
    }
    const { manager } = testManager({ channels: new Map([['weird', () => weird]]) })
    const error = await rejection<NotificationError>(manager.send(ada, new W({ n: 1 })))
    expect(error.reports[0]?.channels[0]).toEqual({
      channel: 'weird',
      status: 'failed',
      reason: 'error',
    })
    expect(error.cause).toBe('a plain string with a secret')
  })
})

describe('rate limits', () => {
  class Chatty extends Ping {
    static override readonly type = 'chatty'
    static override readonly rateLimit = { max: 2, perSeconds: 60 }
  }

  it('skips a notifiable over its limit, per type, per notifiable, per tenant; never throws', async () => {
    const { manager, store, clock } = testManager()
    for (let round = 0; round < 3; round++) await manager.send(ada, new Chatty({ n: round }))
    const result = await manager.send([ada, bob], new Chatty({ n: 9 }))
    expect(result.reports.map((report) => report.channels[0]?.status)).toEqual([
      'rate_limited',
      'sent',
    ])
    expect(store.rows.filter((row) => row.notifiable.id === '1')).toHaveLength(2)
    await runWithTenant(TENANT_A, () => manager.send(ada, new Chatty({ n: 1 })))
    expect(store.rows.filter((row) => row.notifiable.id === '1')).toHaveLength(3)
    await manager.send(ada, new Ping({ n: 1 }))
    clock.advance(61_000)
    expect((await manager.send(ada, new Chatty({ n: 1 }))).reports[0]?.channels[0]?.status).toBe(
      'sent',
    )
  })

  it('limits on-demand routes by a hash of the routes', async () => {
    const Alert = defineNotification({
      type: 'alert',
      via: () => ['mail'],
      toMail: () => new MailNotification().line('x'),
      rateLimit: { max: 1, perSeconds: 60 },
    })
    const { manager, transport, rateLimits } = testManager()
    await manager.route('mail', 'ops@example.com').notify(Alert.with({}))
    await manager.route('mail', 'ops@example.com').notify(Alert.with({}))
    await manager.route('mail', 'dev@example.com').notify(Alert.with({}))
    expect(transport.messages).toHaveLength(2)
    expect(await rateLimits.get('x')).toBeUndefined()
  })

  it('refuses a malformed limit', async () => {
    class Bad extends Ping {
      static override readonly type = 'bad-limit'
      static override readonly rateLimit = { max: 0, perSeconds: 60 }
    }
    const { manager } = testManager()
    expect((await rejection(manager.send(ada, new Bad({ n: 1 })))).reason).toBe('invalid_message')
  })
})

describe('afterCommit', () => {
  it('waits for the commit, and drops the send on rollback', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      const { manager, store } = testManager({ transactions: () => connection })
      let deferred = false
      await connection.transaction(async () => {
        const result = await manager.send(ada, new Ping({ n: 1 }).afterCommit())
        deferred = result.deferred
        expect(store.rows).toHaveLength(0)
      })
      expect(deferred).toBe(true)
      expect(store.rows).toHaveLength(1)
      await connection
        .transaction(async () => {
          await manager.send(ada, new Ping({ n: 2 }).afterCommit())
          throw new Error('rollback')
        })
        .catch(() => undefined)
      expect(store.rows).toHaveLength(1)
      // Outside a transaction, or without afterCommit, it sends at once.
      expect((await manager.send(ada, new Ping({ n: 3 }).afterCommit())).deferred).toBe(false)
      await connection.transaction(async () => {
        expect((await manager.send(ada, new Ping({ n: 4 }))).deferred).toBe(false)
      })
      expect(store.rows).toHaveLength(3)
    } finally {
      await connection.close()
    }
  })

  it('the app default comes from config (after_commit)', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      const { manager } = testManager({
        transactions: () => connection,
        config: { after_commit: true },
      })
      await connection.transaction(async () => {
        expect((await manager.send(ada, new Ping({ n: 1 }))).deferred).toBe(true)
        expect((await manager.send(ada, new Ping({ n: 1 }).afterCommit(false))).deferred).toBe(
          false,
        )
      })
    } finally {
      await connection.close()
    }
  })
})

describe('afterCommit keeps the caller context (tenant, locale)', () => {
  /** Ping with a rate limit and a locale probe, so every tenant-reading path is exercised. */
  class TenantPing extends Ping {
    static override readonly type: string = 'tenant-ping'
    static override readonly rateLimit = { max: 5, perSeconds: 60 }
    static locales: (string | undefined)[] = []
    override toDatabase(_notifiable?: object, ctx?: NotificationContext): NotificationData {
      TenantPing.locales.push(ctx?.locale)
      return { n: this.data.n }
    }
  }
  class QueuedTenantPing extends TenantPing {
    static override readonly type = 'queued-tenant-ping'
    static override readonly queue = { queue: 'notifications' }
  }

  const openers: readonly (readonly [string, (work: () => Promise<void>) => Promise<void>])[] = [
    ['outside any tenant', (work) => work()],
    ['as tenant A', (work) => runWithTenant(TENANT_A, work)],
  ]

  for (const [title, open] of openers)
    it(`a transaction opened ${title}: notify() inside runWithTenant(B) is delivered as B`, async () => {
      const connection = new Connection(sqliteDriver(':memory:'))
      try {
        TenantPing.locales = []
        const events: { type: string; tenantId: string | undefined }[] = []
        const queue = new MemoryQueue()
        const { manager, store, rateLimits } = testManager({
          transactions: () => connection,
          queue,
          events: async (type, _payload, tenantId) => {
            events.push({ type, tenantId })
          },
        })
        manager.resolveNotifiablesUsing('users', (id) => (id === '1' ? ada : undefined))
        await open(() =>
          connection.transaction(async () => {
            await runWithTenant(TENANT_B, () =>
              runWithContext({ locale: 'hi' }, async () => {
                expect(
                  (await manager.send(ada, new TenantPing({ n: 1 }).afterCommit())).deferred,
                ).toBe(true)
                await manager.send(ada, new QueuedTenantPing({ n: 2 }).afterCommit())
              }),
            )
            expect(store.rows).toHaveLength(0)
            expect(queue.jobs).toHaveLength(0)
          }),
        )
        expect(store.rows.map((row) => row.tenant)).toEqual([TENANT_B])
        expect(events).toEqual([{ type: 'notification.sent', tenantId: TENANT_B }])
        expect(queue.jobs.map((job) => [job.tenantId, job.locale])).toEqual([[TENANT_B, 'hi']])
        expect(TenantPing.locales).toEqual(['hi'])
        // The rate limit counted in B's bucket, never in A's or the tenant-less one.
        expect(await rateLimits.get(`notify:${TENANT_B}:tenant-ping:users:1`)).toBe(1)
        expect(await rateLimits.get(`notify:${TENANT_A}:tenant-ping:users:1`)).toBeUndefined()
        expect(await rateLimits.get('notify:-:tenant-ping:users:1')).toBeUndefined()
      } finally {
        await connection.close()
      }
    })

  it('fails closed when a commit callback comes back in another tenant context', async () => {
    // A `transactions` implementation that runs callbacks as another tenant (unlike Connection).
    const pending: (() => Promise<void>)[] = []
    const { manager, store } = testManager({
      transactions: () =>
        ({
          inTransaction: () => true,
          afterCommit: async (callback: () => Promise<void>) => {
            pending.push(callback)
          },
        }) as unknown as Connection,
    })
    await runWithTenant(TENANT_B, () => manager.send(ada, new Ping({ n: 1 }).afterCommit()))
    const [callback] = pending
    if (callback === undefined) throw new AssertionError({ message: 'nothing was deferred' })
    const error = await rejection<NotificationError>(runWithTenant(TENANT_A, callback))
    expect(error.reason).toBe('context_lost')
    expect(await rejection<NotificationError>(callback())).toMatchObject({ reason: 'context_lost' })
    expect(store.rows).toHaveLength(0)
    // In the right context it is delivered.
    await runWithTenant(TENANT_B, callback)
    expect(store.rows.map((row) => row.tenant)).toEqual([TENANT_B])
  })
})

describe('queued notifications', () => {
  it('enqueue one plain-JSON job per notifiable and channel', async () => {
    const queue = new MemoryQueue()
    const { manager, store } = testManager({ queue })
    manager.resolveNotifiablesUsing('users', (id) => (id === '1' ? ada : undefined))
    const result = await runWithTenant(TENANT_A, () =>
      manager.send(ada, new QueuedPing({ n: 7 }).locale('fr')),
    )
    expect(result.reports[0]?.channels).toEqual([{ channel: 'database', status: 'queued' }])
    expect(store.rows).toHaveLength(0)
    expect(queue.jobs).toEqual([
      {
        id: result.reports[0]?.id,
        type: 'queued-ping',
        data: { n: 7 },
        channel: 'database',
        notifiable: { kind: 'key', type: 'users', id: '1' },
        locale: 'fr',
        tenantId: TENANT_A,
        afterCommit: false,
        options: { queue: 'notifications', delaySeconds: 5 },
      },
    ])
  })

  it('the worker rebuilds the notification by type and delivers that channel, idempotently', async () => {
    const queue = new MemoryQueue()
    const { manager, store } = testManager({ queue })
    manager.resolveNotifiablesUsing('users', (id) => (id === '1' ? ada : undefined))
    await manager.send(ada, new QueuedPing({ n: 7 }))
    const [job] = queue.jobs
    const report = await manager.deliverQueued(job)
    expect(report.channels).toEqual([{ channel: 'database', status: 'sent' }])
    expect(store.rows.map((row) => [row.id, row.data])).toEqual([[job?.id, { n: 7 }]])
    // A retry writes nothing twice: the row id is the notification id.
    await manager.deliverQueued(job)
    expect(store.rows).toHaveLength(1)
  })

  it('sendNow() never queues', async () => {
    const queue = new MemoryQueue()
    const { manager, store } = testManager({ queue })
    await manager.sendNow(ada, new QueuedPing({ n: 1 }))
    expect(queue.jobs).toHaveLength(0)
    expect(store.rows).toHaveLength(1)
  })

  it('fails clearly without a queue or a loader', async () => {
    const { manager } = testManager()
    expect((await rejection(manager.send(ada, new QueuedPing({ n: 1 })))).code).toBe(
      'notification_queue_not_configured',
    )
    const queued = testManager({ queue: new MemoryQueue() })
    const error = await rejection<NotificationError>(
      queued.manager.send(ada, new QueuedPing({ n: 1 })),
    )
    expect(error.reason).toBe('notifiable_unresolved')
    expect(error.hint).toContain("resolveNotifiablesUsing('users'")
  })

  it('on-demand routes travel as plain JSON', async () => {
    const Alert = defineNotification({
      type: 'queued-alert',
      via: () => ['mail'],
      toMail: () => new MailNotification().subject('Alert').line('x'),
      queue: {},
    })
    const queue = new MemoryQueue()
    const { manager, transport } = testManager({ queue })
    await manager
      .route('mail', { address: 'ops@example.com', name: 'Ops' })
      .locale('hi')
      .notify(Alert.with({}))
    expect(queue.jobs[0]?.notifiable).toEqual({
      kind: 'routes',
      routes: { mail: { address: 'ops@example.com', name: 'Ops' } },
      locale: 'hi',
    })
    const report = await manager.deliverQueued(queue.jobs[0])
    expect(report).toMatchObject({
      notifiable: 'on-demand',
      channels: [{ channel: 'mail', status: 'sent' }],
    })
    expect(transport.messages[0]?.message.to[0]).toEqual({
      address: 'ops@example.com',
      name: 'Ops',
    })
    expect(transport.messages[0]?.message.text).toContain('नमस्ते!')
  })

  it('the worker restores the tenant and rethrows the channel error (the queue retries it)', async () => {
    let tenantSeen: string | undefined
    const failing: NotificationChannel = {
      name: 'sms',
      send: async (_notifiable, _notification, delivery) => {
        tenantSeen = delivery.tenantId
        throw Object.assign(new Error('down'), { code: 'sms_down' })
      },
    }
    const Sms = defineNotification({ type: 'sms-alert', via: () => ['sms'], queue: {} })
    const queue = new MemoryQueue()
    const { manager } = testManager({ queue, channels: new Map([['sms', () => failing]]) })
    manager.resolveNotifiablesUsing('users', () => ada)
    await runWithTenant(TENANT_A, () => manager.send(ada, Sms.with({})))
    const error = await rejection<{ code: string }>(manager.deliverQueued(queue.jobs[0]))
    expect(error.code).toBe('sms_down')
    expect(tenantSeen).toBe(TENANT_A)
  })

  it('skips a notifiable that no longer exists, and refuses a loader that returns someone else', async () => {
    const queue = new MemoryQueue()
    const { manager, store } = testManager({ queue })
    manager.resolveNotifiablesUsing('users', () => ada)
    await manager.send(bob, new QueuedPing({ n: 1 }))
    const job = queue.jobs[0]
    // The loader answers ada for bob's id: never deliver bob's notification to ada.
    expect((await rejection(manager.deliverQueued(job))).reason).toBe('notifiable_unresolved')
    manager.resolveNotifiablesUsing('users', async () => undefined)
    expect(await manager.deliverQueued(job)).toMatchObject({
      channels: [{ channel: 'database', status: 'skipped', reason: 'notifiable_missing' }],
    })
    expect(store.rows).toHaveLength(0)
  })

  it('refuses forged or unknown jobs: only registered types are rebuilt, data is checked again', async () => {
    const queue = new MemoryQueue()
    const { manager } = testManager({ queue })
    manager.resolveNotifiablesUsing('users', () => ada)
    await manager.send(ada, new QueuedPing({ n: 1 }))
    const job = queue.jobs[0] as unknown as Record<string, unknown>
    const fresh = testManager({ queue: new MemoryQueue() })
    expect((await rejection(fresh.manager.deliverQueued(job))).reason).toBe('unknown_notification')
    fresh.manager.register(QueuedPing)
    expect((await rejection(fresh.manager.deliverQueued(job))).reason).toBe('notifiable_unresolved')
    const forged: readonly [Record<string, unknown>, string][] = [
      [{ ...job, data: { password: 'x' } }, 'data_sensitive'],
      [{ ...job, data: { n: 1, constructor: 1 } }, 'data_not_plain'],
      [{ ...job, id: '1; DROP TABLE' }, 'invalid_queued_job'],
      [{ ...job, type: 'Bad Type' }, 'invalid_type'],
      [{ ...job, channel: 'Mail!' }, 'invalid_queued_job'],
      [{ ...job, locale: 'x"y' }, 'invalid_queued_job'],
      [{ ...job, tenantId: 5 }, 'invalid_queued_job'],
      [{ ...job, afterCommit: 'no' }, 'invalid_queued_job'],
      [{ ...job, options: null }, 'invalid_queued_job'],
      [{ ...job, notifiable: { kind: 'code', run: 'x' } }, 'invalid_queued_job'],
      [{ ...job, notifiable: null }, 'invalid_queued_job'],
      [{ ...job, notifiable: { kind: 'key', type: 'users', id: '' } }, 'notifiable_key_missing'],
      [
        { ...job, notifiable: { kind: 'routes', routes: { mail: 'a@b.test' }, locale: 7 } },
        'invalid_queued_job',
      ],
    ]
    for (const [bad, reason] of forged)
      expect((await rejection(manager.deliverQueued(bad))).reason).toBe(reason)
    expect((await rejection(manager.deliverQueued('job'))).reason).toBe('invalid_queued_job')
    expect(
      (await rejection(manager.deliverQueued({ ...job, tenantId: 'not-a-uuid' }))).message,
    ).toMatch(/not a valid tenant id/)
  })

  it('register() refuses two classes with one type', () => {
    const { manager } = testManager()
    manager.register(Ping, Ping)
    class Impostor extends Notification {
      static override readonly type = 'ping'
      override via(): readonly string[] {
        return []
      }
    }
    expect(() => manager.register(Impostor as never)).toThrow(/Two notification classes/)
    expect(() => manager.resolveNotifiablesUsing('bad type', () => undefined)).toThrow()
  })
})

describe('links in the database channel', () => {
  const Linked = defineNotification({
    type: 'linked',
    via: () => ['database'],
    toDatabase: (_notifiable, data: { readonly link: string }) => ({
      title: '<script>alert(1)</script>',
      actionUrl: data.link,
    }),
  })

  it('stores http(s) URLs and app paths, and refuses script links before anything is stored', async () => {
    const { manager, store } = testManager({ environment: 'production' })
    await manager.send(ada, Linked.with({ link: '/invoices/1' }))
    await manager.send(ada, Linked.with({ link: 'https://app.example.com/invoices/1' }))
    for (const link of [
      'javascript:alert(1)',
      'data:text/html,x',
      '//evil.example',
      'http://x.example',
    ]) {
      const error = await rejection<NotificationError>(manager.send(ada, Linked.with({ link })))
      expect(error.code).toBe('notification_delivery_failed')
      expect((error.cause as NotificationError).reason).toBe('invalid_action_url')
    }
    expect(store.rows.map((row) => row.data['actionUrl'])).toEqual([
      '/invoices/1',
      'https://app.example.com/invoices/1',
    ])
    // Text is stored as text: escaping is the renderer's job (the bell answers JSON).
    expect(store.rows[0]?.data['title']).toBe('<script>alert(1)</script>')
  })
})

describe('broadcast', () => {
  it('publishes on the notifiable private channel through the bound broadcaster', async () => {
    const sent: NotificationBroadcast[] = []
    const Live = defineNotification({
      type: 'live',
      via: () => ['broadcast'],
      toBroadcast: () => ({ data: { count: 3 }, event: 'invoice.paid' }),
    })
    const { manager } = testManager({
      broadcaster: { broadcast: async (item) => void sent.push(item) },
    })
    const result = await runWithTenant(TENANT_A, () => manager.send(ada, Live.with({})))
    expect(sent).toEqual([
      {
        id: result.reports[0]?.id,
        type: 'live',
        channel: 'notifications.users.1',
        event: 'invoice.paid',
        data: { count: 3 },
        notifiable: { type: 'users', id: '1' },
        tenantId: TENANT_A,
      },
    ])
    const onDemand = await manager.route('mail', 'x@example.com').notify(Live.with({}))
    expect(onDemand.reports[0]?.channels).toEqual([
      { channel: 'broadcast', status: 'skipped', reason: 'on_demand' },
    ])
  })

  it('checks the message and fails closed without a broadcaster', async () => {
    const make = (message: unknown) =>
      defineNotification({
        type: 'live-bad',
        via: () => ['broadcast'],
        toBroadcast: () => message as never,
      })
    const { manager } = testManager({ broadcaster: { broadcast: async () => undefined } })
    const reasons = async (message: unknown) =>
      (
        (await rejection<NotificationError>(manager.send(ada, make(message).with({}))))
          .cause as NotificationError
      ).reason
    expect(await reasons({ data: { token: 'x' } })).toBe('data_sensitive')
    expect(await reasons({ data: {}, event: 'Bad Event' })).toBe('invalid_message')
    expect(await reasons([1])).toBe('invalid_message')
    expect(await reasons({ data: 'x' })).toBe('data_not_plain')
    expect(await reasons({ data: { url: 'javascript:alert(1)' } })).toBe('invalid_action_url')
    expect(await reasons({ data: { action: { url: '//evil.example' } } })).toBe(
      'invalid_action_url',
    )
    const Default = make({ data: { a: 1 } })
    expect((await manager.send(ada, Default.with({}))).reports[0]?.channels[0]?.status).toBe('sent')
    const unbound = testManager()
    const error = await rejection<NotificationError>(unbound.manager.send(ada, Default.with({})))
    expect((error.cause as { code: string }).code).toBe('notification_broadcaster_not_configured')
  })
})

describe('add-on channels', () => {
  it('are built once from their factory and read their message with channelMessage', async () => {
    const delivered: unknown[] = []
    let built = 0
    const { manager } = testManager({
      channels: new Map([
        [
          'slack',
          (context) => {
            built++
            expect(context.environment).toBe('testing')
            return {
              name: 'slack',
              send: async (notifiable, notification, delivery) => {
                delivered.push(await notification.messageFor('slack', notifiable, delivery.context))
                return { status: 'sent' as const }
              },
            }
          },
        ],
      ]),
    })
    const Slack = defineNotification<{ text: string }>({
      type: 'slack-ping',
      via: () => ['slack'],
      messages: { slack: (_notifiable, data) => ({ text: data.text }) },
    })
    await manager.send([ada, bob], Slack.with({ text: 'hi' }))
    expect(delivered).toEqual([{ text: 'hi' }, { text: 'hi' }])
    expect(built).toBe(1)
    expect(manager.channel('slack')).toBe(manager.channel('slack'))
  })
})

describe('the fake', () => {
  it('records instead of delivering, after the same checks', async () => {
    const queue = new MemoryQueue()
    const { manager, store, transport } = testManager({ queue })
    const fake = manager.fake()
    await manager.send([ada, bob], paid())
    await manager.send(ada, new QueuedPing({ n: 1 }))
    await manager.route('mail', 'ops@example.com').notify(paid())
    expect(store.rows).toHaveLength(0)
    expect(transport.messages).toHaveLength(0)
    expect(queue.jobs).toHaveLength(0)
    fake.assertSentTo(ada, InvoicePaid)
    fake.assertSentTo(new TestUser('1', 'other@example.com'), InvoicePaid)
    fake.assertSentTo(
      ada,
      InvoicePaid,
      (notification, channels) =>
        notification.data.invoiceId === 'inv_1' && channels.includes('mail'),
    )
    fake.assertSentTo(ada, QueuedPing)
    fake.assertNotSentTo(bob, QueuedPing)
    fake.assertSentOnDemand(
      InvoicePaid,
      (_notification, routes) => routes.get('mail') === 'ops@example.com',
    )
    fake.assertSentTimes(InvoicePaid, 3)
    fake.assertCount(4)
    expect(fake.sent(QueuedPing)[0]?.queued).toBe(true)
    expect(fake.all).toHaveLength(4)
    expect(() => fake.assertSentTo(bob, QueuedPing)).toThrow(AssertionError)
    expect(() => fake.assertSentTo(ada, InvoicePaid, () => false)).toThrow(/none matched/)
    expect(() => fake.assertNotSentTo(ada, InvoicePaid)).toThrow(AssertionError)
    expect(() => fake.assertSentOnDemand(QueuedPing)).toThrow(AssertionError)
    expect(() => fake.assertSentTimes(InvoicePaid, 1)).toThrow(/3 time/)
    expect(() => fake.assertCount(1)).toThrow(AssertionError)
    expect(() => fake.assertNothingSent()).toThrow(AssertionError)
    expect(() => fake.assertNothingSentTo(ada)).toThrow(AssertionError)
    fake.assertNothingSentTo(new TestUser('3', 'c@example.com'))
    fake.assertNothingSentTo(new AnonymousNotifiable())
    expect((await rejection(manager.send({ id: 1 }, paid()))).reason).toBe('notifiable_key_missing')
    const fresh = manager.fake()
    fresh.assertNothingSent()
  })
})
