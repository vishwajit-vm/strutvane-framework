/**
 * The notification manager: Laravel's `ChannelManager` behind the `Notification` facade and the
 * `notify()` helper. It resolves channels per notifiable, applies `afterCommit`, the rate limit and
 * the locale, delivers each channel independently (or hands each to the queue), and reports what
 * happened.
 *
 * **Independent channels.** A notifiable's channels are delivered one after another; one failing
 * channel never stops the others or the next notifiable. When anything failed, `send()` throws
 * `notification_delivery_failed` *after* everything was tried, with every report and the causes,
 * so a caller can see exactly which deliveries happened.
 *
 * **What is logged:** type, channel, notification id, notifiable key and status. Never data,
 * addresses or a channel's reply.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import type { CacheStore } from '../cache/contract.ts'
import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import type { Container } from '../core/container.ts'
import { type Token, token } from '../core/container.ts'
import { currentContext, runWithContext } from '../core/context.ts'
import type { Messages } from '../core/messages/catalog.ts'
import { currentTenant, runWithTenant } from '../database/orm/tenancy.ts'
import { BootError } from '../foundation/boot-error.ts'
import type { MailManager } from '../mail/contract.ts'
import type { NotificationBroadcaster } from './broadcast.ts'
import { BroadcastChannel } from './channels/broadcast.ts'
import { DatabaseChannel } from './channels/database.ts'
import { MailChannel } from './channels/mail.ts'
import type {
  ChannelDelivery,
  NotificationChannel,
  NotificationChannelFactory,
} from './channels.ts'
import type { ResolvedNotificationsConfig } from './config.ts'
import { checkNotificationData, type NotificationData } from './data.ts'
import {
  type ChannelOutcome,
  invalidNotification,
  NotificationError,
  type NotificationReport,
} from './errors.ts'
import { NotificationFake } from './fake.ts'
import {
  AnonymousNotifiable,
  checkKey,
  describeNotifiable,
  localeOf,
  type Notifiable,
  type NotifiableKey,
  type NotifiableReference,
  notificationKeyOf,
} from './notifiable.ts'
import {
  type AnyNotification,
  CHANNEL_NAME,
  classOf,
  type NotificationClass,
  type NotificationContext,
  type NotificationQueueOptions,
  notificationTypeOf,
} from './notification.ts'
import type { NotifiableLoader, NotificationQueue, QueuedNotification } from './queue.ts'
import type { NotificationStore } from './store.ts'

/**
 * What `send()` and `sendNow()` return.
 *
 * @example
 * const { deferred, reports } = await Notification.send(user, alert)
 */
export interface NotificationResult {
  /** `true` when the send waits for the surrounding transaction to commit (`afterCommit`). */
  readonly deferred: boolean
  /** One report per notifiable (empty while deferred). */
  readonly reports: readonly NotificationReport[]
}

/**
 * The notification manager (`NotificationManagerToken`), the `Notification` facade's service.
 *
 * @example
 * await app.make(NotificationManagerToken).send([alice, bob], InvoicePaid.with({ invoiceId: 'inv_1' }))
 */
export interface NotificationManager {
  /** Send, or queue when the notification's class is queued. */
  send(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
  ): Promise<NotificationResult>
  /** Send at once (never queued); `channels` replaces what `via()` says. */
  sendNow(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
    channels?: readonly string[],
  ): Promise<NotificationResult>
  /** An on-demand notifiable: `route('mail', 'ops@example.com').notify(alert)`. */
  route(channel: string, route: unknown): AnonymousNotifiable
  /** Record instead of delivering (tests). */
  fake(): NotificationFake
  /** Notification classes a queue worker may rebuild by type name. */
  register(...kinds: readonly NotificationClass[]): void
  /** How a worker loads a notifiable of `type` (`users`) by id. */
  resolveNotifiablesUsing(type: string, loader: NotifiableLoader): void
  /** Deliver one queued job (the queue's `strutvane.notification.send` job calls this). */
  deliverQueued(job: unknown): Promise<NotificationReport>
  /** A channel by name (built-in or an add-on's). */
  channel(name: string): NotificationChannel
  /** The `database` channel's store (the bell API reads it). */
  readonly store: NotificationStore
}

/**
 * The container token for the notification manager.
 *
 * @example
 * app.make(NotificationManagerToken).route('mail', 'ops@example.com')
 */
