/**
 * `Notification`: one kind of notification as a class, Laravel's `Notification` (`via()`,
 * `toMail()`, `toDatabase()`, `toBroadcast()`), and {@link defineNotification}, which builds such a
 * class from a definition object.
 *
 * ```ts
 * export class InvoicePaid extends Notification<{ invoiceId: string }> {
 *   static override readonly type = 'invoice-paid'
 *   override via(): readonly string[] { return ['mail', 'database'] }
 *   override toMail(): MailNotification {
 *     return new MailNotification().subject('Invoice paid').line(`Invoice ${this.data.invoiceId} is paid.`)
 *   }
 *   override toDatabase(): NotificationData { return { invoiceId: this.data.invoiceId } }
 * }
 * await notify(user, new InvoicePaid({ invoiceId: 'inv_1' }))
 * ```
 *
 * **Why data, not constructor fields?** A notification's inputs live in `data`: plain JSON,
 * checked when the notification is created. That is what the queue carries, and the worker rebuilds
 * the notification from its registered **type name** and that data (RFC-0006 §14): nothing in a
 * queue row is ever code. The type name is also what the `notifications.type` column stores and the
 * bell's UI renders by; it is a stable string, never a class name, because minifiers rename classes.
 *
 * **Options live on the class** (`static queue`, `static rateLimit`, `static afterCommit`): they
 * describe the kind of notification. Per send, `.locale('hi')` and `.afterCommit()` adjust one
 * instance.
 *
 * @module
 */
import type { MessageParam } from '../core/messages/format.ts'
import type { Mailable, MaybePromise } from '../mail/mailable.ts'
import type { BroadcastMessage } from './broadcast.ts'
import { checkNotificationData, type NotificationData } from './data.ts'
import { invalidNotification } from './errors.ts'
import type { MailNotification } from './mail-message.ts'
import type { Notifiable } from './notifiable.ts'

/** A valid notification type name: stable, lowercase, at most 128 characters. */
export const NOTIFICATION_TYPE: RegExp = /^[a-z0-9][a-z0-9._:-]{0,127}$/

/** A valid channel name (`mail`, `database`, `slack`, `web-push`). */
export const CHANNEL_NAME: RegExp = /^[a-z][a-z0-9-]{0,31}$/

/**
 * What a channel's message method receives besides the notifiable.
 *
 * @example
 * override toMail(notifiable: Notifiable, ctx: NotificationContext) {
 *   return new MailNotification().subject(ctx.t('invoices.paid'))
 * }
 */
export interface NotificationContext {
  /** The notification id: one per notifiable, shared by its channels, stable across retries. */
  readonly id: string
  /** The channel being delivered (`mail`). */
  readonly channel: string
  /** The locale this notification renders in, if any (`hi`). */
  readonly locale: string | undefined
  /** The app environment (`production`, `local`…). */
  readonly environment: string
  /** Format a catalog message in the notification's locale. */
  t(key: string, params?: Readonly<Record<string, MessageParam | undefined>>): string
}

/**
 * Where a queued notification goes (`static queue`).
 *
 * @example
 * static override readonly queue = { queue: 'notifications', delaySeconds: 60 }
 */
export interface NotificationQueueOptions {
  /** The queue connection (default: the queue's default). */
  readonly connection?: string
  /** The queue name. */
  readonly queue?: string
  /** Wait this long before delivering. */
  readonly delaySeconds?: number
}

/**
 * At most `max` notifications of one type per notifiable every `perSeconds` (`static rateLimit`).
 *
 * @example
 * static override readonly rateLimit = { max: 3, perSeconds: 3600 }
 */
export interface NotificationRateLimit {
  readonly max: number
  readonly perSeconds: number
}

