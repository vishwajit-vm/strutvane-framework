# v2/mail (continued): the 0.3 notifications (Laravel's `Notification`)

Same branch and worktree as the mail core below (`v2/mail`, uncommitted on purpose: the office git
identity was active; the lead said to leave every change as uncommitted files).

## Security review fixes (2026-11-30; uncommitted on top of 3448f2a, on purpose)

The coordinator's review of `src/notifications/` found one medium, several low and info items.
Fixed here (uncommitted, *agent-reported* until the coordinator re-runs):

- **M1, deferred sends kept the wrong context.** Root cause in `Connection.afterCommit`
  (`src/database/db/connection.ts`): callbacks ran in the async context of whoever opened the
  transaction. Fixed for the whole class: the callback now runs in an `AsyncLocalStorage.snapshot()`
  taken when it was queued (tenant, request context, locale), with this connection's finished
  transaction store exited, so its statements run on their own after the commit (a `session()` pin
  still applies). Defence in depth in `NotificationManagerImpl.#start`: if a `transactions`
  implementation brings the callback back in another tenant, the send fails closed with
  `notification_invalid` / reason `context_lost` (new `NotificationProblem`). Tests:
  `test/database/orm/events.test.ts` (callback context per engine, incl. savepoints),
  `test/notifications/manager.test.ts` (transaction opened outside any tenant and as tenant A,
  `notify()` inside `runWithTenant(B)` + locale `hi`: row, `notification.sent` event, queued job
  tenantId/locale and rate-limit bucket are all B; the `context_lost` fail-closed path),
  `test/notifications/store.engines.test.ts` (real store, tenancy on, SQLite/PGlite/PostgreSQL;
  plus the deferred insert as the non-owner RLS role on PGlite and PostgreSQL). Each new test was
  checked to fail with the old behaviour.
- **L1, bell routes relied on the surrounding group.** `notificationRoutes()` now lists
  `['auth', 'csrf', 'throttle:api']` itself. Inside the `api` group nothing runs twice: the router
  dedupes identical references (`route-middleware.ts` `dedupe`) and CSRF has the `csrf:verified`
  marker. Test (`test/notifications/http.test.ts`): routes mounted by a provider with no group
  refuse cross-site POST/DELETE with 419; a valid token passes in the `api` mount; each request
  counts once against `api` (checked to fail without the fix).
- **L4, link values in stored/broadcast data.** New `src/notifications/links.ts`:
  `checkNotificationLinks` (link keys: `url`, `uri`, `href`, `link` and plurals, `src`, `action`,
  `redirect`, and `_`/`-`/camel-case suffixes such as `actionUrl`) accepts only `https:` (`http:` in
  local/testing) without credentials, or app paths starting with a single `/`; anything else is
  `invalid_action_url`. Applied in the `database` and `broadcast` channels. `checkActionUrl` (mail)
  now shares `safeAbsoluteUrl`. UI contract (text-only rendering; only link keys become hrefs)
  documented in `http.ts`, `channels/database.ts` and the README. Tests: unit rules
  (`notification.test.ts`), channel refusals (`manager.test.ts`), and the bell end to end:
  `<script>` text comes back as JSON text (`application/json`, `nosniff`), `javascript:`/`data:`
  links refused at send (`http.test.ts`).
- **Info:** `NotifiableHooks.notificationKey` TSDoc says ids must be opaque (never emails).
- Changeset `.changeset/notifications.md` extended (afterCommit context, bell protections, links).

