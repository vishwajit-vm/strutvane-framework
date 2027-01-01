# Models and the query builder (ORM)

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Migrations, connections and tenancy are in [database.md](database.md). On the docs site: [ORM](https://strutvane-docs.vercel.app/docs/latest/orm/), [Querying](https://strutvane-docs.vercel.app/docs/latest/orm-querying/), [Relationships](https://strutvane-docs.vercel.app/docs/latest/orm-relationships/), [Factories](https://strutvane-docs.vercel.app/docs/latest/orm-factories/), [Seeding](https://strutvane-docs.vercel.app/docs/latest/seeding/).

## Models

```ts
// app/models/post.ts: columns come from the generated .strutvane/types/models.d.ts
import { Model } from '@strutvane/framework/database'

export class Post extends Model('posts', { fillable: ['title'] }) {
  author() {
    return this.belongsTo(User, 'author_id')
  }
}

const page = await Post.query().with('author').orderBy('created_at', 'desc').paginate(25)
```

### Models for a package's own tables

A package can't add its tables to the app's generated types, so it uses `packageModel(table, options)`: the same ORM class (tenant scope, events, soft deletes, transactions, `aggregate()`), with column names as plain strings and rows as `Readonly<Record<string, unknown>>`. The app's own models keep `Model(table)` and its compile-time column checks.

```ts
import { count, packageModel } from '@strutvane/framework/database'

export class Reaction extends packageModel('reactions', { fillable: ['comment_id', 'emoji'] }) {}
const totals = await Reaction.query().where('comment_id', id).aggregate({ by: { emoji: 'emoji' }, values: { n: count() } })
```

`tenantColumn()` and `tenantMode(table)` tell code outside the app which column the tenant guard enforces ([database.md](database.md)).

## Timestamps and the app clock

`created_at`, `updated_at` and `deleted_at` are the ORM's own columns: `create()` and `save()` set them, `delete()` on a soft-deleting table sets `deleted_at`, and `restore()` clears it. Since 0.7.0 (RFC-0042 E2) their time comes from the app's clock, `ClockToken`, not straight from the system clock: the `Application` hands the bound clock to the ORM at kernel boot, after every provider's `register()`, so a provider or a test that rebinds `ClockToken` is honoured. In production nothing changes (the default clock is the system clock). In a test, rows, logs and events then show one time:

```ts
import { ClockToken, createTestClock } from '@strutvane/framework/core'

const clock = createTestClock(Date.UTC(2030, 0, 1))
app.container.value(ClockToken, clock) // before app.boot()
await app.boot()
const post = await Post.create({ title: 'Hi' })
post.created_at?.toISOString() // '2030-01-01T00:00:00.000Z'
clock.advance(60_000)
await post.save() // updated_at is one minute later
```

Scripts without an `Application` call `configureOrm({ clock })` (`@strutvane/framework/database`) themselves.

- **Process-wide.** The ORM has one clock per process: two apps booted in one test worker share the clock of the one booted last. An app puts the system clock back when it shuts down, unless a later app has set its own.
- **Not the app clock:** `timeout(ms)` deadlines (they must be real time) and UUIDv7 keys (they must stay unique while a test clock stands still).
- A clock whose `now()` returns anything but a finite number of milliseconds is refused (`RangeError`) before a row is written.

## Safe writes: `update()` and `lockForUpdate()`

Since 0.7.0 (RFC-0042 W1) the builder has a conditional update and a row lock. Both are the builder's own statements, so the tenant scope, soft deletes, global scopes, `wherePolicy()` filters, `withSignal()` and `timeout()` apply exactly as they do on `get()`.

**`update(values)`** changes the rows the query selects and returns how many **matched**. Rows that already held the value still count. That makes it a compare-and-set, the safe way to claim work:

```ts
const won = await Delivery.query().where('id', id).where('state', 'pending').update({ state: 'sending' })
if (won === 0) return // another worker claimed it first
```

- Values go through the model's casts and column serialisation, as `save()` writes them. `updated_at` comes from the app clock. `fillable` does not apply: this is server code choosing its columns, never request input.
- It fires no model events (a query-level write, as in Laravel).
- Refused with an `OrmUsageError` before any SQL runs:
  - no `where()` of its own (`update_without_condition`; the tenant scope doesn't count);
  - the tenant column, the primary key, `created_at`, `updated_at` or `deleted_at` in `values` (`update_forbidden_column`);
  - `orderBy()`, `limit()`, `offset()`, `with()`, `withCount()`, `selectRows()`, `lockForUpdate()`, a join, a `whereHas()` that reads the same table (MySQL refuses those), or empty `values` (`update_unsupported`);
  - an unknown column (`unknown_column`).
- A tenant can't update another tenant's rows: the tenant condition is AND-ed outside your conditions, so a crafted `orWhere` can't widen it. On PostgreSQL, row-level security still holds after `unsafeWithoutTenancy(reason)`.
- On MySQL and MariaDB the "matched rows" count relies on the client flag `CLIENT_FOUND_ROWS`. mysql2 sets it by default, and the framework forces it on even when the connection options say `flags: '-FOUND_ROWS'`.

**`lockForUpdate()`** locks the rows a read returns (`SELECT … FOR UPDATE`) until the transaction ends. For caps ("at most 50 versions"), lock the **parent** row, then count and insert:

```ts
await db.transaction(async () => {
  const form = await Form.query().where('id', formId).lockForUpdate().firstOrFail()
  const versions = await FormVersion.query().where('form_id', form.id).count()
  if (versions >= 50) throw new Error('version cap reached')
  await FormVersion.create({ form_id: form.id, version: versions + 1 })
})
```

- It only works inside `transaction(…)` (`lock_outside_transaction` otherwise).
- It works with `get()`, `first()`, `find()`, `exists()` and `selectRows()`. `count()`, the other aggregates, `paginate()`, `cursorPaginate()`, joined (`belongsToMany`) queries and a `lockForUpdate()` inside a `whereHas()` callback throw `lock_unsupported_query`. Relations loaded with `with()` are separate reads and are not locked.
- **Lock by key (MySQL, MariaDB).** InnoDB locks every index record a locking read or an `update()` scans, and the gaps between them, until the transaction ends. Lock by primary key, or give tenant tables indexes that start with the tenant column (`(tenant_id, status)`): a condition no such index covers can scan, and so lock, other tenants' rows. No data crosses tenants, but their writes wait for your transaction.
- **SQLite** has no row locks. A transaction whose first query locks starts as `BEGIN IMMEDIATE`, so it holds the database's write lock before it reads. Another process then waits (up to 5 s, or the query's `timeout()`, and without blocking the event loop) instead of failing at once; `withSignal()` ends the wait early. Its `COMMIT` waits the same way for another process's readers. Every other SQLite transaction still starts with a plain `BEGIN`, now sent with its first statement, so an empty transaction sends nothing, and queries started together (`Promise.all`) share that one `BEGIN`. A `lockForUpdate()` that is not the first query of its transaction, or that starts together with other queries, throws `lock_unsupported`. PGlite has one connection, so the lock is always held.

## Aggregates, buckets and plain rows

- **Aggregates, buckets and plain rows** (RFC-0014). Next to `count()`, the builder has `sum`, `avg`, `min`, `max` and `count(column)`, a grouped `aggregate()`, and `selectRows()`.

  > **Warning (0.5): never take column names, group keys or buckets from request input** (`?groupBy=`, `?sum=`, `?fields=`). Readable-field checks (RFC-0014 §3: `Model.column(name, { readable })`, `scopedQuery()`) arrive in a later release; today only hidden columns are refused. Write every column in app code, as in the example below.

  ```ts
  import { bucket, count, max, sum } from '@strutvane/framework/database'

  const paid = await Invoice.query().where('status', 'paid').sum('amount') // '1250.50' | null
  const rows = await Invoice.query()
    .where('created_at', '>=', from)
    .withSignal(request.signal) // a client that goes away cancels the query on the server
    .timeout(5_000)
    .aggregate(
      {
        by: { day: bucket('created_at', 'day', { timeZone: 'UTC' }), status: 'status' },
        values: { total: sum('amount'), invoices: count(), largest: max('amount') },
        orderBy: [['total', 'desc']], // default: every `by` key ascending, NULLs last
        limit: 10,
      },
      { maxGroups: 5_000 },
    )
  // rows: readonly { day: Date; status: 'draft' | 'paid'; total: string | null; invoices: number; largest: string | null }[]
  const slim = await Invoice.query().selectRows('id', 'amount').latest().limit(50).get() // frozen plain rows
  ```

  - **Exact.** Integer and decimal sums are exact decimal text at the column's scale, never a JavaScript `number`; `avg` of those columns is computed exactly with `scale + 4` decimals, rounded half away from zero, identical on every engine. A `double` column gives a `number`. Empty sets give `null` (`count` gives `0`; write `?? '0'` for Laravel's `0`). A count past 2^53, or SQLite's int64 overflow, is `aggregate_out_of_range`; on SQLite, exact sums of a decimal with more than 15 digits are refused (`not_aggregatable`: SQLite stores decimals as floating point).
  - **Buckets** are `hour`, `day`, `week` (Monday, ISO 8601) and `month`, in UTC only; a timestamp key comes back as a `Date`, a date-column key as `'YYYY-MM-DD'`. PostgreSQL buckets don't depend on the session's time zone. Empty buckets are not invented.
  - **Scoped like `get()`:** the same WHERE and JOINs (tenant, soft deletes, global scopes, `wherePolicy`, relation builders), so an aggregate can never see a row the read can't. Hidden columns are refused in every position with the same answer as an unknown column. Wrong column kinds are `not_aggregatable` / `invalid_bucket` (HTTP 400); with types generated from 0.5 on (`kinds` in `.strutvane/types/models.d.ts`) `sum('title')` doesn't even compile.
  - **Bounded:** more groups than `maxGroups` (default `configureOrm({ maxAggregateGroups: 10_000 })`) are refused with `aggregate_too_many_groups` (HTTP 422), never truncated. `aggregate()` refuses a builder with `limit`, `offset`, `with()`, `withCount()` or `selectRows()` (`invalid_aggregate`): use the spec's `limit`. Ordering by an exact `avg` is refused; sort those groups in JavaScript. There is no `having` yet.
  - **Cancellation:** `withSignal(signal)` and `timeout(ms)` work on every read; see [Query cancellation](database.md#query-cancellation).

## What the API and the admin may see and write (`resources.json`, mass assignment)

- **`.strutvane/resources.json`** (what the generated API and the admin UI read) never lists framework or identity tables: `{ internal: true }` tables and every table on `INTERNAL_TABLES` (`users`, `sessions`, `cache`, `cache_locks`, `jobs` and the other queue tables, `notifications`, `schedule_locks`, `password_reset_tokens`, `personal_access_tokens`, `roles`, `permissions`, `teams`, `team_*`, `migrations`…) go to its `internal` list instead. The migrations the framework writes (`queue:table`, `cache:table`, `notifications:table`, `schedule:table`) create their tables `{ internal: true }`, so a table renamed in config stays internal too, as do relations to them. Configured framework table names are treated as internal as well: the table names set in `config/queue.ts` (a `database` connection's `table`, `failed.table`, `locksTable`, `batching.table`/`jobsTable`, `outbox.table`, `completed.table`), `config/cache.ts` (a `database` store's `table` and `lock_table`) and `config/notifications.ts` (`table`) are read by `migrate`, `migrate:*` and `sync` (each file run as the app runs it; one that throws stops the command with `config_file_unreadable`, naming the file) and by the app at boot, so a renamed table whose migration was generated before the flag existed still gets no resource, sidebar entry or generated route, and no model or factory stub of it is filled. (The scheduler's lock table has no setting; `schedule_locks` is on the list.) This is the same list the resource controller refuses (security review F-01): `users` and `teams` get no auto CRUD or sidebar entry; `@strutvane/auth` ships its own users screen, and an app writes a purpose-built controller with explicit fields. **Mass assignment comes from the model:** `sync` and `migrate` read `fillable`, `hidden` and `allowSensitive` from `app/models` (parsed, never run), and a field is fillable only if the table's model lists it; a model without `fillable` makes nothing fillable, like `Model.create()`. Secrets, hidden columns and privilege-like names (`is_*`, `*_by`, `role`, `plan`, `owner_id`, `user_id`, and timestamps that record a state change: `*_verified_at`, `approved_at`, `rejected_at`, `confirmed_at`, `activated_at`, `suspended_at`, `banned_at`, `blocked_at`, `locked_at`, `revoked_at`, `reviewed_at`, `paid_at`, `refunded_at`, `captured_at`, `settled_at`, `signed_at`, `accepted_at`, `expires_at`, `subscription_ends_at`, `last_login_at`, `password_changed_at`, `trial_ends_at`…, and `banned_until`-style sanctions) are never fillable unless the model also lists them in `allowSensitive`, and keys and managed columns never are. **Since 0.7.1 other `*_at` columns are ordinary columns** (framework#198): `due_at`, `placed_at`, `scheduled_at`, `starts_at`, `ends_at` or `published_at` go into a new model's `fillable` and appear in the admin's forms. Before, every name ending in `_at` counted as privilege-like; a model written then that lists such a column in `allowSensitive` keeps working (the entry is simply no longer needed), and one generated then still leaves it out of `fillable` until you add it. Protect a business date that only your code may set by leaving it out of `fillable`, or in the policy. Without a model only plain columns are fillable. **Titles and list columns (0.7.1, framework#190, #200).** Each resource's `titleField`, which names a row in lists, pickers, relation cells, breadcrumbs and search results, is guessed from the columns a client may see: `name`, `title`, `full_name`, `display_name`, `label`; then any other `*_name` (`company_name`, `first_name`); then `reference`, `number`, `code`; then the first required short text column, then any short text column; then `email` or another `*_email`; then a slug; and the primary key only when nothing fits. Only `string` columns count (a slug last); hidden and secret columns (including the model's `hidden`), the tenant column, phone numbers and identity or payment numbers (`ssn`, `passport_number`, `iban`, `card_number`…) are never a title. Before 0.7.1 only `name`, `title`, `label` and `email` were tried, so most tables were titled by their id. Choosing the title per model is planned (an RFC). The primary key is left out of the default list columns (`ui.listColumns`) unless it is the title. Model options must be literal string arrays: anything else is reported as a warning and makes that table's fields not fillable (fail closed). `primaryKey` is the table's real key (for example `t.uuid('code').primary()` gives `code`).

## Generated models and factories

- **New models are filled once, from their migration** (issue #13). `make:migration create_orders_table` writes `app/models/order.ts` with `fillable: []` (the columns don't exist yet). The first `migrate` (or `sync`) that sees the table rewrites that file, and only while it is still byte for byte the untouched stub: `fillable` gets the migration's own columns, and every `foreignId('customer_id').constrained()` gets `customer() { return this.belongsTo(Customer, 'customer_id') }`, named like the column (what the resource controller needs to check a written id against the related model's `view()`). Keys, managed timestamps, soft deletes, the tenant column, secrets, hidden columns and privilege-like names are left out and listed in a comment instead. A required `user_id`/`owner_id` → `users` is left out as the owner, which the generated API sets from the signed-in user ([crud-api.md](crud-api.md)); any other required column left out is warned about, because every create through the generated API would fail without it. A foreign key whose parent table has no model (or whose relation name would clash) gets no relation and stays out of `fillable`, so the app still boots. Change one character and the model is yours: it is never rewritten.
  - **The parent side too (0.4.1).** For each `belongsTo` it writes, `migrate` also adds the inverse to the parent model, in the one-line shape includes need: `orders() { return this.hasMany(Order, 'customer_id') }` on `Customer` (the child table in camelCase; two keys to one parent give `postsAsAuthor`, `postsAsEditor`), and for a pure pivot such as `product_tag`, `tags() { return this.belongsToMany(Tag, 'product_tag', 'product_id', 'tag_id') }` on `Product` and `products()` on `Tag`. Then `?include=orders` and `?include=tags` work after one `migrate`, with no hand edit. The method is only ever **added** at the end of the class (plus one `import` line); nothing already in the file changes, even in a model you edited. It is skipped, with a warning that shows the method to add by hand, when the model already declares that relation under any name, the name is taken (a member, a column, a model method), the class name is already bound to something else in the file, the file holds no single `extends Model('<table>')` class, or the pivot links a table to itself. It happens once, when the new table's model is filled: delete the method and it is not written back. Rename it freely; the next `migrate` lists the new name.
- **Boot check for writable foreign keys:** a fillable foreign key needs a `belongsTo` on it, or the boot stops with `unresolved_reference`. The method named like the column (`customer()` for `customer_id`) is used when there is one; otherwise the only `belongsTo` whose key is the column, whatever its name (#136). Two of those, neither named like the column, are refused as ambiguous. `migrate` applies the same rule when it warns, reading the relations from the model file's syntax tree. When the relation exists but can't be used (the related model's own options are invalid, for example a privilege-like column in its `fillable` without `allowSensitive`, or the relation points at another table: `reference_mismatch`), the boot error says that, with the ORM's own message.
- **New factories are filled once, from their migration**, like models: while `database/factories/post.factory.ts` is still the untouched stub (`defineFactory(Post, () => ({}))`, or the 0.3.0–0.3.1 one), `migrate` and `sync` give it a fake value for each column a row needs (NOT NULL without a default, plus nullable `string`/`text`): by kind and name (`email` → `` `post${sequence}@example.test` ``, `name` → a fake name, an enum → one of its values), with the row's `sequence` in unique columns. A required foreign key uses the parent's factory; when the parent has none yet, `migrate` creates it from the parent's migration (if the parent's model exists and its own required columns can be faked), so the seeder `make:migration … --seeder` wrote runs. Secrets, a key to the table itself, and keys to internal tables without a factory (`users` uses the app's `user.factory.ts`) get a comment instead. A generated factory nobody has changed is generated again when that changes it (for example once the parent factory its comment asked for exists). Change one character and the factory is yours.

## Seeders and factories

- Seeders and factories: `defineSeeder({ after, run({ db, env, tenantId, faker, call, skip }) })`, `defineFactory(Post, ({ faker, sequence }) => ({ … }))` with `count`, `state`, `for`, `has`, `recycle`. A seeder that has nothing to do calls `return skip('posts already has rows')` (what the `make:migration --seeder` stub does): it is reported as `Skipped PostSeeder (…)`, never as seeded, and is not recorded, so `migrate` offers it again next time.
- **Seeders and tenancy (0.5.7, B-26).** Seeders run without a tenant unless `db:seed --tenant <id>` names one: they enter `runWithoutTenant('seeders', …)`, which lets their hand-written SQL name tenant tables, but **model queries and factories on a tenant table still need a tenant**. On `migrate` (no tenant) such a seeder fails with `tenant_required`; the message and the retry line say `node strut db:seed --class <SeederName> --tenant <tenant id>`. Seed a team table per team with that command, wrap the factory calls in `runWithTenant(teamId, () => …)` inside the seeder, or `skip()` when no tenant is active (what the 0.5.6 `make:migration --seeder` stub of a team table does).
- **Links between team data and shared data (framework#130, 0.6.1).** A team pivot (`product_tag` with `t.tenant()`) may point at a `{ global: true }` table (`tags`). Both directions load: `?include=tags` on a product and `?include=products` on a tag, as do `withCount` and `whereHas` from the shared side. Every query that touches a team table anywhere (its own table, a pivot join, a count or an `EXISTS` subquery) runs with the active team set for PostgreSQL row-level security, so the pivot rows stay the team's own and the shared rows are read as shared data. Before 0.6.1 a query on the shared table did not set the team, so on PostgreSQL the pivot's RLS hid every link and the include returned `[]`.

## String primary keys

- **String primary keys:** `t.string('code', 32).primary()` is a key the app sets itself (the framework's `queue:table` migration uses one); the ORM and the API never generate it. Only `t.id()`, `t.uuid('id')` and string columns have `primary()`.

## The v1 model DSL

The v1 model DSL (`defineModel` + `field.*`) keeps working for existing apps; its Drizzle-based migration planning (`planMigration` and friends) is deprecated and will be removed in a later release. See [model-dsl.md](model-dsl.md).
