<div align="center">

# Strutvane Framework

**The backend & database core of Strutvane: declare models as fields and types, get migrations, a secured CRUD API with OpenAPI docs, tenant isolation, storage and safe uploads.**

[![Status: 0.1.0-next](https://img.shields.io/badge/status-0.1.0--next-orange)](https://github.com/vishwajit-vm/strutvane/blob/main/docs/14-roadmap.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Part of Strutvane](https://img.shields.io/badge/ecosystem-Strutvane-1f3a5f)](https://github.com/vishwajit-vm/strutvane)

</div>

> [!NOTE]
> **Status: `0.1.0-next.0`, implemented and tested, but not yet released to npm.** It follows the [package spec](https://github.com/vishwajit-vm/strutvane/blob/main/docs/06-package-framework.md), ADR-0003/0004/0007/0008/0009/0011, [RFC-0002](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0002-file-storage-and-uploads.md) (storage core) and [RFC-0003](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0003-errors-and-messages.md) (errors). The API may still change before `0.1.0`. Parts of mail and notifications and MySQL in the v1 runtime are not implemented yet (see [What's deferred](#whats-deferred)).

## What it is

Strutvane Framework is part of **[Strutvane](https://github.com/vishwajit-vm/strutvane)**, a TypeScript framework and package ecosystem for enterprise B2B applications. One model definition drives everything: the database schema and migrations, validation, the REST API, OpenAPI, the UI manifest and the tests. Since the v2 consolidation it also ships the kernel (`@strutvane/framework/core`), the shared contracts (`/contracts`), the installer and generator SDK (`/devkit`) and the CLI (`/console`, bin `strutvane`), which used to be separate packages; see [CONSOLIDATION.md](CONSOLIDATION.md). Auth and UI plug in through contracts, never imports.

## The v2 data layer (migration-first, own ORM)

New apps follow Laravel's flow: **migrations are the source of truth** and models hold behaviour only.

```ts
// database/migrations/2026_11_16_093000_create_posts_table.ts (node strut make:migration create_posts_table --seeder)
import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
      t.string('title', 200)
      t.slug('slug').from('title')
      t.foreignId('author_id').constrained('users').cascadeOnDelete()
      t.timestamps()
      t.softDeletes()
    })
  },
  down(schema) {
    schema.dropIfExists('posts')
  },
})
```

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

- `node strut migrate` replays the migrations **in a sandboxed child process** (no secrets, no network, a timeout, symlinks refused), applies the pending ones (atomically per migration on PostgreSQL and SQLite; resumable statement by statement on MySQL/MariaDB), regenerates `.strutvane/` (types, `resources.json`, `schema.json`, SQL) and the CRUD API routes (`routes/resources.gen.ts`), checks for drift, and in development runs new seeders once (see "The generated CRUD API"). Flags: `--pretend`, `--step`, `--seed`, `--force` (required in production), `--isolated`, `--replay-timeout`, `--database=<name>` (an extra connection; also on every command below except `sync`). Also `migrate:status`, `migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh`, `db:seed` (`--class`, `--tenant`, `--force`) and `sync`.
- **The replay timeout** stops a migration file that hangs (an endless loop, a top-level `await` on something that never settles). It is 10 s by default; on a very busy or slow machine raise it per run with `--replay-timeout=30s` (every command above takes it) or for the project with `DB_MIGRATION_REPLAY_TIMEOUT=30s` in `.env` (the flag wins). Values are milliseconds or `ms`/`s`/`min`, from 1 s to 10 min; anything else is refused naming the flag or key. Code calling `replayInSandbox(dir, { timeoutMs })` gets the same bounds.
- Engines: **MySQL 8.4+ (default)**, MariaDB (detected from the server version), PostgreSQL (node-postgres or PGlite) and SQLite (`node:sqlite`). Settings: `DB_CONNECTION` (`mysql`, `mariadb`, `pgsql`/`postgres`, `sqlite`), `DB_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`, `DB_SOCKET`, `DB_SSLMODE`, `DB_SSL_CA`, and for query cancellation `DB_QUERY_CANCEL`, `DB_MAX_CANCELS`, `DB_STATEMENT_TIMEOUT_MS`, `DB_CLIENT_CHECK_INTERVAL_MS` (PostgreSQL) and `DB_RELEASE_CEILING_MS` (see *Cancellation* below).
- **Several databases at once** (CONSISTENCY #132, RFC-0007). `DB_*` is the default connection; each extra one is declared by name in `config/database.ts` (`connections: { pgsql: { driver: 'pgsql' }, reports: { driver: 'sqlite' } }`) and reads its own `DB_<NAME>_*` keys (`DB_PGSQL_HOST`, `DB_REPORTS_DATABASE`, …; `DB_<NAME>_DRIVER` when the declaration has no `driver` and the name is not an engine). Use it with `db.connection('reports')` (`@strutvane/framework/database`), a model's `connection: 'reports'` option, `Post.on('reports')` for one query or save, and `node strut migrate --database=reports` (the same migrations, its own `migrations` table). A transaction on one connection never covers another. Each connection is checked and opened on first use, never at boot, so an app whose `.env` lists every key empty still starts; the first use then fails with `database_not_configured` (hint: the key to set), `unknown_connection`, `invalid_connection_name`, `invalid_database_config` or `secret_in_config` (`password`/`url` belong in `.env`, never in the config file). `app.shutdown()` closes every connection that was opened.
- **Connection safety, per connection** (default and named). *TLS:* a server on this machine (`localhost`, `127.x`, `::1`, a socket) may use any `DB_SSLMODE`, so the local Docker setup (`DB_SSLMODE=disable`) keeps working. In production (`APP_ENV=production`, or unset) a server on another machine defaults to `verify-full`, and `disable`/`prefer` are refused unless `DB_UNSAFE_NO_TLS=true` (`DB_<NAME>_UNSAFE_NO_TLS`) says so; outside production `prefer` to another machine means `require` (Node drivers can't fall back to plaintext). `sslmode`/`ssl-mode`/`ssl` in a URL count as the mode, other `ssl*` URL parameters are refused (`DB_SSL_CA` sets the CA), and a URL's `host`/`hostaddr`/`socketPath` parameters decide whether the server is on this machine. *PostgreSQL runtime role:* when a connection opens, the role is read from the catalog; a superuser, a `BYPASSRLS` role, a member of either (it can `SET ROLE`), or one that owns (or can become the owner of) a tenant table is refused in production with `privileged_database_role` (accepted only with `DB_UNSAFE_PRIVILEGED_ROLE=true`) and logged as a warning elsewhere. *Owner for migrations:* `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` + `DB_MIGRATION_PASSWORD` (`DB_<NAME>_MIGRATION_*` per connection), are used by `migrate`, `migrate:*` and `db:seed`, so the app's role owns nothing; grant it the data with `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO <app role>` (and `USAGE, SELECT ON SEQUENCES`). Connection names `migration`, `test`, and `<name>_migration` / `<name>_test` next to `<name>` are refused (their keys would overlap). `node strut security:check` reports `database:<name>`, `database-tls:<name>`, `database-migration-tls:<name>`, `database-role:<name>` and `tenancy:<name>` (`tenancyAudit` with the app's tenant column, e.g. `team_id`) for every connection; `--offline` skips the server checks.
- Tenancy: `t.tenant()` columns, composite tenant foreign keys and tenant-prefixed unique indexes in every engine's DDL, the ORM's tenant scope, and PostgreSQL row-level security (ADR-0007) created by the migration. Policies (ADR-0008) apply with `Model.query().wherePolicy(filter, { actor })` on every engine.
- **Aggregates, buckets and plain rows** (RFC-0014). Next to `count()`, the builder has `sum`, `avg`, `min`, `max` and `count(column)`, a grouped `aggregate()`, and `selectRows()`.

  > **Warning (0.5.0): never take column names, group keys or buckets from request input** (`?groupBy=`, `?sum=`, `?fields=`). Readable-field checks (RFC-0014 §3: `Model.column(name, { readable })`, `scopedQuery()`) arrive in a later release; today only hidden columns are refused. Write every column in app code, as in the example below.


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
  - **Cancellation** (`withSignal(signal)`, `timeout(ms)`, on every read including the eager loads of `with()`): a fired signal is refused before a connection is borrowed and stops a wait for one; a statement whose signal fires while it runs rejects at once with `QueryAbortedError` (`query_aborted`, or `query_timed_out`; HTTP 503 if it escapes, never retried), and inside `transaction()` the transaction can no longer commit. Its connection is destroyed, never reused, and its pool place is given back only once the statement has ended and the server has closed the connection, so aborted queries never take more server connections than the pool (exceptions: a forced close at a ceiling, counted as an orphan, and a PostgreSQL statement the client-side timeout gave up on, until the server notices the closed connection: within `DB_CLIENT_CHECK_INTERVAL_MS` where that check is in force, else counted as an orphan); when the server's own time limit for the statement is known, a place is never held longer than that limit plus 6 s (then the connection is closed by force and a warning is logged); with no known server limit (PostgreSQL `DB_STATEMENT_TIMEOUT_MS=0`, MySQL writes without server cancel) the place is held until the statement ends, so `timeout(ms)` alone does not bound a MySQL write. Each statement with a signal or time limit carries a server-side limit that ends it: PostgreSQL's `statement_timeout` (a tenant read with `timeout(ms)` also gets a transaction-local one), MySQL's `MAX_EXECUTION_TIME` hint on a `SELECT` and MariaDB's `SET STATEMENT max_statement_time`. On MySQL, writes and statements a hint can't reach have no server limit unless server cancel is on; their place is held until they end, and an aborted write may still commit. The limit is the statement's time limit rounded down to a few fixed steps (so it may end up to a fifth early, also as `query_timed_out`), or for a signal alone `DB_STATEMENT_TIMEOUT_MS` (default 5000; 0 = none; also PostgreSQL's pool `statement_timeout`). It never raises a lower limit already in force (the pool's, the session's or the server's default). When no server-side limit is known (`DB_STATEMENT_TIMEOUT_MS=0`, or a MySQL write, which `MAX_EXECUTION_TIME` doesn't cover), a cancelled statement keeps its pool place until it really ends: `DB_STATEMENT_TIMEOUT_MS=0` is for long-running jobs, never for a connection that serves a public API, and the app logs a warning at boot when it is set. Without server-side cancel, an aborted MySQL write keeps running and **may still commit**; the caller only learns that it was aborted. mysql2 keeps at most 256 prepared statements per connection: instances × pool size × 256 must stay below the server's `max_prepared_stmt_count` (16 382 by default). **Server-side cancel is off by default**: `DB_QUERY_CANCEL=true` (`DB_<NAME>_QUERY_CANCEL` per connection; `pgDriver(settings, { cancel: true })`, `mysqlDriver(options, server, { cancel: true })`) also stops the statement at once with a PostgreSQL CancelRequest or MySQL/MariaDB `KILL QUERY`, at most `DB_MAX_CANCELS` (0–64, default 2) at once per pool and the rest queued, so a pool never holds more than its size plus `DB_MAX_CANCELS` server connections. **Keep it off behind PgBouncer in transaction pooling, or a MySQL proxy (ProxySQL, a managed proxy), until it is proven there.** The PostgreSQL CancelRequest is never sent when the pool uses TLS to another machine or a custom `stream`/`Client` (the statement then ends at its timeout). SQLite and PGlite can only check before and after a statement. Invalid values of any of these keys stop the boot with the key named.
    - **Statements the server keeps running after the client left.** On PostgreSQL 14+ every pooled connection gets `client_connection_check_interval` (`DB_CLIENT_CHECK_INTERVAL_MS`, default 1000 ms; `0` leaves the server's own setting), as a startup setting of each connection, never a session `SET`. The pool first asks the server on a short-lived probe connection (a transaction-local `set_config`, rolled back) and adds it only when the server has it and accepts it, so PostgreSQL 13 and platforms without the kernel support keep working as before. Behind a connection pooler (PgBouncer) set `DB_CLIENT_CHECK_INTERVAL_MS=0`: the server watches the pooler's connection, not the app's. A busy backend then checks its socket and stops a statement whose connection was closed, for example one that reached the client-side query timeout with `DB_STATEMENT_TIMEOUT_MS=0`. A statement that failed without a server error code (that timeout, a lost connection) always gets its connection closed, never handed to the next caller, and the timeout is `query_timed_out` (503, never retried: a write may still run). MySQL/MariaDB connections get TCP keep-alive after 30 s of silence (`keepAliveInitialDelay`; mysql2 leaves it to the operating system, two hours on Linux), so a connection whose network went silent mid-statement fails after the operating system's probes instead of holding its place for hours; the app's own `keepAliveInitialDelay` wins.
    - **Orphans are counted.** Each driver's `orphans` count (and a logged warning) covers every connection given up on while the server may still run its statement: closed at its ceiling, given up by the client-side timeout without the PostgreSQL check in force, or an aborted statement's connection not closed by the server within 5 s (a slow close of an idle connection is only logged). A connection that never answered before the caller's statement was sent (the session-limit read) is closed but not counted: nothing of the caller's runs there.
    - **`DB_RELEASE_CEILING_MS`** (off by default; 0–86400000) bounds how long any released connection waits for its aborted statement, counted from the release and whatever the server limits are; it matters most where none is known (a MySQL write without server cancel, a statement without `DB_STATEMENT_TIMEOUT_MS`). Past it the connection is closed and counted as an orphan, so set it above the server limits in force. It trades the "never more server connections than the pool" bound for a bounded wait, so prefer server limits (`DB_STATEMENT_TIMEOUT_MS`) or `DB_QUERY_CANCEL` and use it as a last net.
    - **What MySQL's `MAX_EXECUTION_TIME` does not cover.** MySQL applies it only to read-only `SELECT`s: a `SELECT` that calls a stored function which writes is not limited by it, although the driver can't tell that from the text. Such a statement's connection is given up on at the limit (counted as an orphan) while the server may still run it, and commit. Don't call writing functions from a `SELECT` that has a signal or a time limit, or turn on server cancel. A statement that starts with an executable comment (`/*! … */`, MariaDB's `/*M! … */`) is never taken for a `SELECT` (the comment is SQL to the server), so it gets no hint.
- **`.strutvane/resources.json`** (what the generated API and the admin UI read) never lists framework or identity tables: `{ internal: true }` tables and every table on `INTERNAL_TABLES` (`users`, `sessions`, `cache`, `cache_locks`, `jobs` and the other queue tables, `notifications`, `schedule_locks`, `password_reset_tokens`, `personal_access_tokens`, `roles`, `permissions`, `teams`, `team_*`, `migrations`…) go to its `internal` list instead. The migrations the framework writes (`queue:table`, `cache:table`, `notifications:table`, `schedule:table`) create their tables `{ internal: true }`, so a table renamed in config stays internal too, as do relations to them. Configured framework table names are treated as internal as well: the table names set in `config/queue.ts` (a `database` connection's `table`, `failed.table`, `locksTable`, `batching.table`/`jobsTable`, `outbox.table`, `completed.table`), `config/cache.ts` (a `database` store's `table` and `lock_table`) and `config/notifications.ts` (`table`) are read by `migrate`, `migrate:*` and `sync` (each file run as the app runs it; one that throws stops the command with `config_file_unreadable`, naming the file) and by the app at boot, so a renamed table whose migration was generated before the flag existed still gets no resource, sidebar entry or generated route, and no model or factory stub of it is filled. (The scheduler's lock table has no setting; `schedule_locks` is on the list.) This is the same list the resource controller refuses (security review F-01): `users` and `teams` get no auto CRUD or sidebar entry; `@strutvane/auth` ships its own users screen, and an app writes a purpose-built controller with explicit fields. **Mass assignment comes from the model:** `sync` and `migrate` read `fillable`, `hidden` and `allowSensitive` from `app/models` (parsed, never run), and a field is fillable only if the table's model lists it; a model without `fillable` makes nothing fillable, like `Model.create()`. Secrets, hidden columns and privilege-like names (`is_*`, `*_at`, `*_by`, `role`, `plan`, `owner_id`, `user_id`…) are never fillable unless the model also lists them in `allowSensitive`, and keys and managed columns never are. Without a model only plain columns are fillable. Model options must be literal string arrays: anything else is reported as a warning and makes that table's fields not fillable (fail closed). `primaryKey` is the table's real key (for example `t.uuid('code').primary()` gives `code`).
- **New models are filled once, from their migration** (issue #13). `make:migration create_orders_table` writes `app/models/order.ts` with `fillable: []` (the columns don't exist yet). The first `migrate` (or `sync`) that sees the table rewrites that file, and only while it is still byte for byte the untouched stub: `fillable` gets the migration's own columns, and every `foreignId('customer_id').constrained()` gets `customer() { return this.belongsTo(Customer, 'customer_id') }`, named like the column (what the resource controller needs to check a written id against the related model's `view()`). Keys, managed timestamps, soft deletes, the tenant column, secrets, hidden columns and privilege-like names are left out and listed in a comment instead. A foreign key whose parent table has no model (or whose relation name would clash) gets no relation and stays out of `fillable`, so the app still boots. Change one character and the model is yours: it is never rewritten.
  - **The parent side too (0.4.1).** For each `belongsTo` it writes, `migrate` also adds the inverse to the parent model, in the one-line shape includes need: `orders() { return this.hasMany(Order, 'customer_id') }` on `Customer` (the child table in camelCase; two keys to one parent give `postsAsAuthor`, `postsAsEditor`), and for a pure pivot such as `product_tag`, `tags() { return this.belongsToMany(Tag, 'product_tag', 'product_id', 'tag_id') }` on `Product` and `products()` on `Tag`. Then `?include=orders` and `?include=tags` work after one `migrate`, with no hand edit. The method is only ever **added** at the end of the class (plus one `import` line); nothing already in the file changes, even in a model you edited. It is skipped, with a warning that shows the method to add by hand, when the model already declares that relation under any name, the name is taken (a member, a column, a model method), the class name is already bound to something else in the file, the file holds no single `extends Model('<table>')` class, or the pivot links a table to itself. It happens once, when the new table's model is filled: delete the method and it is not written back. Rename it freely; the next `migrate` lists the new name.
- **Boot check for writable foreign keys:** a fillable foreign key needs its `belongsTo`, named like the column, or the boot stops with `unresolved_reference`. When the relation exists but can't be used (the related model's own options are invalid, for example a privilege-like column in its `fillable` without `allowSensitive`, or the relation points at another table: `reference_mismatch`), the boot error says that, with the ORM's own message.
- Seeders and factories: `defineSeeder({ after, run({ db, env, tenantId, faker, call, skip }) })`, `defineFactory(Post, ({ faker, sequence }) => ({ … }))` with `count`, `state`, `for`, `has`, `recycle`. A seeder that has nothing to do calls `return skip('posts already has rows')` (what the `make:migration --seeder` stub does): it is reported as `Skipped PostSeeder (…)`, never as seeded, and is not recorded, so `migrate` offers it again next time.
- **New factories are filled once, from their migration**, like models: while `database/factories/post.factory.ts` is still the untouched stub (`defineFactory(Post, () => ({}))`, or the 0.3.0–0.3.1 one), `migrate` and `sync` give it a fake value for each column a row needs (NOT NULL without a default, plus nullable `string`/`text`): by kind and name (`email` → `` `post${sequence}@example.test` ``, `name` → a fake name, an enum → one of its values), with the row's `sequence` in unique columns. A required foreign key uses the parent's factory; when the parent has none yet, `migrate` creates it from the parent's migration (if the parent's model exists and its own required columns can be faked), so the seeder `make:migration … --seeder` wrote runs. Secrets, a key to the table itself, and keys to internal tables without a factory (`users` uses the app's `user.factory.ts`) get a comment instead. A generated factory nobody has changed is generated again when that changes it (for example once the parent factory its comment asked for exists). Change one character and the factory is yours.
- **String primary keys:** `t.string('code', 32).primary()` is a key the app sets itself (the framework's `queue:table` migration uses one); the ORM and the API never generate it. Only `t.id()`, `t.uuid('id')` and string columns have `primary()`.

The v1 model DSL below keeps working for existing apps; its Drizzle-based migration planning is deprecated and goes away in 0.3.

## What's inside

| Layer | What you get |
|---|---|
| **Model DSL** | `defineModel()` + `field.*` (string, text, email, url, uuid, integer, bigInteger, decimal, float, boolean, enum, date, datetime, json, belongsTo, hasMany). Every modifier is validated when the model is defined. Exact types: `InferModel`, `CreateInput`, `UpdateInput`. |
| **Migrations** (ADR-0009) | A planner that never guesses about renames (an injected `resolveRename` decides), blocks destructive changes unless allowed, and drives drizzle-kit only with diffs that cannot prompt. Timestamped SQL files record every decision. The migrator applies pending files atomically under a lock and detects drift. |
| **Data access** | Per-model repositories: create, find, update, delete (soft or hard), restore, list. Tenant scope in every statement *and* Postgres row-level security; keyset (cursor) and offset pagination; `QueryFilter` → SQL with the two-valued, NULL-safe semantics of ADR-0008. |
| **HTTP** | `createHttpApp(app, { resources })` on Hono: list, show, create, update, delete, restore and `POST /query` per model, the list protocol of ADR-0011, deny-by-default permissions, hooks, domain events, security headers, body limits, `/health`, `/ready`. Every failure is an RFC 9457 problem with catalog messages. |
| **OpenAPI & manifest** | OpenAPI 3.1 at `/openapi.json` and a readable, script-free page at `/docs` (validated in tests; public in `APP_ENV=local`, for identified callers elsewhere) with `x-strutvane-*` extensions; the resource manifest at `/.well-known/strutvane.json` with per-actor capabilities. |
| **Storage** (RFC-0002 core) | `local` and `memory` disks behind the `StorageDisk` contract, path-safe keys, streaming with sha256, signed temporary URLs; streaming multipart parsing with limits enforced *while* streaming; magic-byte MIME detection; `UploadedFile.store()`. |
| **Testing** | `@strutvane/framework/testing`: `createTestApp()`, `defineFactory()` (deterministic fake data), `factory()`, `actingAs()`, `refreshDatabase()`, typed request helpers, on real SQLite or PGlite. |
| **App runtime** | What a generated app runs on: the zero-option provider (`/provider`), custom routes (`/http`), seeders (`/database`), `loadProject()` / `bootProject()` / `startServer()`, and the CLI commands `node strut dev`, `start`, `build`, `migrate`, `migrate:status` and `db:seed` (contributed via `strutvane.commands`). |

## Quick start

```ts
import { createApp } from '@strutvane/framework/core'
import { createHttpApp, defineModel, field, frameworkProvider } from '@strutvane/framework'

export const Customer = defineModel('Customer', {
  name: field.string(120).searchable().sortable(),
  email: field.email().unique(),
  invoices: field.hasMany('Invoice'),
}, { tenant: true })

export const Invoice = defineModel('Invoice', {
  number: field.string(32).unique().searchable().sortable(),
  amount: field.decimal(12, 2).min(0).sortable().filterable(),
  status: field.enum(['draft', 'sent', 'paid']).default('draft').filterable(),
  customer: field.belongsTo('Customer').filterable(),
  notes: field.text().optional(),
}, { tenant: true, softDeletes: true })

const app = createApp({
  config: {},
  providers: [frameworkProvider({ database: { driver: 'sqlite', url: 'file:dev.db' }, models: [Customer, Invoice] })],
})
await app.boot()

// GET/POST /api/v1/invoices, GET/PATCH/DELETE /api/v1/invoices/:id, POST …/:id/restore,
// POST /api/v1/invoices/query, /openapi.json, /.well-known/strutvane.json, /health, /ready
export const http = createHttpApp(app, { resources: [Customer, Invoice] })
```

`http.fetch` works with any runtime adapter (`@hono/node-server`, Bun, Deno, workers).

### Migrations

```ts
import { migrate, planMigration, readMigrations, readSnapshot, writeMigration } from '@strutvane/framework'

const dir = 'database/migrations'
const previous = (await readSnapshot(dir, 'sqlite')).models
const plan = await planMigration({
  dialect: 'sqlite',
  previous,
  next: [Customer.definition, Invoice.definition],
  resolveRename: (candidate) => 'rename', // the CLI asks you; CI replays recorded answers
})
await writeMigration(dir, plan, [Customer.definition, Invoice.definition], { name: 'add invoices' })
await migrate(db, await readMigrations(dir))
```

Possible renames without a resolver throw `RenameResolutionRequiredError` (never a guess); drops, narrowing, enum-value removal and new `NOT NULL` columns throw `DestructiveChangeError` unless `allowDestructive` is set.

### Listing

```
GET /api/v1/invoices?filter[status][in]=draft&filter[status][in]=sent&filter[amount][gte]=100
                    &sort=-amount&page[size]=25&page[cursor]=…&search=acme&include=customer
```

Only `filterable`, `sortable` and `searchable` fields (and allow-listed `include`s) are accepted; anything else is a 422 that lists *every* problem. Use `serializeListParams()` on clients so both sides speak the same protocol.

### Testing

```ts
import { createTestApp } from '@strutvane/framework/testing'

const t = await createTestApp({ resources: [Customer, Invoice] })
const alice = t.actingAs({ id: 'u1', type: 'user', roles: [], attrs: {} }, { tenantId })
const res = await alice.resource(Customer).create({ name: 'Acme', email: 'billing@acme.test' })
expect(res.status).toBe(201)
await t.refreshDatabase()
await t.close()
```

## In a Strutvane app

`create-strutvane` registers `@strutvane/framework/provider` in `strutvane.config.ts`. The runtime then
discovers everything by convention, so there is nothing to wire by hand:

| Where | What |
|---|---|
| `config/*.ts` | Loaded by file name (`config/database.ts` → `app.config('database')`), after `.env` (real environment variables win). |
| `APP_ENV` | Trimmed and lowercased; empty means unset; unset means `production`. `sv` commands run with the value the CLI resolved (process env, `.env.<--env>`, `.env`), so the CLI's guard and the command never disagree. |
| `app/models/*.model.ts` | Every model gets its CRUD API under `config/api.ts` `prefix` + `version` (default `/api/v1`). |
| `app/resources/*.resource.ts` | `defineResource(Invoice, { … })` replaces a model's default resource config. |
| `app/http/routes/*.ts` | `export default [route.get('/hello', { public: true, handler })]`. A route needs `permission`, or `public: true`, or else a signed-in actor (deny-by-default). Handlers get the app's services (see below) and may set `bodyLimit` (bytes) for uploads. |
| `config/filesystems.ts` | `{ default: 'local', disks: { local: { driver: 'local', root: 'storage/app/private' } } }` (`local` or `memory`; that disk is the default when the file is missing). Disks sign temporary links with `APP_KEY` (`config/app.ts` `key`, an HKDF subkey) and the app serves them at `/storage/<disk>/…`. |
| `dist/web/` | `node strut start` serves the built UI (`node strut build`) next to the API: files, then `index.html` for client-side routes (never for the API base path, `/_strutvane`, `/storage` or discovery documents), with a page CSP. |
| `vite.config.*` | `node strut dev` mounts the project's own Vite (resolved from the project's `node_modules`; the framework has no Vite dependency) in middleware mode on the same port, with HMR over the same server: one URL for the API and the UI, so the UI's `/api/v1` fetches and auth's `trustedOrigins: [APP_URL]` work without a proxy. Vite only gets `GET`/`HEAD` requests the API did not answer, outside the API base path and framework paths (the same rule as `dist/web`). It serves only the UI: `server.fs.strict` with `fs.allow` limited to the UI root (Vite's `root`) and the `node_modules` folders, `fs.deny` keeping Vite's defaults (`.env*`, keys and certificates, `.git`) and adding `*.sqlite*` anywhere plus the project's `database/`, `storage/`, `config/` and `.strutvane/local/`, and `server.cors: false` (one origin, so no CORS). Your `vite.config.*` can add to `fs.allow`/`fs.deny` (Vite merges the lists) but not turn these off. Without a Vite config or an installed `vite`, `node strut dev` serves the API only and says so. A port that cannot be bound (taken, privileged, unknown interface) fails with `ServerListenError` (`port_in_use`, … plus `host`/`port`), which the CLI reports as a config error: change `APP_PORT` or pass `--port`. |
| `database/migrations/` | `node strut migrate` diffs the models with `snapshot.json`, writes a timestamped `.sql` file and applies it together with hand-written `.sql`/`.ts` migrations, in timestamp order (`--pretend`, `--rename old=new`, `--separate old=new`, `--allow-destructive`). |
| package migrations | A dependency whose package.json declares `"strutvane": { "migrations": "./migrations" }` ships `<folder>/<dialect>/*.sql`; `node strut migrate` applies and tracks them with the app's files (e.g. `@strutvane/auth`'s identity tables), so a package needs no separate migration step. They run as the database owner, so only folders the CLI vetted contribute (`ctx.packageMigrations()`): the app imports the package in `strutvane.config.ts`, it is a direct dependency named `@strutvane/*` or `strutvane-plugin-*`, a third-party one declares a matching `strutvane.compat`, and the folder and every file in it resolve inside the package. Anything else is ignored (`node strut doctor` warns); the framework never scans `node_modules` itself. `--pretend` and `migrate:status` show each migration's package. |
| `database/seeders/` | `node strut db:seed` runs `database.seeder.ts`, which calls the other seeders in order (`node strut make:model` registers each new model's seeder there, parents before children); `--class InvoiceSeeder` runs one. When `DatabaseSeeder` runs nothing while other seeder files exist, `db:seed` warns and names them. |
| `database/factories/` | `related('Customer')` on a `belongsTo` field reuses an existing Customer in the same tenant (children spread over the first 100 in turn) and creates one only when there is none; `related('Customer', { create: true })` always creates one. Factory definitions and overrides may set every column, `readOnly` ones included (`readOnly` limits API clients, not trusted server code), typed per field (`FactoryAttributes<M>`). |

```ts
// database/factories/invoice.factory.ts
import { defineFactory } from '@strutvane/framework/testing'
import Invoice from '../../app/models/invoice.model.ts'
export default defineFactory(Invoice, ({ fake, related, sequence }) => ({
  number: `INV-${sequence}`,
  amount: fake.decimal({ min: 10, max: 10_000, scale: 2 }),
  customer: related('Customer'), // an existing customer when there is one
}))

// database/seeders/invoice.seeder.ts
import { defineSeeder } from '@strutvane/framework/database'
import InvoiceFactory from '../factories/invoice.factory.ts'
export default defineSeeder('InvoiceSeeder', async ({ create }) => {
  await create(InvoiceFactory, 10)
})

// database/seeders/database.seeder.ts (what `node strut db:seed` runs)
import { defineSeeder } from '@strutvane/framework/database'
import CustomerSeeder from './customer.seeder.ts'
import InvoiceSeeder from './invoice.seeder.ts'
export default defineSeeder('DatabaseSeeder', async ({ call }) => {
  await call(CustomerSeeder)
  await call(InvoiceSeeder)
})
```

Per-resource hooks (`defineResource(Invoice, { hooks: { afterCreate(record, ctx) {…} } })`) get
`ctx.repository`, `ctx.repositoryFor(model)` (another model, e.g. to recompute totals), `ctx.scope`
(`{ tenantId }`) and `ctx.app` (storage, logger, config).

Global resource hooks: `resource.beforeQuery` narrows list and row filters, `resource.serialize` shapes each
record on the way out (payload `{ resource, type, actor, record }`, `type` being the permission
prefix such as `invoice`), and `resource.beforeWrite` (`{ resource, type, action, actor, tenantId,
input }`) may refuse a create or update before it reaches the database. A Strutvane error thrown by
any hook handler (`ForbiddenError`, `ValidationError`, …) becomes that problem, never a 500.

A custom route handler receives, besides `request`, `params`, `query`, `actor`, `tenantId` and `json()`:

```ts
route.post('/invoices/:id/mark-paid', {
  permission: 'invoice.update',
  handler: async (c) => {
    const repo = c.repository(Invoice)                 // same repositories as the CRUD routes
    const scope = await c.scopeFor(Invoice, 'update')   // tenant + the actor's policy filter
    const paid = await repo.update(c.params.id, { status: 'paid' }, scope)
    if (!paid) throw new NotFoundError()                // not visible to this actor = 404
    return paid
  },
})
route.post('/notes/:id/attachments', {
  bodyLimit: 12 * 1024 * 1024,                          // per route; the app default is 1 MiB
  handler: async (c) => {
    const form = await c.multipart({ maxFileSize: 10 * 1024 * 1024, fileFields: ['file'] })
    const stored = await form.file('file')?.store('notes', { storage: c.storage, id: uuidv7, tenantId: c.tenantId })
    // temp files are deleted when the handler returns, whatever happened
  },
})
```

`c.params` is typed from the path (`/invoices/:id` → `c.params.id: string`). `c.where(Model, filter)` binds a server-written `QueryFilter` for repository calls (`repo.count(c.where(Task, { op: 'eq', field: 'status', value: 'done' }), c.scope)`). `c.scope` is `{ tenantId }` (tenant-scoped models refuse to run without it), `c.authorize(permission, record?)` throws 401/403, `c.storage` is the StorageManager and `c.app` the booted application.

Other packages join the request pipeline through core hooks, never imports. `http.onRequest`
handlers may set `actor`/`tenant`, add response `headers` (a refreshed session cookie), or answer
the request themselves with `response` + `control.stop()` (sign-in routes, the log viewer); such
answers still get security headers, `X-Request-Id` and `http.onResponse`. The payload types and
hook names (`HttpRequestHookPayload`, `HttpResponseHookPayload`, `HTTP_HOOKS`) come from
`@strutvane/framework/contracts` and are re-exported here. `http.onResponse` receives `route`, the matched
route template (`/api/v1/invoices/:id`), or nothing for unmatched requests. Policies get their schema
from a model with `policySchema(Invoice)` (typed per field, so `row.stage.eq('won')` and `row.amount.lte(100)` type-check and a typo does not compile) (plain data in `@strutvane/auth`'s `ModelSchema` shape).

## Security notes

- **Deny by default.** Without a bound `PermissionProvider` (`@strutvane/auth`), `createHttpApp` refuses to start unless `APP_ENV=local` (allow-all with a warning) or `publicApi: true` is set explicitly.
- **Tenancy, twice** (ADR-0007). Tenant models get `tenant_id`, per-tenant unique indexes, a RESTRICTIVE RLS policy with `ENABLE` + `FORCE`, and `NULLIF(current_setting('app.tenant_id', true), '')::uuid`. Repositories add `tenant_id = ?` to every statement *and* set the tenant transaction-locally with `set_config(…, true)`. `tenancyAudit(db, { column })` (the tenant column, `tenant_id` by default; `auditConnection(connection)` adapts an ORM connection) flags unprotected tables, restrictive policies that do not check the tenant, tables owned by the runtime role, views without `security_invoker` (and materialized views), `SECURITY DEFINER` functions, and roles that bypass RLS. The runtime role must never own the tables, be a superuser or have `BYPASSRLS`.
- **Record-dependent rules work.** A rule that needs the row ("members update their own deals", "won deals cannot be deleted") is decided with the row: row actions are allowed when `can()` allows them or the row filter is not FALSE, the row must lie inside that filter (else 404), and update, delete and restore are re-checked with the record (403 when it refuses).
- **No enumeration.** Rows outside the tenant or the policy filter are 404, exactly like missing rows.
- **Writes are checked after the fact** (the `WITH CHECK` of RLS, on every engine). A created row must match the actor's `create` filter and an updated row its `update` filter, inside the same transaction; otherwise the write is rolled back with 403. Record-level `can()` for an update sees the row as it would be after the change. `Scope.check` (repository) overrides the default (`Scope.filter`).
- **Hooks narrow, never widen.** A `resource.beforeQuery` result is AND-ed with the PermissionProvider's filter.
- **References are checked in scope.** A `belongsTo` id must name a row of the same tenant that the actor may `view` (foreign keys alone would accept another tenant's id).
- **Field-level filter rules.** When the PermissionProvider implements `filterableFields(actor, resourceType)` (resolved once per list request), filters, sorts and `POST /query` may only reference the fields it returns, intersected with the model's own allow-lists; any other field is a 422 (`filter_not_allowed` / `sort_not_allowed`), and search silently skips searchable fields outside the set. Cursors are bound to the sort, so they follow the same rule. Providers without the method keep the model's allow-lists alone.
- **Hidden fields stay server-side.** `hidden()` fields are never serialised, never writable (`unknown_field`), absent from OpenAPI and the manifest, and cannot be filterable, sortable or searchable (rejected when the model is defined). Hidden and `sensitive()` field keys are registered at boot with core's log redaction (`registerSensitiveKeys`), which core's fallback logger and `@strutvane/logs` both apply.
- **Query cost is bounded.** Page size is at most 100 (or the resource's `pageSize.max`, also on `POST /query`), offset pages reach at most `MAX_OFFSET` (10 000) rows deep (cursors go further), total counts only where a resource sets `allowTotal: true`, at most 10 includes, and Postgres pools get a 5 s `statement_timeout` by default (`pool.statementTimeoutMs`, `0` disables).
- **A busy database is a 503, not a 500.** An exhausted pool, a statement or lock timeout, a lost or refused connection, a deadlock or serialization failure (PostgreSQL, MySQL/MariaDB, SQLite busy) answers 503 `service_unavailable` with `Retry-After: 2`, so clients retry instead of reporting a bug; the driver's message goes only to the server log. Bugs and configuration mistakes (syntax, permissions, an unknown host) stay 500.
- **Never trusted:** the payload's tenant, system fields and unknown keys (strict schemas → `unknown_field`), `$actor` references in client filters, malformed filter nodes (422 `invalid_filter`), client file names (keys are UUIDs), browser MIME types (magic bytes decide), filter text (`%`/`_` are literal; no `LIKE`), and `X-Forwarded-*` / `X-Request-Id` unless `trustProxy` says a proxy you run sets them.
- **Discovery needs an identity.** The manifest lists only resources the caller can use at all; `/openapi.json` is served to identified callers outside `APP_ENV=local` (`openapi: 'public' | 'authenticated' | false`).
- **Uploads** (RFC-0002): limits apply while streaming, including an idle timeout reset by every received byte and a total deadline (`totalTimeoutMs`, default 120 s). Markup anywhere in the sniffed head makes a file `text/html` or `image/svg+xml`, and wildcards such as `image/*` never allow active content (name `image/svg+xml` explicitly). Keys are lowercase, with no trailing dots or Windows device names; `storage.forTenant(id)` and `store(dir, { tenantId })` confine a tenant's files to `tenants/<id>/`. Signed links use an HKDF subkey of the secret; `createHttpApp({ signedFiles })` (or `serveSignedFile`) serves them with `nosniff`, a sandboxing CSP and active content as an attachment.
- **Aggregates (RFC-0014 threat model).** *Oracles over hidden or unreadable fields:* hidden columns are refused in aggregates, group keys, buckets and `selectRows()` with the same `unknown_column` answer as a missing column, before any SQL. *Cross-tenant aggregates:* an aggregate compiles the same WHERE and JOIN tree as `get()` through the same tenant check (`assertSelectScoped`), and on PostgreSQL runs with the same transaction-local tenant, so row-level security applies too. *Group-count exhaustion:* `maxGroups` is enforced in SQL (`LIMIT maxGroups + 1`) and refused, never truncated. *Identifier injection:* aliases match `^[a-z](?:[a-z0-9]|_(?!_)){0,49}$`, columns are checked against the schema and quoted, units, time zones and directions come from closed sets re-checked at run time, and bucket SQL comes from a fixed table (property-tested with fast-check). *Abort storms:* an aborted statement keeps its pool slot until it has ended on the server, every statement with a signal carries a server-side backstop, and server-side cancel (off by default) opens at most `maxCancels` cancel connections per pool and queues the rest, so a pool never holds more than its size plus `maxCancels` server connections. *A cancel hitting the wrong statement:* once a cancel is sent the connection is destroyed, never reused, and there is no `pg_cancel_backend(pid)` fallback (a pid may serve another client behind PgBouncer). The PostgreSQL CancelRequest is unencrypted, like libpq before PostgreSQL 17, so it is never sent when the pool uses TLS to another machine. *Request input:* in 0.5.0 aggregate columns, group keys and buckets must come from app code, never from a request (readable-field checks arrive later). Small-group inference (a group of one reveals a row) is a product rule for the caller.
- Broken Postgres connections are destroyed, never returned to the pool.

### Behind a proxy

| Option (`createHttpApp`, `serve`, `config/app.ts`) | Default | Why |
|---|---|---|
| `trustProxy` | `false` | Which proxies may set `X-Forwarded-For`/`-Proto`/`-Host` and `X-Request-Id`: a hop count (`true` = one) or, safer, their addresses or CIDR ranges (`['10.0.0.0/8']`; `'*'` is refused). Clients can send these headers themselves, so they are ignored unless a proxy you control overwrites them. |
| `publicUrl` | none | The URL users reach the app at. An `https://` URL makes request URLs report `https` even though TLS ends at the proxy. HSTS is sent over HTTPS in `APP_ENV=production` only, so a local `https://` dev server never pins your browser. |
| `TRUST_PROXY` (applications: `config/app.ts` `trustProxy`) | `0` | How many proxies run in front of the app. Used when `bootstrap/app.ts` does not call `middleware.trustProxies(…)` itself (that wins). An `https://` `APP_URL` makes the session and `XSRF-TOKEN` cookies `Secure` and turns on HSTS (production) even with `TRUST_PROXY=0`; `node strut doctor` warns about that combination (`proxy-https`), because the app then sees the proxy's address for every client. |

**Server limits** (`serve`'s `limits`, applications: `config/app.ts` `server` or `.env`). Slow or numerous clients can't hold the server's sockets; `0` turns a limit off, and a value that is not a whole number stops the start (`invalid_server_limit`):

| Limit | `.env` | Default | Why |
|---|---|---|---|
| `headersTimeoutMs` | `SERVER_HEADERS_TIMEOUT_MS` | 15 s | Request headers sent a byte at a time. |
| `requestTimeoutMs` | `SERVER_REQUEST_TIMEOUT_MS` | 130 s | A trickled body. The uploads' own deadline (120 s) plus margin, so a slow but progressing upload is never cut short. |
| `maxHeadersCount` | `SERVER_MAX_HEADERS` | 100 | Extra headers are dropped, never parsed. |
| `maxConnections` | `SERVER_MAX_CONNECTIONS` | 1024 | Connections beyond it are closed at once. |

**Caching.** A response for one user (an actor was resolved, the request carried `Authorization`, or the response sets a cookie) gets `Cache-Control: no-store` unless the handler set its own. `securityHeaders({ cacheControl })` changes the value (a value a shared cache may store, such as `public`, is used for anonymous responses only); `cacheControl: false` adds none.

`http.onRequest` handlers receive `clientAddress`: the TCP peer (from `serve`, or `@hono/node-server`'s `c.env.incoming`), or the trusted `X-Forwarded-For` hop. It is `undefined` when unknown, and controls keyed by address must then fail closed. `serve` also aborts `request.signal` when the client disconnects, cancels the response body, honours backpressure, and never streams `HEAD` bodies. Every response carries a `Permissions-Policy` that disables camera, microphone, geolocation, payment and similar features.

## The application core (v2)

An app built Laravel's way has `bootstrap/app.ts`, routes files and `node strut`:

```ts
// bootstrap/app.ts
import { dirname } from 'node:path'
import { Application } from '@strutvane/framework'
import web from '../routes/web.ts'

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withRouting({ web, health: '/up' })
  .withMiddleware((m) => m.validateCsrfTokens({ except: ['webhooks/*'] }))
  .withCommands([sendReportsCommand])
  .create()
```

- **Exports.** `@strutvane/framework` exports `Application`, `Route`/`defineRoutes`, the `route()`, `config()`, `app()`, `now()` and `redirect()` helpers, middleware and protections (`csrf`, `auth`, `can`, `throttle`, `signed`, `idempotent`), `FormRequest`, `ResourceController`, the exception handler, the security kit (`Keyring`, `Encrypter`, `UrlSigner`, `HttpClient`), maintenance mode, the cache manager and the session store. `route` is callable (`route('posts.show', { post })`) and still carries the deprecated v1 `route.get/post/…` builders. For typed route names, config keys and `ctx.user`, it also exports `RoutesOf`, `ConfigOf` and the `RouteRegistry`, `ConfigRegistry` and `UserRegistry` interfaces an app augments once:

  ```ts
  // bootstrap/app.ts
  import type { ConfigOf, RoutesOf } from '@strutvane/framework'

  declare module '@strutvane/framework' {
    interface RouteRegistry extends RoutesOf<[typeof web, typeof api]> {}
    interface ConfigRegistry extends ConfigOf<typeof config> {}
    interface UserRegistry { user: User }
  }
  ```

- **Facades** live on `@strutvane/framework/facades` (`Log`, `Cache`, `DB`, `Route`, `Storage`, `Http`, `Event`, `Crypt`, `Url`, `Queue`, `Bus`, `Mail`, `Notification`; `Hash` says "coming in 0.3"). They resolve from the current app's container, so tests can swap them, and the `Route` facade never shadows the `Route` builder.
- **The database in requests.** Models work in controllers, route closures, middleware, listeners and commands with no setup, Laravel-style. When the app boots it hands the ORM `.strutvane/schema.json` and the tenancy switch (`config/tenancy.ts`), and binds `DatabaseConnectionToken`: the default connection from `config/database.ts` (`default`, `host`, `port`, `database`, `username`, `socket`, `sslmode`, `ssl_ca`) over `DB_*` in `.env`, with `DB_PASSWORD`/`DB_URL` read from the environment when it connects. It is **opened by the first query** (so `/up`, `route:list` and other work that never queries never needs the database, and a database that is down fails only the requests that use it) and closed by `app.shutdown()`. Every request and command resolves its own app's connection, even with two apps in one process. With tenancy on, the tenant an `http.onRequest` hook resolves (the auth package) scopes every model query of that request; a request without one can't read tenant tables (fail closed). With `APP_ENV=testing`, the test database (`database.test_database`, else `DB_TEST_DATABASE`; `DB_<NAME>_TEST_DATABASE` for an extra connection) replaces the database name, in the app and in `node strut migrate`, `migrate:*` and `db:seed` alike (`APP_ENV` from the process environment first, then `.env`). Like Laravel, it replaces only the separate name: a `DB_URL` still names its own database. The database commands check this; the app does not. Under `APP_ENV=testing` they refuse with `test_database_required` when the test database is set but not reached (the same one as `DB_DATABASE`, or a `DB_URL`/`DB_MIGRATION_URL` that wins). With none set at all, `migrate:fresh`, `migrate:reset`, `migrate:refresh` and `migrate:rollback` refuse too, while `migrate`, `migrate:status` and `db:seed` warn and use the database the app would use. v1 (`defineModel`) projects have no test database. To use another connection (a test double, a replica), bind `DatabaseConnectionToken` in a provider's `register()` or on `app.container` before boot. On MySQL and MariaDB the app's connection compiles inserts without `RETURNING` (the row is read back by key), so one grammar fits every server version.
- **Serving.** `node strut start` (and `dev`) boots `bootstrap/app.ts` before the port opens (`startApplication()`); a broken route or a weak key never starts serving. `--force-debug` starts anyway with `APP_DEBUG=true` in production (debug pages stay off), as the `debug_in_production` hint says. The Node adapter hands the app the socket peer and `waitUntil`, so deferred work runs after the response and a graceful stop waits for it.
- **Commands.** `node strut list` (`help` is an alias) shows the app commands: `optimize`, `config:cache`, `route:cache`, `event:cache` (and their `:clear`), `event:list`, `route:list [--security]` (`routes` is the same listing; paths a package answers from the `http.onRequest` hook before routing, such as `@strutvane/auth`'s `/api/auth/*`, are not routes, so it names those hooks under the table), `cache:clear`, `cache:forget`, `cache:table`, `cache:prune-stale`, `key:rotate`, `env:encrypt`/`env:decrypt`, `down`/`up`, `log:tail`, `log:list`, `log:clear`, `session:flush`, `security:check [--audit]`, `storage:link [--force]`, the `queue:*` commands (below), `mail:test <to> [--mailer]`, `notifications:table`, `notifications:prune`, the scheduler's `schedule:*` (below), `make:command`, `make:rule`, `make:observer`, `make:controller [--resource] [--model=<Model>]`, `make:test <Name> [--unit] [--model=<Model>]` (a feature test in `tests/feature/` that boots the app in-process and sends requests to `app.handle()`, migrating the test database first through `tests/support/test-database.ts` when the app has it, or with `--unit` a test in `tests/unit/` that boots nothing; like Laravel's, `OrderTotalsTest` and `OrderTotals` name the same file, `order-totals.test.ts`, while `Latest` stays `latest.test.ts`), plus the commands the app registers with `withCommands()`. A `BootError` is reported with its hint and exit code 3.

### Queues (RFC-0006)

Jobs live in `app/jobs/` and are found by name, never by file path; only plain JSON data travels, signed with a key derived from `APP_KEY`:

```ts
// app/jobs/send-welcome-email.ts
import { defineJob } from '@strutvane/framework/queue'

export const SendWelcomeEmail = defineJob({
  name: 'send-welcome-email',
  tries: 3,
  backoff: [10, 60, 300],
  timeout: 30,
  unique: { key: (data) => data.userId, for: 600 },
  async handle({ userId }: { userId: string }, ctx) {
    // ctx.jobId (an idempotency key), ctx.attempt, ctx.signal (aborted on timeout), ctx.release(s), ctx.fail()
  },
})

await SendWelcomeEmail.dispatch({ userId: user.id })
await SendWelcomeEmail.with({ userId }).delay(60).onQueue('emails').afterCommit().dispatch()
await Bus.chain([Resize.with({ id }), Publish.with({ id })]).onFailure(Notify.with({ id })).dispatch()
```

- **Registering jobs:** workers (`queue:work`, `queue:retry`) import every file under `app/jobs/` and register its `defineJob` exports. A job kept elsewhere (a package's) is registered in a provider's `boot()` with `app.make(QueueManagerToken).jobs.register(Job)` (`QueueManagerToken` from `@strutvane/framework/queue`; the manager is bound after every provider's `register()`). A payload naming a job the worker doesn't know fails with `queue_job_unknown`, whose hint says exactly this.
- **Drivers:** `database` (the default: `node strut queue:table && node strut migrate`), `sync` (runs at dispatch; the default under `APP_ENV=testing`), `memory`, and add-on drivers such as `@strutvane/redis` (`registerQueueDriver`). Choose with `QUEUE_CONNECTION` or `config/queue.ts` (`default`, `connections`, `failed`, `maxPayloadBytes`).
- **Delivery is at-least-once.** A worker reserves a job for `retryAfter` seconds (90 by default) and acknowledges it when done. Every job `timeout` must be at most `retryAfter - 5`: the 5 s margin covers the work before the handler and the grace a timed-out handler gets. The worker renews the reservation just before the handler and before `failed()`, and when a reservation can't be renewed it leaves the job for its next delivery instead of running it. Two workers never reserve one job at the same time, and a crashed worker's job comes back by itself. A job that keeps crashing its worker is failed once its tries are used up.
- **A job that finished never runs again.** The worker records each finished job id (succeeded or failed for good) in the `queue_completed` table before it acknowledges the job, and keeps the records for 7 days (`completed: { retentionDays }` in `config/queue.ts`). A later delivery of the same id (a crash between recording and acknowledging, or the same signed payload written back into the queue) is not run again: only its follow-ups (the next chain step, batch bookkeeping) are completed. A job that became available longer ago than the retention is moved to the failed jobs (`queue_job_expired`) instead of run; `queue:retry` can still run it.
- **Payloads** must be plain data (no `Date`, class instances or functions), at most 64 KiB, with no secret-looking keys (`password`, `token`…): pass ids and load the rest in the handler. An edited, unsigned or unknown job is moved to the failed jobs without running.
- **Tenancy:** the dispatching tenant is restored around the handler and its `failed()` hook, so tenant scopes and row-level security apply as in the request. Unique-job locks are per tenant.
- **Timeouts:** JavaScript can't kill a promise, so on timeout `ctx.signal` is aborted and the handler gets a 5 s grace. One that stops is retried or failed as usual; one that doesn't is abandoned *still reserved* (no second attempt can start beside it), and `queue:work` exits with code 2 so its supervisor starts a clean process; the job comes back after `retryAfter`. The schema check before the handler and the `failed()` hook have the same deadline: a hook that never stops is given up on, the job is still recorded as failed, and the worker exits with code 2. The schema check and the hook run in the app scope and the job's tenant, like the handler. Pass `ctx.signal` to `fetch` and long loops. On the `sync` connection a timed-out attempt is final, and its `failed()` hook runs only once the handler has stopped.
- **A worker survives a bad turn:** a database failover, an unreadable outbox or a failed-job store that can't be written is logged (`queue.worker.error`) and the worker backs off (up to a minute) and carries on. When a next chain step or batch update can't be written (`queue_chain_push_failed`, `queue_batch_update_failed`), the job that ran is not undone: after a database or driver error it comes back 10 s later to finish only those steps; after a permanent one (a job renamed in a later deploy) it is reported and acknowledged. A unique lock that can't be released runs out on its own. Errors kept in the failed jobs and the logs have secret-looking values redacted (`password=…`, URL credentials, `Bearer` tokens).
- **Commands:** `queue:work [connection] [--queue=high,default] [--sleep] [--timeout] [--memory=512] [--max-jobs] [--max-time] [--stop-when-empty] [--once]` (`--once`: the next job, if there is one, then stop; `--max-time` counts seconds of work from when the worker starts, after the app has booted, like Laravel; it also stops a worker that is waiting or resting, within a second of the limit, and never starts a job past it, while a running job finishes) stops gracefully on SIGTERM/SIGINT (the running job finishes first) and when `queue:restart` writes a new marker; `queue:failed`, `queue:retry <id…|all>` (re-signed as a new job with an id derived from the failed one; a record that doesn't verify is reported and kept), `queue:forget <id>`, `queue:flush [--hours]`, `queue:clear`, `queue:prune-batches`, `queue:prune-outbox`. When the database driver's tables don't exist yet, `queue:work` and `queue:failed` stop with exit code 3 and `queue_tables_missing` (hint: `node strut queue:table`, then `node strut migrate`), not an internal error.
- **Batches:** `Bus.batch(rows.map((row) => ImportRow.with(row))).name('import').allowFailures().onSuccess(Done.with(x)).onFailure(Failed.with(x)).onFinish(Cleanup.with(x)).dispatch()` (Laravel's `then`/`catch`/`finally`: a builder with a `then` method would be a thenable) resolves to the batch id; `Bus.findBatch(id)` shows progress, and a job sees `await ctx.batch()` (`cancelled`…). Callbacks are jobs, never closures; each runs once even when a member is delivered twice, and they are pushed before the batch is marked finished, so a worker that stops in between doesn't lose them. Batch members follow `afterCommit` and `viaOutbox` like single dispatches; a rollback cancels the batch.
- **The transactional outbox:** `Job.dispatch(data, { viaOutbox: true })` (or `Job.with(data).viaOutbox().dispatch()`) writes the job in your database transaction, so it exists exactly when your data committed; workers relay due rows to their queue when idle, and at least every 5 s while busy, routed by the signed job only (a row that doesn't verify goes to the failed jobs). A unique job's lock is given back when the transaction rolls back.
- **Not yet:** class-based jobs (RFC-0006 §1.2) and `maxExceptions`.

### Cache

Laravel's cache, TypeScript-native. `config/cache.ts` names the stores; `Cache` (from `@strutvane/framework/facades`) is the default store and `Cache.store('file')` another one.

```ts
// config/cache.ts
export default defineConfig((env) => ({
  default: env.string('CACHE_STORE', 'file'),
  stores: {
    file: { driver: 'file' },                 // storage/framework/cache, every process on one machine
    database: { driver: 'database' },         // the cache + cache_locks tables, every server
    memory: { driver: 'memory', max_value_bytes: 65_536 },
  },
}))
```

```ts
import { Cache } from '@strutvane/framework/facades'

const stats = await Cache.remember('stats', 60, () => computeStats())   // ttl: seconds or a Date
const feed = await Cache.flexible('feed', [5, 60], () => buildFeed())   // stale-while-revalidate
await Cache.tags(['posts', `users:${user.id}`]).put('timeline', timeline, 300)
await Cache.tags(['posts']).flush()                                     // every item tagged posts
await Cache.lock('reports:monthly', 120).get(() => buildReport())      // one process at a time
await Cache.increment('visits'); await Cache.add('welcome:42', true, 3600)
```

The whole Laravel API is there: `get` (with a fallback), `many`, `has`/`missing`, `put` (a ttl of 0 or less forgets), `putMany`, `add`, `forever`, `increment`/`decrement`, `pull`, `forget`, `ttl`, `flush`, `remember`/`rememberForever`, `flexible`, `tags()`, `lock()`/`restoreLock()` (`get`, `block(seconds)`, owner-only `release`, `forceRelease`), plus a `RateLimiter` (`attempt`, `hit`, `tooManyAttempts`, `remaining`, `availableIn`, `clear`).

- **Tenant-safe by default.** Inside a tenant context (a request of a multi-tenant app, or `runWithTenant`) every key, tag and lock belongs to that tenant: `Cache.remember('dashboard', …)` is one entry per tenant, and a tenant's `Cache.flush()` empties only its own entries. `Cache.global()` is the explicit escape hatch for app-wide data (countries, feature flags); `Cache.forTenant(id)` names a tenant in jobs, commands and the scheduler (outside any request). Inside a request (with or without a tenant) or `runWithTenant`, it accepts only the active tenant and refuses any other id with `cache_tenant_conflict`, so a tenant id taken from a route parameter, header or body can't reach another tenant's cache, from a tenant's request or a central one. Trusted code that has already authorized the target tenant (a platform admin screen) opts in visibly with `Cache.forTenant(id, { crossTenant: true })`; never pass that because an id came from the request. `RateLimiter.forTenant()` follows the same rule. UUID tenant ids are lowercased (one namespace per tenant, as in the ORM). Malformed tenant ids, or an ORM tenant that differs from the request's, fail closed. Outside a tenant, `flush()` empties the whole store.
- **JSON only.** Values are `null`, booleans, finite numbers, strings, arrays and plain objects (a `Date` is stored as its ISO string). Anything JSON would silently change (`undefined` in an array, functions, `BigInt`, `NaN`, `Map`, class instances, cycles) and prototype-pollution payloads (`__proto__`, `constructor.prototype`) are refused with `cache_value_not_serializable`; reading never revives classes or code, and a poisoned entry reads as a miss. Each store keeps values up to `max_value_bytes` (default 1 MiB, `cache_value_too_large`). Keys are 1 to 1024 bytes of well-formed text (a lone UTF-16 surrogate, half of an emoji, is refused with `cache_key_invalid`, as are such tags with `cache_tag_invalid`: stores hash keys as UTF-8, where every lone surrogate becomes the same replacement character); `__sv:` is reserved for the framework. `pull()` hands a value to one caller only: when several pull one key at once, the one whose delete removed the entry gets it and the others get their fallback, so it is safe for one-time tokens.
- **Tags** use Laravel's versioned namespaces, so a flush invalidates every item stored under any set containing the tag, on every store, at once. Read an item with the same tags (any order) it was stored with. Invalidated items stay until they expire.
- **Locks** have a random owner token and always a ttl (a crashed holder can't block forever); only the owner can release (`Cache.restoreLock(name, owner)` in another process). The memory, file and database stores have locks; a store without atomic locks refuses (`cache_locks_unsupported`) instead of emulating them.
- **The database store:** `node strut cache:table && node strut migrate` creates `cache` and `cache_locks` (SQLite, PostgreSQL, MySQL, MariaDB). Keys are stored as SHA-256 digests (no case- or accent-folding collisions on MySQL), values as `MEDIUMTEXT` on MySQL/MariaDB, and `add`, `increment` and locks are atomic without table locks. Inside `transaction(…)` on the same connection, cache writes commit or roll back with it, so take locks before opening a transaction. Expiry uses each app server's clock: keep servers in sync (NTP). `cache:table` writes the default table names; edit the migration if you set `table`/`lock_table`. A database store keeps values up to 16 MiB. **The cache table has no row-level security:** every tenant's entries share one table, kept apart by a `scope` column and tenant-salted key digests that the store applies itself, not by a PostgreSQL RLS policy. Code holding the database connection (raw SQL, a reporting tool on the same role) can read every tenant's cached values. Keep highly sensitive per-tenant values (tokens, personal data) out of the database store, or use the file or Redis store for them; a database-enforced option is being decided.
- **Expired entries don't pile up.** The file and database stores keep expired entries until they are removed, and keys can come from callers (rate limits carry the client address). So about one write in 100 (`put`, `add`, `increment`) also deletes up to 100 expired entries (`prune_odds` and `prune_limit` per store in `config/cache.ts`; `prune_odds: 0` turns it off), the database store never inside your transaction. The file store also deletes an expired file when it reads it. `cache:prune-stale` still removes everything expired, locks included: schedule it daily.
- **Rate limits:** `RateLimiter.attempt()` counts first and then compares, so a burst of parallel requests can't slip past the limit; counters are global (a caller's limit holds in every tenant) unless `forTenant(id)` asks for a per-tenant quota.
- **Package stores** (`@strutvane/redis`) get all of this: the repository works over any `CacheStore`, and uses a store's optional `forTenant()`, `acquireLock()`…, `pruneStale()` when it has them.
- **Commands:** `cache:clear [--store=] [--tags=a,b] [--tenant=<id>]`, `cache:forget <key> [--store=] [--tenant=<id>]`, `cache:table [--force]`, `cache:prune-stale [--store=]` (schedule it daily for the file and database stores). Tags are per tenant: `--tags` without `--tenant` flushes the app-wide tags. `Cache.store(name).unscopedStore` is the raw store for **trusted maintenance code only** (framework commands, a package wrapping the store): it has no tenant scope, no key or value checks, and its `flush()` empties every tenant. Never use it in request handling or with a key or tenant id from user input.

### Storage

`config/filesystems.ts` is read at boot: its disks (`local` and `memory` built in; cloud drivers come from `@strutvane/files`, whose provider may bind its own `StorageManagerToken`) and its `default` disk. Without the file there is one private `local` disk at `storage/app/private`. Local disks may not share a folder or nest (boot fails with `invalid_filesystems_config`), and each keeps its metadata beside its root (`storage/app/.strutvane-disks/`), so a web server serving `storage/app/public` never sees it. A bad disk (unknown driver, a `default` that names no disk) stops the boot with `invalid_filesystems_config`. `Storage.put()` / `Storage.disk('public')` work in requests, commands and `app.run()`.

Every disk with `visibility: 'public'` is **served by the app** under the path of its `url` (the skeleton's `public` disk: `APP_URL/storage`, so `GET /storage/avatars/7.png`); without a `url`, `public` is served at `/storage` and others at `/storage/<name>`. Only `GET`/`HEAD`, only files stored as public, keys validated like every storage key (no traversal, no hidden or metadata files, no directory listing), the stored content type with `nosniff` and a sandboxing CSP, active content (HTML, SVG, any `+xml`, scripts, however the type is spelled) as an `application/octet-stream` attachment, and an `ETag` with 304s. `node strut storage:link` links `public/storage` to the public disk for apps that serve `public/` with a web server or CDN (`links` in `config/filesystems.ts` overrides it); it never replaces a real folder and needs `--force` to re-point an existing link.

### Mail

Laravel's `Mail`, with no new dependency (the SMTP client uses Node's `net`/`tls`):

```ts
import { Mailable, type MailContent, type MailEnvelope } from '@strutvane/framework'
import { Mail } from '@strutvane/framework/facades'

export class WelcomeMail extends Mailable {
  readonly #name: string
  constructor(name: string) {
    super()
    this.#name = name
  }
  override envelope(): MailEnvelope {
    return { subject: `Welcome, ${this.#name}` }
  }
  override content(): MailContent {
    return { text: 'Hi {{ name }}', html: '<p>Hi {{ name }}</p>', with: { name: this.#name } }
  }
}

await Mail.to({ email: 'ada@example.com', name: 'Ada' }).send(new WelcomeMail('Ada'))
await Mail.mailer('smtp').raw('Disk almost full', { to: 'ops@example.com', subject: 'Alert' })
```

- **Config:** `config/mail.ts` (named mailers with `transport: 'smtp' | 'log' | 'array'`, `default`, `from`, `limits`), or, without the file, Laravel's keys: `MAIL_MAILER` (default `log`), `MAIL_URL`, `MAIL_SCHEME`, `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_ENCRYPTION` (`tls` = STARTTLS required, `ssl` = implicit TLS, `none`), `MAIL_TIMEOUT`, `MAIL_EHLO_DOMAIN`, `MAIL_TLS_CA`, `MAIL_ALLOW_PLAINTEXT`, `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME`, `MAIL_LOG_BODIES`. The config is checked at boot.
- **Content:** `{{ name }}` / `{{ user.name }}` placeholders (HTML-escaped in `html`; no expressions, no prototype access, a missing value fails), or the `html` tag (`` html`<a href="${url}">${label}</a>` `` escapes what it interpolates). `Attachment.fromData()` / `Attachment.fromPath()`, with size limits.
- **Security:** a CR or LF in any header (subject, names, filenames, custom headers) is refused, never stripped; addresses are strict bare `local@domain` (names come as `{ address, name }`); Bcc is never written to the headers. TLS is required for a remote SMTP host outside the development environments (`local`, `development`, `testing`, `test`) and whenever credentials are set (opt out explicitly with `MAIL_ALLOW_PLAINTEXT=true`), certificates are always verified (`MAIL_TLS_CA` for a private CA), credentials are never logged, every step has a timeout, and one refused recipient fails the whole send. The `log` mailer always writes a summary (message id, size, recipient count, attachment types); the subject, addresses, attachment names and bodies only when `MAIL_LOG_BODIES` is on. Unset or empty, it is on in the development environments (`local`, `development`, `testing`, `test`) and off in every other one; `true`/`1` or `false`/`0` win in any environment.
- **Errors:** `MailError` with `mail_invalid_message` (500) or `mail_transport_failed` (503), a `reason`, a developer `hint` and `retryable`; clients only see "Mail could not be sent".
- **Tests:** `const mail = Mail.fake()` then `mail.assertSent(WelcomeMail, (sent) => sent.hasTo('ada@example.com'))`; messages are still built and validated.
- **`node strut mail:test you@example.com [--mailer=smtp]`** sends a test mail and prints where it went (never the password).
- **Queued mail:** `Mail.to(user).queue(mail)` hands the mailable to `MailQueueToken`. The framework queue doesn't bind it yet (a `Mailable` is a class instance, and the queue carries only plain JSON: a mailable registry is still to be designed), so without a provider's binding it fails with `mail_queue_not_configured`. To send mail from the queue today, use a queued notification with a `mail` channel, or send from a job. Add-on transports (SES, Postmark…) register with `app.make(MailDriverRegistryToken).extend('ses', factory)`.

### Notifications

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

### Scheduler

Laravel's task scheduling (`@strutvane/framework/schedule`). Declare tasks in `routes/console.ts` and register them in `bootstrap/app.ts`; one cron entry runs them all:

```ts
// routes/console.ts
import { defineSchedule } from '@strutvane/framework/schedule'

export default defineSchedule((schedule) => {
  schedule.command('queue:prune-batches', ['--hours=48']).daily().onOneServer()
  schedule.command('reports:send').weekdays().at('08:00').timezone('Asia/Kolkata').withoutOverlapping()
  schedule.call('prune-temp', async ({ signal, log }) => { /* … */ }).everyFifteenMinutes()
  schedule.exec('pg_dump', ['--file', 'storage/backup.sql']).dailyAt('2:00').timeout(600)
})

// bootstrap/app.ts
import schedule from '../routes/console.ts'
export default Application.configure({ basePath }).withConfig(config).withSchedule(schedule).create()
```

```text
* * * * * cd /path/to/app && node strut schedule:run   # crontab: every minute
```

- **What runs.** `command(name, args)` starts `node strut name …args` in a child process (cwd = the app, **no shell**: arguments are an array, never interpreted); `exec(file, args)` runs any program the same way; `call(name, fn)` runs a function in-process, as the app (facades work), with `{ app, signal, log }`; `job(Job.with(data))` queues a job (anything with `dispatch()`, so the scheduler doesn't depend on the queue). Packages add tasks with `app.addSchedule((schedule) => …)` in a provider. On Windows, `exec()` needs a real executable: without a shell, Node refuses `.cmd`/`.bat` files such as `npm`, so run `node` with the script instead.
- **When.** `cron('m h dom mon dow')` (five fields, names, `7` = Sunday, `@daily`-style aliases; seconds and Quartz syntax are refused with a hint) and Laravel's helpers: `everyMinute` … `everyThirtyMinutes`, `hourly`, `hourlyAt`, `everyTwoHours` …, `daily`, `dailyAt`, `at`, `twiceDaily`, `weekly`, `weeklyOn`, `monthly`, `monthlyOn`, `twiceMonthly`, `lastDayOfMonth`, `quarterly`, `yearly`, `yearlyOn`, `weekdays`, `weekends`, `mondays` … `sundays`, `days([…])`, `between`, `unlessBetween`. They compose: `.weekdays().at('8:00')` is `0 8 * * 1-5`. The resolution is one minute (no `everySecond`).
- **Time zones and DST.** Each task reads its frequency in `.timezone()`, else `app.schedule_timezone`, else `app.timezone`, else UTC. On DST nights a fixed-time task (hour field restricted) runs **once**: a time skipped by spring-forward runs at the first minute after the jump, a time repeated by fall-back runs only the first time. Wildcard-hour tasks (`everyFifteenMinutes`, `hourly`) follow real time.
- **Options.** `withoutOverlapping(minutes = 1440)` skips while the last run still holds its lock (the lock expires, so a crash never blocks a task forever); `onOneServer()` lets one server per minute run it; `when()`/`skip()`, `environments(…)`, `evenInMaintenanceMode()` (otherwise tasks skip while the app is `down`), `runInBackground()` (the next due task starts at once), `timeout(seconds)` (a child process and **everything it started** get SIGTERM, then SIGKILL: on POSIX the child leads its own process group, on Windows `taskkill /T /F` ends the tree; `call`/`job`: the signal aborts and the run counts as failed), `logOutput()`, `before`/`after`/`onSuccess`/`onFailure` hooks, `sendOutputTo`/`appendOutputTo` (inside the app only), `name()`, `description()`.
- **Locks** live in the `schedule_locks` table: `node strut schedule:table && node strut migrate`. Taking one is atomic on SQLite, PostgreSQL, MySQL and MariaDB (insert if absent, else a compare-and-set takeover of an expired row, then the owner is read back). A task that asked for a lock and can't get one from the store fails with `schedule_locks_unavailable` instead of running unlocked. Bind `ScheduleLockStoreToken` for another store (Redis). Lock expiry uses each server's clock, so keep servers in sync (NTP) to well within a lock's lifetime. On SQLite, a lock step that meets "database is locked" (another process writing) retries for up to 5 s without blocking the event loop.
- **Commands.** `schedule:run` (the cron entry; exits 1 when a task failed), `schedule:work` (ticks every minute in the foreground, for development and containers; SIGTERM lets running tasks finish, a second signal stops at once), `schedule:list [--timezone=…]` (each task's next run), `schedule:test [--name=…]` (run one now), `schedule:table`, `schedule:clear-locks` (after a crash; destructive guard).
- **Logs.** Each run logs start, finish (duration, exit code), skips and failures through the app's logger (`module: schedule`). Child output is free text that log redaction (by field name) can't see, so by default only its size is logged (`outputBytes`); `.logOutput()` adds the last 4 KB (at `debug` after a success, with the error after a failure), and `sendOutputTo()` keeps all of it in a file. Hooks always get the tail in `outcome.output`.

### For package authors: extension points

Add-ons (redis, search, health, log-viewer, social-login, import-export…) depend on the published framework as a peer and plug in only through these (integration map: tokens, hooks, domain events):

- **`app.env(name)`** reads the merged environment (process env, `.env`, the `env` option) from the start of boot, so a provider can read a secret in `register()` without putting it in the config tree. `app.config(path)` also works in `register()`.
- **`app.addMessages(...catalogs)`** registers a package's message catalogs (`defineMessages` from `/core`) in `register()` or `boot()`. They fill keys nobody else defines: an app's own catalog and the built-in messages always win.
- **Cache drivers:** `app.make(CacheDriverRegistryToken).extend('redis', (store, { store: name, basePath, clock }) => cacheStore)` in `register()`; any `config/cache.ts` store may then use `{ driver: 'redis', ... }` (its whole entry is passed to the factory). A store only has to implement `CacheStore`; `Cache` adds tenant scoping, JSON checks, tags and `flexible` on top. Optional capabilities it may add: `forTenant(id)` (`TenantScopableCacheStore`, so tenant flushes work), `acquireLock`/`releaseLock`/`forceReleaseLock`/`lockOwner` (`CacheLockStore`, each one atomic step, so `Cache.lock()` works) and `pruneStale()` (`PrunableCacheStore`). `test/cache/store-contract.test.ts` is the contract a store must pass.
- **Shared stores:** bind `RateLimitStoreToken` (rate-limit counters) and `UsedSignatureStoreToken` (one-time signed URLs) to share them across servers; `MemoryCacheStore` and `MemoryUsedSignatureStore` are the defaults.
- **Authorization:** `allows`, `authorize`, `hasAdminRole`, `Policy`, `AuthUser`, and `PolicyRegistryToken`, whose `registry.allows(Post, 'view', user, post)` / `authorize(...)` use the app's own policy (explicit or discovered in `app/policies`) and deny when there is none.
- **Model events** (`@strutvane/framework/database`): `save()`, `delete()`, `forceDelete()` and `restore()` emit `post.created`, `post.updated` (`payload.changed`), `post.deleted` (`payload.soft`) and `post.restored` on the app's event bus **after commit** (dropped on rollback), with the tenant and actor; `modelEventName(Post, 'created')` gives the name. The payload is the model's `toJSON()` (no hidden or secret columns) plus `table`, `model` and `key`. Query-builder mass updates emit nothing, as in Eloquent. `afterCommit(fn)` / `connection.afterCommit(fn)` runs any work after the outermost commit.
- **Installers:** `context.app.addProvider({ specifier: '@strutvane/health/provider', name: 'HealthServiceProvider' })` and `context.app.addConfig({ specifier: './health.ts', name: 'health' })` (and `remove*`) edit `bootstrap/providers.ts` and `config/index.ts` (`createAppPatcher` from `/devkit` outside an installer). Idempotent and reversible; a file in an unfamiliar shape is left alone and the lines to add are printed instead.
- **Scheduled tasks:** `app.addSchedule((schedule) => schedule.command('billing:sync').hourly().onOneServer())` in `register()` or `boot()`; bind `ScheduleLockStoreToken` (from `/schedule`) to keep the scheduler's locks somewhere else than the `schedule_locks` table (the Redis add-on).
- **Tests:** `testClient(app)` from `@strutvane/framework/testing` (`actingAs`, `withoutCsrf`, `getJson`…; its classes are exported as `AppTestClient` / `AppTestResponse`).
- **Admin screens (RFC-0016):** an add-on ships no UI code. It describes each admin page as a **screen entry** (a generic type `@strutvane/ui` draws, plus the JSON endpoints the page reads) and registers it in `boot()` through `ScreenRegistryToken` (from `/core`). See [Admin screens](#admin-screens-rfc-0016) below.

### Admin screens (RFC-0016)

The registry is namespaced per package: `registry.for('@strutvane/dashboards')` may only add ids `dashboards` and `dashboards.*`, so two add-ons never pick the same id by accident and a collision names a package. Pass your own package's name: it is not verified (the kernel doesn't know which package a provider came from), so it is not a trust boundary between add-ons; every provider runs with the app's privileges. Labels are **catalog keys**, resolved in each request's locale; register the texts with `app.addMessages`. Types for the entries are in `/contracts` (`TableTimelineScreen`, `WidgetGridScreen`, `ScreenRegistration`, `ScreenText`).

```ts
import { defineMessages, ScreenRegistryToken } from '@strutvane/framework/core'

export class DashboardsProvider extends ServiceProvider {
  override register(app: Application): void {
    app.addMessages(defineMessages('en', { 'dashboards.sales.title': 'Sales', 'dashboards.group': 'Dashboards' }))
  }
  override boot(app: Application): void {
    if (!app.container.has(ScreenRegistryToken)) return // a framework older than 0.5
    app.make(ScreenRegistryToken).for('@strutvane/dashboards').add({
      audience: 'any', // 'platform' (no tenant), 'tenant' or 'any'
      permission: 'dashboards.sales', // checked with the bound PermissionProvider
      screen: {
        id: 'dashboards.sales', type: 'widget-grid', typeVersion: 1, path: '/dashboards/sales',
        title: { key: 'dashboards.sales.title' },
        nav: { group: { key: 'dashboards.group' }, icon: 'layout-dashboard', order: 100 },
        layout: { endpoint: '/api/_dashboards/sales' },
        refresh: { seconds: 60 },
      },
    })
  }
}
```

The manifest (`/.well-known/strutvane.json`) then gains `screensVersion: 1` and `screens`, **built per request and per actor, deny by default**:

- **Access rules.** A registration needs a `permission`, a `visible(context)` check, or both, or the boot stops. A `visible`-only screen must be `audience: 'platform'`; tenant-facing screens always name a permission. A `permission` is asked of the bound `PermissionProvider`; **with none bound it denies, in every environment**. `visible` gets a frozen `{ actor, tenant, request, clientAddress, signal }` and only `true` shows the screen; a throw, any other value or more than 250 ms hides that screen only (logged at most once a minute) and aborts `signal`, never the whole manifest. `audience: 'platform'` means "outside any tenant" (any `tenantId` on the actor, or a resolved tenant, keeps it away); it is not a role, so an operator screen still checks the actor. **Guests get no screen** unless the registration sets `guests: true` (a platform screen whose `visible` check then decides alone, for an add-on's local mode without sign-in). The permission and the check are never served, and every endpoint must still check access itself: the manifest only decides what the UI shows.
- **Checked at boot.** Every endpoint is a same-origin path (one leading `/`, plain segments, no `.`/`..`, `?`, `#`, `\`, `%` or host), ids, params, data keys and icons match strict patterns, the two known types are checked member by member (a typo fails), and a type the framework doesn't know is accepted when its common shape is valid and the rest is plain JSON of at most 64 KB with no URL-like string (its `links` are not served). Providers get only `for()` from the token. A duplicate id or path (whatever the provider order, naming both packages), a path inside a resource page, under the API base path or `/.well-known`, or served by a `GET` route, a label key no catalog defines (and without `fallback`), a rebound `ScreenRegistryToken`, and `add()` after boot (screens or `app.navigation`) all stop the boot with a `BootError` that says how to fix it.
- **Served.** Labels are plain text in the request's locale, with control and invisible format characters (bidi, zero-width) removed and lengths capped; they are never HTML, and ui draws them as text. Links to a screen this actor can't see (or that isn't installed) are dropped, and so are link filters the target doesn't declare. Screens are sorted by sidebar group (ungrouped first), `order`, then id, so install order never changes the manifest.
- **Navigation.** The `app.navigation` entries are served too, as `navigation` (`NavigationLink[]`): an entry with a `permission` needs the provider to allow it, one with `permission: null` is shown to every signed-in actor (guests get none), and an entry whose name is not an id or whose path is not a same-origin path is dropped and logged. `app.navigation.add()` after boot throws `navigation_frozen`.
- **Additive.** `manifestVersion` stays `1`. An app without screens or links serves no `screensVersion`, `screens` or `navigation` member, and older clients ignore them.

### Logging

Logging is part of the framework, Laravel-style (ADR-0022): channels in `config/logging.ts`, chosen from `.env`, files in `storage/logs/`. The log viewer UI is the separate `@strutvane/log-viewer` package.

```ts
import { Log, logger, report } from '@strutvane/framework/log' // Log is also on /facades

Log.info('Invoice sent', { invoiceId: invoice.id })     // the default channel (LOG_CHANNEL)
Log.channel('payments').warning('Card declined')         // one channel
Log.stack(['daily', 'slack']).critical('Ledger out of balance')
Log.build({ driver: 'single', path: 'storage/logs/imports', name: 'imports' }).info('Done')
Log.withContext({ orderId })                             // every record of this request
Log.shareContext({ release: '2026.11.17' })              // every record, every channel
logger('Cache warmed')                                   // debug on the default channel
report(error)                                            // through the exception handler
```

```ts
// config/logging.ts (optional: the built-in channels work without it)
import { defineConfig } from '@strutvane/framework'
import { defineLoggingConfig } from '@strutvane/framework/log'

export default defineConfig(() =>
  defineLoggingConfig({
    channels: {
      payments: { driver: 'daily', name: 'payments', level: 'info', days: 90 },
      audit: { driver: 'stack', channels: ['daily', 'payments'] },
    },
  }),
)
```

| `.env` key | Default | What it does |
|---|---|---|
| `LOG_CHANNEL` | `stack` | the default channel |
| `LOG_STACK` | `daily` | the channels of the built-in `stack`, comma-separated |
| `LOG_LEVEL` | `debug` in `local`, else `info` | lowest level written (`debug` … `emergency`; `trace`, `warn`, `fatal` work too) |
| `LOG_DAILY_DAYS` | `14` | days a `daily` channel keeps (whole days; `0` keeps all) |
| `LOG_FORMAT` | `line` | `line` (`[2026-11-15 10:22:01.123] local.ERROR: Payment failed {"invoice":42}`) or `json` (NDJSON, for shippers) |
| `LOG_MAX_FILE_SIZE` | `100mb` | size of one file; then a new part (`…-2.log`) starts, never a rename |
| `LOG_PATH` | `storage/logs` | the log folder (inside the project, or an absolute path) |
| `LOG_SLACK_WEBHOOK_URL` | none | the `slack` channel's webhook (`https://` only) |
| `LOG_DEPRECATIONS_CHANNEL` | `null` | where `Log.deprecation()` writes |

- **Drivers:** `single` (`strutvane.log`), `daily` (`strutvane-YYYY-MM-DD.log`), `stack`, `stderr`/`stdout` (containers: `LOG_CHANNEL=stderr`, `LOG_FORMAT=json`), `slack` (`critical` and up by default, at most one message per 10 s with a count of the rest, through the SSRF-guarded client), `null` and `custom` (`via: (context) => transport`). Name channels freely.
- **Every record** carries the request id, the signed-in user (`actorId`) and the tenant when it is written during a request. Every process other than the main one writes its own files (`…worker-2.log`), so the size cap holds with several writers; `compareLogFiles` orders them, never a string sort.
- **Always on, never configurable:** redaction (sensitive keys at any depth, and secrets in text: JWTs, bearer tokens, URL passwords, webhook URLs, `password=…`, API keys, card numbers), one record per line (newlines, ANSI and bidirectional controls are escaped), a bounded queue that drops `debug`/`info`/`notice` before errors and says how many, a stderr fallback with one warning per outage, and a bounded drain when the app shuts down (a hung disk never hangs the exit).
- **Mistakes:** an invalid `config/logging.ts` fails the boot with every problem listed (`invalid_logging_config`); a bad `.env` value (`LOG_LEVEL=loud`, `LOG_PATH=../../etc`) never does: the default is used and one warning names the key.
- **Commands:** `node strut log:tail [--level=warning] [--channel=payments] [--grep=text] [--since=15m] [-n 50] [--no-follow]`, `log:list [--channel=…]`, `log:clear [--days=N] [--channel=…]` (asks first; `--force` or `--yes` without a terminal). They read the config without booting the app, so they work when it can't start.
- **Tests:** bind a memory logger with `app.container.value(LoggerToken, memory)`; `Log.info()` and friends write to it (`critical` → `fatal`, `notice` → `info` for a plain `Logger`). The pipeline's benchmark budgets run with `npm run test:perf`.

### The generated CRUD API

`node strut migrate` gives every table with a model a CRUD API: `routes/resources.gen.ts` (machine-owned, linked once into `routes/api.ts`) registers `Route.apiResource('customers', resourceController(Customer))` plus a `restore` route for soft-deleting tables, and prints `registered: API /api/v1/customers · UI /customers · menu "Customers"` (the prefix is `apiPrefix` in `bootstrap/app.ts`). `@strutvane/ui` needs no file per resource: it reads the manifest, which lists every resource a `ResourceController` serves. Your files win: `app/http/controllers/customer.controller.ts` exporting `CustomerController` replaces the generated controller (`node strut make:controller CustomerController --resource` writes one: it extends `ResourceController`, keeps the admin-only fallback until a policy exists, and its `prepareForStore` sets `owner_id` from the signed-in user when the table has that column; without `--resource` you get a plain controller, and `--model=<Model>` serves another model under a name you route yourself), `static readonly api = false` on a model opts it out, and a `resources.gen.ts` you edited (its checksum line no longer matches) is never overwritten. Filter a list with `filter[status]=published` (the same as `filter[status][eq]=published`) or `filter[field][op]=value` (`ne`, `gt`, `gte`, `lt`, `lte`, `in` with the key repeated, `contains`, `startsWith`, `null`, as the field allows); a field that may not be filtered, a repeated `eq` value or a value of the wrong type is a 422 that lists every problem. In development `migrate` also runs the new seeders once (the `seeders` table remembers them). `node strut db:seed` runs every seeder again on purpose, so a seeder should skip rows that are already there; one that stops on an ORM error (a duplicate e-mail, say) is reported by name with how to fix it, and nothing that run wrote is kept.

What `ResourceController` enforces, deny by default (a resource without a policy file serves admins only; a missing policy method refuses):

- **Lists show exactly what `view` allows.** A policy whose `view(user, record)` reads the record must also say the same rule as list conditions, which the database runs; boot stops with `view_scope_missing` otherwise. Every listed row is checked against `view` as well.

  ```ts
  // app/policies/invoice.policy.ts (node strut make:policy Invoice --template owner)
  export default class InvoicePolicy {
    before(user: AuthUser | null) { return hasAdminRole(user) ? true : undefined }
    viewAny(user: AuthUser | null) { return user !== null }
    view(user: AuthUser | null, invoice: Invoice) { return user !== null && invoice.owner_id === Number(user.id) }
    viewScope(user: AuthUser | null) { return user !== null && [{ column: 'owner_id', equals: Number(user.id) }] }
    update(user: AuthUser | null, invoice: Invoice) { return this.view(user, invoice) }
    // Field-level read rules: what this user may read (and filter, sort, search by).
    readableFields(user: AuthUser | null) { return ['id', 'number', 'total', 'owner_id'] }
  }
  ```

- **Writes stay in reach.** `store` and `update` write in a transaction, read the row again and require `view` (and `update`, after an update): a write that hands the row to someone else, or moves it out of the caller's scope, is rolled back with a 403.
- **Foreign keys point at rows you may see.** Every id a client writes must name a row the caller may `view` under the related model's policy; missing and not visible are the same 422 `not_found`. The model's `belongsTo` named like the column (`customer_id` → `customer()`) says which model that is; boot stops with `unresolved_reference` for a writable foreign key without one.
- **Includes follow the related policy.** `?include=orders` needs `viewAny` on orders and shows only the orders that policy's scope and `view` allow, with its readable fields.
- **Includes are the model's relations (RFC-0009).** The include names are the model's relation methods: `items() { return this.hasMany(OrderItem, 'order_id') }` is `?include=items`, and `tags() { return this.belongsToMany(Tag, 'product_tag') }` is `?include=tags` (many-to-many through the pivot).
  - **`migrate` decides, from the syntax tree.** A method counts when it is a plain method without parameters whose whole body is one `return this.belongsTo(…)`, `this.hasMany(…)` or `this.belongsToMany(…)` (comments, type annotations and line breaks don't matter). `migrate` reads the model files with the same parser that reads `fillable` and writes the result into `.strutvane/resources.json` as each resource's `relations`. That list is the **allow-list**: at runtime nothing parses identifiers, so a build that minifies `Tag` to `e` changes nothing.
  - **At runtime, three checks before an include is used:** the name is on the allow-list; the method still has the one-`return` shape (an identifier-agnostic check, so `sendInvoice()` is never called); and after calling it, `relation.describe()` still matches the allow-listed kind, table, keys and pivot. Anything else is a 422 `validation_failed` with the issue `include_not_allowed`, whose catalog message stays short (`Including "lines" is not allowed.`) and never says which condition failed, because an include the caller may not view is refused exactly like an unknown name. The developer's fix hint (a one-line relation method, `node strut migrate` since it was added, permission to view the related records) is logged once per model instead. Refused names are bounded: duplicates count once, more than 10 names in the `strutvane.config.ts` list parser is one `too_many_includes`, and only identifier-like names are echoed back (the rest share one `invalid` issue). With no `resources.json`, nothing is includable.
  - **Drift.** A model edited without running `migrate` can never widen what is includable. A drifted relation is refused like an unknown name, and the app logs one warning per relation through its logger, naming the model, the method and the fix: `Run node strut migrate to update the allow-list.`
  - **Not includable, and said so.** A chained relation (`this.hasMany(Tag).orderBy(…)`), any other shape (an extra statement, `async`, parameters, a getter) or arguments `migrate` can't read still work in code. `resources.json` lists them under `skippedRelations` with the reason (`chained`, `shape`, `arguments`, `schema`); `migrate` prints why, and the app logs each one once at boot. `hasOne` and morph relations are not includable yet (`hasOne` comes next).
  - **The per-parent cap.** A `belongsToMany` include loads at most `configureOrm({ maxIncludedPerParent })` related rows per parent (default **100**). A cut is reported, never silent: `meta.truncated: ['tags']` on a list, and the `Strutvane-Truncated-Includes: tags` header on one record.
  - **Pivot tables.** A **pure pivot table** (two foreign keys, plus only `id`, timestamps and the tenant column) is marked `"pivot": true`. It keeps its API, which is how rows are attached, but has no screen or sidebar entry: the manifest leaves it out, and `migrate` announces it as `registered: API /api/product-tag (pivot table: no screen or menu entry)`. **Writing a pivot row needs the pivot's own policy and `update` on both parent rows** (both rows before and after a PATCH, the stored row for a DELETE); otherwise 403. Attaching a tag to a product changes what both records show, so both must be yours to change. The pivot's tenant scope applies as for any table.
  - **Many-to-many in the manifest (RFC-0011).** So the admin can show and edit links without a pivot screen, each resource lists its many-to-many relations under an optional `relations` member (contract types `ResourceRelationDescriptor`, `PivotDescriptor`, `PivotCapabilities` from `/contracts`); the framework never sends a `manyToMany` field. For the shop app, `Product` gets `{ name: 'tags', kind: 'manyToMany', label: 'Tags', target: 'Tag', titleField: 'name', pivot: { path: 'product-tag', foreignKey: 'product_id', relatedKey: 'tag_id', maxPerPage: 100, capabilities: { list, attach, detach } } }`, and `Tag` gets `products` the other way round (each side is decided on its own). A client lists links with `GET /api/product-tag?filter[product_id][eq]=<id>` (`page[size]` up to `maxPerPage`), adds one with `POST /api/product-tag` (both keys, in the JSON type of each linked resource's `id` field) and removes one with `DELETE /api/product-tag/<pivot row id>`.
    - **Per actor, deny by default.** A relation is described only when `resources.json` allow-lists it as `belongsToMany` on a pure pivot; the related resource is in **this actor's** manifest; the pivot is served by a `ResourceController` under the API base path (its path comes from the route); both pivot keys are two different visible id fields pointing at the two tables' primary keys; and the actor has at least one capability. Otherwise it is left out, so nobody learns about a pivot they can do nothing with, or a resource they can't see.
    - **Capabilities mirror the API.** `list`: the pivot's `index` route, its `viewAny`, the `eq` filter on the owner's key, `viewAny` on both linked resources, and a visible pivot `id`. `attach`: the `store` route, `create`, both keys fillable, and `update` on some rows of both linked resources. `detach`: the `destroy` route, `delete` on some pivot rows, the same `update` on both, and a visible pivot `id`. Like every capability, it is a hint per resource, not per row: the API still decides each request (403 `forbidden`, 422 `validation_failed`).
    - **Checked last.** After everything else that shapes the manifest (the v1 runtime's `manifest.build` hooks), `relations` are pruned: a relation whose target is gone is dropped, a title field the target no longer describes falls back to `id`, and nothing is ever widened.
    - **Each link once.** Creating a link that already exists on a pure pivot, or moving one onto it, is a 422 `validation_failed` with one `unique_combination` issue (path `[]`, `params.fields` the two keys), with or without a unique index on both keys: the same answer the index gives. **Only the index settles two requests that store the same link at the same moment** (both pass the check), so `node strut migrate` warns about every pure pivot without a unique index over its keys (the tenant column may be part of it) and prints the migration line, `schema.table('product_tag', (t) => { t.unique(['product_id', 'tag_id']) })`, on every run until it exists. Create new pivots with it: `t.unique(['product_id', 'tag_id'])` next to the two `foreignId` columns. A pure pivot has no soft deletes (a `deleted_at` column makes the table an entity of its own), so there are no trashed links: removing a link deletes its row, and the same link can be stored again.
    - **Additive.** `manifestVersion` stays `1`; a resource without such a relation has no `relations` member at all, and older clients ignore it.
- **Errors are problems.** A duplicate unique value is a 422 `unique` issue on the field on every engine (409 `conflict` when the engine doesn't name the index). A duplicate under a unique index over several columns (`t.unique(['product_id', 'tag_id'])`) is **one** issue for the combination, never one per column: code `unique_combination`, path `[]`, `params.fields` the columns in index order (`"product_id, tag_id"`), message "This combination of Product and Tag is already taken." A dangling reference is a 422 `not_found`; deleting a referenced row a 409 `record_in_use` that names the resource's singular label ("This customer is still referenced by other records."). Request-caused ORM errors never become 500s or leak SQL: `ModelNotFoundError` 404, `TenantRequiredError` 403, `MassAssignmentError` 422, an unknown column name 400 `bad_request`, a malformed tenant id 400 `invalid_tenant_id`.

### Upgrading to 0.2: lowercase error codes

Every code is lowercase `snake_case` from 0.2 (CONSISTENCY #68, #123): HTTP problem codes (`NOT_FOUND` → `not_found`, `VALIDATION_FAILED` → `validation_failed`), CLI `--json` error codes (`PROJECT_NOT_FOUND` → `project_not_found`), devkit, container and model-DSL codes. Each new name is the old one in lower case; `LEGACY_ERROR_CODES` (from `@strutvane/framework/core`) is the full table. Through the 0.2 line the old names keep working: `new StrutvaneError('NOT_FOUND')` carries `not_found`, the error registry finds an old name, and an app's own uppercase code is still accepted. Each prints one `DeprecationWarning` (code `STRUTVANE_UPPERCASE_ERROR_CODE`); 0.3 removes them. Clients that compare `problem.code` must switch to the lowercase names, and catalog keys become `errors.<new code>.title`.

Validation issues also carry `field`, the dotted path (`items.0.title`), next to `path` (CONSISTENCY #69).

## What's deferred

| Item | Status |
|---|---|
| Queued mailables, mail views, API mail drivers, a realtime broadcaster | Not implemented (coming in 0.3.x). Queues are in (see Queues); the cache is complete (memory, file and database stores; Redis through `@strutvane/redis`); mail sends now through `smtp`, `log` and `array`; notifications deliver through `mail`, `database` and (with an add-on) `broadcast`; queued notifications run on the queue (job `strutvane.notification.send`). Queued mailables (`Mail.queue()`) need a mailable registry first. |
| MySQL in the v1 runtime | v1's `connectDatabase({ driver: 'mysql' })` throws `NotImplementedError`; migration-first apps use MySQL through the ORM (`DB_CONNECTION=mysql`). |
| Azure Entra ID (passwordless) Postgres | `auth: { kind: 'azure-entra' }` is part of the config shape and throws `NotImplementedError` for now. |
| Relation paths in filters (`customer.name`), sparse fieldsets, bulk, export, `PUT` | Rejected clearly (`relation_path_unsupported`, `unknown_parameter`) or not routed. |
| Locale-aware sorting, case folding beyond ASCII | Text sorts by code point and case-insensitive matching folds ASCII only, identically on every engine. |
| Custom actions, ETags | Planned. (Rate limiting is the `throttle` middleware, 60 requests a minute on the `api` group by default; request timeouts are the kernel's 30 s and the server limits above.) Postgres statements have a default timeout; SQLite and PGlite have none. |
| Rollback for v1 migrations | v1's hand-written migrations (`.sql`, `defineMigration`) have no rollback; migration-first apps have the Schema builder and `migrate:rollback`. |
| Custom routes in OpenAPI | Custom routes are served but not documented in `/openapi.json` yet. |

## Installation (once released)

```bash
npm install @strutvane/framework
npm install @libsql/client   # or: pg, @electric-sql/pglite (optional peer dependencies)
```

## Development

```bash
npm install
npm run ci   # lint → typecheck → tests (incl. type tests) + coverage → build
```

| Script | What it does |
|---|---|
| `lint` / `format` | Biome check / auto-fix |
| `typecheck` | `tsc --noEmit` with the strictest settings |
| `test` / `test:coverage` | Vitest on real engines (PGlite + libSQL): migrations, RLS, SQL ↔ memory property tests (fast-check), end-to-end HTTP, OpenAPI validation, upload attacks, type-level tests. Coverage thresholds: 90/90/85/90. |
| `test:perf` | Performance budgets (`*.perf.test.ts`, today the CLI registry), kept out of the gate |
| `test:soak` | Soak and spike (`test/soak/*.soak.ts`), kept out of the gate: a real server under mixed CRUD, auth-protected, error and aborted requests for `SOAK_MINUTES` (default 10), then `SOAK_SPIKE` (default 2,000) concurrent requests. Fails on a crash, an unexpected status, a 5xx in the spike, or steady heap, handle or database-connection growth. SQLite by default; `SOAK_DB=postgres://…` uses a throw-away Postgres database (its tables are dropped). `node test/soak/soak-driver.ts --minutes 10 --out soak.json` runs it without Vitest and prints every sample. With `SOAK_PG_CONTAINER=<a throw-away container>` as well, the Postgres chaos run stops, freezes (`docker pause`) and kills connections of that container mid-request, mid-transaction and mid-migration, and exhausts the pool: every request must get a bounded problem+json answer and the app must recover. |
| `test:tripwire` | The whole suite again under process tripwires (`--unhandled-rejections=strict`, `test/helpers/tripwires.ts`): a test file fails if anything raised an uncaught exception or an unhandled rejection, or if it left sockets, servers, timers or child processes running. Kept out of the gate because it runs every test a second time. |
| `build` | tsdown → one entry per subpath (`dist/index.mjs`, `dist/core/index.mjs`, `dist/console/bin.mjs`, …) + `.d.mts` |

This repo uses npm (>= 11.19). `.npmrc` turns on `strict-allow-scripts`, so only the install scripts approved in `package.json` `allowScripts` run (`npm approve-scripts <pkg>` after reviewing one), and third-party versions must be a day old (`min-release-age`).

Shared configs (`tsconfig.base.json`, `biome.base.json`, `vitest.shared.ts`, CI workflows) are synced from [strutvane-tooling](https://github.com/vishwajit-vm/strutvane-tooling). Don't edit them here.

## Works alone, better together

| Package | Role |
|---------|------|
| [`@strutvane/framework`](https://github.com/vishwajit-vm/strutvane-framework) | Backend & database core (this repo) |
| [`@strutvane/auth`](https://github.com/vishwajit-vm/strutvane-auth) | Authentication, authorization, tenancy, audit |
| [`@strutvane/ui`](https://github.com/vishwajit-vm/strutvane-ui) | Metadata-driven frontend |
| `@strutvane/framework/core` (was `@strutvane/core`) | Kernel: container, providers, config, context (this repo) |
| `@strutvane/framework/contracts` (was `@strutvane/contracts`) | Shared types and wire protocols (this repo) |
| `@strutvane/framework/console`, bin `strutvane` (was `@strutvane/cli`) | Unified CLI (this repo) |
| `@strutvane/framework/devkit` (was `@strutvane/devkit`) | SDK for installers, generators and plugins (this repo) |
| [`@strutvane/logs`](https://github.com/vishwajit-vm/strutvane-logs) | Zero-config logging + built-in log viewer (default) |
| [`create-strutvane`](https://github.com/vishwajit-vm/create-strutvane) | Project starter |

## Documentation

- **Package specification:** [06-package-framework.md](https://github.com/vishwajit-vm/strutvane/blob/main/docs/06-package-framework.md); decisions: ADR [0007](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0007-tenancy-rls-enforcement-rules.md) (RLS), [0008](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0008-policy-predicates-two-valued-semantics.md) (filter semantics), [0009](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0009-migration-engine-owns-rename-resolution.md) (migrations), [0011](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0011-openapi-pipeline-and-typed-client.md) (OpenAPI and the list protocol)
- **Ecosystem blueprint:** [strutvane/docs](https://github.com/vishwajit-vm/strutvane/tree/main/docs), starting with the [executive summary](https://github.com/vishwajit-vm/strutvane/blob/main/docs/00-executive-summary.md) and the [developer experience](https://github.com/vishwajit-vm/strutvane/blob/main/docs/05-developer-experience.md)

## Contributing

Issues, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Public API changes need an RFC, tests, docs and a changeset.

## Security

Please report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 The Strutvane Authors
