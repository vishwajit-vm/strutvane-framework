# Upgrading

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Every change is also listed in the [CHANGELOG](../CHANGELOG.md).

Before 1.0 a minor version (`0.5` → `0.6`) may change public APIs, so each one gets a section here: what changes, what an app does, and what an add-on does. Patch versions (`0.5.8` → `0.5.9`) need no steps.

## 0.6 → 0.7

0.7.0 ships the first add-on seams of hub RFC-0042 (decision #174) and three public APIs that came out of the 0.6.x acceptance work. Most of it is additive. Three changes can break an app or an add-on, and each says what to do: the [port default for outgoing requests](#outgoing-requests-the-vetted-fetch-rfc-0042-n1), the [new required `QueryEvent` fields](#query-events-carry-startedat-and-connection-rfc-0042-o1) (test fakes only) and the [hook payload `type`](#resourcetypeof-and-the-resourcebeforewrite-type) (renamed tables only). 0.6.2 is the last 0.6 release.

1. [Outgoing requests: the vetted fetch](#outgoing-requests-the-vetted-fetch-rfc-0042-n1) (RFC-0042 N1): ports 80 and 443 by default, one deadline that includes DNS, `check()`, `untrusted()` and `config/http.ts`.
2. [Query events carry `startedAt` and `connection`](#query-events-carry-startedat-and-connection-rfc-0042-o1) (RFC-0042 O1).
3. [ORM timestamps come from the app clock](#orm-timestamps-come-from-the-app-clock-rfc-0042-e2) (RFC-0042 E2): a behaviour change in tests only.
4. [`resourceTypeOf()` and the `resource.beforeWrite` type](#resourcetypeof-and-the-resourcebeforewrite-type).
5. [Safe writes: `update()` and `lockForUpdate()`](#safe-writes-update-and-lockforupdate-rfc-0042-w1) (RFC-0042 W1), with two small behaviour changes for SQLite transactions and query listeners.
6. [New, additive](#new-additive-in-07): secret helpers (K1), shared helpers (X1), `ResourceDescription.global`, `installTenancy()` for installers.

### Before you upgrade

1. Search your app for outgoing requests to a port other than 80 or 443 (`safeFetch`, `HttpClientToken`, the `Http` facade, a webhook or Slack log channel pointed at `:8080`, `:8443`…). Each needs an allowed host, an allowed range or a `ports` option, see below.
2. If your tests build `QueryEvent` objects by hand, add the two new fields.
3. Check that every add-on you use accepts 0.7 (its `@strutvane/framework` peer range and its `strutvane.compat`, see [For add-on authors](#for-add-on-authors-07)). The CLI refuses a package whose `strutvane.compat` does not accept its version (`incompatible_package`, exit code 7).

### Outgoing requests: the vetted fetch (RFC-0042 N1)

`safeFetch` and the `HttpClient` (and so `HttpClientToken`, the `Http` facade, and the webhook and Slack log channels) become the vetted fetch for URLs users type. Full rules: [security.md](security.md).

| | 0.6 | 0.7 |
|---|---|---|
| A URL on a port other than 80 or 443 | sent, if the host passed the address checks | refused with `port_not_allowed` before any socket opens, on every redirect hop too, unless the host is exactly allowed, the address is in an allowed range, every resolved address is in an allowed range, or `ports` allows it |
| Name resolution time | not counted against `timeoutMs` | counted: one deadline covers DNS, connecting, redirects and the body |
| `ssrf_blocked` and similar messages | named the address | name the host and the reason; the address is in `error.cause` |
| Webhook and Slack log channels | the system resolver | `resolver: 'dns'` (DNS servers directly, cancelled at the deadline) |

**What to do:**

- For an internal service on another port, add `ports: [80, 443, 8443]` (or `'any'`) to that client or request (`PendingRequest.ports()`), or allow its host exactly. Wildcard entries do not keep every port.
- If a slow resolver sometimes takes most of your `timeoutMs`, raise `timeoutMs` or use `resolver: 'dns'`.
- Code that matched the address in a message reads `error.cause` instead.
- New and optional: `config/http.ts` (`allow`, `ports`, `resolver`, `timeoutMs`, `maxBytes`) for the bound client, checked at boot (`invalid_http_config` names the key). Once it has an `allow` list, send user-supplied URLs through `Http.untrusted()` (or `client.untrusted()`), never through the bound client as it is.
- New: `check(url)` on the client and on a pending request, to refuse a URL when it is saved; `HttpClientError.status` on `response_too_large`; the root entry exports `DnsResolver`, `ResolverSetting`, `PortSetting`, `HttpClientOptions` and `HttpClientErrorCode`. `Resolver` stays as a deprecated alias of `DnsResolver`.

### Query events carry `startedAt` and `connection` (RFC-0042 O1)

`QueryEvent` (`Connection.onQuery`) gains `startedAt` (epoch milliseconds; `startedAt + durationMs` is the end) and `connection` (the configured name: `default` for `DB_*`, the declared name for extra connections, `unnamed` for a hand-built `new Connection(driver)` without a `name`). New: `Connection.name`, the `ConnectionOptions` type, `UNNAMED_CONNECTION`, and a `name` option on `openDatabase` / `openDatabaseLazily`. Reference: [database.md](database.md#query-events-onquery).

**What to do:** nothing, unless your code builds `QueryEvent` objects by hand (test fakes): both fields are required, so add them.

### ORM timestamps come from the app clock (RFC-0042 E2)

`created_at`, `updated_at` and `deleted_at` now come from the bound `ClockToken`, which the `Application` hands to the ORM at kernel boot (after every provider's `register()`). Production is unchanged: the default clock is the system clock. Reference: [orm.md](orm.md#timestamps-and-the-app-clock).

**What to do:** nothing for production. A test that binds a fake `ClockToken` now sees the fake time in rows, so an assertion that expected the real time there needs updating. The setting is process-wide: two apps booted in one test worker share the clock of the one booted last. Scripts without an `Application` call `configureOrm({ clock })` themselves. A clock whose `now()` returns anything but a finite number is refused before a row is written.

### `resourceTypeOf()` and the `resource.beforeWrite` type

`resourceTypeOf(table)` (`@strutvane/framework/core`) is the permission resource name of a table (`invoice_lines` → `invoiceLine`). The resource catalog, the role-map policy and the CRUD controller now all use it.

**What to do:** only if a model's `table` option does not match its class name (class `Staff`, table `employees`): the `type` in the `resource.beforeWrite` hook payload is now `employee` (as in the catalog and role maps), where 0.6 gave `staff`. Update hook handlers that compare `type` for such a model. Add-ons that derived resource names themselves call `resourceTypeOf()` instead.

### Safe writes: `update()` and `lockForUpdate()` (RFC-0042 W1)

`Builder.update(values)` updates the rows a query selects and returns how many matched (a compare-and-set), scoped exactly like `get()`. `Builder.lockForUpdate()` locks the rows a read returns until the transaction ends. Both refuse unsafe shapes with `OrmUsageError` codes before any SQL runs. Reference: [orm.md](orm.md#safe-writes-update-and-lockforupdate).

| | 0.6 | 0.7 |
|---|---|---|
| SQLite `BEGIN` | sent when `transaction()` starts | sent with the first statement (an empty transaction sends nothing); statements started together share it; a first statement that locks begins `BEGIN IMMEDIATE` |
| A `db.onQuery()` listener that throws | failed the statement that had already run | the statement succeeds; the error is a process warning `STRUTVANE_QUERY_LISTENER_FAILED` (`QUERY_LISTENER_WARNING`, `/database`) |
| MySQL/MariaDB affected rows | as configured | `CLIENT_FOUND_ROWS` always on: affected rows are matched rows |

**What to do:** nothing for most apps. A test that counted statements inside a SQLite transaction sees `BEGIN` after the first statement's start, not at `transaction()`. A listener that relied on throwing to stop a statement should not: it never could undo one. On MySQL and MariaDB, lock by primary key or by an index that starts with the tenant column.

### New, additive in 0.7

- **Secret helpers (RFC-0042 K1):** `compareSecret(presented, expected)` (`/core`), `replaceEnvSecret(root, key, options)` (`/devkit`, new error codes `unsafe_env_path` and `env_write_failed`) and `Encrypter.decryptStringWithKeyInfo()` (`{ value, stale }`). See [package-authors.md](package-authors.md).
- **Shared helpers (RFC-0042 X1):** `parseJsonSafely` with `JsonLimitError` (root), `ipBucket` (root) and `relationSingular` (`/database`), the very functions the framework runs. The framework's own HTML escapers now delegate to the public `escapeHtml`; output is unchanged.
- **`ResourceDescription.global`** (`/contracts`): set by the resource catalog for a table created or marked `{ global: true }` that has no tenant column, so a `PermissionProvider` can tell data shared with every team from a platform-wide table. A provider that ignores it behaves as before.
- **`installTenancy(ctx)`** (`/devkit`, framework#151): the tenant column an installer gives a new table, or `undefined` for no teams. `--no-tenancy` / `--tenancy` win; otherwise it is `readAppTenancy(ctx.fs)`, including its `tenancy_unreadable` refusal. See [package-authors.md](package-authors.md).

### For add-on authors (0.7)

1. **Widen the framework range** in both places, so the package installs next to 0.7 and the 0.7 CLI loads it:

   ```json
   {
     "peerDependencies": { "@strutvane/framework": "^0.6.0 || ^0.7.0" },
     "strutvane": { "compat": "^0.6.0 || ^0.7.0" }
   }
   ```

   Keep the lower bound your package really needs. Drop `^0.6…` only when you start using an API that is new in 0.7, and say so in your changeset.
2. **Run your gate against 0.7** (`npm install -D @strutvane/framework@^0.7.0`, then `npm run ci`), and against the lowest version you still accept.
3. **Replace the copies** that RFC-0042 lists for 0.7 (JSON limits, rate-limit buckets, relation names, token comparison, `.env` secret rotation, outgoing requests to user-supplied URLs, and your own `config/tenancy.ts` parsing: use `installTenancy(ctx)`) with the shared versions above, each with a parity test on your own cases before you delete your copy.
4. **If you send user-supplied URLs** (webhooks, notification channels, health targets), use `untrusted()` or `safeFetch`, `resolver: 'dns'`, and `check(url)` when the URL is saved; set `ports` if a target may sit on another port.
5. **If your tests fake `QueryEvent`** or bind a fake `ClockToken`, apply the two changes above.

## 0.5 → 0.6

0.6.0 ships six changes. The first two were decided by the project lead on 28 Dec 2026; the other four change behaviour, so they wait for a minor version too. 0.5.9 is the last 0.5 release.

1. [Production requires an https `APP_URL`](#production-requires-an-https-app_url) (framework#61).
2. [Extension points for add-ons](#extension-points-for-add-ons-rfc-0029) (hub RFC-0029, decision #153), with a few [breaking changes](#breaking-changes-in-the-extension-points).
3. [drizzle-kit is an optional peer](#drizzle-kit-is-an-optional-peer) (framework#55): only models-first (v1) projects install it themselves.
4. [List constraints compare text exactly on MySQL and MariaDB](#list-constraints-compare-text-exactly-on-mysql-and-mariadb) (framework#85).
5. [`detectMime` tells ISO-BMFF files apart](#detectmime-tells-iso-bmff-files-apart) (framework#90): phone photos are images, not `video/mp4`.
6. [Model events carry `keyText`](#model-events-carry-keytext) (framework#91): additive.

### Before you upgrade

1. On 0.5.7 or later, run `node strut doctor` (check `app-url-https`) or `node strut security:check` (check `https`) against the production `.env`. They fail on exactly the deployments that 0.6 refuses to start.
2. If the project plans migrations from `app/models/*.model.ts` (`planMigration`, the models-first v1 flow) or uses `createTestApp`, add drizzle-kit: `npm install --save-dev drizzle-kit@0.31.11`. Apps created with `npm create strutvane` need nothing.
3. Check that every add-on you use accepts 0.6 (its `@strutvane/framework` peer range and its `strutvane.compat`, see [For add-on authors](#for-add-on-authors)). The CLI refuses a package whose `strutvane.compat` does not accept its version (`incompatible_package`, exit code 7), so that package's commands and installer are not available until it is updated.

### Production requires an https `APP_URL`

`node strut start` and `node strut dev` now **stop** in production when `APP_URL` is not an https URL. 0.5.7 only logged an error line. Full rules: [security.md](security.md#production-requires-an-https-app_url).

| | 0.5 | 0.6 |
|---|---|---|
| `APP_ENV=production` (or unset) and `APP_URL` not https | one error line, the server starts | the start stops with `app_url_not_https` (exit code 3), before the port opens |
| `APP_REQUIRE_HTTPS` | off unless `true` | **on unless** `false`, `0`, `no` or `off` (any case); a typo keeps it on |
| `APP_REQUIRE_HTTPS=true` and an http `APP_URL` | `insecure_configuration` | `app_url_not_https` |
| loopback (`http://localhost`, `http://127.0.0.1`, `http://[::1]`, `*.localhost`) in production | error line | refused like any other http URL |
| `local`, `testing`, `development`, `staging`… | not checked | not checked |
| `migrate`, `db:seed` and other commands | run | run (they set no cookies) |

**What to do:**

- Set `APP_URL` in the production `.env` to the https address people open.
- Behind a TLS-terminating proxy (load balancer, nginx, a PaaS router) `APP_URL` is still that https address, and `TRUST_PROXY` is the number of proxies in front. No opt-out is needed.
- Only when a proxy rewrites the scheme and makes the cookies `Secure` itself, so the app must keep an http `APP_URL`: set `APP_REQUIRE_HTTPS=false`. The app then starts and logs one warning on every start, and `doctor` / `security:check` keep failing, because the app's own cookies are still not `Secure`.
- To try a production build on your machine, use an `https://localhost` URL or the opt-out.
- If you match on the error code (`insecure_configuration` → `app_url_not_https`) in deploy scripts, update it.

**New, additive:** `BootError` takes an optional `params` record (`new BootError(code, message, hint, { params })`, exported type `BootErrorOptions`) that the CLI renders its `cli.error.<code>` / `cli.hint.<code>` catalog entries with.

### Extension points for add-ons (RFC-0029)

Shared answers that replace code several add-ons had copied. All of them are new; existing apps keep working unless they use one of the APIs under [Breaking changes](#breaking-changes-in-the-extension-points). Reference: [package-authors.md](package-authors.md#shared-answers-instead-of-copies-rfc-0029).

| New | Where | What it answers |
|---|---|---|
| `tenantColumn()`, `tenantMode(table)` | `@strutvane/framework/database` | The app's tenancy, read the way the ORM reads it. They throw `tenancy_unknown` until the app has set tenancy, so a provider's `register()` never reads "single-tenant" in a teams app. |
| `readAppTenancy(fs)`, `tenancyFromSources()` | `@strutvane/framework/devkit` | Tenancy at install time, from `config/tenancy.ts` as text (never run), staged dry-run edits included. `tenancy_unreadable` when the file computes the answer. |
| one `TenantRequiredError` | root entry = `/database` | The same class everywhere, so `instanceof` works across entries. Thrown by a hook handler, it answers 403 `tenant_required` (was 500). |
| `redactString(text, { profile })`, `createSanitizer({ profile })` | `@strutvane/framework/log` | Redaction profiles: `'strict'` (default, unchanged) and `'records'` (keeps the words `Basic …` / `Token …` in stored business data). Logs always use `'strict'`. A new `authorizationHeader` rule hides the value after `Authorization:` / `Proxy-Authorization:` under every profile. |
| `app.databaseEnv()` | `Application` | The whole env the default connection was built from. It holds secrets: never log it. |
| `killProcessTree(child, { graceMs })` | root entry | The scheduler's process-tree kill, now public. |
| `StorageDisk.exposure`, `StorageManager.isPrivate(name)`, `Storage.isPrivate` | storage | Whether a disk is reachable from the web (`'public'` / `'private'`), from `config/filesystems.ts`. |
| `packageModel(table, options)`, type `AnyModelClass` | `@strutvane/framework/database` | The ORM's model class for a package's own table. |
| `ModelCatalogToken` | root entry | The app's model class by table, with the policy the API serves it under (`{ model, policy }`, frozen). |
| `TenantDirectory`, `TenantDirectoryToken`, `tenantDirectoryContract()` | `/contracts`, `/core`, `/testing` | List every tenant id for maintenance work. `@strutvane/auth` provides the directory; check `app.container.has(TenantDirectoryToken)` first. |

Also: the local disk lists a prefix without walking the whole disk.

#### Breaking changes in the extension points

Nothing was renamed or deprecated. These existing APIs changed:

- **The root `TenantRequiredError`** is now the ORM's class: it is no longer a `StrutvaneError`, has no `.status`, and its constructor needs the table name (`new TenantRequiredError(table)`). Code that read `.status` maps the error to 403 itself, or lets the HTTP layer do it.
- **`SanitizeOptions.disable` and `SanitizeOptions.redact`** are no longer public. `PatternRule` has three new members (`basicAuth`, `tokenAuth`, `authorizationHeader`; the old `bearer` rule is split), so an exhaustive `switch` over it needs the new cases.
- **`createEmitter()`** (`/log`) takes sanitize options (`{ extraKeys, extraPatterns, … }`) instead of a sanitiser function, and `createPipelineLogger()`'s `sanitize` no longer takes a `profile`: logs are always `'strict'`.
- **`StorageManager` gained `isPrivate()`**: a class that implements the interface itself must add it.
- **`make:*` generators** (and `readAppTenancy()` / `tenancyFromSources()`) stop with `tenancy_unreadable` (exit code 3) when `config/tenancy.ts` computes `enabled`, or has any shape other than `export default { enabled: …, column: … }` with plain values. 0.5 treated those files as "tenancy off". Write the values literally. The same holds for `config/index.ts`: its default export must stay the skeleton's `export default { … }` object (with `tenancy: defineConfig(() => settings)` over `import settings from './tenancy.ts'` when it has the key); any other default export, such as one built by a helper or re-exported from another module, is `tenancy_unreadable` whether or not its text says `tenancy`.
- **`killProcessTree()`** also sends SIGKILL after the grace to a child that leads no process group (one not spawned `detached` on POSIX); it used to get SIGTERM only. Spawn it `detached` so its own children are ended too.
- **`db:seed` and `migrate --seed`** read tenancy like the booted app: the config tree's `tenancy` key first, then `config/tenancy.ts`. `enabled: false` there now turns tenancy off for the seeders too.

### drizzle-kit is an optional peer

drizzle-kit moved from `dependencies` to an optional `peerDependency` (`>=0.31.11 <0.32`). drizzle-kit 0.31 pulls `esbuild@~0.18`, which `npm audit` reports (GHSA-67mh-4wv8-2f99), into every app, although migrations-first apps never run it. They now get a clean `npm audit --omit=dev`.

| | 0.5 | 0.6 |
|---|---|---|
| migrations-first app (`database/migrations`, the default) | drizzle-kit installed, never used | not installed, nothing to do |
| `planMigration` (models-first, v1) or `createTestApp` without drizzle-kit | works | throws `MigrationError` `drizzle_kit_missing`, with the install command as its hint |

**What to do:** only projects that use `defineModel` migrations or `createTestApp` run `npm install --save-dev drizzle-kit@0.31.11`. A drizzle-kit that is installed but broken is reported with Node's own error.

### List constraints compare text exactly on MySQL and MariaDB

A list condition from a policy's `viewScope`, a controller's `indexConstraints` or the role-map list path (`generatedResources: 'role-map'`) now compares a text column under the binary collation that policy filters already use (`utf8mb4_0900_bin` on MySQL, `utf8mb4_nopad_bin` on MariaDB). The servers' default collations fold case and accents, so `title = 'a'` also listed rows titled `A` or `á`, which the policy's own `view` then refused, so lists came back short. See [crud-api.md](crud-api.md).

- **Unchanged:** PostgreSQL and SQLite (they already compared exactly); number, boolean and UUID columns; request filters (`?filter[...]`) and `Builder.where()`, where the column's collation still decides.
- **What to do:** if an app-written `viewScope` or `indexConstraints` on MySQL or MariaDB relied on case-insensitive matching, compare with the stored value, or normalise both sides (for example store the value in lower case).

### `detectMime` tells ISO-BMFF files apart

`detectMime` (and so every upload rule and stored `contentType` that comes from sniffing) reads the `ftyp` brands of MP4-family files instead of answering `video/mp4` for all of them.

| File | 0.5 | 0.6 |
|---|---|---|
| HEIC / HEIF photo (`heic`, `heix`, `mif1`, …) | `video/mp4` | `image/heic` / `image/heif` |
| AVIF (`avif`, `avis`) | `video/mp4` | `image/avif` |
| MP4 video (`isom`, `mp41`, `mp42`, `avc1`, `dash`, …) | `video/mp4` | `video/mp4` |
| QuickTime (`qt  `) | `video/mp4` | `video/quicktime` |
| 3GP / 3G2 | `video/mp4` | `video/3gpp` / `video/3gpp2` |
| M4A / M4B audio | `video/mp4` | `audio/mp4` |
| unknown brands, or a malformed or truncated `ftyp` box | `video/mp4` | `application/octet-stream` |

**What to do:**

- Upload rules such as `video/*` no longer accept phone photos; rules such as `image/*` now do, so image handling (metadata stripping, dimension checks) runs on them.
- An allow-list that named only `video/mp4` for QuickTime, 3GP or M4A files adds `video/quicktime`, `video/3gpp` or `audio/mp4` (or `video/*` / `audio/*`).
- HEIC/HEIF files are served as downloads (not inline), like every image type outside the inline list; AVIF is served inline.

### Model events carry `keyText`

Additive. Every model event payload (`<model>.created`, `.updated`, `.deleted`, `.restored`) gets `keyText`: the primary key in one canonical text form. Integer keys are written in base 10 without leading zeros or a `+` sign, from a `number`, a `bigint` or a numeric string of up to 40 digits alike (a longer digit string is kept as it is); UUID keys are lower case; other keys are unchanged. The same rule is exported as `canonicalKeyText(value, kind)` from `@strutvane/framework/database`.

**What to do:** nothing for apps. Add-ons that keep a record's key in a text column (media, tags, comments, activity entries) store `canonicalKeyText(...)` and match deletes on `payload.keyText`, so each driver's spelling of a row is one key. See [package-authors.md](package-authors.md).

### For add-on authors

1. **Widen the framework range.** Add-ons depend on `@strutvane/framework` as a peer and dev dependency (ecosystem rule 1). Accept 0.6 in **both** places, so the package installs next to 0.6 and the 0.6 CLI loads it:

   ```json
   {
     "peerDependencies": { "@strutvane/framework": "^0.5.8 || ^0.6.0" },
     "strutvane": { "compat": "^0.5.8 || ^0.6.0" }
   }
   ```

   Keep the lower bound your package really needs. Drop `^0.5…` only when you start using an API that is new in 0.6 (for example `ModelCatalogToken`), and say so in your changeset.
2. **Run your gate against 0.6** (`npm install -D @strutvane/framework@^0.6.0`, then `npm run ci`), and against the lowest version you still accept.
3. **Replace the copies** that RFC-0029 §11.2 lists with the shared answers above (tenancy reads, `TenantRequiredError`, redaction, process-tree kill, disk exposure, model lookup). Each switch is a normal change with its own tests.
4. **If you implement `StorageManager`** or call `createEmitter()` / `createPipelineLogger()` with the old options, apply the [breaking changes](#breaking-changes-in-the-extension-points).
5. **If you start a server in tests with `APP_ENV=production`**, give it an https `APP_URL` or `APP_REQUIRE_HTTPS=false`.
