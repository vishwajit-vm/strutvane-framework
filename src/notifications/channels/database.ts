/**
 * The `database` channel: `toDatabase()` into the `notifications` table, what the in-app bell
 * reads.
 *
 * The data is checked before it is stored: plain JSON only, at most `database.max_bytes` of it,
 * and no secret-looking keys (`password`, `token`, `apiKey`…), because stored notifications end up
 * in backups and in the bell's JSON. Link keys (`url`, `link`, `action`, `actionUrl`…) must hold an
 * `http(s)` URL or an app path, never `javascript:` or `data:`, because a bell renders them as
 * hrefs (`checkNotificationLinks`); every other value is text to the UI. The row id is the notification id, so a retried queued
 * delivery writes nothing twice. On-demand notifiables have no inbox: skipped (`on_demand`).
 *
 * @module
 */
import type { ChannelDelivery, ChannelResult, NotificationChannel } from '../channels.ts'
import { checkNotificationData } from '../data.ts'
import { checkNotificationLinks } from '../links.ts'
import type { Notifiable } from '../notifiable.ts'
import { type AnyNotification, channelMessage } from '../notification.ts'
import type { NotificationStore } from '../store.ts'

/**
 * What the database channel needs.
 *
 * @example
 * new DatabaseChannel({ store: () => store, maxBytes: 16_384 })
 */
export interface DatabaseChannelOptions {
  readonly store: () => NotificationStore
  /** The largest stored data in bytes of JSON. */
  readonly maxBytes: number
}

/**
 * The database channel.
 *
 * @example
 * const channel = new DatabaseChannel({ store: () => store, maxBytes: 16_384 })
 */
export class DatabaseChannel implements NotificationChannel {
  readonly name = 'database'
  readonly #options: DatabaseChannelOptions

  constructor(options: DatabaseChannelOptions) {
    this.#options = options
  }

  async send(
    notifiable: Notifiable,
    notification: AnyNotification,
    delivery: ChannelDelivery,
  ): Promise<ChannelResult> {
    if (delivery.notifiable === undefined) return { status: 'skipped', reason: 'on_demand' }
    const message = await channelMessage(notification, 'database', notifiable, delivery.context)
    const { data, json } = checkNotificationData(message, 'toDatabase()', {
      maxBytes: this.#options.maxBytes,
      maxDepth: 8,
    })
    // A bell turns these into hrefs: only http(s) URLs and app paths (see links.ts).
    checkNotificationLinks(data, 'toDatabase()', delivery.context.environment)
    await this.#options.store().insert({
      id: delivery.id,
      type: delivery.type,
      notifiable: delivery.notifiable,
      json,
    })
    return { status: 'sent' }
  }
}