export const NotificationManagerToken: Token<NotificationManager> =
  token<NotificationManager>('strutvane.notifications')

/**
 * Domain events the manager emits (`notification.sent`, `notification.failed`).
 *
 * @example
 * const emit: NotificationEvents = async (type, payload, tenantId) => bus.emit(type, payload, { tenantId })
 */
export type NotificationEvents = (
  type: 'notification.sent' | 'notification.failed',
  payload: Readonly<Record<string, string | null>>,
  tenantId: string | undefined,
) => Promise<void>

/**
 * What {@link NotificationManagerImpl} needs.
 *
 * @example
 * new NotificationManagerImpl({ config, environment: 'testing', appName: 'Acme', logger, clock, messages, container, channels: new Map(), mail: () => mailManager, store, transactions: () => undefined, queue: () => undefined, broadcaster: () => undefined, rateLimits: () => cache })
 */
export interface NotificationManagerOptions {
  readonly config: ResolvedNotificationsConfig
  readonly environment: string
  readonly appName: string
  readonly logger: Logger
  readonly clock: Clock
  /** The app's messages (catalog texts of notification mails, `ctx.t()`). */
  readonly messages: Messages
  readonly container: Container
  /** Add-on channels by name. */
  readonly channels: ReadonlyMap<string, NotificationChannelFactory>
  readonly mail: () => MailManager
  readonly store: NotificationStore
  /**
   * The app's connection, for `afterCommit` (`undefined`: no database). Its `afterCommit` must run
   * each callback in the async context it was queued in (tenant, request context, locale), as
   * `Connection.afterCommit` does; the manager refuses to send a deferred notification that comes
   * back in another tenant context (`context_lost`).
   */
  readonly transactions: () =>
    | {
        inTransaction(): boolean
        afterCommit(callback: () => Promise<void>): Promise<void>
      }
    | undefined
  readonly queue: () => NotificationQueue | undefined
  readonly broadcaster: () => NotificationBroadcaster | undefined
  /** Where rate limits count (the app's rate-limit store). */
  readonly rateLimits: () => CacheStore
  readonly events?: NotificationEvents
  /** Notification ids (default: crypto-random UUIDs). */
  readonly ids?: () => string
}

const LOCALE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/

/**
 * The manager.
 *
 * @example
 * const manager = new NotificationManagerImpl(options)
 */
export class NotificationManagerImpl implements NotificationManager {
  readonly #options: NotificationManagerOptions
  readonly #channels = new Map<string, NotificationChannel>()
  readonly #kinds = new Map<string, NotificationClass>()
  readonly #loaders = new Map<string, NotifiableLoader>()
  #fake: NotificationFake | undefined

  constructor(options: NotificationManagerOptions) {
    this.#options = options
  }

  get store(): NotificationStore {
    return this.#options.store
  }

  send(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
  ): Promise<NotificationResult> {
    return this.#start(notifiables, notification, 'auto', undefined)
  }

  sendNow(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
    channels?: readonly string[],
  ): Promise<NotificationResult> {
    return this.#start(notifiables, notification, 'now', channels)
  }

  route(channel: string, route: unknown): AnonymousNotifiable {
    return new AnonymousNotifiable(this).route(channel, route)
  }

  fake(): NotificationFake {
    this.#fake = new NotificationFake()
    return this.#fake
  }

  register(...kinds: readonly NotificationClass[]): void {
    for (const kind of kinds) {
      const type = notificationTypeOf(kind)
      const existing = this.#kinds.get(type)
      if (existing !== undefined && existing !== kind)
        throw new BootError(
          'duplicate_notification_type',
          `Two notification classes use the type "${type}" (${existing.name} and ${kind.name}).`,
          'Give each notification class its own static type: the queue rebuilds notifications by it.',
        )
      this.#kinds.set(type, kind)
    }
  }

  resolveNotifiablesUsing(type: string, loader: NotifiableLoader): void {
    checkKey({ type, id: 'x' })
    this.#loaders.set(type, loader)
  }

  channel(name: string): NotificationChannel {
    const existing = this.#channels.get(name)
    if (existing !== undefined) return existing
    const created = this.#createChannel(name)
    this.#channels.set(name, created)
    return created
  }