/**
 * The base class of every notification. Override `via()` and the message method of each channel
 * it names (`toMail`, `toDatabase`, `toBroadcast`, or `toSlack`… for add-on channels).
 *
 * @example
 * class Ping extends Notification {
 *   static override readonly type = 'ping'
 *   override via(): readonly string[] { return ['database'] }
 *   override toDatabase(): NotificationData { return { message: 'pong' } }
 * }
 */
export abstract class Notification<TData extends NotificationData = NotificationData> {
  /** The stable type name (`invoice-paid`). Required: set it on every notification class. */
  static readonly type: string = ''
  /** Queue the notification (`notify()` then enqueues it); `false` sends it at once. */
  static readonly queue: NotificationQueueOptions | false = false
  /** A per-notifiable limit for this type; none by default. */
  static readonly rateLimit: NotificationRateLimit | undefined = undefined
  /** Send only after the surrounding database transaction commits (default: the app's setting). */
  static readonly afterCommit: boolean | undefined = undefined

  /**
   * The notification's inputs: plain JSON (checked, copied and frozen on construction). Describe
   * it with a `type` (`{ invoiceId: string }`), not an `interface`: TypeScript gives only type
   * literals the implicit index signature plain JSON data needs.
   */
  readonly data: Readonly<TData>
  #locale: string | undefined
  #afterCommit: boolean | undefined

  constructor(data: TData) {
    const checked = checkNotificationData(data, 'data')
    this.data = deepFreeze(JSON.parse(checked.json) as Readonly<TData>)
  }

  /** The channels for this notifiable (`['mail', 'database']`). */
  abstract via(notifiable: Notifiable): MaybePromise<readonly string[]>

  /** The mail (`mail` channel): a {@link MailNotification} or any `Mailable`. */
  toMail?(
    notifiable: Notifiable,
    ctx: NotificationContext,
  ): MaybePromise<MailNotification | Mailable>

  /** What the `database` channel stores and the bell shows: plain JSON. */
  toDatabase?(notifiable: Notifiable, ctx: NotificationContext): MaybePromise<NotificationData>

  /** What the `broadcast` channel publishes. */
  toBroadcast?(notifiable: Notifiable, ctx: NotificationContext): MaybePromise<BroadcastMessage>

  /** Return `false` to skip one channel for one notifiable (checked just before delivery). */
  shouldSend?(notifiable: Notifiable, channel: string): MaybePromise<boolean>

  /**
   * The message for `channel`: the `to<Channel>` method (`toMail`, `toWebPush` for `web-push`), or
   * `undefined` when the class has none. Channels call this through {@link channelMessage}.
   *
   * @example
   * await notification.messageFor('database', user, ctx) // what toDatabase() returned
   */
  messageFor(channel: string, notifiable: Notifiable, ctx: NotificationContext): unknown {
    if (!CHANNEL_NAME.test(channel)) return undefined
    const method = (this as unknown as Readonly<Record<string, unknown>>)[methodName(channel)]
    return typeof method === 'function' ? method.call(this, notifiable, ctx) : undefined
  }

  /**
   * Render this notification in `locale` (wins over the notifiable's preferred locale).
   *
   * @example
   * await notify(user, InvoicePaid.with(data).locale('hi'))
   */
  locale(locale: string): this {
    if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(locale))
      throw invalidNotification(
        'invalid_message',
        'A locale is a BCP 47 tag such as "en", "hi" or "pt-BR".',
        { field: 'locale' },
      )
    this.#locale = locale
    return this
  }

  /**
   * Send this one only after the surrounding transaction commits (`false` turns the class's
   * default off).
   *
   * @example
   * await transaction(async () => { await order.save(); await notify(user, OrderPlaced.with(data).afterCommit()) })
   */
  afterCommit(enabled = true): this {
    this.#afterCommit = enabled
    return this
  }

  /** The locale set with {@link Notification.locale}, if any. */
  get chosenLocale(): string | undefined {
    return this.#locale
  }

  /** The afterCommit choice of this instance, else of its class (`undefined`: the app's). */
  get deliversAfterCommit(): boolean | undefined {
    return this.#afterCommit ?? classOf(this).afterCommit
  }

  /** The stable type name, checked: a missing or malformed one is a clear error. */
  get notificationType(): string {
    return notificationTypeOf(classOf(this))
  }
}

