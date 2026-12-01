/**
 * `Notification.fake()`: record notifications instead of delivering them (Laravel's
 * `NotificationFake`), with assertions that fail with a plain `AssertionError` (so every test
 * runner shows them as assertion failures).
 *
 * While faked, `send()` and `sendNow()` still check what a real send checks (the type name, the
 * notifiables' keys, `via()`'s channel names), so a test can't pass with a notification that would
 * fail in production; nothing is delivered, stored or queued.
 *
 * @module
 */
import { AssertionError } from 'node:assert'
import { AnonymousNotifiable, type Notifiable, notificationKeyOf } from './notifiable.ts'
import type { AnyNotification, NotificationClass } from './notification.ts'

/**
 * One recorded notification for one notifiable.
 *
 * @example
 * fake.sent(InvoicePaid)[0]?.channels // ['mail', 'database']
 */
export interface RecordedNotification<TNotification extends AnyNotification = AnyNotification> {
  readonly id: string
  readonly notifiable: Notifiable
  readonly notification: TNotification
  /** What `via()` returned (or the channels given to `sendNow()`). */
  readonly channels: readonly string[]
  /** Whether a real send would have queued it. */
  readonly queued: boolean
}

/**
 * The recorder `Notification.fake()` returns.
 *
 * @example
 * const fake = Notification.fake()
 * await notify(user, InvoicePaid.with({ invoiceId: 'inv_1' }))
 * fake.assertSentTo(user, InvoicePaid, (notification) => notification.data.invoiceId === 'inv_1')
 */
export class NotificationFake {
  readonly #records: RecordedNotification[] = []

  /** Every recorded notification, oldest first. */
  get all(): readonly RecordedNotification[] {
    return [...this.#records]
  }

  /**
   * The recorded notifications of one class (optionally for one notifiable).
   *
   * @example
   * fake.sent(InvoicePaid, user).length // 1
   */
  sent<TNotification extends AnyNotification>(
    kind: NotificationClass<TNotification>,
    notifiable?: Notifiable,
  ): RecordedNotification<TNotification>[] {
    return this.#records.filter(
      (entry): entry is RecordedNotification<TNotification> =>
        entry.notification instanceof kind &&
        (notifiable === undefined || sameNotifiable(entry.notifiable, notifiable)),
    )
  }

  /**
   * Fail unless `notifiable` got a `kind` notification (matching `predicate`, when given).
   *
   * @example
   * fake.assertSentTo(user, InvoicePaid, (n, channels) => channels.includes('mail'))
   */
  assertSentTo<TNotification extends AnyNotification>(
    notifiable: Notifiable,
    kind: NotificationClass<TNotification>,
    predicate?: (notification: TNotification, channels: readonly string[]) => boolean,
  ): void {
    const mine = this.sent(kind, notifiable)
    if (
      !mine.some(
        (entry) => predicate === undefined || predicate(entry.notification, entry.channels),
      )
    )
      fail(
        mine.length === 0
          ? `Expected ${kind.name} to be sent to the notifiable, but it was not (${this.#records.length} notification(s) recorded).`
          : `Expected ${kind.name} matching the check to be sent to the notifiable; ${mine.length} were sent, none matched.`,
      )
  }

  /**
   * Fail if `notifiable` got a `kind` notification (matching `predicate`, when given).
   *
   * @example
   * fake.assertNotSentTo(bob, InvoicePaid)
   */
  assertNotSentTo<TNotification extends AnyNotification>(
    notifiable: Notifiable,
    kind: NotificationClass<TNotification>,
    predicate?: (notification: TNotification, channels: readonly string[]) => boolean,
  ): void {
    const matching = this.sent(kind, notifiable).filter(
      (entry) => predicate === undefined || predicate(entry.notification, entry.channels),
    )
    if (matching.length > 0)
      fail(`Expected ${kind.name} not to be sent to the notifiable, but ${matching.length} were.`)
  }

  /**
   * Fail unless a `kind` notification went to an on-demand notifiable (`Notification.route()`).
   *
   * @example
   * fake.assertSentOnDemand(DiskAlert, (n, routes) => routes.get('mail') === 'ops@example.com')
   */
  assertSentOnDemand<TNotification extends AnyNotification>(
    kind: NotificationClass<TNotification>,
    predicate?: (notification: TNotification, routes: ReadonlyMap<string, unknown>) => boolean,
  ): void {
    const matching = this.sent(kind).filter(
      (entry) =>
        entry.notifiable instanceof AnonymousNotifiable &&
        (predicate === undefined || predicate(entry.notification, entry.notifiable.routes)),
    )
    if (matching.length === 0)
      fail(`Expected ${kind.name} to be sent on demand (Notification.route()), but it was not.`)
  }

  /**
   * Fail unless exactly `count` `kind` notifications were recorded.
   *
   * @example
   * fake.assertSentTimes(InvoicePaid, 2)
   */
  assertSentTimes<TNotification extends AnyNotification>(
    kind: NotificationClass<TNotification>,
    count: number,
  ): void {
    const actual = this.sent(kind).length
    if (actual !== count)
      fail(`Expected ${kind.name} to be sent ${count} time(s), but it was sent ${actual} time(s).`)
  }

  /**
   * Fail unless exactly `count` notifications were recorded in total.
   *
   * @example
   * fake.assertCount(3)
   */
  assertCount(count: number): void {
    if (this.#records.length !== count)
      fail(`Expected ${count} notification(s), but ${this.#records.length} were recorded.`)
  }

  /**
   * Fail if anything was sent.
   *
   * @example
   * fake.assertNothingSent()
   */
  assertNothingSent(): void {
    if (this.#records.length > 0)
      fail(`Expected no notifications, but ${this.#records.length} were recorded.`)
  }

  /**
   * Fail if `notifiable` got anything.
   *
   * @example
   * fake.assertNothingSentTo(bob)
   */
  assertNothingSentTo(notifiable: Notifiable): void {
    const mine = this.#records.filter((entry) => sameNotifiable(entry.notifiable, notifiable))
    if (mine.length > 0)
      fail(`Expected no notifications for the notifiable, but ${mine.length} were recorded.`)
  }

  /** Record one notification (the manager calls this while faked). */
  record(entry: RecordedNotification): void {
    this.#records.push(Object.freeze({ ...entry, channels: Object.freeze([...entry.channels]) }))
  }
}

/** The same object, or two objects with the same key (a model loaded twice). */
function sameNotifiable(left: Notifiable, right: Notifiable): boolean {
  if (left === right) return true
  if (left instanceof AnonymousNotifiable || right instanceof AnonymousNotifiable) return false
  const a = safeKey(left)
  const b = safeKey(right)
  return a !== undefined && b !== undefined && a.type === b.type && a.id === b.id
}

function safeKey(
  notifiable: Notifiable,
): { readonly type: string; readonly id: string } | undefined {
  try {
    return notificationKeyOf(notifiable)
  } catch {
    return undefined
  }
}

function fail(message: string): never {
  throw new AssertionError({ message })
}