  async deliverQueued(job: unknown): Promise<NotificationReport> {
    const checked = checkJob(job)
    const kind = this.#kinds.get(checked.type)
    if (kind === undefined)
      throw invalidNotification(
        'unknown_notification',
        `A queued notification has the type "${checked.type}", which no provider registered. Call app.make(NotificationManagerToken).register(YourNotification) in a provider.`,
        { type: checked.type },
      )
    // Only registered classes are ever constructed; the data was checked above (and is again).
    const notification = new (kind as unknown as new (data: NotificationData) => AnyNotification)(
      checked.data,
    )
    if (checked.locale !== undefined) notification.locale(checked.locale)
    const work = async (): Promise<NotificationReport> => {
      const reference = checked.notifiable
      let notifiable: Notifiable
      let key: NotifiableKey | undefined
      if (reference.kind === 'routes') {
        const anonymous = new AnonymousNotifiable(this)
        for (const [channel, route] of Object.entries(reference.routes))
          anonymous.route(channel, route)
        if (reference.locale !== undefined) anonymous.locale(reference.locale)
        notifiable = anonymous
      } else {
        key = { type: reference.type, id: reference.id }
        const found = await this.#load(key)
        if (found === undefined)
          return {
            id: checked.id,
            notifiable: describeNotifiable(key),
            channels: [
              { channel: checked.channel, status: 'skipped', reason: 'notifiable_missing' },
            ],
          }
        notifiable = found
      }
      const outcome = await this.#deliver(notifiable, notification, checked.channel, {
        id: checked.id,
        key,
        locale: this.#locale(notification, notifiable),
        rethrow: true,
      })
      return { id: checked.id, notifiable: describeNotifiable(key), channels: [outcome.outcome] }
    }
    return checked.tenantId === undefined ? work() : runWithTenant(checked.tenantId, work)
  }

  async #start(
    notifiables: Notifiable | readonly Notifiable[],
    notification: AnyNotification,
    mode: 'auto' | 'now',
    channels: readonly string[] | undefined,
  ): Promise<NotificationResult> {
    const list: readonly Notifiable[] = Array.isArray(notifiables)
      ? notifiables
      : [notifiables as Notifiable]
    // Checked before anything is delivered: a bad type or notifiable fails the whole send.
    const type = notification.notificationType
    const keyed = list.map((notifiable) => ({ notifiable, key: notificationKeyOf(notifiable) }))
    if (channels !== undefined) checkChannels(channels, type)
    const afterCommit = notification.deliversAfterCommit ?? this.#options.config.afterCommit
    const transactions = afterCommit ? this.#options.transactions() : undefined
    if (transactions?.inTransaction() === true) {
      // The deferred send must run as the tenant (and with the locale) of this call, not of
      // whoever opened the transaction: the row, the events, a queued job's tenantId and the
      // rate-limit bucket all read the tenant at dispatch. The connection runs the callback in
      // the context it was queued in; if a `transactions` implementation does not, fail closed
      // instead of delivering into another tenant.
      const tenant = currentTenant()
      await transactions.afterCommit(async () => {
        if (currentTenant() !== tenant)
          throw invalidNotification(
            'context_lost',
            `${type} was deferred until the commit, but the commit callback ran in another tenant context, so it was not sent. The afterCommit() of the "transactions" option must run callbacks in the async context they were queued in (Connection.afterCommit does).`,
            { type },
          )
        await this.#dispatch(keyed, notification, mode, channels)
      })
      return { deferred: true, reports: [] }
    }
    return this.#dispatch(keyed, notification, mode, channels)
  }

  async #dispatch(
    keyed: readonly { readonly notifiable: Notifiable; readonly key: NotifiableKey | undefined }[],
    notification: AnyNotification,
    mode: 'auto' | 'now',
    only: readonly string[] | undefined,
  ): Promise<NotificationResult> {
    const type = notification.notificationType
    const queued = mode === 'auto' && classOf(notification).queue !== false
    const reports: NotificationReport[] = []
    const failures: unknown[] = []
    for (const { notifiable, key } of keyed) {
      const id = this.#newId()
      const channels = only ?? checkChannels(await notification.via(notifiable), type)
      const locale = this.#locale(notification, notifiable)
      if (this.#fake !== undefined) {
        this.#fake.record({ id, notifiable, notification, channels, queued })
        reports.push({
          id,
          notifiable: describeNotifiable(key),
          channels: channels.map((channel) => ({ channel, status: queued ? 'queued' : 'sent' })),
        })
        continue
      }
      for (const channel of channels) this.channel(channel)
      if (!(await this.#allowed(notification, notifiable, key))) {
        this.#options.logger.info('notification rate limited', {
          module: 'notifications',
          type,
          id,
          notifiable: describeNotifiable(key),
        })
        reports.push({
          id,
          notifiable: describeNotifiable(key),
          channels: channels.map((channel) => ({ channel, status: 'rate_limited' })),
        })
        continue
      }
      const outcomes: ChannelOutcome[] = []
      for (const channel of channels) {
        if (queued) {
          await this.#enqueue(notifiable, notification, channel, { id, key, locale })
          outcomes.push({ channel, status: 'queued' })
          continue
        }
        const delivered = await this.#deliver(notifiable, notification, channel, {
          id,
          key,
          locale,
          rethrow: false,
        })
        outcomes.push(delivered.outcome)
        if (delivered.error !== undefined) failures.push(delivered.error)
      }
      reports.push({ id, notifiable: describeNotifiable(key), channels: outcomes })
    }
    if (failures.length > 0) {
      const failed = reports.flatMap((report) =>
        report.channels.filter((outcome) => outcome.status === 'failed'),
      )
      throw new NotificationError(
        'notification_delivery_failed',
        'channel_failed',
        `${failed.length} delivery(ies) of ${type} failed (${failed.map((outcome) => `${outcome.channel}: ${outcome.reason ?? 'error'}`).join(', ')}); the other channels were delivered. See error.reports and error.cause.`,
        {
          params: { type, failed: failed.length },
          reports,
          cause: failures.length === 1 ? failures[0] : new AggregateError(failures),
        },
      )
    }
    return { deferred: false, reports }
  }

  /** Deliver one channel; failures are recorded (or rethrown for queued deliveries). */
  async #deliver(
    notifiable: Notifiable,
    notification: AnyNotification,
    channel: string,
    target: {
      readonly id: string
      readonly key: NotifiableKey | undefined
      readonly locale: string | undefined
      readonly rethrow: boolean
    },
  ): Promise<{ readonly outcome: ChannelOutcome; readonly error?: unknown }> {
    const type = notification.notificationType
    const tenantId = currentTenant()
    const context: NotificationContext = {
      id: target.id,
      channel,
      locale: target.locale,
      environment: this.#options.environment,
      t: (key, params) =>
        this.#options.messages.format(
          key,
          params,
          target.locale === undefined ? undefined : { locale: target.locale },
        ),
    }
    const delivery: ChannelDelivery = {
      id: target.id,
      type,
      notifiable: target.key,
      tenantId,
      context,
    }
    const fields = {
      module: 'notifications',
      type,
      channel,
      id: target.id,
      notifiable: describeNotifiable(target.key),
    }
    const run = async (): Promise<ChannelOutcome> => {
      if (
        notification.shouldSend !== undefined &&
        !(await notification.shouldSend(notifiable, channel))
      )
        return { channel, status: 'skipped', reason: 'should_send' }
      const result = await this.channel(channel).send(notifiable, notification, delivery)
      return result.status === 'sent'
        ? { channel, status: 'sent' }
        : { channel, status: 'skipped', reason: result.reason }
    }
    try {
      const outcome = await (target.locale === undefined
        ? run()
        : runWithContext({ locale: target.locale }, run))
      this.#options.logger.info(`notification ${outcome.status}`, {
        ...fields,
        status: outcome.status,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      })
      if (outcome.status === 'sent') await this.#emit('notification.sent', fields, tenantId)
      return { outcome }
    } catch (error) {
      const code = errorCode(error)
      this.#options.logger.warn('notification failed', { ...fields, status: 'failed', code })
      await this.#emit('notification.failed', { ...fields, code }, tenantId)
      if (target.rethrow) throw error
      return { outcome: { channel, status: 'failed', reason: code }, error }
    }
  }

  async #enqueue(
    notifiable: Notifiable,
    notification: AnyNotification,
    channel: string,
    target: {
      readonly id: string
      readonly key: NotifiableKey | undefined
      readonly locale: string | undefined
    },
  ): Promise<void> {
    const queue = this.#options.queue()
    const type = notification.notificationType
    if (queue === undefined)
      throw new BootError(
        'notification_queue_not_configured',
        `${type} is queued (static queue), but no queue is configured.`,
        'An Application binds NotificationQueueToken to its queue at boot; a manager built on its own needs a NotificationQueueToken binding (or its queue option). Otherwise set static queue = false, or use sendNow().',
      )
    let reference: NotifiableReference
    if (target.key === undefined) {
      const routes = Object.fromEntries(
        notifiable instanceof AnonymousNotifiable ? notifiable.routes : new Map(),
      )
      const checked = checkNotificationData(routes, 'routes')
      reference = {
        kind: 'routes',
        routes: checked.data,
        ...(target.locale === undefined ? {} : { locale: target.locale }),
      }
    } else {
      if (!this.#loaders.has(target.key.type))
        throw invalidNotification(
          'notifiable_unresolved',
          `${type} is queued for a "${target.key.type}" notifiable, but no loader is registered: call manager.resolveNotifiablesUsing('${target.key.type}', (id) => …) in a provider.`,
          { type, notifiable: target.key.type },
        )
      reference = { kind: 'key', type: target.key.type, id: target.key.id }
    }
    if (!this.#kinds.has(type)) this.register(classOf(notification))
    const tenantId = currentTenant()
    const job: QueuedNotification = {
      id: target.id,
      type,
      data: notification.data,
      channel,
      notifiable: reference,
      ...(target.locale === undefined ? {} : { locale: target.locale }),
      ...(tenantId === undefined ? {} : { tenantId }),
      afterCommit: notification.deliversAfterCommit ?? this.#options.config.afterCommit,
      options: queueOptions(classOf(notification).queue),
    }
    await queue.enqueue(job)
    this.#options.logger.info('notification queued', {
      module: 'notifications',
      type,
      channel,
      id: target.id,
      notifiable: describeNotifiable(target.key),
    })
  }

  async #load(key: NotifiableKey): Promise<Notifiable | undefined> {
    const loader = this.#loaders.get(key.type)
    if (loader === undefined)
      throw invalidNotification(
        'notifiable_unresolved',
        `No loader is registered for "${key.type}" notifiables: call manager.resolveNotifiablesUsing('${key.type}', (id) => …) in a provider.`,
        { notifiable: key.type },
      )
    const found = await loader(key.id)
    if (found === undefined) return undefined
    const actual = notificationKeyOf(found)
    // The loader must return the notifiable the job names, never another one.
    if (actual === undefined || actual.type !== key.type || actual.id !== key.id)
      throw invalidNotification(
        'notifiable_unresolved',
        `The "${key.type}" loader returned a different notifiable than the one asked for; return the record with that id, or undefined.`,
        { notifiable: key.type },
      )
    return found
  }

  /** Under the limit (counted), or `false` when this notifiable had enough of this type. */
  async #allowed(
    notification: AnyNotification,
    notifiable: Notifiable,
    key: NotifiableKey | undefined,
  ): Promise<boolean> {
    const limit = classOf(notification).rateLimit
    if (limit === undefined) return true
    if (
      !Number.isSafeInteger(limit.max) ||
      limit.max < 1 ||
      !Number.isSafeInteger(limit.perSeconds) ||
      limit.perSeconds < 1
    )
      throw invalidNotification(
        'invalid_message',
        'static rateLimit is { max, perSeconds } with whole numbers of at least 1.',
        { type: notification.notificationType },
      )
    const who =
      key === undefined
        ? `routes:${createHash('sha256')
            .update(
              JSON.stringify(
                notifiable instanceof AnonymousNotifiable ? [...notifiable.routes.entries()] : [],
              ),
            )
            .digest('hex')}`
        : `${key.type}:${key.id}`
    const bucket = `notify:${currentTenant() ?? '-'}:${notification.notificationType}:${who}`
    const count = await this.#options.rateLimits().increment(bucket, 1, limit.perSeconds)
    return count <= limit.max
  }

  #locale(notification: AnyNotification, notifiable: Notifiable): string | undefined {
    const locale =
      notification.chosenLocale ?? localeOf(notifiable) ?? currentContext()?.locale ?? undefined
    return locale !== undefined && LOCALE.test(locale) ? locale : undefined
  }

  async #emit(
    type: 'notification.sent' | 'notification.failed',
    fields: Readonly<Record<string, string>>,
    tenantId: string | undefined,
  ): Promise<void> {
    const emit = this.#options.events
    if (emit === undefined) return
    const { module: _module, ...payload } = fields
    try {
      await emit(type, payload, tenantId)
    } catch (error) {
      // A listener must never turn a delivered notification into a failed send.
      this.#options.logger.warn('notification event listener failed', {
        module: 'notifications',
        event: type,
        code: errorCode(error),
      })
    }
  }

  #createChannel(name: string): NotificationChannel {
    const options = this.#options
    if (name === 'mail')
      return new MailChannel({
        mail: options.mail,
        appName: options.appName,
        environment: options.environment,
      })
    if (name === 'database')
      return new DatabaseChannel({ store: () => options.store, maxBytes: options.config.maxBytes })
    if (name === 'broadcast')
      return new BroadcastChannel({
        broadcaster: options.broadcaster,
        maxBytes: options.config.maxBytes,
      })
    const factory = options.channels.get(name)
    if (factory === undefined)
      throw new BootError(
        'unknown_notification_channel',
        `No notification channel is called "${name}".`,
        'Built in: mail, database, broadcast. Add-on channels register with NotificationChannelRegistryToken in a provider.',
      )
    return factory({
      container: options.container,
      environment: options.environment,
      logger: options.logger,
      clock: options.clock,
    })
  }

  #newId(): string {
    return (this.#options.ids ?? randomUUID)()
  }
}

