---
'@strutvane/framework': minor
---

Framework extension points for add-ons (RFC-0029, accepted as decision #153): shared answers that replace code several add-ons had copied. Part of **framework 0.6.0** (decided by the project lead on 28 Dec 2026, with the https `APP_URL` requirement of framework#61). Mostly additive; the small breaks are listed at the end, and add-ons widen their `@strutvane/framework` peer range to accept 0.6 (see docs/upgrading.md, "0.5 → 0.6").

- **Tenancy, read the way the ORM reads it** (`/database`): `tenantColumn()` and `tenantMode(table)`. They throw `tenancy_unknown` until the app has set tenancy, so a provider's `register()` can never read "single-tenant" in a teams app.
- **Tenancy at install time** (`/devkit`): `readAppTenancy(fs)` and `tenancyFromSources()` read `config/tenancy.ts` as text, never running it, and see staged dry-run edits. They throw `tenancy_unreadable` when the answer is computed in code, or when the file uses any other shape than `export default { enabled: …, column: … }` with plain names. `config/index.ts` must keep the skeleton's `export default { … }` object (with `tenancy: defineConfig(() => settings)` over `import settings from './tenancy.ts'` when it has the key); any other default export is `tenancy_unreadable` too.
- **`db:seed` and `migrate --seed` read tenancy like the booted app:** the config tree's `tenancy` key first, then `config/tenancy.ts`.
- **One `TenantRequiredError`:** the root entry now exports the ORM's class (the one `/database` exports), and the v1 repository throws it with the table name. A hook handler that throws it answers 403 `tenant_required`, not 500; other errors from a hook handler stay 500.
- **Redaction profiles** (`/log`): `redactString(text, { profile })` and `createSanitizer({ profile })`. `'strict'` is the default and unchanged; `'records'` keeps the words `Basic …` and `Token …` in stored business data. The `bearer` rule is split into `bearer`, `basicAuth` and `tokenAuth`, and a new `authorizationHeader` rule hides the value after `Authorization:` / `Proxy-Authorization:` under every profile. An unknown profile throws `invalid_redaction_profile`. Logs always use `'strict'`.
- **`app.databaseEnv()`:** the whole env the default connection was built from (`config/database.ts` over the `DB_*` keys, the test database under `APP_ENV=testing`). It holds secrets: never log it.
- **`killProcessTree(child, { graceMs })`** (root entry): the scheduler's process-tree kill, now public. After the grace, the whole POSIX process group gets SIGKILL, so a grandchild that ignored SIGTERM is ended too. A child that already exited is sent no signal.
- **`StorageDisk.exposure` and `StorageManager.isPrivate(name)`** (also `Storage.isPrivate`): set from `config/filesystems.ts`. A disk is `'public'` when it has a `url` or `visibility: 'public'`, is named `public`, or its folder is reachable by a web server (a `storage:link` target or the app's `public/` folder); `'private'` otherwise.
- **`packageModel(table, options)`** (`/database`): the ORM's model class for a package's own table, with untyped columns. The public `AnyModelClass` type describes it.
- **`ModelCatalogToken`:** the app's model class by table (the class its API serves, or one the app registers), with the policy the API serves it under (`{ model, policy }`, frozen). Ambiguous tables and tables served to admins only answer `undefined`.
- **`TenantDirectory`** (`/contracts`), **`TenantDirectoryToken`** (`/core`) and **`tenantDirectoryContract()`** (`/testing`): list every tenant id for maintenance work. Auth provides the directory.
- **Faster listing:** the local disk lists a prefix without walking the whole disk.

Breaks (RFC-0029 §12; the reason this ships as 0.6.0):

- The root `TenantRequiredError` is no longer a `StrutvaneError`. It has no `.status`, and its constructor needs the table.
- `SanitizeOptions.disable` and `SanitizeOptions.redact` are no longer public, and `PatternRule` gained three members (`basicAuth`, `tokenAuth`, `authorizationHeader`).
- `createEmitter()` (`/log`) takes sanitize options (`{ extraKeys, extraPatterns, … }`) instead of a sanitiser function, and `createPipelineLogger()`'s `sanitize` no longer takes a `profile`: logs are always `'strict'`.
- `StorageManager` gained `isPrivate()`, which breaks anyone who implements that interface themselves.
- The `make:*` generators stop with `tenancy_unreadable` (exit 3) on a computed `enabled` in `config/tenancy.ts`, or on any other shape they can't read as text, where they used to treat it as off.
- `db:seed` and `migrate --seed` now follow the config tree's `tenancy` key, and `enabled: false` turns tenancy off for the seeders.
