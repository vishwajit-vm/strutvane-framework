<div align="center">

# Strutvane Framework

**The backend & database core of Strutvane: declare models as fields and types, get migrations, a secured CRUD API with OpenAPI docs, tenant isolation, storage and safe uploads.**

[![npm](https://img.shields.io/npm/v/@strutvane/framework)](https://www.npmjs.com/package/@strutvane/framework)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Part of Strutvane](https://img.shields.io/badge/ecosystem-Strutvane-1f3a5f)](https://github.com/vishwajit-vm/strutvane)

</div>

**npm:** [`@strutvane/framework`](https://www.npmjs.com/package/@strutvane/framework) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

> [!NOTE]
> **Status: released on npm as plain `0.x`** (see the badge for the current version). Before 1.0 a minor version can still change public APIs; each change is listed in the [CHANGELOG](CHANGELOG.md). It follows the [package spec](https://github.com/vishwajit-vm/strutvane/blob/main/docs/06-package-framework.md) and the accepted ADRs and RFCs in the [hub](https://github.com/vishwajit-vm/strutvane/tree/main/docs). Items not implemented yet are listed under [What's deferred](#whats-deferred).

## What it is

Strutvane Framework is part of **[Strutvane](https://github.com/vishwajit-vm/strutvane)**, a TypeScript framework and package ecosystem for enterprise B2B applications, built the way Laravel works but natively for TypeScript. One definition drives everything: the database schema and migrations, validation, the REST API, OpenAPI, the UI manifest and the tests. Since the v2 consolidation it also ships the kernel (`@strutvane/framework/core`), the shared contracts (`/contracts`), the installer and generator SDK (`/devkit`) and the CLI (`/console`, bin `strutvane`), which used to be separate packages; see [CONSOLIDATION.md](CONSOLIDATION.md). Auth and UI plug in through contracts, never imports.

This README is the first page: what you get, how to start, and a short tour. Each area links to its full reference in [`docs/`](#documentation) and to the [Strutvane docs site](https://strutvane-docs.vercel.app/).

**Contents:** [Installation](#installation) · [Quick start](#quick-start) · [Adding packages](#adding-packages) · [A tour of the framework](#a-tour-of-the-framework) · [What's deferred](#whats-deferred) · [Documentation](#documentation) · [Development](#development)

## Installation

Start a new app with the installer (it asks questions, installs, migrates and seeds):

```bash
npm create strutvane@latest my-app
cd my-app
npm run dev        # API + UI on one port
```

`npm run dev` restarts the server when `app/`, `bootstrap/`, `config/`, `routes/`, `.strutvane/` or `.env` change. Where file events don't arrive (a Docker Desktop bind mount from Windows or macOS), `STRUT_WATCH_POLLING=1` makes it poll instead; the generated Docker setup sets it. In a container, `.env` was copied into the container's environment when it was created and that copy wins (real environment variables always win over `.env`, as in Laravel): `npm run dev` names the keys that differ, and `node strut services:down` then `services:up` applies the edits.

Or add the framework to an existing project (Node 24.3 or later):

```bash
npm install @strutvane/framework
npm install mysql2   # or: pg, @electric-sql/pglite, @libsql/client (optional peer dependencies)
```

SQLite in migration-first apps uses Node's built-in `node:sqlite`, so it needs no extra package. More on the [installation page](https://strutvane-docs.vercel.app/docs/latest/installation/).

## Quick start

New apps follow Laravel's flow: **migrations are the source of truth** and models hold behaviour only. The project CLI is `node strut <command>` (`strut.js` in the app root; `npx strutvane` works too).

```bash
node strut make:migration create_posts_table --seeder
```

```ts
// database/migrations/2026_11_16_093000_create_posts_table.ts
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

```bash
node strut migrate
# registered: API /api/posts · UI /posts · menu "Posts"
```

`migrate` replays the migrations in a sandboxed child process, applies the pending ones, regenerates the types in `.strutvane/`, fills the new model's `fillable` and relations from the migration, writes the CRUD API routes and, in development, runs the new seeders once. Then use the model anywhere:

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

The generated API at `/api/posts` lists, shows, creates, updates and deletes posts (plus `restore`, because the table has soft deletes), takes list filters (`filter[field][op]=value`) and includes such as `?include=author`, and enforces your policy in `app/policies/` (deny by default: without a policy only admins get in, unless `config/auth.ts` opts in with `generatedResources: 'role-map'`). Full details: [database.md](docs/database.md), [orm.md](docs/orm.md), [crud-api.md](docs/crud-api.md).

## Adding packages

Add-ons (auth, ui, redis, health, log-viewer, …) install themselves completely: config, `.env` and `.env.example` entries, migrations, routes and screens.

```bash
node strut add                               # lists the catalogue (the @strutvane packages on npm)
node strut add auth                          # installs @strutvane/auth, then runs its installer
node strut add auth --dry-run --diff         # preview every file change first
node strut install:inspector                 # new in 0.5: the installer of a package already in package.json
node strut remove auth --dry-run
```

- **`node strut add <name>`** (every version) installs the package with the project's package manager if needed, then runs its installer. Every file, `.env` entry, dependency and provider registration is staged and committed as one transaction.
- **`--dry-run`** previews only on commands that can (the generators, `add`, `remove`, `install:<name>`, `design:use`, `upgrade`, …); every other command refuses it and changes nothing. Database commands preview with `--pretend` instead ([docs/database.md](docs/database.md#running-migrations)).
- **`node strut install:<name>`** (new in 0.5) runs the same installer for a package that is already a dependency (`npm install @strutvane/inspector`, then `node strut install:inspector`), with the same flags and safety checks, without calling the package manager. The commands come from the project's dependencies (`strutvane.installer` in each package.json), never from a list of known names, and appear in `node strut list`. A package that ships its own `install:<name>` command (such as `install:auth`) keeps it.

## A tour of the framework

Each section is a short summary with one example. The full reference is linked under each one.

### Database and migrations

MySQL 8.4+ (the default), MariaDB, PostgreSQL (node-postgres or PGlite) and SQLite, configured from `DB_*` keys in `.env` the way Laravel does it. Migrations run atomically per migration on PostgreSQL and SQLite and resume statement by statement on MySQL/MariaDB; `migrate:status`, `migrate:rollback`, `migrate:fresh`, `db:seed` and `--pretend` are all there. Extra connections are declared by name and read their own `DB_<NAME>_*` keys:

```ts
// config/database.ts declares `connections: { archive: { driver: 'pgsql' } }`; .env holds DB_ARCHIVE_HOST, …
const old = await Post.on('archive').where('year', 2019).get()
await Post.on('archive').create({ title: 'Moved' })
```

Connections are secure by default: in production TLS is required to another machine, and a PostgreSQL role that could bypass row-level security is refused. Tenant tables get PostgreSQL row-level security from the migration itself (ADR-0007), and every query can be cancelled with `withSignal()` / `timeout()`.

→ [docs/database.md](docs/database.md) · site: [Database](https://strutvane-docs.vercel.app/docs/latest/database/), [Migrations](https://strutvane-docs.vercel.app/docs/latest/migrations/), [Tenancy](https://strutvane-docs.vercel.app/docs/latest/tenancy/)

### Models and queries (ORM)

`Model` classes with relations (`belongsTo`, `hasMany`, `belongsToMany`), scopes, events after commit, factories and seeders. Aggregates are exact (money never rounds through a JavaScript number) and scoped exactly like `get()`:

```ts
import { bucket, count, sum } from '@strutvane/framework/database'

const paid = await Invoice.query().where('status', 'paid').sum('amount') // '1250.50' | null
const perDay = await Invoice.query().aggregate({
  by: { day: bucket('created_at', 'day', { timeZone: 'UTC' }) },
  values: { total: sum('amount'), invoices: count() },
})
```

> **Warning (0.5):** never take aggregate column names, group keys or buckets from request input. Readable-field checks arrive in a later release; see [orm.md](docs/orm.md#aggregates-buckets-and-plain-rows).

→ [docs/orm.md](docs/orm.md) · site: [ORM](https://strutvane-docs.vercel.app/docs/latest/orm/), [Querying](https://strutvane-docs.vercel.app/docs/latest/orm-querying/), [Relationships](https://strutvane-docs.vercel.app/docs/latest/orm-relationships/)

### The generated CRUD API

`node strut migrate` gives every table with a model a CRUD API through `ResourceController` (`routes/resources.gen.ts`, machine-owned; your own controller wins). It is deny by default: a resource without a policy serves admins only, or, with `generatedResources: 'role-map'` in `config/auth.ts` (opt in; `node strut permissions` lists what it would open, per role), follows the role map there, admins always, lists show exactly what `view` allows, writes are re-checked after the fact, foreign keys must point at rows the caller may see, and includes follow the related policy (nested `?include=orders.items`, `?include=*`, related list routes such as `/customers/7/orders` and `?withCount=orders` too; [crud-api.md](docs/crud-api.md#related-data-include-nested-includes-related-lists-and-counts-rfc-0046-5)). Every error is an RFC 9457 problem with a stable lowercase code. A required `user_id`/`owner_id` → `users` is set to the signed-in user on create, never taken from the request. Opt in with `resourceExtras: true` in `config/api.ts` (or per model) for a picker list, a count, a CSV/JSON export, all-or-nothing bulk create/update/delete and a trash with restore and force delete, under the same policy and tenancy rules (RFC-0046).

```ts
// app/policies/invoice.policy.ts (node strut make:policy Invoice --template owner)
export default class InvoicePolicy {
  before(user: AuthUser | null) { return hasAdminRole(user) ? true : undefined }
  viewAny(user: AuthUser | null) { return user !== null }
  view(user: AuthUser | null, invoice: Invoice) { return user !== null && invoice.owner_id === Number(user.id) }
  viewScope(user: AuthUser | null) { return user !== null && [{ column: 'owner_id', equals: Number(user.id) }] }
}
```

→ [docs/crud-api.md](docs/crud-api.md) · site: [CRUD](https://strutvane-docs.vercel.app/docs/latest/crud/), [Authorization](https://strutvane-docs.vercel.app/docs/latest/authorization/)

### The application core: bootstrap, routing, facades, commands

An app built Laravel's way has `bootstrap/app.ts`, routes files and `node strut`:

```ts
// bootstrap/app.ts
import { dirname } from 'node:path'
import { Application } from '@strutvane/framework'
import web from '../routes/web.ts'

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withRouting({ web, health: '/up' })
  .withMiddleware((m) => m.validateCsrfTokens({ except: ['webhooks/*'] }))
  .create()
```

Middleware and protections (`csrf`, `auth`, `can`, `throttle`, `signed`, `idempotent`), `FormRequest`, typed route names and config keys, maintenance mode, encryption and a security kit. Facades live on `@strutvane/framework/facades` (`Log`, `Cache`, `DB`, `Route`, `Storage`, `Http`, `Event`, `Crypt`, `Url`, `Queue`, `Bus`, `Mail`, `Notification`). `Hash` is not available yet: every member throws `facade_not_available`. `node strut list` shows every command.

→ [docs/http.md](docs/http.md) · site: [Routing](https://strutvane-docs.vercel.app/docs/latest/routing/), [Facades](https://strutvane-docs.vercel.app/docs/latest/facades/), [Console](https://strutvane-docs.vercel.app/docs/latest/strut-console/)

### Security

- **Deny by default:** without a bound `PermissionProvider` (`@strutvane/auth`) the HTTP app refuses to start outside `APP_ENV=local`.
- **No admin without sign-in:** a UI served without a `PermissionProvider` stops the boot (`admin_requires_auth`) outside `APP_ENV=local`/`testing`, where it answers this machine only.
- **Tenancy, twice:** a tenant filter in every statement *and* PostgreSQL row-level security; rows outside the tenant or the policy are 404, like missing rows.
- **Never trusted:** the payload's tenant, system fields, unknown keys, client file names, browser MIME types and `X-Forwarded-*` headers unless `trustProxy` says a proxy you run sets them.
- **Bounded:** page sizes, offsets, includes, upload size and time, statement timeouts and server socket limits.
- **Secrets stay out:** hidden and sensitive fields are never serialised and are redacted from every log.

→ [docs/security.md](docs/security.md) · site: [Security](https://strutvane-docs.vercel.app/docs/latest/security/)

### Queues

Jobs in `app/jobs/`, found by name; only plain, signed JSON travels. At-least-once delivery, retries with backoff, timeouts, unique jobs, chains, batches and a transactional outbox, on the `database` driver by default (Redis through `@strutvane/redis`).

```ts
import { defineJob } from '@strutvane/framework/queue'

export const SendWelcomeEmail = defineJob({
  name: 'send-welcome-email',
  tries: 3,
  backoff: [10, 60, 300],
  async handle({ userId }: { userId: string }, ctx) { /* ctx.signal is aborted on timeout */ },
})

await SendWelcomeEmail.with({ userId }).delay(60).afterCommit().dispatch()
```

→ [docs/queues.md](docs/queues.md) · site: [Queues](https://strutvane-docs.vercel.app/docs/latest/queues/)

### Cache

Laravel's cache API (`remember`, `flexible`, tags, locks, a rate limiter) on memory, file and database stores, tenant-safe by default: inside a tenant's request every key belongs to that tenant.

```ts
import { Cache } from '@strutvane/framework/facades'

const stats = await Cache.remember('stats', 60, () => computeStats())
await Cache.lock('reports:monthly', 120).get(() => buildReport())
```

→ [docs/cache.md](docs/cache.md) · site: [Cache](https://strutvane-docs.vercel.app/docs/latest/cache/)

### Storage

Disks from `config/filesystems.ts` (`local` and `memory` built in; cloud drivers from `@strutvane/storage`), path-safe keys, signed temporary links, public disks served by the app with a sandboxing CSP, and streaming uploads whose limits apply while the bytes arrive.

```ts
import { Storage } from '@strutvane/framework/facades'

await Storage.disk('public').put('avatars/7.png', bytes, { contentType: 'image/png', visibility: 'public' })
const link = await Storage.disk('local').temporaryUrl('reports/2026-11.pdf')
```

→ [docs/storage.md](docs/storage.md) · site: [File storage](https://strutvane-docs.vercel.app/docs/latest/storage/)

### Mail

`Mailable` classes and the `Mail` facade over `smtp` (Node's own `net`/`tls`, no new dependency), `log` and `array` transports. TLS is required for remote SMTP outside development, header injection is refused, and `Mail.fake()` makes tests easy.

```ts
import { Mail } from '@strutvane/framework/facades'

await Mail.to({ email: 'ada@example.com', name: 'Ada' }).send(new WelcomeMail('Ada'))
```

→ [docs/mail.md](docs/mail.md) · site: [Mail](https://strutvane-docs.vercel.app/docs/latest/mail/)

### Notifications

One notification, delivered over `mail`, `database` (the in-app bell, with a ready-made API) and `broadcast` channels, to models or on-demand routes; queued, rate-limited or sent after commit.

```ts
import { notify } from '@strutvane/framework'

await notify(user, new InvoicePaid({ invoiceId: 'inv_1', amount: '12.00' }))
```

→ [docs/notifications.md](docs/notifications.md) · site: [Notifications](https://strutvane-docs.vercel.app/docs/latest/notifications/)

### Scheduler

Declare tasks in `routes/console.ts`; one cron entry (`* * * * * node strut schedule:run`) runs them all, with time zones, DST handling, overlap locks and one-server runs.

```ts
import { defineSchedule } from '@strutvane/framework/schedule'

export default defineSchedule((schedule) => {
  schedule.command('reports:send').weekdays().at('08:00').timezone('Asia/Kolkata').withoutOverlapping()
})
```

→ [docs/scheduler.md](docs/scheduler.md) · site: [Task scheduling](https://strutvane-docs.vercel.app/docs/latest/scheduling/)

### Logging

Logging is built into the framework (ADR-0022): Laravel-style channels from `.env` (`LOG_CHANNEL`, `LOG_STACK`, `LOG_LEVEL`, …), files in `storage/logs/`, and redaction that is always on. The log viewer UI is the separate [`@strutvane/log-viewer`](https://github.com/vishwajit-vm/strutvane-log-viewer) package, at `/_strutvane/logs`.

```ts
import { Log } from '@strutvane/framework/log'

Log.info('Invoice sent', { invoiceId: invoice.id })
Log.channel('payments').warning('Card declined')
```

→ [docs/logging.md](docs/logging.md) · site: [Logging](https://strutvane-docs.vercel.app/docs/latest/logging/)

### For package authors

Add-ons depend on the published framework as a peer and plug in only through container tokens, hooks and domain events: cache and queue drivers, mail transports, notification channels, scheduled tasks, installers, and admin screens that `@strutvane/ui` draws without the add-on shipping any UI code (RFC-0016).

```ts
app.addSchedule((schedule) => schedule.command('billing:sync').hourly().onOneServer())
```

→ [docs/package-authors.md](docs/package-authors.md) · site: [Providers](https://strutvane-docs.vercel.app/docs/latest/providers/)

### The model DSL (`defineModel`) and testing helpers

Apps built on the original model DSL keep working: `defineModel()` + `field.*`, `createHttpApp()` with the list protocol and OpenAPI, and `@strutvane/framework/testing`. Its migration planner (and so `createTestApp`) needs drizzle-kit, an optional peer dependency since 0.6, so that migrations-first apps never download it (drizzle-kit 0.31 pulls an `esbuild@0.18` that `npm audit` flags as GHSA-67mh-4wv8-2f99). Install it in such a project: `npm install --save-dev drizzle-kit@0.31.11`.

```ts
import { createTestApp } from '@strutvane/framework/testing'

const t = await createTestApp({ resources: [Customer, Invoice] })
const alice = t.actingAs({ id: 'u1', type: 'user', roles: [], attrs: {} }, { tenantId })
const res = await alice.resource(Customer).create({ name: 'Acme', email: 'billing@acme.test' })
```

Its Drizzle-based migration planning is deprecated and will be removed in a later release.

→ [docs/model-dsl.md](docs/model-dsl.md) · site: [Testing](https://strutvane-docs.vercel.app/docs/latest/testing/)

## What's deferred

Not implemented yet: queued mailables (`Mail.queue()`), mail views and API mail drivers, a realtime broadcaster, the `Hash` facade, relation paths in filters, sparse fieldsets, bulk, export and `PUT`, custom actions and ETags, locale-aware sorting, and custom routes in OpenAPI. The full list, with what each one does today (most are refused with a clear error code), is in [docs/deferred.md](docs/deferred.md).

## Documentation

| Topic | In this repo | On the docs site |
|---|---|---|
| Database: migrations, connections, tenancy, query cancellation | [docs/database.md](docs/database.md) | [Database](https://strutvane-docs.vercel.app/docs/latest/database/) |
| Models, aggregates, factories, seeders | [docs/orm.md](docs/orm.md) | [ORM](https://strutvane-docs.vercel.app/docs/latest/orm/) |
| The generated CRUD API and its policies | [docs/crud-api.md](docs/crud-api.md) | [CRUD](https://strutvane-docs.vercel.app/docs/latest/crud/) |
| Application core, facades, commands, error codes | [docs/http.md](docs/http.md) | [Routing](https://strutvane-docs.vercel.app/docs/latest/routing/) |
| Security notes, proxies and server limits | [docs/security.md](docs/security.md) | [Security](https://strutvane-docs.vercel.app/docs/latest/security/) |
| Queues | [docs/queues.md](docs/queues.md) | [Queues](https://strutvane-docs.vercel.app/docs/latest/queues/) |
| Cache | [docs/cache.md](docs/cache.md) | [Cache](https://strutvane-docs.vercel.app/docs/latest/cache/) |
| Storage | [docs/storage.md](docs/storage.md) | [File storage](https://strutvane-docs.vercel.app/docs/latest/storage/) |
| Mail | [docs/mail.md](docs/mail.md) | [Mail](https://strutvane-docs.vercel.app/docs/latest/mail/) |
| Notifications | [docs/notifications.md](docs/notifications.md) | [Notifications](https://strutvane-docs.vercel.app/docs/latest/notifications/) |
| Scheduler | [docs/scheduler.md](docs/scheduler.md) | [Task scheduling](https://strutvane-docs.vercel.app/docs/latest/scheduling/) |
| Logging | [docs/logging.md](docs/logging.md) | [Logging](https://strutvane-docs.vercel.app/docs/latest/logging/) |
| Extension points and admin screens | [docs/package-authors.md](docs/package-authors.md) | [Providers](https://strutvane-docs.vercel.app/docs/latest/providers/) |
| The model DSL (`defineModel`) and its runtime | [docs/model-dsl.md](docs/model-dsl.md) | — |
| Upgrading between minor versions (0.5 → 0.6) | [docs/upgrading.md](docs/upgrading.md) | — |
| What's deferred | [docs/deferred.md](docs/deferred.md) | — |
| Developing the framework | [docs/development.md](docs/development.md) | — |
| The absorbed packages (core, contracts, devkit, cli) | [docs/absorbed/](docs/absorbed/) | [Framework package](https://strutvane-docs.vercel.app/docs/latest/packages/framework/) |

The `docs/` folder is for GitHub: it is not part of the npm package.

- **Package specification:** [06-package-framework.md](https://github.com/vishwajit-vm/strutvane/blob/main/docs/06-package-framework.md); decisions: ADR [0007](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0007-tenancy-rls-enforcement-rules.md) (RLS), [0008](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0008-policy-predicates-two-valued-semantics.md) (filter semantics), [0009](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0009-migration-engine-owns-rename-resolution.md) (migrations), [0011](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0011-openapi-pipeline-and-typed-client.md) (OpenAPI and the list protocol)
- **Ecosystem blueprint:** [strutvane/docs](https://github.com/vishwajit-vm/strutvane/tree/main/docs), starting with the [executive summary](https://github.com/vishwajit-vm/strutvane/blob/main/docs/00-executive-summary.md) and the [developer experience](https://github.com/vishwajit-vm/strutvane/blob/main/docs/05-developer-experience.md)

## Works alone, better together

| Package | Role |
|---------|------|
| [`@strutvane/framework`](https://github.com/vishwajit-vm/strutvane-framework) | Backend & database core, with logging built in (this repo) |
| [`@strutvane/auth`](https://github.com/vishwajit-vm/strutvane-auth) | Authentication, authorization, tenancy, audit |
| [`@strutvane/ui`](https://github.com/vishwajit-vm/strutvane-ui) | Metadata-driven frontend |
| `@strutvane/framework/core` (was `@strutvane/core`) | Kernel: container, providers, config, context (this repo) |
| `@strutvane/framework/contracts` (was `@strutvane/contracts`) | Shared types and wire protocols (this repo) |
| `@strutvane/framework/console`, bin `strutvane` (was `@strutvane/cli`) | Unified CLI (this repo) |
| `@strutvane/framework/devkit` (was `@strutvane/devkit`) | SDK for installers, generators and plugins (this repo) |
| [`@strutvane/log-viewer`](https://github.com/vishwajit-vm/strutvane-log-viewer) | The log viewer UI at `/_strutvane/logs` (logging itself is built into the framework) |
| [`create-strutvane`](https://github.com/vishwajit-vm/create-strutvane) | Project starter |

## Development

```bash
npm ci
npm run ci   # lint → typecheck → tests (incl. type tests) + coverage → build
```

This repo uses npm (>= 11.19). Scripts, the soak and tripwire suites, and the install-script policy are described in [docs/development.md](docs/development.md).

## Contributing

Issues, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Public API changes need an RFC, tests, docs and a changeset.

## Security

Please report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © 2026 Vishwajit Mall