function queueOptions(queue: NotificationQueueOptions | false): NotificationQueueOptions {
  return queue === false ? {} : { ...queue }
}

/** `via()`'s result, checked: a list of known-looking channel names, without duplicates. */
function checkChannels(channels: unknown, type: string): readonly string[] {
  if (
    !Array.isArray(channels) ||
    !channels.every((channel) => typeof channel === 'string' && CHANNEL_NAME.test(channel))
  )
    throw invalidNotification(
      'invalid_channels',
      `${type}: via() must return a list of channel names such as ['mail', 'database'].`,
      { type },
    )
  return [...new Set(channels as readonly string[])]
}

/** A stable code for logs and reports: the error's code, never its message. */
function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code
    if (typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return code
    const name = (error as { readonly name?: unknown }).name
    if (typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name)) return name
  }
  return 'error'
}

/** A queued job, checked field by field (it comes back from storage). */
function checkJob(job: unknown): QueuedNotification {
  const bad = (field: string) =>
    invalidNotification(
      'invalid_queued_job',
      `The queued notification's ${field} is missing or malformed; it was not written by this framework version.`,
      { field },
    )
  if (typeof job !== 'object' || job === null || Array.isArray(job)) throw bad('job')
  const record = job as Readonly<Record<string, unknown>>
  const { id, type, channel, locale, tenantId, afterCommit } = record
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw bad('id')
  if (typeof type !== 'string') throw bad('type')
  notificationTypeOf({ type, name: type })
  if (typeof channel !== 'string' || !CHANNEL_NAME.test(channel)) throw bad('channel')
  if (locale !== undefined && (typeof locale !== 'string' || !LOCALE.test(locale)))
    throw bad('locale')
  if (tenantId !== undefined && typeof tenantId !== 'string') throw bad('tenantId')
  if (typeof afterCommit !== 'boolean') throw bad('afterCommit')
  const data = checkNotificationData(record['data'], 'data').data
  const notifiable = checkReference(record['notifiable'], bad)
  const options = record['options']
  if (typeof options !== 'object' || options === null || Array.isArray(options))
    throw bad('options')
  return {
    id,
    type,
    data,
    channel,
    notifiable,
    ...(locale === undefined ? {} : { locale }),
    ...(tenantId === undefined ? {} : { tenantId }),
    afterCommit,
    options,
  }
}

function checkReference(value: unknown, bad: (field: string) => Error): NotifiableReference {
  if (typeof value !== 'object' || value === null) throw bad('notifiable')
  const reference = value as Readonly<Record<string, unknown>>
  if (reference['kind'] === 'key') {
    const key = checkKey({ type: reference['type'], id: reference['id'] })
    return { kind: 'key', type: key.type, id: key.id }
  }
  if (reference['kind'] === 'routes') {
    const routes: NotificationData = checkNotificationData(reference['routes'], 'routes').data
    const locale = reference['locale']
    if (locale !== undefined && (typeof locale !== 'string' || !LOCALE.test(locale)))
      throw bad('notifiable.locale')
    return { kind: 'routes', routes, ...(locale === undefined ? {} : { locale }) }
  }
  throw bad('notifiable')
}
