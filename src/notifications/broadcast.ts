/**
 * The broadcast channel's contract: what `toBroadcast()` returns and what a realtime add-on
 * implements (`NotificationBroadcasterToken`). The framework ships no broadcaster: WebSockets,
 * Server-Sent Events or a hosted service (Pusher, Ably) belong to an add-on, which binds the token
 * in its provider. Until then the bell polls the HTTP API.
 *
 * @module
 */
import { type Token, token } from '../core/container.ts'
import type { NotificationData } from './data.ts'
import type { NotifiableKey } from './notifiable.ts'

/**
 * What `toBroadcast()` returns.
 *
 * @example
 * override toBroadcast(): BroadcastMessage { return { data: { invoiceId: this.data.invoiceId } } }
 */
export interface BroadcastMessage {
  /** The payload: plain JSON, checked like `toDatabase()` data (no secrets, size-limited). */
  readonly data: NotificationData
  /** The event name (default `notification.created`). */
  readonly event?: string
}

/**
 * One broadcast, as the add-on receives it.
 *
 * @example
 * const item: NotificationBroadcast = { id, type: 'invoice-paid', channel: 'notifications.users.42', event: 'notification.created', data: {}, notifiable: { type: 'users', id: '42' }, tenantId: undefined }
 */
export interface NotificationBroadcast {
  readonly id: string
  readonly type: string
  /** The private channel name: `notifications.<notifiable type>.<id>` (authorise it per user). */
  readonly channel: string
  readonly event: string
  readonly data: NotificationData
  readonly notifiable: NotifiableKey
  /** The tenant the notification belongs to (authorise the channel per tenant too). */
  readonly tenantId: string | undefined
}

/**
 * What a realtime add-on implements. It must deliver only to clients authorised for `channel`
 * (the signed-in notifiable, in its tenant).
 *
 * @example
 * app.container.value(NotificationBroadcasterToken, { broadcast: async (item) => hub.publish(item.channel, item) })
 */
export interface NotificationBroadcaster {
  broadcast(item: NotificationBroadcast): Promise<void>
}

/**
 * The container token for the broadcaster (bound by a realtime add-on).
 *
 * @example
 * app.container.has(NotificationBroadcasterToken)
 */
export const NotificationBroadcasterToken: Token<NotificationBroadcaster> =
  token<NotificationBroadcaster>('strutvane.notifications.broadcaster')
