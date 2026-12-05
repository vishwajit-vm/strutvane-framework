/**
 * How queued notifications reach the queue, without this module importing queue code: the app
 * binds {@link NotificationQueueToken} to its queue at boot (`src/foundation/queued-notifications.ts`,
 * job `strutvane.notification.send`), and a provider may bind its own instead.
 *
 * One job per notifiable and channel (RFC-0006 §14), so one failing channel retries alone. A job
 * is plain JSON: the notification's registered **type** and data, the notifiable's key (or the
 * routes of an on-demand one), the locale and the tenant. The queue's job
 * `strutvane.notification.send` hands it back to `NotificationManager.deliverQueued(job)`, which
 * rebuilds the notification from the registered type (never from code in the payload), loads the
 * notifiable through the app's resolver, restores tenant and locale, and delivers that one channel
 * with the same id: a retried `database` delivery writes the same row id, so it is idempotent.
 *
 * @module
 */
import { type Token, token } from '../core/container.ts'
import type { NotificationData } from './data.ts'
import type { NotifiableReference } from './notifiable.ts'
import type { NotificationQueueOptions } from './notification.ts'

/**
 * One queued delivery: plain JSON, safe to store.
 *
 * @example
 * const job: QueuedNotification = { id, type: 'invoice-paid', data: { invoiceId: 'inv_1' }, channel: 'mail', notifiable: { kind: 'key', type: 'users', id: '42' }, afterCommit: false, options: {} }
 */
export interface QueuedNotification {
  /** The notification id (stable across retries: the idempotency key). */
  readonly id: string
  readonly type: string
  readonly data: NotificationData
  readonly channel: string
  readonly notifiable: NotifiableReference
  readonly locale?: string
  readonly tenantId?: string
  /** Dispatch only after the surrounding transaction commits (the queue's `afterCommit`). */
  readonly afterCommit: boolean
  /** Connection, queue and delay from the notification class. */
  readonly options: NotificationQueueOptions
}

/**
 * Where queued notifications go. The app binds it to its queue at boot (a provider's own binding
 * wins); without a binding, sending a queued notification throws `notification_queue_not_configured`.
 *
 * @example
 * app.container.value(NotificationQueueToken, { enqueue: async (job) => jobs.push(job) })
 */
export interface NotificationQueue {
  enqueue(job: QueuedNotification): Promise<void>
}

/**
 * The container token for the notification queue (bound to the app's queue at boot, unless a
 * provider bound its own).
 *
 * @example
 * app.container.has(NotificationQueueToken)
 */
export const NotificationQueueToken: Token<NotificationQueue> = token<NotificationQueue>(
  'strutvane.notifications.queue',
)

/**
 * Loads a notifiable by id for a queued delivery (`resolveNotifiablesUsing('users', (id) =>
 * User.find(id))`). `undefined` means it no longer exists: the delivery is skipped.
 *
 * @example
 * const loader: NotifiableLoader = (id) => User.find(id)
 */
export type NotifiableLoader = (id: string) => Promise<object | undefined> | object | undefined