**Run (2026-11-30, Windows, Docker running; another agent's gate ran at the same time):**
- `npx biome check .`: 744 files, no errors. `npx tsc --noEmit -p .` and
  `-p test/database/orm`: clean.
- `STRUTVANE_TEST_DOCKER=require STRUTVANE_TEST_MYSQL=off STRUTVANE_TEST_MARIADB=off npx vitest run
  test/notifications test/commands/notifications.test.ts test/database/orm/events.test.ts
  test/http/csrf.test.ts test/app/protections.test.ts`: 10 files, **213 passed, 46 skipped**
  (skips = MySQL/MariaDB switched off on purpose), no type errors. SQLite, PGlite, PostgreSQL 18
  and Mailpit ran.
- Same settings, `test/database/orm/app-database.test.ts test/http/write-hooks.test.ts` (other
  `afterCommit` users): 17 passed, 2 skipped.
- NOT run: the full `npm run ci` (another heavy gate was running), MySQL/MariaDB for the new tests.

**Still open from the review (not in this change):** L2, L3, L5, L6, L7 (low; details only in the
private findings file).

## Notifications status (2026-11-29; nothing committed or pushed, on purpose)

### Done (uncommitted files)
- Design (below, "Notifications design").
- `src/notifications/`: `catalog.ts` (codes + `notifications.mail.*` texts), `errors.ts`
  (`NotificationError`, reports), `data.ts` (plain-JSON rules), `notification.ts` (`Notification`,
  `defineNotification`, `channelMessage`), `notifiable.ts` (keys, routes, locales,
  `AnonymousNotifiable`, `notifiable()`), `mail-message.ts` (`MailNotification`), `broadcast.ts`
  (interface + token), `channels.ts` (contract + registry), `channels/{mail,database,broadcast}.ts`,
  `config.ts`, `cursor.ts`, `store.ts` (`DatabaseNotificationStore`), `tables.ts` (the migration),
  `queue.ts` (`NotificationQueueToken`, `QueuedNotification`), `manager.ts`, `fake.ts`, `notify.ts`,
  `http.ts` (`notificationRoutes()`).
- Wiring: `src/foundation/notifications.ts` (`bindNotifications`, config checked at boot) from
  `application.ts` (registry bound at create, manager at boot); facade `src/facades/notification.ts`
  (placeholder removed from `coming-soon.ts`); root exports; errors and messages in `messages.ts`;
  commands `notifications:table` and `notifications:prune` (`src/console/commands/app/notifications.ts`).
- Tests: `test/notifications/` `notification.test.ts` (data rules, classes, define, notifiables,
  cursor fuzz, MailNotification escaping and link rules, config, registry, errors), `manager.test.ts`
  (channels, independence + delivery-failed reports, on-demand, locales, rate limits, afterCommit on
  a real SQLite transaction, queued jobs + `deliverQueued` incl. forged jobs, broadcast, add-on
  channels, fake), `store.engines.test.ts` (the generated migration on SQLite, PGlite, PostgreSQL,
  MySQL, MariaDB: CRUD, keyset pages, IDOR attacks, case-exact owners on MySQL, malformed ids,
  idempotent inserts, prune, tenancy fail-closed + cross-tenant attacks + the ORM guard, RLS as a
  non-owner role on PGlite/PostgreSQL), `http.test.ts` (the bell end to end on SQLite and
  PostgreSQL: own rows only, identical 404s, 401/403, strict query, cursors), `mail.mailpit.test.ts`
  (real SMTP: rendering, locale, escaping, on-demand, header injection sends nothing),
  `notifications.test-d.ts` (types); `test/commands/notifications.test.ts` (boot config, add-on
  channel, events, both commands).
- Fixed on the way: MySQL's `ON DUPLICATE KEY UPDATE` reports a found row, so the store recognises a
  retried insert by `ER_DUP_ENTRY` instead; `notifications:table --force` in the same second picks
  the next free timestamp.
- README "Notifications" section; changeset `.changeset/notifications.md` (minor; pre `next`;
  `changeset version` NOT run).

### Gate (2026-11-29, Windows, Node 24, Docker running; agent-reported until the coordinator re-runs)
**Stopped by the coordinator (usage cap) before the 3x gate finished: the gate is NOT done.**
- One clean full `npm run ci` passed, exit 0 (log `ci1.log`, vitest start 11:40:23): biome 0
  errors, tsc clean, **213 files, 3,556 passed / 17 skipped**, no type errors, coverage
  96.5 / 91.2 / 97.3 / 97.47 (thresholds 90/90/85/90), tsdown build + dist smoke test passed.
  `src/notifications` 98.99 / 95.2 / 100 / 99.29. That run was on the code *before* two extra
  app-level tests in `test/commands/notifications.test.ts` (mail/queue/broadcaster/afterCommit through
  the container; no usable DB settings). Those 8 tests pass alone (`vitest run test/commands/notifications.test.ts`);
  they lift `src/foundation/notifications.ts` from 55% (its lazy closures).
- The 3x loop on the final code: run 1 was stopped at the cap. It had already hit one load timeout
  in an unrelated suite (`test/migrations/planner.test.ts` "shortens names over 63 bytes … on
  Postgres", 275 s) while three agents' gates ran at once (~2 GB free RAM).
- Also run: `npm ci` (exit 0), `check-code-rules`, `check-deps` (pass), `biome check src test` clean,
  `tsc --noEmit` clean on the final code. Not run: publint, attw, `npm audit`, `npm pack`.
- Containers started by these runs (suffixes 8032, 25140, 27704) were all removed.

### Failures and how they were handled
- First full runs under heavy machine load (three agents' gates and 9 database containers at once,
  ~1.6 GB free RAM, 2,500 pages/s): unrelated suites (console make, runtime, fuzz) hit the 60 s test
  timeout. The run was stopped, its own containers (suffix 8032) removed, and the gate re-run once
  memory was free; nothing was weakened or skipped.
- A gate loop's log was shared with another agent's gate (same scratchpad, same file name
  `gate1.log`): its numbers mixed two runs, so that loop was stopped (its containers, suffix 25140,
  removed) and the 3x gate re-run with unique log names. Only the clean logs count below.
- `test/commands/notifications.test.ts`: `--force` in the same second hit `EEXIST` (migration names
  have second precision): fixed in the command (next free timestamp), not in the test.
- MySQL/MariaDB idempotent insert (see Done).

### Half-done / not in this branch
- The queue job `strutvane.notification.send` (queue branch): bind `NotificationQueueToken` to a
  `defineJob` whose handler calls `app.make(NotificationManagerToken).deliverQueued(data)`; the
  queue's own `afterCommit` may then honour `job.afterCommit` (the manager already defers sends it
  makes inside a transaction). Notification classes must be registered (`manager.register(...)`)
  in the worker process, and notifiables resolved (`resolveNotifiablesUsing('users', …)`); a
  discovery of `app/notifications/*` like jobs' would remove that boilerplate.
- A realtime add-on binding `NotificationBroadcasterToken` (channel authorisation per user and tenant).
- `@strutvane/ui` bell (see "What `@strutvane/ui` needs").
- Laravel's `$user->notifications` / `unreadNotifications` relation helpers: today
  `manager.store.list(key, …)`; a `notificationsOf(notifiable)` helper could follow.
- Markdown mail components, per-user channel preferences, digests: later 0.3.x.
- Hub: RFC-0008 "Notifications" from the design below; integration-map rows: `NotificationManagerToken`,
  `NotificationQueueToken` (bound by the queue), `NotificationBroadcasterToken` (realtime add-on),
  `NotificationChannelRegistryToken` (add-on channels), domain events `notification.sent` /
  `notification.failed`. Skeleton: `node strut notifications:table` in the installer's optional steps,
  `notificationRoutes()` in `routes/api.ts` when the ui bell is installed.
- Security review by the coordinator (security-reviewer agent) on `src/notifications/` before merge.

### Next (first)
1. On a quiet machine: `npm ci`, then `npm run ci` 3x in a row on the final code (write logs to
   unique paths: the scratchpad is shared between agents).
2. Coordinator: security review of `src/notifications/` + `http.ts`; then commit on `v2/mail` with
   the personal identity only after `identity-check` prints OK.
3. Then the items under "Half-done / not in this branch".

### How to verify
`npm ci`, `npm run ci` 3x (Docker running). Notification suites alone:
`npx vitest run test/notifications test/commands/notifications.test.ts`.

## Notifications design

A short RFC-style note (the hub RFC, proposed RFC-0008 "Notifications", is written from it once
commits are allowed). It builds on the mail core (this branch) and plugs into the queue (branch
`v2/queues`) through an interface only, like `MailQueueToken`.

### Goals and non-goals
- **Laravel's flow, TypeScript-native:** `notify(user, InvoicePaid.with({ invoiceId }))`,
  `Notification.send(users, …)`, `Notification.route('mail', 'ops@example.com').notify(…)`,
  `via()`, `toMail()`, `toDatabase()`, `toBroadcast()`, the `notifications` table, mark as read,
  `Notification.fake()`.
- **The in-app bell** gets a small, secured JSON API (list, count, mark read/unread, mark all read,
  delete) that `@strutvane/ui` consumes.
- **Secure by default:** deny-by-default HTTP (auth required, only the signed-in notifiable's own
  rows, tenant-scoped, unguessable ids, no enumeration oracle), stored data is plain size-limited
  JSON with secret-looking keys refused, mail safety inherited from the mail core, tenancy enforced
  in every statement plus RLS on PostgreSQL (ADR-0007).
- **No new dependency.** Not in this branch: the queue job itself (only the interface), a broadcast
  driver (only the interface), Markdown mail components, a preferences UI, digests.

### Public API (root `@strutvane/framework`, facade `Notification` on `/facades`)
```ts
// app/notifications/invoice-paid.ts: the class form (the identity is the static type name)
export class InvoicePaid extends Notification<{ invoiceId: string; amount: string }> {
  static override readonly type = 'invoice-paid'
  override via(): readonly string[] { return ['mail', 'database'] }
  override toMail(notifiable: Notifiable, ctx: NotificationContext): MailNotification {
    return new MailNotification()
      .subject(ctx.t('invoices.paid.subject', { amount: this.data.amount }))
      .line(`Invoice ${this.data.invoiceId} is paid.`)
      .action('View invoice', `https://app.example.com/invoices/${this.data.invoiceId}`)
  }
  override toDatabase(): NotificationData { return { invoiceId: this.data.invoiceId } }
}
// the same with a definition object (it builds the class above)
export const InvoicePaid = defineNotification({
  type: 'invoice-paid',
  via: () => ['mail', 'database'],
  toMail: (notifiable, data, ctx) => new MailNotification().subject('Paid').line(data.invoiceId),
  toDatabase: (notifiable, data) => ({ invoiceId: data.invoiceId }),
})

