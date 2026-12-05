/**
 * The `Notification` facade: the current app's notification manager, Laravel's `Notification::`.
 *
 * Its name matches Laravel's facade, so it clashes with the `Notification` base class of the root
 * export when both are needed in one file: import one under another name
 * (`import { Notification as Notifications } from '@strutvane/framework/facades'`).
 *
 * @module
 */
import type { NotificationFake } from '../notifications/fake.ts'
import type { NotificationResult } from '../notifications/manager.ts'
import type { AnonymousNotifiable, Notifiable } from '../notifications/notifiable.ts'
import type { AnyNotification } from '../notifications/notification.ts'
import { NOTIFICATION_BINDING } from '../notifications/notify.ts'
import { resolveFacade } from './facade.ts'

/**
 * What the `Notification` facade offers.
 *
 * @example
 * const notifications: NotificationFacade = Notification
 */
export interface NotificationFacade {
  /** Send (or queue, for a queued class) to one notifiable or a list. */
  send(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
  ): Promise<NotificationResult>
  /** Send at once; `channels` replaces `via()`. */
  sendNow(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
    channels?: readonly string[],
  ): Promise<NotificationResult>
  /** An on-demand notifiable: `Notification.route('mail', 'ops@example.com').notify(alert)`. */
  route(channel: string, route: unknown): AnonymousNotifiable
  /** Record notifications instead of delivering them, for tests. */
  fake(): NotificationFake
}

/**
 * Send notifications through the current app.
 *
 * @example
 * await Notification.send([alice, bob], InvoicePaid.with({ invoiceId: 'inv_1' }))
 * await Notification.route('mail', 'ops@example.com').notify(DiskAlmostFull.with({ disk: 'data' }))
 * const fake = Notification.fake()
 */
export const Notification: NotificationFacade = Object.freeze({
  send: (
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
  ): Promise<NotificationResult> =>
    resolveFacade(NOTIFICATION_BINDING, 'send').send(notifiables, notification),
  sendNow: (
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
    channels?: readonly string[],
  ): Promise<NotificationResult> =>
    resolveFacade(NOTIFICATION_BINDING, 'sendNow').sendNow(notifiables, notification, channels),
  route: (channel: string, route: unknown): AnonymousNotifiable =>
    resolveFacade(NOTIFICATION_BINDING, 'route').route(channel, route),
  fake: (): NotificationFake => resolveFacade(NOTIFICATION_BINDING, 'fake').fake(),
})
