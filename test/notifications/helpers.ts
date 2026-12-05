/**
 * Shared setup for the notification suites: notification classes, a memory store, a manager built
 * from small parts (mail through the array transport, rate limits in memory), and an error catcher.
 */
import { createTestClock, type TestClock } from '../../src/core/clock.ts'
import { createContainer } from '../../src/core/container.ts'
import { createMessages, defineMessages } from '../../src/core/messages/catalog.ts'
import type { Connection } from '../../src/database/db/connection.ts'
import { currentTenant } from '../../src/database/orm/tenancy.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { resolveMailConfig } from '../../src/mail/config.ts'
import type { MailManager } from '../../src/mail/contract.ts'
import { MailManagerImpl } from '../../src/mail/manager.ts'
import { ArrayTransport } from '../../src/mail/transports.ts'
import { applicationMessages } from '../../src/messages.ts'
import type { NotificationBroadcaster } from '../../src/notifications/broadcast.ts'
import type { NotificationChannelFactory } from '../../src/notifications/channels.ts'
import { resolveNotificationsConfig } from '../../src/notifications/config.ts'
import type { NotificationData } from '../../src/notifications/data.ts'
import { MailNotification } from '../../src/notifications/mail-message.ts'
import {
  type NotificationEvents,
  NotificationManagerImpl,
} from '../../src/notifications/manager.ts'
import type { NotifiableKey } from '../../src/notifications/notifiable.ts'
import { Notification, type NotificationContext } from '../../src/notifications/notification.ts'
import type { NotificationQueue, QueuedNotification } from '../../src/notifications/queue.ts'
import {
  type NewNotification,
  NotificationCursorError,
  type NotificationPage,
  type NotificationStore,
  type ReadStatus,
  type StoredNotification,
} from '../../src/notifications/store.ts'
import { MemoryLogger } from '../app/helpers.ts'

export { MemoryLogger }

/** The fixed time of the notification tests (2026-11-29T10:00:00Z). */
export const NOW: number = Date.UTC(2026, 10, 29, 10, 0, 0)

/** Tenants. */
export const TENANT_A: string = '0193a0b2-0000-7000-8000-00000000000a'
export const TENANT_B: string = '0193a0b2-0000-7000-8000-00000000000b'

/** A user record the way an app's model looks to notifications. */
export class TestUser {
  readonly id: string
  readonly email: string
  readonly name: string
  readonly locale: string | undefined

  constructor(id: string, email: string, name = 'Ada', locale?: string) {
    this.id = id
    this.email = email
    this.name = name
    this.locale = locale
  }

  notificationKey(): NotifiableKey {
    return { type: 'users', id: this.id }
  }

  preferredLocale(): string | undefined {
    return this.locale
  }
}

/** The class form: mail and database. */
export class InvoicePaid extends Notification<{ invoiceId: string; amount: string }> {
  static override readonly type: string = 'invoice-paid'

  override via(): readonly string[] {
    return ['mail', 'database']
  }

  override toMail(_notifiable: object, ctx: NotificationContext): MailNotification {
    return new MailNotification()
      .subject(`Invoice ${this.data.invoiceId} paid`)
      .greeting(ctx.t('notifications.mail.greeting'))
      .line(`We received ${this.data.amount}.`)
      .action('View invoice', `https://app.example.com/invoices/${this.data.invoiceId}`)
      .line('Thank you!')
  }

  override toDatabase(): NotificationData {
    return { invoiceId: this.data.invoiceId, amount: this.data.amount }
  }
}

/** Database only. */
export class Ping extends Notification<{ n: number }> {
  static override readonly type: string = 'ping'

  override via(): readonly string[] {
    return ['database']
  }

  override toDatabase(_notifiable?: object, _ctx?: NotificationContext): NotificationData {
    return { n: this.data.n }
  }
}

/** A queued class. */
export class QueuedPing extends Ping {
  static override readonly type = 'queued-ping'
  static override readonly queue = { queue: 'notifications', delaySeconds: 5 }
}

/** A notifications store in memory, with the same owner rules as the SQL one. */
export class MemoryNotificationStore implements NotificationStore {
  readonly rows: (StoredNotification & { tenant: string | undefined })[] = []
  readonly #clock: TestClock

  constructor(clock: TestClock) {
    this.#clock = clock
  }

  async insert(record: NewNotification): Promise<boolean> {
    if (this.rows.some((row) => row.id === record.id)) return false
    this.rows.push({
      id: record.id,
      type: record.type,
      notifiable: record.notifiable,
      data: JSON.parse(record.json) as NotificationData,
      readAt: null,
      createdAt: this.#clock.now(),
      // The tenant the row is written as (the SQL store scopes by the same value).
      tenant: currentTenant(),
    })
    return true
  }