/**
 * Any notification, whatever its data.
 *
 * @example
 * function log(notification: AnyNotification): void { … }
 */
export type AnyNotification = Notification<NotificationData>

/**
 * The class-level options every notification class has (`static type`, `queue`, …).
 *
 * @example
 * const statics: NotificationStatics = InvoicePaid
 */
export interface NotificationStatics {
  readonly type: string
  readonly queue: NotificationQueueOptions | false
  readonly rateLimit: NotificationRateLimit | undefined
  readonly afterCommit: boolean | undefined
}

/**
 * A notification class (what `register()` and the fake's assertions take).
 *
 * @example
 * const kind: NotificationClass<InvoicePaid> = InvoicePaid
 */
export type NotificationClass<TNotification extends AnyNotification = AnyNotification> =
  (abstract new (...args: never[]) => TNotification) & NotificationStatics

/**
 * A notification class whose constructor takes the data (what `defineNotification` returns).
 *
 * @example
 * const rebuilt = new kind({ invoiceId: 'inv_1' })
 */
export type ConstructibleNotification<TData extends NotificationData = NotificationData> = (new (
  data: TData,
) => Notification<TData>) &
  NotificationStatics

/** The class of a notification instance. */
export function classOf(notification: AnyNotification): NotificationClass {
  return notification.constructor as NotificationClass
}

/**
 * The checked type name of a notification class.
 *
 * @example
 * notificationTypeOf(InvoicePaid) // 'invoice-paid'
 */
export function notificationTypeOf(kind: {
  readonly type?: unknown
  readonly name: string
}): string {
  const type = kind.type
  if (typeof type !== 'string' || type === '')
    throw invalidNotification(
      'type_missing',
      `Give ${kind.name || 'the notification class'} a stable type name: static override readonly type = 'invoice-paid'.`,
      { class: kind.name || 'anonymous' },
    )
  if (!NOTIFICATION_TYPE.test(type))
    throw invalidNotification(
      'invalid_type',
      'A notification type is lowercase letters, digits and . _ : - (at most 128), such as "invoice-paid".',
      { class: kind.name || 'anonymous' },
    )
  return type
}

/**
 * The message a notification gives for a channel (`toMail()`, `toSlack()`…), or a
 * `notification_invalid` (`message_missing`) error naming the method to add. Add-on channels use it.
 *
 * @example
 * const message = await channelMessage(notification, 'slack', notifiable, ctx)
 */
export async function channelMessage(
  notification: AnyNotification,
  channel: string,
  notifiable: Notifiable,
  ctx: NotificationContext,
): Promise<unknown> {
  const message: unknown = await notification.messageFor(channel, notifiable, ctx)
  if (message === undefined || message === null)
    throw invalidNotification(
      'message_missing',
      `${notification.notificationType} is sent through "${channel}" but has no ${methodName(channel)}() (or it returned nothing). Add the method, or drop "${channel}" from via().`,
      { type: notification.notificationType, channel },
    )
  return message
}

/** `mail` → `toMail`, `web-push` → `toWebPush`. */
function methodName(channel: string): string {
  return `to${channel
    .split('-')
    .map((part) => (part === '' ? '' : `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`))
    .join('')}`
}

function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

/**
 * What {@link defineNotification} takes: the type name, `via` and the message functions, which
 * receive the data as their second argument.
 *
 * @example
 * const definition: NotificationDefinition<{ id: string }> = { type: 'ping', via: () => ['database'], toDatabase: (n, data) => data }
 */
