/**
 * The `mail` channel: `toMail()` through the app's mail manager.
 *
 * Everything the mail core guarantees applies (addresses validated, CR/LF in any header refused,
 * TLS rules, size limits, credentials never logged); this channel only finds the route, renders a
 * `MailNotification` (or takes any `Mailable` as it is) and sends it. A notifiable without a mail
 * route is skipped (`no_route`), like Laravel's.
 *
 * @module
 */
import type { AddressInput, Recipients } from '../../mail/address.ts'
import type { MailManager } from '../../mail/contract.ts'
import { Mailable } from '../../mail/mailable.ts'
import type { ChannelDelivery, ChannelResult, NotificationChannel } from '../channels.ts'
import { invalidNotification } from '../errors.ts'
import { MailNotification } from '../mail-message.ts'
import { type Notifiable, routeFor } from '../notifiable.ts'
import { type AnyNotification, channelMessage } from '../notification.ts'

/**
 * What the mail channel needs.
 *
 * @example
 * new MailChannel({ mail: () => app.make(MailManagerToken), appName: 'Acme', environment: 'production' })
 */
export interface MailChannelOptions {
  /** The app's mail manager (resolved on first use). */
  readonly mail: () => MailManager
  /** `APP_NAME`, for the default signature. */
  readonly appName: string
  /** `APP_ENV`: `http:` action links are allowed only in local and testing. */
  readonly environment: string
}

/**
 * The mail channel.
 *
 * @example
 * const channel = new MailChannel({ mail: () => manager, appName: 'Acme', environment: 'production' })
 */
export class MailChannel implements NotificationChannel {
  readonly name = 'mail'
  readonly #options: MailChannelOptions

  constructor(options: MailChannelOptions) {
    this.#options = options
  }

  async send(
    notifiable: Notifiable,
    notification: AnyNotification,
    delivery: ChannelDelivery,
  ): Promise<ChannelResult> {
    const route = routeFor(notifiable, 'mail', notification)
    if (route === undefined) return { status: 'skipped', reason: 'no_route' }
    const recipients = mailRecipients(route)
    const message = await channelMessage(notification, 'mail', notifiable, delivery.context)
    const manager = this.#options.mail()
    if (message instanceof MailNotification) {
      const mailable = message.toMailable({
        to: recipients,
        appName: this.#options.appName,
        environment: this.#options.environment,
        fallbackSubject: humanize(delivery.type),
        t: (key, params) => delivery.context.t(key, params),
      })
      await manager.mailer(message.mailerName).send(mailable)
      return { status: 'sent' }
    }
    if (message instanceof Mailable) {
      await manager.to(recipients).send(message)
      return { status: 'sent' }
    }
    throw invalidNotification(
      'invalid_message',
      'toMail() must return a MailNotification or a Mailable.',
      { type: delivery.type, channel: 'mail' },
    )
  }
}

/** A mail route: an address, `{ address | email, name? }`, or a non-empty list of them. */
function mailRecipients(route: unknown): Recipients {
  const items: readonly unknown[] = Array.isArray(route) ? route : [route]
  if (items.length === 0 || items.length > 100 || !items.every(isAddressInput))
    throw invalidNotification(
      'invalid_route',
      'A mail route is an address, { address, name }, { email, name } or a list of them (routeNotificationForMail()).',
      { channel: 'mail' },
    )
  return items as readonly AddressInput[]
}

function isAddressInput(value: unknown): value is AddressInput {
  if (typeof value === 'string') return value !== ''
  if (typeof value !== 'object' || value === null) return false
  const { address, email } = value as { readonly address?: unknown; readonly email?: unknown }
  return typeof address === 'string' || typeof email === 'string'
}

/** `invoice-paid` → `Invoice paid`: the default subject, like Laravel's class-name subject. */
export function humanize(type: string): string {
  const words = type.replace(/[._:-]+/g, ' ').trim()
  return words === '' ? 'Notification' : `${words[0]?.toUpperCase() ?? ''}${words.slice(1)}`
}
