/**
 * Binding notifications into an application at boot.
 *
 * `config/notifications.ts` (optional) is **checked now**, so a typo stops `node strut serve`
 * instead of failing on the first notification. The manager is created on first use. A provider
 * that bound its own `NotificationManagerToken` wins.
 *
 * The manager reaches every other service lazily, through the container: the mail manager (mail
 * channel), the database connection (database channel, `afterCommit`), the queue and the
 * broadcaster (bound by their modules or add-ons, when installed) and the rate-limit store.
 *
 * @module
 */
import type { Container } from '../core/container.ts'
import { ClockToken, EventBusToken, LoggerToken, MessagesToken } from '../core/tokens.ts'
import type { Connection } from '../database/db/connection.ts'
import { RateLimitStoreToken } from '../http/app/throttle.ts'
import { MailManagerToken } from '../mail/contract.ts'
import { applicationMessages } from '../messages.ts'
import { NotificationBroadcasterToken } from '../notifications/broadcast.ts'
import { NotificationChannelRegistryToken } from '../notifications/channels.ts'
import { NotificationsConfigToken, resolveNotificationsConfig } from '../notifications/config.ts'
import {
  type NotificationManager,
  NotificationManagerImpl,
  NotificationManagerToken,
} from '../notifications/manager.ts'
import { NotificationQueueToken } from '../notifications/queue.ts'
import { DatabaseNotificationStore } from '../notifications/store.ts'
import type { ConfigRepository } from './config.ts'
import { DatabaseConnectionToken } from './database.ts'

/**
 * What {@link bindNotifications} needs from the booting app.
 *
 * @example
 * bindNotifications(container, { config, environment: 'local', tenantColumn: undefined })
 */
export interface NotificationsBinding {
  readonly config: ConfigRepository
  readonly environment: string
  /** The ORM's tenant column when tenancy is on (`config/tenancy.ts`), else `undefined`. */
  readonly tenantColumn: string | undefined
}

/**
 * Check the notifications config and bind the manager (unless a provider bound one).
 *
 * @example
 * bindNotifications(app.container, { config, environment, tenantColumn })
 */
export function bindNotifications(container: Container, binding: NotificationsBinding): void {
  const registry = container.make(NotificationChannelRegistryToken)
  registry.seal()
  const { config } = binding
  const resolved = resolveNotificationsConfig(
    config.has('notifications') ? config.get('notifications') : undefined,
  )
  container.value(NotificationsConfigToken, resolved)
  if (container.has(NotificationManagerToken)) return
  const optional = <TValue>(make: () => TValue, has: boolean): TValue | undefined =>
    has ? make() : undefined
  const connection = (): Connection => container.make(DatabaseConnectionToken)
  container.singleton(NotificationManagerToken, (): NotificationManager => {
    const clock = container.make(ClockToken)
    return new NotificationManagerImpl({
      config: resolved,
      environment: binding.environment,
      appName: config.string('app.name', 'Strutvane'),
      logger: container.make(LoggerToken),
      clock,
      messages: applicationMessages(container.make(MessagesToken)),
      container,
      channels: registry.factories,
      mail: () => container.make(MailManagerToken),
      store: new DatabaseNotificationStore({
        connection,
        clock,
        table: resolved.table,
        tenantColumn: binding.tenantColumn,
      }),
      transactions: () => {
        if (!container.has(DatabaseConnectionToken)) return undefined
        try {
          return connection()
        } catch {
          // No usable database settings: there can be no open transaction to wait for.
          return undefined
        }
      },
      queue: () =>
        optional(
          () => container.make(NotificationQueueToken),
          container.has(NotificationQueueToken),
        ),
      broadcaster: () =>
        optional(
          () => container.make(NotificationBroadcasterToken),
          container.has(NotificationBroadcasterToken),
        ),
      rateLimits: () => container.make(RateLimitStoreToken),
      events: async (type, payload, tenantId) => {
        const bus = container.make(EventBusToken)
        if (bus.listenerCount(type) === 0) return
        await bus.emit(type, payload, tenantId === undefined ? {} : { tenantId })
      },
    })
  })
}
