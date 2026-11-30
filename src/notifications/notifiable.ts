/**
 * Notifiables: who receives a notification (Laravel's `Notifiable` trait, as an interface plus
 * helpers), and on-demand notifiables (`Notification.route('mail', 'ops@example.com')`).
 *
 * Any object can be notified. Three questions are asked of it:
 *
 * 1. **Who is it?** ({@link notificationKeyOf}): the key the `database` channel stores and the
 *    bell reads by. `notificationKey()` when the object has one; an ORM model needs nothing (its
 *    table name and id, `{ type: 'users', id: '42' }`, like Laravel's morph type). Anything else
 *    is refused: a guessed key (say `{ type: 'user', id }` for every object with an `id`) would let
 *    a team and a user with the same id share one inbox.
 * 2. **Where does a channel reach it?** ({@link routeFor}): `routeNotificationFor(channel)`, else a
 *    `routeNotificationForMail()`-style method, else the channel's default (mail: `email` and
 *    `name`; database: the key).
 * 3. **In which language?** `preferredLocale()`, if the object has it.
 *
 * Models add `notify()` the explicit way (TypeScript mixins would need an `any[]` constructor):
 *
 * ```ts
 * export class User extends Model('users') {
 *   notify(notification: AnyNotification) { return notify(this, notification) }
 *   routeNotificationForMail() { return { address: this.email, name: this.name } }
 * }
 * ```
 *
 * @module
 */
import type { NotificationData } from './data.ts'
import { invalidNotification } from './errors.ts'
import type { NotificationResult } from './manager.ts'
import type { AnyNotification } from './notification.ts'
import { CHANNEL_NAME } from './notification.ts'

/**
 * Who a stored notification belongs to.
 *
 * @example
 * const key: NotifiableKey = { type: 'users', id: '42' }
 */
export interface NotifiableKey {
  /** The kind of notifiable: a table name (`users`) or a name of your choice (`teams`). */
  readonly type: string
  /** Its id, as text. */
  readonly id: string
}

/**
 * Anything that can be notified: a model, a plain record, an on-demand notifiable. Implement the
 * optional {@link NotifiableHooks} to control the key, the routes and the locale.
 *
 * @example
 * const notifiable: Notifiable = user
 */
export type Notifiable = object

/**
 * The optional methods a notifiable may have.
 *
 * @example
 * class Team implements NotifiableHooks {
 *   notificationKey() { return { type: 'teams', id: this.id } }
 *   routeNotificationFor(channel: string) { return channel === 'mail' ? this.billingEmail : undefined }
 * }
 */
export interface NotifiableHooks {
  /**
   * Who this is (required for objects that are not ORM models). The id must be **opaque**: a
   * primary key or a random id, never an email address, phone number or other personal data. It
   * is stored in the `notifications` table, written to logs (`users:42`) and carried in queue jobs
   * and broadcast channel names (`notifications.users.42`), and an address there would leak it and
   * would split an inbox whenever the person changes it.
   */
  notificationKey?(): NotifiableKey
  /** The address of a channel (`mail`: an address, `{ address, name }`, or a list), or `undefined`. */
  routeNotificationFor?(channel: string, notification: AnyNotification): unknown
  /** The language notifications to it are written in. */
  preferredLocale?(): string | undefined
}

/** A valid notifiable type (`users`, `teams`, `App.Team`). */
const KEY_TYPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
/** A valid notifiable id: visible ASCII, at most 64 characters. */
const KEY_ID = /^[\x21-\x7e]{1,64}$/

/**
 * Someone notified by route only (`Notification.route('mail', 'ops@example.com')`): no key, so the
 * `database` channel can't store anything for it.
 *
 * @example
 * await Notification.route('mail', 'ops@example.com').route('slack', '#ops').notify(alert)
 */
export class AnonymousNotifiable {
  readonly #routes = new Map<string, unknown>()
  readonly #send: AnonymousSender | undefined
  #locale: string | undefined

  constructor(send?: AnonymousSender) {
    this.#send = send
  }