await notify(user, InvoicePaid.with({ invoiceId: 'inv_1', amount: '12.00' }))
await Notification.send([alice, bob], InvoicePaid.with({ invoiceId: 'inv_1', amount: '12.00' }))
await Notification.sendNow(user, notification, ['database'])   // skip the queue, pick channels
await Notification.route('mail', { address: 'ops@example.com', name: 'Ops' }).notify(alert)
const fake = Notification.fake(); …; fake.assertSentTo(user, InvoicePaid)
```
- **`Notification<TData>`** (abstract class): `data` is plain JSON (validated on construction: it
  is what the queue carries and the worker rebuilds the notification from, RFC-0006 §14).
  Overridable: `via(notifiable)` (required), `toMail`, `toDatabase`, `toBroadcast`,
  `shouldSend(notifiable, channel)`, and the options `queue` (`false` or `{ connection, queue,
  delaySeconds }`), `afterCommit`, `rateLimit` (`{ max, perSeconds }`). Fluent per instance:
  `.locale('hi')`, `.afterCommit()`. `static type`: a stable lowercase name (`invoice-paid`),
  required; the `notifications.type` column and the queue store it, never a class name (minifiers
  rename those).
- **`defineNotification(config)`** returns such a class (`.with(data)` = `new Class(data)`).
- **Notifiables** implement `Notifiable` (Laravel's trait, as an interface plus helpers):
  - identity: `notificationKey(): { type, id }`; an ORM model needs nothing (its table and id are
    the key: `{ type: 'users', id: '42' }`, like Laravel's morph type); any other object must
    implement it (a guessed key could make two kinds of notifiable share one inbox).
  - routes: `routeNotificationFor(channel, notification)`, else a `routeNotificationForMail()`
    style method, else the channel's default (mail: the object's `email` and `name`).
  - `preferredLocale()` (optional).
  - `notify(n)` / `notifyNow(n)` on a model are one-liners over the exported `notify()` /
    `notifyNow()` helpers (no mixin: a TypeScript mixin needs an `any[]` constructor).
  - `notifiable({ type, id, routes, locale })` builds one from plain data;
    `Notification.route()` builds an on-demand (anonymous) notifiable with routes only.
- **Channels:** `mail`, `database`, `broadcast` are built in; add-ons register more with
  `NotificationChannelRegistryToken` (`extend('slack', factory)` in `register()`; built-in names
  reserved, duplicates and registration after boot refused: the mail-driver pattern). A channel is
  `{ name, send(notifiable, notification, ctx) }`; add-on channels read their message with
  `channelMessage(notification, 'toSlack', notifiable, ctx)`.
- **`NotificationManager`** (`NotificationManagerToken`): `send`, `sendNow`, `route`, `fake`,
  `register(...classes)` (types a worker may rebuild), `resolveNotifiablesUsing(type, loader)`,
  `deliverQueued(job)` (the worker's entry), `store` (the database store).

### Sending pipeline (per notifiable; one id per notifiable, shared by its channels)
1. `send()`: a queued notification (`queue` set) is enqueued; otherwise `sendNow()`.
2. **afterCommit:** with `afterCommit` (the notification's, else `config/notifications.ts`
   `after_commit`, default `false`) inside a database transaction, the whole send waits for the
   commit and is dropped on rollback (`Connection.afterCommit`); `send()` reports
   `{ deferred: true }`.
3. **Rate limit** (`rateLimit: { max, perSeconds }`): counted once per notifiable and type in the
   rate-limit store (the app cache), key `notify:<tenant>:<type>:<notifiable>` (on-demand: a
   SHA-256 of its routes). Over the limit the notifiable is skipped (`rate_limited` in the report,
   an info log), never thrown: a bulk send must not fail because one user is chatty.
4. **Locale:** `notification.locale()` > `notifiable.preferredLocale()` > the request's locale.
   Channels run inside that locale (`ctx.locale`; `ctx.t()` formats catalog messages in it).
5. `via(notifiable)`, then for each channel `shouldSend()` and the channel's `send()`. Channels run
   one after another and **independently**: one failing channel does not stop the others. If any
   failed, `send()` throws `notification_delivery_failed` after all were tried, carrying every
   report and the causes.
6. Reports: `{ id, notifiable, channels: [{ channel, status, reason? }] }` with status `sent`,
   `skipped`, `failed`, `queued` or `rate_limited`. Each delivery is logged (type, channel, id,
   status; never data or addresses) and emitted as `notification.sent` / `notification.failed`
   domain events (Laravel's `NotificationSent` / `NotificationFailed`).

### Queued sending (interface only; the queue branch binds it)
`NotificationQueueToken` → `NotificationQueue.enqueue(job: QueuedNotification)`, one job per
notifiable and channel (RFC-0006 §14: one failing channel retries alone). `QueuedNotification` is
plain JSON: `{ id, type, data, channel, notifiable: { kind: 'key', type, id } | { kind: 'routes',
routes }, locale?, tenantId?, afterCommit, options }`. The queue's job
`strutvane.notification.send` calls `manager.deliverQueued(job)`: it rebuilds the notification
from its registered type (`manager.register(InvoicePaid)`), loads the notifiable
(`resolveNotifiablesUsing('users', (id) => User.find(id))`), restores the tenant and locale and
delivers that one channel with the same id, so a retried database delivery is idempotent (the row
id is the notification id). Without a binding, sending a queued notification throws
`BootError('notification_queue_not_configured')`.

### Channels
| Channel | Message | Delivery |
|---|---|---|
| `mail` | `toMail()` → `MailNotification` (subject, greeting, lines, one action button, salutation, level, mailer, from/replyTo/cc/bcc, attachments) or any `Mailable` | `MailManager` (validation, header-injection refusal and TLS rules of the mail core). Route: `routeNotificationFor('mail')`, else `email`. No route: `skipped (no_route)`. Greeting, salutation and the button fallback come from the message catalog in the notification's locale. Every value is HTML-escaped; the action URL must be `https:` (`http:` only in local/testing). |
| `database` | `toDatabase()` → a plain JSON object | the `notifications` table. Plain JSON only, at most `database.max_bytes` (16 KiB) encoded, depth ≤ 8, keys that look like secrets (`password`, `token`, `apiKey`…: the logger's list) refused, because stored payloads end up in backups and in the UI. |
| `broadcast` | `toBroadcast()` → `{ data, event? }` | `NotificationBroadcasterToken` (bound by a realtime add-on); unbound: `BootError('notification_broadcaster_not_configured')`. Payload checked like database data. |

### The `notifications` table (`node strut notifications:table`)
`id` uuid primary (crypto-random v4: 122 random bits, unguessable; also the idempotency key),
`tenant_id` (`t.tenant()`, written only when `config/tenancy.ts` enables tenancy), `type`
string(128), `notifiable_type` string(64), `notifiable_id` string(64), `data` text (JSON),
`read_at` bigInteger nullable and `created_at` bigInteger (epoch ms from the app clock: the same on
every engine), indexes `(notifiable_type, notifiable_id, created_at)` and `(created_at)`.
- **Tenancy:** the store is a scoped compile path. With tenancy on, every statement it writes pins
  `tenant_id = <active tenant>` (inserts stamp it) and runs with the tenant for PostgreSQL RLS (the
  migration's `t.tenant()` gives the RESTRICTIVE, forced policy of ADR-0007). No active tenant:
  `TenantRequiredError` (fail closed). Pruning across tenants is an audited `unsafeRaw` bypass; on
  PostgreSQL the runtime role's RLS still limits it, so prune with the owner role there.
- **Read state:** mark read, mark unread, mark all read, delete: always
  `WHERE id = ? AND notifiable = <owner> AND tenant = <active>`.
- **Pruning:** `node strut notifications:prune [--days=90] [--read]` (Laravel uses `model:prune`).

### The bell API (`notificationRoutes()`; the app adds it to `routes/api.ts`)
Off unless the app adds it (deny by default). Every route has `auth` (401 for guests) and runs in
the app's `api` group (CSRF for cookie sessions, `throttle:api`).

| Route | Answers |
|---|---|
| `GET /notifications?status=all\|unread\|read&limit=20&cursor=…` | `{ data: [{ id, type, data, readAt, createdAt }], meta: { nextCursor } }`, newest first, keyset pagination, `limit` ≤ 100 |
| `GET /notifications/count` | `{ data: { unread, capped } }` (counted up to 1,000: a count never scans an unbounded inbox) |
| `POST /notifications/{id}/read`, `POST /notifications/{id}/unread` | `{ data: { id, type, data, readAt, createdAt } }` |
| `POST /notifications/read-all` | `{ data: { updated } }` |
| `DELETE /notifications/{id}` | 204 |

- The owner is the signed-in user only: the user object's `notificationKey()` (an ORM model: its
  table and id), else `{ type: bell.user_type ('users'), id: user.id }` for actors of type `user`.
  Service actors get 403. There is no "for user X" parameter at all.
- Another user's or tenant's id, a malformed id and a missing id all answer the same 404 (no
  existence oracle); malformed ids never reach SQL (a PostgreSQL `uuid` cast would fail).
- Cursors are opaque (`base64url` of `[createdAt, id]`), strictly parsed; a bad one is 422
  `invalid_cursor`. They only position inside the caller's own rows, so a forged one reveals nothing.
- Query parameters are strict: an unknown one (`?user=2`) is 422 `unknown_parameter`, a repeated one
  `duplicate_parameter`, a bad `status` `not_in_list`, a bad `limit` `invalid_page_size`.
- Responses carry `Cache-Control: no-store`.
- With tenancy on and no tenant on the request: 403.

### What `@strutvane/ui` needs for the bell (not edited here)
- Poll `GET {api}/notifications/count` (every 60 s and on window focus) for the badge; open the
  panel with `GET {api}/notifications?limit=20`; "load more" with `meta.nextCursor`.
- Mark one read on click (`POST …/{id}/read`), "mark all read" (`POST …/read-all`), dismiss
  (`DELETE …/{id}`), sending the CSRF header like every other api call.
- Render `data` by `type` through a renderer registry, with a generic fallback (`data.title` /
  `data.message` when present). Never render `data` as HTML.
- Realtime later: the broadcast channel's `notification.created` event on the private channel
  `notifications.<type>.<id>`; polling until a realtime add-on exists.
- The manifest should advertise the bell (route names `notifications.*`) so the UI shows the bell
  only when the app added the routes.

### Errors (RFC-0003: lowercase codes, catalog messages, developer hints)
- `notification_invalid` (500): the notification or its message is wrong (reason
  `type_missing`, `invalid_type`, `data_not_plain`, `data_sensitive`, `data_too_large`,
  `message_missing`, `invalid_channels`, `invalid_route`, `invalid_action_url`,
  `notifiable_key_missing`, `unknown_notification`, `notifiable_unresolved`). Never retried.
- `notification_delivery_failed` (503): at least one channel failed; the reports are on the error,
  the channel errors in `cause` (an `AggregateError`).
- Both are `NotificationError` (`reason`, `hint`; params are names and counts, never data).
- `BootError`s: `unknown_notification_channel`, `invalid_notification_channel_name`,
  `duplicate_notification_channel`, `notification_channel_after_boot`,
  `notification_queue_not_configured`, `notification_broadcaster_not_configured`,
  `invalid_notifications_config`.

### Config (`config/notifications.ts`, optional)
```ts
export default defineConfig(() => ({
  table: 'notifications',
  after_commit: false,
  database: { max_bytes: 16_384 },
  prune: { days: 90 },
  bell: { user_type: 'users', per_page: 20, max_per_page: 100, count_cap: 1000 },
}))
```

### Security summary (threat model)
| Threat | Defence |
|---|---|
| Reading or changing another user's notifications (IDOR) | the owner comes only from the session; every statement pins owner and tenant; the same 404 for foreign, missing and malformed ids |
| Cross-tenant reads and writes | the tenant pinned in every statement (MySQL, SQLite) plus RLS (PostgreSQL); no tenant: fail closed |
| Guessing ids | crypto-random v4 UUIDs; no oracle (identical 404s) |
| Secrets or huge blobs in `data` | plain JSON only, secret-looking keys refused, 16 KiB cap, depth cap, `__proto__`/`constructor` refused |
| XSS through `data` in the bell | JSON only; the UI contract says never render it as HTML |
| Mail header or SMTP injection, phishing links | the mail core's validation; action URLs `https:` only (http in local/testing) and escaped |
| Spamming one user or address | per-notifiable rate limit; the bell routes sit under `throttle:api` |
| Notifying about rolled-back data | `afterCommit` |
| Queued payloads turned into code | only registered types are rebuilt; data is validated again |

# v2/mail: the 0.3 mail core (Laravel's `Mail`)

Branch `v2/mail` (local only, from `main` 79d5b78 = 0.2.0-next.2), worktree
`C:\personal_projects\strutvane-work\fw-mail`. **Nothing is committed** (the office git identity was
active on 2026-11-27; the lead said: leave every change as uncommitted files).

## Status (2026-11-27, resumed after the pause; nothing committed or pushed)

### Done (uncommitted files)
- Design (below).
- `src/mail/`: `catalog.ts`, `errors.ts` (`MailError`: reason, hint, retryable), `address.ts`,
  `headers.ts`, `template.ts` (`{{ }}` + `html` tag), `attachment.ts`, `message.ts`, `mime.ts`,
  `mailable.ts`, `contract.ts` (tokens, `MailQueue`), `drivers.ts` (`MailDriverRegistry`),
  `config.ts` (`mailConfigFromEnv`, `resolveMailConfig`; extra key `MAIL_LOG_BODIES`),
  `smtp/settings.ts` (TLS decision, `mail_tls_required` at boot), `smtp/connection.ts`,
  `smtp/transport.ts`, `transports.ts` (log, array), `fake.ts`, `manager.ts`.
- Wiring: `src/foundation/mail.ts` (`bindMail`, config checked at boot) from
  `src/foundation/application.ts`; facade `src/facades/mail.ts` (placeholder removed from
  `coming-soon.ts`); root exports in `src/index.ts`; errors in `src/messages.ts`; command
  `src/console/commands/app/mail-test.ts`.
- **Security fix found by the Mailpit suite:** STARTTLS passed no `host` to `tls.connect`, so Node
  checked the server certificate against "localhost" whatever the host was (an IP host with a
  `localhost` certificate was accepted). `tlsOptions()` now always passes `host`; the Mailpit test
  "never accepts … a host name it was not issued for" is the regression test.
- Tests (all green): `test/mail/` `address`, `headers`, `template`, `mime`, `message`, `config`
  (TLS decision table), `errors`, `manager` (+ registry, transports, fake, queue),
  `smtp-scripted` (timeouts, hostile replies, STARTTLS injection, AUTH, RCPT, SIZE, HELO),
  `smtp.mailpit` (real delivery + attachments, AUTH, SIZE, injection sends nothing, STARTTLS/CA,
  wrong host name, smtps, TLS-required refusal), `mail.test-d.ts`; `test/commands/mail.test.ts`
  (boot, config file, boot errors, provider transports, facade, `mail:test` incl. Mailpit).
  Mailpit globalSetup `test/helpers/mail-server.ts` (`axllent/mailpit:v1.33`, 3 uniquely named
  containers removed at the end; `STRUTVANE_TEST_MAILPIT=off`).
- Coverage of the mail code alone (mail suites only): 97.2 / 94.8 / 95.1 / 98.2.
- Biome: the 3 warnings were pre-existing in `test/console/generators.test.ts` (an intentional
  `${…}` payload: biome-ignore with the reason) and `test/http/conditional-permissions.test.ts`
  (optional chain); now 0 warnings.
- README "Mail" section; changeset `.changeset/mail.md` (minor; pre mode `next`; `changeset version`
  NOT run).

### Gate
2026-11-27, Windows, Node 24.21, npm 11.19+, Docker running (database servers and the 3 Mailpit
containers started and removed by the run; none left afterwards). *(agent-reported until the
coordinator re-runs)*
- `npm ci`: exit 0. Then `npm run ci` 3x in a row, each exit 0: **3,411 passed / 17 skipped**
  (206 files; the same 17 skips as main), coverage 96.44/91.02/97.32/97.44, 96.42/91.01/97.32/97.42,
  96.44/91.03/97.32/97.44 (thresholds 90/90/85/90), build + dist smoke test passed. No unhandled
  rejections.
- `biome check .`: 0 errors, 0 warnings. `check-code-rules`, `check-deps`: pass.
  `npm pack --dry-run`: 187 files.
- Not run here: publint, attw, `npm audit` (CI runs them).

### Next
- Coordinator: re-run the gate; commit on `v2/mail` with the personal identity only after
  `identity-check` prints OK; push.
- Hub: RFC-0007 "Mail" from the design below; integration map rows: `MailManagerToken`,
  `MailQueueToken` (bound by the queue module), `MailDriverRegistryToken` (add-on transports).
- Skeleton: `config/mail.ts` + the `MAIL_*` list in the installer's `.env.example`.
- Queue branch: bind `MailQueueToken` (job `strutvane.mail.send`, mailables registered by name).
- Auth: bind `AuthMailerToken` through `MailManagerToken` (render its closed set of mails).
- Later 0.3.x: notifications, mail views/Markdown, embedded images, DKIM, connection reuse,
  failover mailers, API transports, the `/_strutvane/mail` dev inbox, `mail.sent` events.

### How to verify
`npm ci`, `npm run ci` 3x (Docker running: the Mailpit and database suites start their own
containers; `STRUTVANE_TEST_DOCKER=off` skips them). Mail suites alone:
`npx vitest run test/mail test/commands/mail.test.ts`.

## Mail design

A short RFC-style note. The hub RFC (proposed RFC-0007 "Mail") is written from this when commits
are allowed; until then this section is the design of record for the branch.

### Goals and non-goals
- **Laravel's flow, TypeScript-native:** `Mail.to(user).send(new WelcomeMail(user))`,
  `config/mail.ts` with named mailers, Laravel's `.env` keys, `node strut mail:test`.
- **Secure by default:** no header or SMTP command injection is possible through the API; TLS is
  required for remote SMTP outside local/testing (and whenever credentials are sent); certificates
  are always verified; credentials and secret links never reach the logs; every input has a size
  limit and every network step a timeout.
- **Zero new dependencies** (see "SMTP: why no dependency").
- Not in this branch: queued sending (only the interface), notifications, Markdown mail
  components, file-based views, the dev inbox page, add-on API drivers (SES, Postmark, Resend).

### Public API (root export `@strutvane/framework`, facade `@strutvane/framework/facades`)
```ts
export class WelcomeMail extends Mailable {
  readonly #name: string
  constructor(name: string) { super(); this.#name = name }
  override envelope(): MailEnvelope { return { subject: `Welcome, ${this.#name}` } }
  override content(): MailContent {
    return { html: '<p>Hi {{ name }}</p>', text: 'Hi {{ name }}', with: { name: this.#name } }
  }
  override attachments(): readonly Attachment[] { return [Attachment.fromData('a,b\n', 'report.csv')] }
}

await Mail.to('ada@example.com').cc({ address: 'ops@example.com', name: 'Ops' }).send(new WelcomeMail('Ada'))
await Mail.mailer('smtp').to(user).send(mail)         // a named mailer; user = { email, name? }
await Mail.raw('Plain text body', { to: 'a@b.test', subject: 'Hi' })
await Mail.to(user).queue(mail)                         // needs a bound MailQueue (0.3 queues)
const fake = Mail.fake(); …; fake.assertSent(WelcomeMail, (m) => m.hasTo('ada@example.com'))
```
- `Mailable` (abstract class): `envelope()` (subject, from, replyTo, to/cc/bcc, headers, tags),
  `content()` (text and/or html, optional `with` variables), `attachments()`; each may be async.
- `html\`…\`` tagged template: interpolations are HTML-escaped; nested `html` values and arrays of
  them are inserted as they are (`SafeHtml`). `escapeHtml()` is exported too.
- `content.with` turns `text`/`html` into a template: `{{ name }}`, `{{ user.name }}`; HTML templates
  escape every value; `@{{` writes a literal `{{`. **No code execution:** no expressions, helpers,
  loops or partials; own data properties only (`__proto__`, `constructor`, `prototype` refused); a
  missing or non-scalar value fails (`mail_invalid_message`, reason `template`) instead of printing
  an empty string.
- `Attachment.fromData(bytes | string, filename, { contentType })`, `Attachment.fromPath(path,
  { as, contentType })` (a regular file only, size checked from `stat` before reading).
- `MailManager` (token `MailManagerToken`): `mailer(name?)`, `to()`, `send()`, `raw()`, `queue()`,
  `fake()`, `defaultMailer`, `mailerNames`. `Mailer` (one named mailer): `to()`, `send()`, `raw()`,
  `queue()`, `name`, `transport`.
- `SentMessage`: `{ messageId, mailer, envelope: { from, recipients }, size, transport info }`.
- Add-on drivers: `MailTransport` (`send(outgoing): Promise<TransportResult>`) and
  `MailDriverRegistryToken` (`extend('ses', (config, context) => transport)` in `register()`), the
  same pattern as `CacheDriverRegistry`: built-in names reserved, duplicates and late registration
  refused.
- Queued sending plugs in later through `MailQueueToken` (`MailQueue.enqueue({ mailer, mailable,
  recipients })`); without a binding `queue()` throws `BootError('mail_queue_not_configured')`. The
  mail code never imports queue code (RFC-0006 §14: the queue job carries the mailable's registered
  name and plain data and renders in the worker; that serialisation belongs to the queue branch).

### Pipeline
`Mailable` → render (envelope + content + attachments, templates) → **`MailMessage`** (validated,
frozen: addresses parsed, header values checked, limits applied) → **`encodeMessage()`** (RFC 5322 +
MIME bytes, 7-bit clean) → transport. Every transport gets both the structured message and the
encoded bytes (`OutgoingMail`), so the size limit and validation are the same for every driver.

### Drivers
| Transport | What it does |
|---|---|
| `smtp` | Node `net`/`tls`: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL FROM, RCPT TO, DATA, QUIT. One connection per send. |
| `log` | One `info` record through the app logger (`module: 'mail'`). Envelope, subject, sizes and attachment names always; **recipients and bodies only in `local`/`testing`** (dev needs the reset link; production logs must not hold personal data or secret links). The logger's redaction still applies. |
| `array` | Keeps sent messages in memory (bounded, 1,000 by default) for tests and `Mail.fake()`. |

### Config (`config/mail.ts`, Laravel's `config/mail.php`) and `.env`
Without `config/mail.ts` the same shape is built from the environment, so the installer's
`MAIL_MAILER`/`MAIL_HOST`/`MAIL_PORT` work in any app.

| Key | Meaning |
|---|---|
| `MAIL_MAILER` | default mailer (`log` when unset, as Laravel's `.env.example`) |
| `MAIL_URL` | `smtp://user:pass@host:port` or `smtps://…`; wins over the discrete keys |
| `MAIL_SCHEME` | `smtp` (STARTTLS when offered) or `smtps` (implicit TLS); unset: `smtps` on port 465 |
| `MAIL_HOST`, `MAIL_PORT` | default `127.0.0.1`, `2525` (Laravel's) |
| `MAIL_USERNAME`, `MAIL_PASSWORD` | SMTP AUTH (never logged, never in errors) |
| `MAIL_ENCRYPTION` | legacy alias: `tls`/`starttls` = STARTTLS required, `ssl`/`smtps` = implicit TLS, `null`/`none` = no requirement |
| `MAIL_TIMEOUT` | seconds per SMTP step (default 30) |
| `MAIL_EHLO_DOMAIN` | the EHLO name (default: `APP_URL`'s host) |
| `MAIL_TLS_CA` | path to a PEM CA bundle for a private CA |
| `MAIL_ALLOW_PLAINTEXT` | `true` = the explicit opt-out from the TLS requirement below |
| `MAIL_LOG_BODIES` | `log` mailer: include subject, addresses and bodies (default: only in `local`/`testing`) |
| `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME` | the global From (`hello@example.com`, `APP_NAME`) |

```ts
export default defineConfig((env) => ({
  default: env.string('MAIL_MAILER', 'log'),
  mailers: {
    smtp: { transport: 'smtp', host: env.string('MAIL_HOST', '127.0.0.1'), port: env.integer('MAIL_PORT', 2525), … },
    log: { transport: 'log' },
    array: { transport: 'array' },
  },
  from: { address: env.string('MAIL_FROM_ADDRESS', 'hello@example.com'), name: env.string('MAIL_FROM_NAME', 'Example') },
  limits: { messageBytes: 26_214_400, attachmentBytes: 10_485_760, attachments: 20, recipients: 100 },
}) satisfies MailConfig)
```
The config is validated at boot (a bad mailer, transport, port, scheme or limit stops boot with a
`BootError` naming the key); transports are built on first use.

### Security
1. **Header injection:** every header value (subject, names, custom headers, filenames, message
   ids) is refused if it holds CR, LF or NUL (`mail_invalid_message`, reason `header_injection`):
   refused, never stripped, so an attack can't be turned into a different but "clean" message.
   Non-ASCII text is RFC 2047 encoded; long headers are folded under 998 octets.
2. **Addresses:** strict `local@domain` (dot-atom local part, ASCII; hostname or IDN domain
   converted to punycode; no quoted local parts, comments, groups or source routes; length limits
   64/253/254). The same validated value is used for the header and for `MAIL FROM`/`RCPT TO`, so
   no SMTP command injection (`>`, spaces, CR/LF) is possible. Bcc never appears in headers.
3. **Custom headers:** RFC 5322 field names only; structural headers (`From`, `To`, `Bcc`,
   `Content-*`, `MIME-Version`, `Received`…) can't be set this way.
4. **TLS (SMTP):** certificates always verified (TLS 1.2+; `MAIL_TLS_CA` for a private CA; there is
   no switch to turn verification off). TLS is **required** — implicit TLS, or STARTTLS that
   succeeded — when the host is not loopback **and** (the environment is not `local`/`testing`
   **or** credentials are configured), unless `MAIL_ALLOW_PLAINTEXT=true`. A required STARTTLS the
   server doesn't offer, or that fails, stops before `AUTH` and `MAIL FROM` (fail closed). With
   scheme `smtp`, STARTTLS is used whenever the server offers it.
5. **Credentials:** sent only after TLS (or under the rule above), never logged, never in errors
   (an AUTH failure reports the reply code only, not the server's text).
6. **Limits:** message size (25 MiB), per attachment (10 MiB), attachment count (20), recipients
   (100), subject and header lengths; the server's `SIZE` extension is honoured before `DATA`.
   Server replies are capped (line length, lines per reply) so a hostile server can't exhaust memory.
7. **Timeouts:** connect (10 s), each SMTP step (`MAIL_TIMEOUT`, 30 s) and the whole send (5 min);
   the socket is always destroyed on any failure.
8. **No open-relay assumptions:** any rejected recipient fails the whole send (no silent partial
   delivery); the transport never retries on its own (a retry belongs to the queue, with an
   idempotency key).

### Errors (RFC-0003: lowercase codes, catalog messages, developer hints)
- `mail_invalid_message` (500, client sees "Mail could not be sent"): the message is invalid
  (reason `invalid_address`, `header_injection`, `missing_from`, `missing_subject`, `no_recipients`,
  `no_content`, `too_large`, `too_many_attachments`, `too_many_recipients`, `template`, `attachment`).
- `mail_transport_failed` (503): sending failed (reason `connection`, `timeout`, `tls_required`,
  `tls_failed`, `auth_failed`, `auth_unsupported`, `rejected`, `recipient_rejected`, `protocol`,
  `too_large`). `retryable` says whether a later retry can help.
- Both are `MailError` (a `StrutvaneError`) with `reason`, `hint` (developer-facing) and
  primitive params (field names and counts, **never addresses or bodies**).
- Config mistakes are `BootError`s: `invalid_mail_config`, `unknown_mailer`, `unknown_mail_transport`,
  `invalid_mail_driver_name`, `duplicate_mail_driver`, `mail_driver_after_boot`,
  `mail_queue_not_configured`.

### SMTP: why no dependency
Nodemailer is the usual choice, but: it is large (most of it unused here: DKIM, OAuth2, pools, SES,
sendmail, streams), its address parsing had a 2025 advisory about mail reaching an unintended domain *(unverified:
check the GitHub advisory database before quoting it)*, and
the framework must validate addresses itself anyway. The subset we need (one connection, EHLO,
STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA, QUIT, 7-bit MIME) is small and fully testable against a
real server (Mailpit) and a scripted in-process server (timeouts, hostile replies).

### Deferred (and why)
- **Queued sending:** only `MailQueue`/`MailQueueToken`; the queue branch adds the job.
- **Notifications, Markdown components, file views (`resources/views/mail`), embedded (cid)
  images, DKIM, connection reuse/pooling, `failover`/`roundrobin` mailers, API drivers, the
  `/_strutvane/mail` dev inbox, `mail.sending`/`mail.sent` events:** later 0.3.x work.
- **SMTPUTF8 (non-ASCII local parts):** refused with a hint for now.
- **Skeleton/installer:** `config/mail.ts` in the skeleton template and the full `MAIL_*` list in the
  installer's `.env.example` (their repos; this branch documents the keys and works without the file).
- **Auth bridge:** `@strutvane/auth` binds `AuthMailerToken`; a bridge that renders its closed set of
  mails through `MailManager` is auth's follow-up.

# v2/gaps: what add-ons and the docs agent hit in 0.2.0-next.1

Branch `v2/gaps` (from `main` 8b896f0, `main` e395315 merged in). Not pushed by the agent; the
coordinator pushes. Evidence: the NEXT.md files of redis, search, social-login, log-viewer,
import-export and health (their `v2/*` branches).

## Done (each with tests that fail on 0.2.0-next.1)
- **A. Extension points** (`test/foundation/extension-points.test.ts`, `test/devkit/app-patcher.test.ts`,
  `test/database/orm/events.test.ts`, app-level event test in `test/database/orm/app-database.test.ts`):
  - root exports: `allows`, `authorize`, `hasAdminRole`, `Policy`, `PolicyDenial`, `PolicyRegistry`
    (+ `registry.allows()`/`authorize()`, deny without a policy), `PolicyRegistryToken`,
    `RateLimitStoreToken`, `UsedSignatureStoreToken`, `MemoryUsedSignatureStore`, `MemoryCacheStore`;
    `AuthUser` was already there. `/testing`: `testClient` (+ `AppTestClient`, `AppTestResponse`).
  - model events `<model>.created/.updated/.deleted/.restored` as **domain events on the app's
    EventBus, after commit** (dropped on rollback), with tenant + actor; `modelEventName()`;
    `afterCommit()` / `Connection.afterCommit()` (`/database`).
  - `app.env(name)` (merged env, readable in `register()`); `app.config()` works there too.
  - `app.addMessages(...catalogs)`: live package layer under app + built-in messages.
  - `CacheDriverRegistryToken` (`extend('redis', factory)`), stores pass their whole entry.
  - devkit `createAppPatcher` / `context.app` for `bootstrap/providers.ts` + `config/index.ts`
    (AST-located, idempotent, reversible, fail-safe with printed manual lines).
- **B. Storage** (`test/storage/public-disk.test.ts`, `test/commands/storage-link.test.ts`):
  `config/filesystems.ts` read at boot, public disks served at their url path (`/storage/...`),
  `node strut storage:link [--force]`. Also fixed: active content with a parametrised/odd-case type
  was served inline by signed links (`isActiveContent`, regression test in `hardening.test.ts`).
- **C. Docs-agent bugs** (`test/commands/docs-agent-bugs.test.ts`, `test/console/make-migration-first.test.ts`):
  `--force-debug` on start/dev, 415 `{expected}`, `route:list` `throttle:60,1`, Schema/Migration/
  Sandbox errors keep their hint in the CLI, `make:model/factory/seeder` write v2 shapes,
  `app.previous_keys: env.optional(...)` unset no longer reads as "undefined".
- **D.** 5 changesets (4 minor, 1 patch; pre `next`, `changeset version` NOT run), README
  ("Storage", "For package authors: extension points").

## Integration-map rows the hub needs (docs/17; describe only, the hub owns the map)
- §3 tokens: `CacheDriverRegistry` (framework; redis adds `redis`), `RateLimitStore` and
  `UsedSignatureStore` (framework default memory/cache; redis may replace), `PolicyRegistry`
  (framework; add-ons such as search read the app's policies), `MessageCatalog` row: packages
  register through `app.addMessages()`.
- §5 domain events: `<model>.created/.updated/.deleted` emitted by the framework already listed; add
  `.restored`, and note they are delivered **after commit** (in-process bus; the outbox is later).
- §6.1 / installers: `context.app` (devkit) edits `bootstrap/providers.ts` and `config/index.ts`.

## Deferred (and why)
- A richer session-driver contract for redis (`read/write/touch/destroy`): not in this brief; needs
  an RFC because auth consumes it.
- Provider-registered commands in the CLI (follow-up 2 below) and request logging (log-viewer's
  proposal): separate work.
- Add-on repos still carry their own patch helpers until they move to `context.app`.

## Gate (2026-11-20, Windows, Node 24, at b5c4317; agent-reported until the coordinator re-runs)
- `npm ci`, then `npm run ci` 3x in a row: each 3,221 passed / 17 skipped, coverage above
  90/90/85/90 (run 1: 96.36/90.74/97.28/97.36), no unhandled rejections.
- An earlier run found an unhandled rejection in the new events test (a test-only race, fixed in
  b5c4317); nothing was weakened.
- check-code-rules, check-deps, pack + check-package (187 files), publint 0.3.25 --strict,
  attw 0.18.5 esm-only: all pass. `npm audit --omit=dev --audit-level=high`: exit 0 (4 moderate,
  esbuild's dev server, unchanged from main).

## Next
- Coordinator: re-run the gate, push, review; `changeset version` only at release time.
- Hub: the integration-map rows above. Add-ons: move their patch helpers to `context.app`, use
  `app.env()`, `app.addMessages()`, `CacheDriverRegistryToken`, model events and `afterCommit()`.

## How to verify
Same as below ("How to verify"): `npm ci`, `npm run ci` 3x, code-rules/deps/package checks,
publint --strict, attw, `npm audit --omit=dev --audit-level=high`.

# v2/merge-0.2: what is left after the merge

`v2/app-core` and `v2/data-layer` merged into one release candidate for `@strutvane/framework`
0.2.0-next.0 (lockstep core train, CONSISTENCY #128). Status and gate evidence: hub `STATE.md`.

## Follow-ups (not in 0.2.0-next.0)
1. Before the generated CRUD API (v2 HTTP layer) calls the ORM: an allow-list for request-driven
   `?include=` relation names, and opt-in totals plus an offset cap for `paginate()` (hub `docs/12`
   §3.2).
2. Commands a service provider registers in `register()` are not in the CLI yet (it would need a
   boot per CLI call); an app's own `withCommands()` commands are.
3. Node 24 has no `--allow-net`: the replay sandbox closes the network with in-process barriers
   there. Revisit when the minimum Node version moves.

## fix/ci-cross-platform (Windows and macOS CI for 0.2.0-next.0)
- **Done:**
  - The real-server global setup (`test/helpers/db-servers.ts`) needs Docker with Linux
    containers. A server that can't start is skipped, with the reason in the test title.
    `STRUTVANE_TEST_DOCKER=require` and Linux CI still fail loudly.
  - `realRoot()` resolves the project root once, which fixes the macOS `/var` → `/private/var`
    failures. Linked-root suites cover this on every OS (a junction on Windows).
  - The idempotency TTL test uses `createTestApp({ clock })`.
  - The Biome reflow tests get 90 s per call.
- **Left:** push the branch, confirm the Windows and macOS CI jobs, then merge into `main`. On
  Windows the real-server suites are skipped by design: GitHub's Windows runners only have
  Windows containers.

## How to verify
```bash
npm ci
npm run ci        # 3x in a row; needs Docker for the MySQL/MariaDB/PostgreSQL suites
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/*.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/*.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
```

## fix/release-0.2 (0.2.0-next.0 release blockers from the skeleton; branched from fix/ci-cross-platform)
Stopped 2026-11-18 at the usage limit; not pushed. Commits: compat 8e88e94, replay timeout 2ec0b7a,
Application database 2cd9d0b, ConfigOf/RoutesOf e937372, then this WIP commit (resources.json).
- **Done (committed, targeted suites green; full gate NOT run yet):**
  1. compat `^0.2.0-next.0`; CLI never refuses itself; hints derive the range from the CLI version
     (`compatRangeFor`); `test/console/compat.test.ts` (verified red on the old range).
  2. Application database: lazy `DatabaseConnectionToken` from config/database.ts over DB_*,
     schema.json + tenancy at boot, `runWithConnection` per request/command, tenant scope per
     request, closed on shutdown. `test/database/orm/app-database.test.ts` green on SQLite,
     PostgreSQL, MySQL, MariaDB; `test/database/lazy-driver.test.ts`, `test/foundation/database.test.ts`.
  4. `ConfigOf`/`RoutesOf` exported; public-entry tsc test (verified red without) + test-d.
  5. `--replay-timeout` / `DB_MIGRATION_REPLAY_TIMEOUT` (1 s..10 min, default 10 s);
     `test/runtime/replay-timeout.test.ts`. Changesets for 1, 2, 4, 5; README updated.
- **Done: 3. resources.json** (WIP 2492d9f + follow-up): `INTERNAL_TABLES` shared with the resource
  controller, model-derived fillable/hidden (`model-options.ts`), real primary key;
  `test/schema/resources-from-models.test.ts` green. **Decision (coordinator, 2026-11-18): `users`
  and `teams` stay on INTERNAL_TABLES (F-01 wins); auth provides its own users screen.** Documented
  in README.
- **Next:** the gate:
  `npm run ci` 3x (≈8.5 min each; baseline was green apart from a failure caused by a mid-run
  edit), once with `STRUTVANE_TEST_DOCKER=off`; code rules, deps, pack + check-package, publint
  --strict, attw esm-only, `npm audit --omit=dev --audit-level=high` (commands in "How to verify"
  above). Skeleton follow-ups: delete its `acceptCompatOnce()` + KNOWN BUG test; regenerate its
  .strutvane (users now internal); add `DB_MIGRATION_REPLAY_TIMEOUT` to its .env.example/config.