  #mine(owner: NotifiableKey): StoredNotification[] {
    return this.rows.filter(
      (row) => row.notifiable.type === owner.type && row.notifiable.id === owner.id,
    )
  }

  async list(
    owner: NotifiableKey,
    options: { readonly status: ReadStatus; readonly limit: number; readonly cursor?: string },
  ): Promise<NotificationPage> {
    if (options.cursor === 'bad') throw new NotificationCursorError()
    return { items: this.#mine(owner).slice(0, options.limit), nextCursor: undefined }
  }

  async find(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined> {
    return this.#mine(owner).find((row) => row.id === id)
  }

  async countUnread(
    owner: NotifiableKey,
    cap: number,
  ): Promise<{ readonly count: number; readonly capped: boolean }> {
    const count = this.#mine(owner).filter((row) => row.readAt === null).length
    return { count: Math.min(count, cap), capped: count > cap }
  }

  async markRead(): Promise<StoredNotification | undefined> {
    return undefined
  }

  async markUnread(): Promise<StoredNotification | undefined> {
    return undefined
  }

  async markAllRead(): Promise<number> {
    return 0
  }

  async delete(): Promise<boolean> {
    return false
  }

  async prune(): Promise<number> {
    return 0
  }
}

/** A queue that keeps jobs (what the queue branch's binding would enqueue). */
export class MemoryQueue implements NotificationQueue {
  readonly jobs: QueuedNotification[] = []

  async enqueue(job: QueuedNotification): Promise<void> {
    // Through JSON, as a real queue stores it.
    this.jobs.push(JSON.parse(JSON.stringify(job)) as QueuedNotification)
  }
}

/** What {@link testManager} built. */
export interface TestManager {
  readonly manager: NotificationManagerImpl
  readonly store: MemoryNotificationStore
  readonly transport: ArrayTransport
  readonly mail: MailManager
  readonly logger: MemoryLogger
  readonly clock: TestClock
  readonly rateLimits: MemoryCacheStore
  readonly events: { type: string; payload: Readonly<Record<string, string | null>> }[]
}

/** Options for {@link testManager}. */
export interface TestManagerOptions {
  readonly environment?: string
  readonly store?: NotificationStore
  readonly queue?: NotificationQueue
  readonly broadcaster?: NotificationBroadcaster
  readonly channels?: ReadonlyMap<string, NotificationChannelFactory>
  readonly transactions?: () => Connection | undefined
  readonly config?: unknown
  readonly events?: NotificationEvents
  /** Send mail through this manager instead of the capturing one. */
  readonly mail?: MailManager
}

/** A manager over small, inspectable parts. */
export function testManager(options: TestManagerOptions = {}): TestManager {
  const clock = createTestClock(NOW)
  const logger = new MemoryLogger()
  const environment = options.environment ?? 'testing'
  const transport = new ArrayTransport()
  const drivers = new Map([['capture', () => transport]])
  const mail = new MailManagerImpl({
    config: resolveMailConfig(
      {
        default: 'capture',
        mailers: { capture: { transport: 'capture' }, other: { transport: 'capture' } },
        from: { address: 'app@example.com', name: 'Acme' },
      },
      { environment, basePath: process.cwd(), appUrl: 'http://localhost', drivers },
    ),
    drivers,
    basePath: process.cwd(),
    environment,
    logger,
    clock,
    queue: () => undefined,
  })
  const store = new MemoryNotificationStore(clock)
  const rateLimits = new MemoryCacheStore({ clock })
  const events: TestManager['events'] = []
  const messages = applicationMessages(
    createMessages({
      app: [
        defineMessages('hi', {
          'notifications.mail.greeting': 'नमस्ते!',
          'notifications.mail.salutation': 'सादर,',
        }),
      ],
    }),
  )
  const manager = new NotificationManagerImpl({
    config: resolveNotificationsConfig(options.config),
    environment,
    appName: 'Acme',
    logger,
    clock,
    messages,
    container: createContainer(),
    channels: options.channels ?? new Map(),
    mail: () => options.mail ?? mail,
    store: options.store ?? store,
    transactions: options.transactions ?? (() => undefined),
    queue: () => options.queue,
    broadcaster: () => options.broadcaster,
    rateLimits: () => rateLimits,
    events:
      options.events ??
      (async (type, payload) => {
        events.push({ type, payload })
      }),
  })
  return { manager, store, transport, mail, logger, clock, rateLimits, events }
}

/** The error a promise rejects with (fails the test if it resolves). */
export async function rejection<TError = Error & { code?: string; reason?: string; hint?: string }>(
  promise: Promise<unknown>,
): Promise<TError> {
  try {
    await promise
  } catch (error) {
    return error as TError
  }
  throw new Error('expected a rejection')
}

/** The error a function throws (fails the test if it returns). */
export function thrown<TError = Error & { code?: string; reason?: string; hint?: string }>(
  run: () => unknown,
): TError {
  try {
    run()
  } catch (error) {
    return error as TError
  }
  throw new Error('expected an error')
}