  /**
   * Add (or replace) the route of a channel.
   *
   * @example
   * Notification.route('mail', { address: 'ops@example.com', name: 'Ops' })
   */
  route(channel: string, route: unknown): this {
    if (!CHANNEL_NAME.test(channel))
      throw invalidNotification(
        'invalid_route',
        'Channel names are lowercase letters, digits and dashes, such as "mail" or "web-push".',
        { field: 'channel' },
      )
    if (route === undefined || route === null || route === '')
      throw invalidNotification(
        'invalid_route',
        `Give the "${channel}" route a value, such as an address for mail.`,
        { channel },
      )
    this.#routes.set(channel, route)
    return this
  }

  /** Write the notifications in this locale. */
  locale(locale: string): this {
    this.#locale = locale
    return this
  }

  /** The route of a channel, if one was given. */
  routeNotificationFor(channel: string): unknown {
    return this.#routes.get(channel)
  }

  /** The locale given with {@link AnonymousNotifiable.locale}. */
  preferredLocale(): string | undefined {
    return this.#locale
  }

  /** Every route, by channel. */
  get routes(): ReadonlyMap<string, unknown> {
    return this.#routes
  }

  /**
   * Send (or queue) a notification to these routes.
   *
   * @example
   * await Notification.route('mail', 'ops@example.com').notify(DiskAlmostFull.with({ disk: 'data' }))
   */
  notify(notification: AnyNotification): Promise<NotificationResult> {
    return this.#sender().send(this, notification)
  }

  /** Send a notification at once, even if its class is queued. */
  notifyNow(notification: AnyNotification): Promise<NotificationResult> {
    return this.#sender().sendNow(this, notification)
  }

  #sender(): AnonymousSender {
    if (this.#send === undefined)
      throw invalidNotification(
        'invalid_route',
        'This on-demand notifiable is not attached to an app: use Notification.route(…) (the facade) or manager.route(…).',
      )
    return this.#send
  }
}

/**
 * What an {@link AnonymousNotifiable} sends through (the notification manager).
 *
 * @example
 * const sender: AnonymousSender = manager
 */
export interface AnonymousSender {
  send(notifiable: Notifiable, notification: AnyNotification): Promise<NotificationResult>
  sendNow(notifiable: Notifiable, notification: AnyNotification): Promise<NotificationResult>
}

/**
 * The key of a notifiable, `undefined` for an on-demand one, or a `notification_invalid`
 * (`notifiable_key_missing`) error saying how to give it one.
 *
 * @example
 * notificationKeyOf(user) // { type: 'users', id: '42' }
 */
export function notificationKeyOf(notifiable: Notifiable): NotifiableKey | undefined {
  if (notifiable instanceof AnonymousNotifiable) return undefined
  const hooks = notifiable as NotifiableHooks
  if (typeof hooks.notificationKey === 'function') {
    const key: unknown = hooks.notificationKey()
    return checkKey(key)
  }
  const model = modelKey(notifiable)
  if (model !== undefined) return model
  throw invalidNotification(
    'notifiable_key_missing',
    'Notify ORM models, objects with notificationKey() (returning { type, id }), notifiable({ type, id, routes }) or Notification.route(…).',
    { notifiable: notifiable.constructor?.name ?? 'object' },
  )
}

/**
 * `users:42`, or `on-demand` (reports and logs: never an address).
 *
 * @example
 * describeNotifiable(user) // 'users:42'
 */
export function describeNotifiable(key: NotifiableKey | undefined): string {
  return key === undefined ? 'on-demand' : `${key.type}:${key.id}`
}

/**
 * Check a `{ type, id }` key (from `notificationKey()`, a queue job or the session).
 *
 * @example
 * checkKey({ type: 'users', id: 42 }) // { type: 'users', id: '42' }
 */
export function checkKey(key: unknown): NotifiableKey {
  if (typeof key === 'object' && key !== null) {
    const { type, id } = key as { readonly type?: unknown; readonly id?: unknown }
    const text = typeof id === 'number' || typeof id === 'bigint' ? String(id) : id
    if (
      typeof type === 'string' &&
      KEY_TYPE.test(type) &&
      typeof text === 'string' &&
      KEY_ID.test(text)
    )
      return Object.freeze({ type, id: text })
  }
  throw invalidNotification(
    'notifiable_key_missing',
    'A notifiable key is { type, id }: type like "users" (letters, digits, . _ : -, at most 64) and an id of 1 to 64 visible characters.',
  )
}

