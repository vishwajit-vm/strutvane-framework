/**
 * Notification channels: the contract every channel implements (`mail`, `database`, `broadcast`
 * and add-on channels such as Slack, SMS or web push) and the registry add-ons extend, Laravel's
 * `Notification::extend('slack', …)`.
 *
 * ```ts
 * override register(app: Application): void {
 *   app.make(NotificationChannelRegistryToken).extend('slack', (context) => new SlackChannel(context))
 * }
 * ```
 *
 * The registry follows the mail-driver rules, each a `BootError` naming the fix: a name that is not
 * lowercase letters, digits and dashes; a built-in name (`mail`, `database`, `broadcast`) or a name
 * registered twice (silently swapping a channel would change where notifications go); a
 * registration after the notification manager was built (`register()` is the place).
 *
 * @module
 */
import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import type { Container } from '../core/container.ts'
import { type Token, token } from '../core/container.ts'
import { BootError } from '../foundation/boot-error.ts'
import type { Notifiable, NotifiableKey } from './notifiable.ts'
import type { AnyNotification, NotificationContext } from './notification.ts'
import { CHANNEL_NAME } from './notification.ts'

/**
 * One delivery, as a channel sees it.
 *
 * @example
 * delivery.context.locale // 'hi'
 */
export interface ChannelDelivery {
  /** The notification id (one per notifiable, the same on every channel and retry). */
  readonly id: string
  /** The notification's type name (`invoice-paid`). */
  readonly type: string
  /** The notifiable's key, `undefined` for an on-demand notifiable. */
  readonly notifiable: NotifiableKey | undefined
  /** The tenant the send runs in, if any. */
  readonly tenantId: string | undefined
  /** Passed to the notification's message methods. */
  readonly context: NotificationContext
}

/**
 * What a channel reports: sent, or skipped with a reason (`no_route`). Failures are thrown.
 *
 * @example
 * return { status: 'skipped', reason: 'no_route' }
 */
export type ChannelResult =
  | { readonly status: 'sent' }
  | { readonly status: 'skipped'; readonly reason: string }

/**
 * A notification channel.
 *
 * @example
 * const channel: NotificationChannel = { name: 'log', send: async () => ({ status: 'sent' }) }
 */
export interface NotificationChannel {
  readonly name: string
  /** Deliver one notification to one notifiable. Throw on failure (the manager records it). */
  send(
    notifiable: Notifiable,
    notification: AnyNotification,
    delivery: ChannelDelivery,
  ): Promise<ChannelResult>
}

/**
 * What a channel factory gets.
 *
 * @example
 * const context: ChannelFactoryContext = { container, environment: 'production', logger, clock }
 */
export interface ChannelFactoryContext {
  /** The app's container (resolve your services lazily, in `send()`). */
  readonly container: Container
  readonly environment: string
  /** The app's logger: never log notification data or routes through it. */
  readonly logger: Logger
  readonly clock: Clock
}

/**
 * Builds a channel; called once, the first time the channel is used.
 *
 * @example
 * const factory: NotificationChannelFactory = (context) => new SlackChannel(context)
 */
export type NotificationChannelFactory = (context: ChannelFactoryContext) => NotificationChannel

/** The channels the framework ships; add-ons can't take these names. */
export const BUILT_IN_NOTIFICATION_CHANNELS: readonly string[] = Object.freeze([
  'mail',
  'database',
  'broadcast',
])

/**
 * The channels add-ons registered. One per app (the container token below).
 *
 * @example
 * registry.extend('slack', (context) => new SlackChannel(context))
 */
export class NotificationChannelRegistry {
  readonly #factories = new Map<string, NotificationChannelFactory>()
  #sealed = false

  /**
   * Add a channel. Call it in a provider's `register()`.
   *
   * @example
   * app.make(NotificationChannelRegistryToken).extend('slack', factory)
   */
  extend(name: string, factory: NotificationChannelFactory): this {
    if (!CHANNEL_NAME.test(name))
      throw new BootError(
        'invalid_notification_channel_name',
        `"${name.slice(0, 80)}" is not a valid notification channel name.`,
        'Use lowercase letters, digits and "-", starting with a letter (for example "web-push").',
      )
    if (typeof factory !== 'function')
      throw new BootError(
        'invalid_notification_channel',
        `The notification channel "${name}" was registered without a factory function.`,
        'Pass (context) => NotificationChannel as the second argument.',
      )
    if (BUILT_IN_NOTIFICATION_CHANNELS.includes(name) || this.#factories.has(name))
      throw new BootError(
        'duplicate_notification_channel',
        `The notification channel "${name}" already exists.`,
        BUILT_IN_NOTIFICATION_CHANNELS.includes(name)
          ? 'mail, database and broadcast are built in; give your channel its own name.'
          : 'Two providers registered the same channel. Keep one of them in bootstrap/providers.ts.',
      )
    if (this.#sealed)
      throw new BootError(
        'notification_channel_after_boot',
        `The notification channel "${name}" was registered after the notification manager was built.`,
        "Register notification channels in a provider's register() method.",
      )
    this.#factories.set(name, factory)
    return this
  }

  /** The registered channels, by name. */
  get factories(): ReadonlyMap<string, NotificationChannelFactory> {
    return this.#factories
  }

  /** Refuse further channels (the app calls this when it builds the manager). */
  seal(): void {
    this.#sealed = true
  }
}

/**
 * The container token for the app's channel registry. Bound when the app is created, so providers
 * can use it in `register()`.
 *
 * @example
 * app.make(NotificationChannelRegistryToken).extend('slack', factory)
 */
export const NotificationChannelRegistryToken: Token<NotificationChannelRegistry> =
  token<NotificationChannelRegistry>('strutvane.notifications.channels')
