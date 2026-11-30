/**
 * The public notification types: what compiles, and the misuse that must not.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { Notification as Notifications } from '../../src/facades/index.ts'
import {
  type AnonymousNotifiable,
  type BroadcastMessage,
  defineNotification,
  MailNotification,
  Notification,
  type NotificationChannel,
  type NotificationContext,
  type NotificationData,
  type NotificationFake,
  type NotificationReport,
  type NotificationResult,
  type NotificationStore,
  notify,
  notifyNow,
} from '../../src/index.ts'

class InvoicePaid extends Notification<{ invoiceId: string; total: number }> {
  static override readonly type = 'invoice-paid'
  static override readonly rateLimit = { max: 3, perSeconds: 60 }
  override via(): readonly string[] {
    return ['mail', 'database']
  }
  override toMail(_notifiable: object, ctx: NotificationContext): MailNotification {
    return new MailNotification().subject(ctx.t('x')).line(this.data.invoiceId)
  }
  override toDatabase(): NotificationData {
    return { invoiceId: this.data.invoiceId, total: this.data.total }
  }
  override toBroadcast(): BroadcastMessage {
    return { data: { invoiceId: this.data.invoiceId } }
  }
}

describe('notification types', () => {
  it('the class form keeps its data typed', () => {
    const notification = new InvoicePaid({ invoiceId: 'inv_1', total: 12 })
    expectTypeOf(notification.data.invoiceId).toEqualTypeOf<string>()
    expectTypeOf(notification.data.total).toEqualTypeOf<number>()
    expectTypeOf(notification.locale('hi')).toEqualTypeOf<InvoicePaid>()
    expectTypeOf(notification.afterCommit()).toEqualTypeOf<InvoicePaid>()
  })

  it('defineNotification types the data of every callback', () => {
    const Defined = defineNotification<{ invoiceId: string }>({
      type: 'invoice-defined',
      via: (_notifiable, data) => {
        expectTypeOf(data.invoiceId).toEqualTypeOf<string>()
        return ['database']
      },
      toDatabase: (_notifiable, data) => ({ id: data.invoiceId }),
    })
    expectTypeOf(Defined.with({ invoiceId: 'x' }).data).toEqualTypeOf<
      Readonly<{ invoiceId: string }>
    >()
    expectTypeOf(new Defined({ invoiceId: 'x' })).toExtend<Notification<{ invoiceId: string }>>()
  })

  it('sending returns typed results', () => {
    const user = { notificationKey: () => ({ type: 'users', id: '1' }) }
    const notification = new InvoicePaid({ invoiceId: 'inv_1', total: 1 })
    expectTypeOf(notify(user, notification)).toEqualTypeOf<Promise<NotificationResult>>()
    expectTypeOf(notifyNow([user], notification, ['mail'])).toEqualTypeOf<
      Promise<NotificationResult>
    >()
    expectTypeOf(
      Notifications.route('mail', 'ops@example.com'),
    ).toEqualTypeOf<AnonymousNotifiable>()
    expectTypeOf(Notifications.route('mail', 'ops@example.com').notify(notification)).toEqualTypeOf<
      Promise<NotificationResult>
    >()
    expectTypeOf(Notifications.fake()).toEqualTypeOf<NotificationFake>()
    expectTypeOf<NotificationResult['reports'][number]>().toEqualTypeOf<NotificationReport>()
    expectTypeOf<NotificationStore['countUnread']>().returns.toEqualTypeOf<
      Promise<{ readonly count: number; readonly capped: boolean }>
    >()
  })

  it('refuses misuse at compile time', () => {
    // @ts-expect-error data must be plain JSON: no Date
    new InvoicePaid({ invoiceId: 'x', total: new Date() })
    // @ts-expect-error the data's fields are typed
    new InvoicePaid({ invoiceId: 1, total: 1 })
    defineNotification<{ n: number }>({
      type: 'x',
      via: () => ['database'],
      // @ts-expect-error toDatabase returns plain JSON data, not a function
      toDatabase: () => ({ run: () => 1 }),
    })
    // @ts-expect-error a definition needs via()
    defineNotification({ type: 'x' })
    // @ts-expect-error a notification is required
    notify({})
    // @ts-expect-error channels are names
    notifyNow({}, new InvoicePaid({ invoiceId: 'x', total: 1 }), [1])
    const channel: NotificationChannel = {
      name: 'sms',
      // @ts-expect-error a channel reports 'sent' or 'skipped' with a reason
      send: async () => ({ status: 'done' }),
    }
    expectTypeOf(channel.name).toEqualTypeOf<string>()
    class Broken extends Notification<{ n: number }> {
      static override readonly type = 'broken'
      override via(): readonly string[] {
        return []
      }
      // @ts-expect-error toDatabase must return notification data
      override toDatabase(): string {
        return 'x'
      }
    }
    expectTypeOf(Broken.type).toBeString()
    // @ts-expect-error data is read-only
    new InvoicePaid({ invoiceId: 'x', total: 1 }).data.invoiceId = 'y'
  })
})