/** An ORM model's key: its table and id. */
function modelKey(notifiable: object): NotifiableKey | undefined {
  const kind = notifiable.constructor as
    | { readonly '~strutvane.model'?: unknown; readonly table?: unknown }
    | undefined
  if (kind?.['~strutvane.model'] !== true || typeof kind.table !== 'string' || kind.table === '')
    return undefined
  const id: unknown = (notifiable as { readonly id?: unknown }).id
  if (id === undefined || id === null) return undefined
  return checkKey({ type: kind.table, id })
}

/**
 * The route of `channel` for a notifiable, or `undefined` when it has none.
 *
 * @example
 * routeFor(user, 'mail', notification) // { email: 'ada@example.com', name: 'Ada' }
 */
export function routeFor(
  notifiable: Notifiable,
  channel: string,
  notification: AnyNotification,
): unknown {
  const hooks = notifiable as NotifiableHooks & Readonly<Record<string, unknown>>
  if (typeof hooks.routeNotificationFor === 'function') {
    const route: unknown = hooks.routeNotificationFor(channel, notification)
    if (route !== undefined && route !== null) return route
  }
  if (notifiable instanceof AnonymousNotifiable) return undefined
  const specific = hooks[`routeNotificationFor${pascal(channel)}`]
  if (typeof specific === 'function') {
    const route: unknown = specific.call(notifiable, notification)
    if (route !== undefined && route !== null) return route
  }
  if (channel === 'mail') return defaultMailRoute(notifiable)
  return undefined
}

/**
 * The language a notifiable prefers, if it says.
 *
 * @example
 * localeOf(user) // 'hi'
 */
export function localeOf(notifiable: Notifiable): string | undefined {
  const hooks = notifiable as NotifiableHooks
  if (typeof hooks.preferredLocale !== 'function') return undefined
  const locale: unknown = hooks.preferredLocale()
  return typeof locale === 'string' && locale !== '' ? locale : undefined
}

/** Mail's default route: the notifiable's `email` (and `name`), like Laravel's. */
function defaultMailRoute(notifiable: object): unknown {
  const { email, name } = notifiable as { readonly email?: unknown; readonly name?: unknown }
  if (typeof email !== 'string' || email === '') return undefined
  return typeof name === 'string' && name !== '' ? { address: email, name } : email
}

/** `mail` → `Mail`, `web-push` → `WebPush`. */
function pascal(channel: string): string {
  return channel
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join('')
}

/**
 * What {@link notifiable} takes.
 *
 * @example
 * const input: NotifiableInput = { type: 'users', id: '42', routes: { mail: 'ada@example.com' } }
 */
export interface NotifiableInput {
  readonly type: string
  readonly id: string | number
  /** Routes by channel (`{ mail: 'ada@example.com' }`). */
  readonly routes?: Readonly<Record<string, unknown>>
  readonly locale?: string
}

/**
 * A notifiable from plain data, for code without a model (scripts, other ORMs).
 *
 * @example
 * await notify(notifiable({ type: 'users', id: row.id, routes: { mail: row.email } }), alert)
 */
export function notifiable(input: NotifiableInput): Notifiable & NotifiableHooks {
  const key = checkKey({ type: input.type, id: input.id })
  const routes = { ...input.routes }
  return Object.freeze({
    notificationKey: (): NotifiableKey => key,
    routeNotificationFor: (channel: string): unknown =>
      Object.hasOwn(routes, channel) ? routes[channel] : undefined,
    preferredLocale: (): string | undefined => input.locale,
  })
}

/**
 * The plain JSON form of a notifiable for a queue job: its key, or the routes of an on-demand one.
 *
 * @example
 * notifiableReference(user) // { kind: 'key', type: 'users', id: '42' }
 */
export type NotifiableReference =
  | { readonly kind: 'key'; readonly type: string; readonly id: string }
  | { readonly kind: 'routes'; readonly routes: NotificationData; readonly locale?: string }
