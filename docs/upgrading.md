# Upgrading

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Every change is also listed in the [CHANGELOG](../CHANGELOG.md).

Before 1.0 a minor version (`0.5` → `0.6`) may change public APIs, so each one gets a section here: what changes, what an app does, and what an add-on does. Patch versions (`0.5.8` → `0.5.9`) need no steps.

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
