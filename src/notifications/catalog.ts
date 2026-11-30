/**
 * The client-facing problem codes of notifications (RFC-0003), lowercase `snake_case`
 * (CONSISTENCY #68), and the English texts notification mails use.
 *
 * A client never learns *why* a notification failed (a route, an address or a channel reply can be
 * personal data or infrastructure detail), only that it could not be delivered. The developer gets
 * the reason and a hint on the error object itself and in the logs (`NotificationError`).
 *
 * - `notification_invalid` (500): the notification the app built is wrong (no type name, data that
 *   is not plain JSON, a secret-looking key, a missing `toMail()`…). Retrying can't help.
 * - `notification_delivery_failed` (503): at least one channel failed to deliver. A later retry
 *   may succeed.
 *
 * The `notifications.mail.*` keys are the words a `MailNotification` adds around the app's own
 * lines (greeting, salutation, the link under the button). Apps translate them like any other
 * message (`lang/hi/notifications.ts`), and they render in the notification's locale.
 *
 * @module
 */
import type { ErrorDefinition } from '../core/errors/registry.ts'

/**
 * The notification problem codes with their status and default title.
 *
 * @example
 * for (const definition of NOTIFICATION_ERRORS) registry.register(definition)
 */
export const NOTIFICATION_ERRORS: readonly ErrorDefinition[] = Object.freeze([
  Object.freeze({
    code: 'notification_invalid',
    status: 500,
    title: 'Notification could not be sent',
    owner: '@strutvane/framework',
  }),
  Object.freeze({
    code: 'notification_delivery_failed',
    status: 503,
    title: 'Notification could not be sent',
    owner: '@strutvane/framework',
  }),
])

/**
 * English title and detail for {@link NOTIFICATION_ERRORS}, and the words of notification mails.
 *
 * @example
 * NOTIFICATION_MESSAGES_EN['notifications.mail.greeting'] // 'Hello!'
 */
export const NOTIFICATION_MESSAGES_EN: Readonly<Record<string, string>> = Object.freeze({
  'errors.notification_invalid.title': 'Notification could not be sent',
  'errors.notification_invalid.detail': 'The notification could not be sent.',
  'errors.notification_delivery_failed.title': 'Notification could not be sent',
  'errors.notification_delivery_failed.detail':
    'The notification could not be sent right now. Please try again in a moment.',
  'notifications.mail.greeting': 'Hello!',
  'notifications.mail.greeting_error': 'Whoops!',
  'notifications.mail.salutation': 'Regards,',
  'notifications.mail.signature': '{app}',
  'notifications.mail.action_fallback':
    'If the "{action}" button does not work, copy this link into your web browser:',
})