export interface NotificationDefinition<TData extends NotificationData> {
  readonly type: string
  via(notifiable: Notifiable, data: Readonly<TData>): MaybePromise<readonly string[]>
  toMail?(
    notifiable: Notifiable,
    data: Readonly<TData>,
    ctx: NotificationContext,
  ): MaybePromise<MailNotification | Mailable>
  toDatabase?(
    notifiable: Notifiable,
    data: Readonly<TData>,
    ctx: NotificationContext,
  ): MaybePromise<NotificationData>
  toBroadcast?(
    notifiable: Notifiable,
    data: Readonly<TData>,
    ctx: NotificationContext,
  ): MaybePromise<BroadcastMessage>
  /** Messages for add-on channels, by channel name (`{ slack: (n, data) => … }`). */
  readonly messages?: Readonly<
    Record<
      string,
      (notifiable: Notifiable, data: Readonly<TData>, ctx: NotificationContext) => unknown
    >
  >
  shouldSend?(notifiable: Notifiable, channel: string, data: Readonly<TData>): MaybePromise<boolean>
  readonly queue?: NotificationQueueOptions | false
  readonly rateLimit?: NotificationRateLimit
  readonly afterCommit?: boolean
}

/**
 * The class {@link defineNotification} returns: construct it with the data, or call `with(data)`.
 *
 * @example
 * const notification = InvoicePaid.with({ invoiceId: 'inv_1' })
 */
export interface DefinedNotification<TData extends NotificationData>
  extends ConstructibleNotification<TData> {
  /** `new this(data)`, Laravel-style: `InvoicePaid.with({ invoiceId })`. */
  with(data: TData): Notification<TData>
}

/**
 * Define a notification without writing a class. The result *is* a notification class, so
 * `register()`, the fake's assertions and the queue treat both forms alike.
 *
 * @example
 * export const InvoicePaid = defineNotification<{ invoiceId: string }>({
 *   type: 'invoice-paid',
 *   via: () => ['database'],
 *   toDatabase: (notifiable, data) => ({ invoiceId: data.invoiceId }),
 * })
 * await notify(user, InvoicePaid.with({ invoiceId: 'inv_1' }))
 */
export function defineNotification<TData extends NotificationData>(
  definition: NotificationDefinition<TData>,
): DefinedNotification<TData> {
  notificationTypeOf({ type: definition.type, name: definition.type })
  const own = (channel: string) => {
    if (channel === 'mail') return definition.toMail
    if (channel === 'database') return definition.toDatabase
    if (channel === 'broadcast') return definition.toBroadcast
    return definition.messages !== undefined && Object.hasOwn(definition.messages, channel)
      ? definition.messages[channel]
      : undefined
  }
  class Defined extends Notification<TData> {
    static override readonly type: string = definition.type
    static override readonly queue: NotificationQueueOptions | false = definition.queue ?? false
    static override readonly rateLimit: NotificationRateLimit | undefined = definition.rateLimit
    static override readonly afterCommit: boolean | undefined = definition.afterCommit

    static with(data: TData): Notification<TData> {
      return new Defined(data)
    }

    override via(notifiable: Notifiable): MaybePromise<readonly string[]> {
      return definition.via(notifiable, this.data)
    }

    override messageFor(
      channel: string,
      notifiable: Notifiable,
      ctx: NotificationContext,
    ): unknown {
      const render = own(channel)
      return render === undefined ? undefined : render(notifiable, this.data, ctx)
    }

    override shouldSend(notifiable: Notifiable, channel: string): MaybePromise<boolean> {
      return definition.shouldSend === undefined
        ? true
        : definition.shouldSend(notifiable, channel, this.data)
    }
  }
  Object.defineProperty(Defined, 'name', { value: pascalName(definition.type) })
  return Defined
}

/** `invoice-paid` → `InvoicePaid` (the class name in errors and the fake's messages). */
function pascalName(type: string): string {
  return type
    .split(/[^a-z0-9]+/)
    .map((part) => (part === '' ? '' : `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`))
    .join('')
}
