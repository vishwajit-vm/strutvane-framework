/**
 * `notify()` and `notifyNow()`: Laravel's `$user->notify(…)` as functions of the current app, so a
 * model's `notify()` method is a one-liner:
 *
 * ```ts
 * export class User extends Model('users') {
 *   notify(notification: AnyNotification) { return notify(this, notification) }
 * }
 * ```
 *
 * They resolve the current application's manager on every call (like the facades), so two apps in
 * one process never share notifications.
 *
 * @module
 */
import { type FacadeBinding, resolveFacade } from '../facades/facade.ts'
import {
  type NotificationManager,
  NotificationManagerToken,
  type NotificationResult,
} from './manager.ts'
import type { Notifiable } from './notifiable.ts'
import type { AnyNotification } from './notification.ts'

/**
 * The binding `notify()`, `notifyNow()` and the `Notification` facade resolve.
 *
 * @example
 * resolveFacade(NOTIFICATION_BINDING, 'send')
 */
export const NOTIFICATION_BINDING: FacadeBinding<NotificationManager> = Object.freeze({
  facade: 'Notification',
  token: NotificationManagerToken,
  provides: 'the notification manager',
  install:
    'The app binds the notification manager when it boots; bind your own with app.container.value(NotificationManagerToken, manager).',
})

/**
 * Send (or queue, when the notification's class is queued) a notification to one notifiable or a
 * list of them, in the current app.
 *
 * @example
 * await notify(user, InvoicePaid.with({ invoiceId: 'inv_1' }))
 */
export function notify(
  notifiables: Notifiable | readonly Notifiable[],
  notification: AnyNotification,
): Promise<NotificationResult> {
  return resolveFacade(NOTIFICATION_BINDING, 'send').send(notifiables, notification)
}

/**
 * Send a notification at once, even when its class is queued; `channels` replaces `via()`.
 *
 * @example
 * await notifyNow(user, SecurityAlert.with({ ip }), ['mail'])
 */
export function notifyNow(
  notifiables: Notifiable | readonly Notifiable[],
  notification: AnyNotification,
  channels?: readonly string[],
): Promise<NotificationResult> {
  return resolveFacade(NOTIFICATION_BINDING, 'sendNow').sendNow(notifiables, notification, channels)
}
