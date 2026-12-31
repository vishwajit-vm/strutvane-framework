# The model DSL (`defineModel`) and its runtime

> Part of the [`@strutvane/framework` reference](../README.md#documentation). New apps use migrations and `Model` classes ([database.md](database.md), [orm.md](orm.md)); this page covers apps built on `defineModel`.

## What's inside

| Layer | What you get |
|---|---|
| **Model DSL** | `defineModel()` + `field.*` (string, text, email, url, uuid, integer, bigInteger, decimal, float, boolean, enum, date, datetime, json, belongsTo, hasMany). Every modifier is validated when the model is defined. Exact types: `InferModel`, `CreateInput`, `UpdateInput`. |
| **Migrations** (ADR-0009) | A planner that never guesses about renames (an injected `resolveRename` decides), blocks destructive changes unless allowed, and drives drizzle-kit only with diffs that cannot prompt. drizzle-kit is an optional peer dependency since 0.6 (#55): a models-first project installs it (`npm install --save-dev drizzle-kit@0.31.11`); without it the planner throws `MigrationError` `drizzle_kit_missing` with that command. Timestamped SQL files record every decision. The migrator applies pending files atomically under a lock and detects drift. |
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

## Migrations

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

## Listing

```
GET /api/v1/invoices?filter[status][in]=draft&filter[status][in]=sent&filter[amount][gte]=100
                    &sort=-amount&page[size]=25&page[cursor]=…&search=acme&include=customer
```

Only `filterable`, `sortable` and `searchable` fields (and allow-listed `include`s) are accepted; anything else is a 422 that lists *every* problem. Use `serializeListParams()` on clients so both sides speak the same protocol.

## Testing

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
| `APP_ENV` | Trimmed and lowercased; empty means unset; unset means `production`. `node strut` commands run with the value the CLI resolved (process env, `.env.<--env>`, `.env`), so the CLI's guard and the command never disagree. |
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

`c.params` is typed from the path (`/invoices/:id` → `c.params.id: string`). `c.where(Model, filter)` binds a server-written `QueryFilter` for repository calls (`repo.count(c.where(Task, { op: 'eq', field: 'status', value: 'done' }), c.scope)`). `c.scope` is `{ tenantId }` (tenant-scoped models refuse to run without it), `c.authorize(permission, record?)` throws 401/403, `c.storage` is the StorageManager and `c.app` the booted application. `c.multipart()` lists files in the order the client sent them: `form.files` and `form.filesIn(name)` keep request order (a large file sent first stays first), and `form.file(name)` is the first file sent in that field.

Other packages join the request pipeline through core hooks, never imports. `http.onRequest`
handlers may set `actor`/`tenant`, add response `headers` (a refreshed session cookie), or answer
the request themselves with `response` + `control.stop()` (sign-in routes, the log viewer); such
answers still get security headers, `X-Request-Id` and `http.onResponse`. The payload types and
hook names (`HttpRequestHookPayload`, `HttpResponseHookPayload`, `HTTP_HOOKS`) come from
`@strutvane/framework/contracts` and are re-exported here. `http.onResponse` receives `route`, the matched
route template (`/api/v1/invoices/:id`), or nothing for unmatched requests. Policies get their schema
from a model with `policySchema(Invoice)` (typed per field, so `row.stage.eq('won')` and `row.amount.lte(100)` type-check and a typo does not compile) (plain data in `@strutvane/auth`'s `ModelSchema` shape).
