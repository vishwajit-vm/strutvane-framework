/**
 * `NotificationError`: every failure of building or delivering a notification.
 *
 * **Why a `StrutvaneError`?** Notifications are sent while a request or a job runs; an uncaught
 * one must render as a proper problem response (500 or 503 with catalog wording, RFC-0003), never
 * with internals. The developer still gets a `reason` and a `hint` that says how to fix it (in
 * the log record and on the object, never sent to a client).
 *
 * **What is never in a `NotificationError`:** notification data, addresses, names or a channel's
 * reply. Params hold field paths (`data.user.password`), channel names, type names and counts,
 * because errors are logged and logs must not hold personal data or secrets.
 *
 * @module
 */
import { StrutvaneError } from '../core/errors/errors.ts'

/**
 * Why a notification is invalid (`notification_invalid`).
 *
 * @example
 * const reason: NotificationProblem = 'data_sensitive'
 */
export type NotificationProblem =
  | 'type_missing'
  | 'invalid_type'
  | 'data_not_plain'
  | 'data_sensitive'
  | 'data_too_large'
  | 'message_missing'
  | 'invalid_message'
  | 'invalid_channels'
  | 'invalid_route'
  | 'invalid_action_url'
  | 'notifiable_key_missing'
  | 'unknown_notification'
  | 'notifiable_unresolved'
  | 'invalid_queued_job'
  | 'context_lost'

/** Params a `NotificationError` may carry: primitives only, never personal data. */
export type NotificationErrorParams = Readonly<Record<string, string | number | boolean>>

/**
 * What one channel did for one notifiable (part of a {@link NotificationReport}).
 *
 * @example
 * const outcome: ChannelOutcome = { channel: 'mail', status: 'skipped', reason: 'no_route' }
 */
export interface ChannelOutcome {
  readonly channel: string
  readonly status: 'sent' | 'skipped' | 'failed' | 'queued' | 'rate_limited'
  /** Why it was skipped or failed (`no_route`, `should_send`, an error code). */
  readonly reason?: string
}

/**
 * What happened for one notifiable.
 *
 * @example
 * report.channels.every((outcome) => outcome.status === 'sent')
 */
export interface NotificationReport {
  /** The notification id (also the `notifications` row id): one per notifiable. */
  readonly id: string
  /** `users:42`, or `on-demand` for `Notification.route(…)`. */
  readonly notifiable: string
  readonly channels: readonly ChannelOutcome[]
}

/**
 * A notification could not be built (`notification_invalid`) or delivered
 * (`notification_delivery_failed`).
 *
 * @example
 * try { await notify(user, alert) } catch (error) {
 *   if (error instanceof NotificationError && error.code === 'notification_delivery_failed') …
 * }
 */
export class NotificationError extends StrutvaneError {
  /** The specific problem, stable and grep-able (`data_sensitive`, `channel_failed`…). */
  readonly reason: NotificationProblem | 'channel_failed'
  /** How to fix it, for the developer (logs, CLI). Never sent to a client. */
  readonly hint: string
  /** The reports of every notifiable (delivery failures only; empty otherwise). */
  readonly reports: readonly NotificationReport[]

  constructor(
    code: 'notification_invalid' | 'notification_delivery_failed',
    reason: NotificationProblem | 'channel_failed',
    hint: string,
    options: {
      readonly params?: NotificationErrorParams
      readonly cause?: unknown
      readonly reports?: readonly NotificationReport[]
    } = {},
  ) {
    super(code, {
      params: { reason, ...options.params },
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    })
    this.reason = reason
    this.hint = hint
    this.reports = Object.freeze([...(options.reports ?? [])])
  }

  /**
   * The code, reason and hint, ready to print.
   *
   * @example
   * error.describe() // 'notification_invalid (data_sensitive; path=data.token)\n  → Store an id …'
   */
  describe(): string {
    const extra = Object.entries(this.params)
      .filter(([key]) => key !== 'reason')
      .map(([key, value]) => `${key}=${String(value)}`)
    return `${this.code} (${this.reason}${extra.length > 0 ? `; ${extra.join(', ')}` : ''})\n  → ${this.hint}`
  }
}

/**
 * A `notification_invalid` error.
 *
 * @example
 * throw invalidNotification('type_missing', "Give the class a static type: static override readonly type = 'invoice-paid'.")
 */
export function invalidNotification(
  reason: NotificationProblem,
  hint: string,
  params?: NotificationErrorParams,
): NotificationError {
  return new NotificationError(
    'notification_invalid',
    reason,
    hint,
    params === undefined ? {} : { params },
  )
}

/**
 * Whether a value is a {@link NotificationError} (also across module copies, by name and shape).
 *
 * @example
 * if (isNotificationError(error)) logger.warn(error.describe())
 */
export function isNotificationError(value: unknown): value is NotificationError {
  return (
    value instanceof NotificationError ||
    (value instanceof Error &&
      value.name === 'NotificationError' &&
      typeof (value as { hint?: unknown }).hint === 'string' &&
      typeof (value as { reason?: unknown }).reason === 'string')
  )
}
