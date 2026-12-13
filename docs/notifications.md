# Notifications

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Notifications](https://strutvane-docs.vercel.app/docs/latest/notifications/).

Laravel's notifications: one notification, delivered over several channels (`mail`, `database` for the in-app bell, `broadcast`, and add-on channels), to models or to on-demand routes.

```ts
import { MailNotification, Notification, type NotificationData, notify } from '@strutvane/framework'

export class InvoicePaid extends Notification<{ invoiceId: string; amount: string }> {
  static override readonly type = 'invoice-paid' // stable: stored in the table, used by the queue
  override via(): readonly string[] {
    return ['mail', 'database']
  }
  override toMail(): MailNotification {
    return new MailNotification()
      .subject('Invoice paid')
      .line(`We received ${this.data.amount}.`)
      .action('View invoice', `https://app.example.com/invoices/${this.data.invoiceId}`)
  }
  override toDatabase(): NotificationData {
    return { invoiceId: this.data.invoiceId, amount: this.data.amount }
  }
}

await notify(user, new InvoicePaid({ invoiceId: 'inv_1', amount: '12.00' })) // user: a model
await Notification.send([alice, bob], InvoicePaid.with(data)) // the facade (from /facades)
await Notification.route('mail', 'ops@example.com').notify(alert) // on demand
```

`defineNotification({ type, via, toMail, toDatabase, … })` builds the same class from an object. `data` is plain JSON, checked when the notification is created (no `Date`, class instances, functions, `__proto__`; no secret-looking keys such as `password` or `token`; 16 KiB at most).

- **Notifiables.** ORM models work as they are (their key is the table name and id, `{ type: 'users', id: '42' }`); other objects implement `notificationKey()` (a key is never guessed: two kinds of notifiable must never share an inbox), or use `notifiable({ type, id, routes })`. Routes come from `routeNotificationFor(channel)`, `routeNotificationForMail()`, or the object's `email`/`name`. `preferredLocale()` picks the language (else `.locale('hi')` on the notification, else the request's locale); mail texts come from the catalog (`notifications.mail.*`).
- **Delivery.** Each notifiable gets one random id (UUID v4, also the `notifications` row id) shared by its channels. Channels are delivered independently: if one fails, the others still run and `send()` then throws `notification_delivery_failed` with every report (`error.reports`) and the causes. `shouldSend(notifiable, channel)` skips one channel. `static rateLimit = { max: 3, perSeconds: 3600 }` limits a type per notifiable (skipped as `rate_limited`, never thrown). `.afterCommit()` (or `static afterCommit`, or `after_commit` in `config/notifications.ts`) waits for the surrounding transaction and drops the send on rollback; the deferred send runs as the tenant and with the locale of the `notify()` call, not of whoever opened the transaction.
- **Mail channel.** `toMail()` returns a `MailNotification` (subject, greeting, lines, one action button, salutation, `success()`/`error()`, mailer, from, reply-to, cc, bcc, attachments) or any `Mailable`; it goes through the mail manager, so every mail rule applies (no header injection, TLS). Values are HTML-escaped and the action URL must be `https:` (`http:` only in local/testing).
- **Database channel and the bell.** `node strut notifications:table && node strut migrate` creates the `notifications` table (with `t.tenant()` and PostgreSQL row-level security when tenancy is on). `toDatabase()` is stored as JSON. Add the bell's API to `routes/api.ts`:

  ```ts
  export default defineRoutes([notificationRoutes()])
  ```

  `GET /api/notifications?status=unread&limit=20&cursor=…`, `GET /api/notifications/count`, `POST /api/notifications/{id}/read` (and `/unread`), `POST /api/notifications/read-all`, `DELETE /api/notifications/{id}`. Every route needs a signed-in user and only ever touches **that user's** notifications, in the request's tenant; another user's id, a missing one and a malformed one all answer the same 404. Lists are newest first with an opaque cursor; the unread count stops at 1,000 (`capped`). The routes carry their own `csrf` and `throttle:api`, so they stay protected even when a package mounts them outside the `api` group. `node strut notifications:prune [--days=90] [--read]` deletes old ones.

  **UI contract:** the bell's `data` is JSON, and a UI renders every value as **text**, never as HTML. Only link keys (`url`, `link`, `href`, `action`, `redirect`, `src`, their plurals, and names ending in them such as `actionUrl` or `invoice_link`) may become an `href`; the `database` and `broadcast` channels accept them only as `https:` URLs (`http:` in local/testing), without credentials, or app paths like `/invoices/1`, and refuse anything else (`javascript:`, `data:`, `//host`) with `invalid_action_url`.
- **Broadcast channel.** `toBroadcast()` returns `{ data, event? }` for a realtime add-on bound to `NotificationBroadcasterToken` (private channel `notifications.<type>.<id>`); without one the channel fails with `notification_broadcaster_not_configured`.
- **Add-on channels:** `app.make(NotificationChannelRegistryToken).extend('slack', (context) => channel)` in `register()`; the channel reads its message with `channelMessage(notification, 'slack', notifiable, ctx)` (the notification's `toSlack()`).
- **Queued notifications:** `static queue = { queue: 'notifications' }` makes `notify()` enqueue one plain-JSON job per notifiable and channel through `NotificationQueueToken`, which the app binds to its queue: each one is a `strutvane.notification.send` job on the class's connection and queue (`delaySeconds` delays it), pushed after the commit for `afterCommit` notifications (and, as for any job, when the queue connection sets `afterCommit: true`). A provider that binds its own `NotificationQueueToken` wins. The worker (`node strut queue:work`) calls `manager.deliverQueued(job)`, which rebuilds only registered types (`manager.register(InvoicePaid)`) and loads notifiables with `manager.resolveNotifiablesUsing('users', (id) => User.find(id))`. `notifyNow()` / `Notification.sendNow()` never queue.
- **Tests:** `const fake = Notification.fake()` then `fake.assertSentTo(user, InvoicePaid, (n) => n.data.invoiceId === 'inv_1')`, `assertNotSentTo`, `assertSentOnDemand`, `assertSentTimes`, `assertCount`, `assertNothingSent`.
- **Errors:** `NotificationError` with `notification_invalid` (500) or `notification_delivery_failed` (503), a `reason` and a developer `hint`; clients only see "Notification could not be sent".
