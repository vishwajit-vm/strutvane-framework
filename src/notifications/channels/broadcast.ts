/**
 * The `broadcast` channel: `toBroadcast()` to the realtime add-on bound to
 * `NotificationBroadcasterToken`, on the private channel `notifications.<type>.<id>`.
 *
 * The framework ships the interface only. Without a broadcaster the channel fails closed with a
 * `BootError` saying what to install, instead of silently dropping the event. The payload is
 * checked like `toDatabase()` data (plain JSON, no secrets, size-limited, link keys only `http(s)`
 * URLs or app paths): it travels to browsers.
 *
 * @module
 */
import { BootError } from '../../foundation/boot-error.ts'
import type { BroadcastMessage, NotificationBroadcaster } from '../broadcast.ts'
import type { ChannelDelivery, ChannelResult, NotificationChannel } from '../channels.ts'
import { checkNotificationData } from '../data.ts'
import { invalidNotification } from '../errors.ts'
import { checkNotificationLinks } from '../links.ts'
import type { Notifiable } from '../notifiable.ts'
import { type AnyNotification, channelMessage } from '../notification.ts'

const EVENT = /^[a-z][a-z0-9._-]{0,63}$/

/**
 * What the broadcast channel needs.
 *
 * @example
 * new BroadcastChannel({ broadcaster: () => undefined, maxBytes: 16_384 })
 */
export interface BroadcastChannelOptions {
  /** The bound broadcaster, or `undefined` when no realtime add-on is installed. */
  readonly broadcaster: () => NotificationBroadcaster | undefined
  readonly maxBytes: number
}

/**
 * The broadcast channel.
 *
 * @example
 * const channel = new BroadcastChannel({ broadcaster: () => hub, maxBytes: 16_384 })
 */
export class BroadcastChannel implements NotificationChannel {
  readonly name = 'broadcast'
  readonly #options: BroadcastChannelOptions

  constructor(options: BroadcastChannelOptions) {
    this.#options = options
  }

  async send(
    notifiable: Notifiable,
    notification: AnyNotification,
    delivery: ChannelDelivery,
  ): Promise<ChannelResult> {
    if (delivery.notifiable === undefined) return { status: 'skipped', reason: 'on_demand' }
    const broadcaster = this.#options.broadcaster()
    if (broadcaster === undefined)
      throw new BootError(
        'notification_broadcaster_not_configured',
        `${delivery.type} is sent through "broadcast", but no realtime add-on is installed.`,
        'Install a realtime add-on that binds NotificationBroadcasterToken, or drop "broadcast" from via().',
      )
    const message = await channelMessage(notification, 'broadcast', notifiable, delivery.context)
    const { data, event } = broadcastMessage(message, delivery.type)
    const checked = checkNotificationData(data, 'toBroadcast().data', {
      maxBytes: this.#options.maxBytes,
      maxDepth: 8,
    })
    // Browsers receive it and a bell turns links into hrefs (see links.ts).
    checkNotificationLinks(checked.data, 'toBroadcast().data', delivery.context.environment)
    await broadcaster.broadcast({
      id: delivery.id,
      type: delivery.type,
      channel: `notifications.${delivery.notifiable.type}.${delivery.notifiable.id}`,
      event,
      data: checked.data,
      notifiable: delivery.notifiable,
      tenantId: delivery.tenantId,
    })
    return { status: 'sent' }
  }
}

function broadcastMessage(
  message: unknown,
  type: string,
): { readonly data: unknown; readonly event: string } {
  if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
    const { data, event } = message as Partial<Record<keyof BroadcastMessage, unknown>>
    if (event === undefined) return { data, event: 'notification.created' }
    if (typeof event === 'string' && EVENT.test(event)) return { data, event }
  }
  throw invalidNotification(
    'invalid_message',
    'toBroadcast() must return { data, event? } with a lowercase event name such as "invoice.paid".',
    { type, channel: 'broadcast' },
  )
}
