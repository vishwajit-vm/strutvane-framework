---
'@strutvane/framework': patch
---

Framework extension points for add-ons (RFC-0029, accepted as decision #153): shared answers that replace code several add-ons had copied. All additive for the `^0.5` peer range, except the small breaks listed at the end.

- **Tenancy, read the way the ORM reads it** (`/database`): `tenantColumn()` and `tenantMode(table)`. They throw `tenancy_unknown` until the app has set tenancy, so a provider's `register()` can never read "single-tenant" in a teams app.
- **Tenancy at install time** (`/devkit`): `readAppTenancy(fs)` and `tenancyFromSources()` read `config/tenancy.ts` as text, never running it, and see staged dry-run edits. They throw `tenancy_unreadable` when the answer is computed in code.
- **One `TenantRequiredError`:** the root entry now exports the ORM's class (the one `/database` exports), and the v1 repository throws it with the table name. A hook handler that throws it answers 403 `tenant_required`, not 500.
- **Redaction profiles** (`/log`): `redactString(text, { profile })` and `createSanitizer({ profile })`. `'strict'` is the default and unchanged; `'records'` keeps the words `Basic …` and `Token …` in stored business data. The `bearer` rule is split into `bearer`, `basicAuth` and `tokenAuth`. An unknown profile throws `invalid_redaction_profile`.
- **`app.databaseEnv()`:** the `DB_*` values the default connection was built from (`config/database.ts` over `.env`, the test database under `APP_ENV=testing`).
- **`killProcessTree(child, { graceMs })`** (root entry): the scheduler's process-tree kill, now public. After the grace, the whole POSIX process group gets SIGKILL, so a grandchild that ignored SIGTERM is ended too.
- **`StorageDisk.exposure` and `StorageManager.isPrivate(name)`** (also `Storage.isPrivate`): set from `config/filesystems.ts`. A disk is `'public'` when it has a `url` or `visibility: 'public'`, and `'private'` otherwise.
- **`packageModel(table, options)`** (`/database`): the ORM's model class for a package's own table, with untyped columns. The public `AnyModelClass` type describes it.
- **`ModelCatalogToken`:** the app's model class by table (the class its API serves, or one the app registers). Ambiguous tables and tables served to admins only answer `undefined`.
- **`TenantDirectory`** (`/contracts`), **`TenantDirectoryToken`** (`/core`) and **`tenantDirectoryContract()`** (`/testing`): list every tenant id for maintenance work. Auth provides the directory.
- **Faster listing:** the local disk lists a prefix without walking the whole disk.

Small breaks (RFC-0029 §12):

- The root `TenantRequiredError` is no longer a `StrutvaneError`. It has no `.status`, and its constructor needs the table.
- `SanitizeOptions.disable` and `SanitizeOptions.redact` are no longer public, and `PatternRule` gained two members.
- `StorageManager` gained `isPrivate()`, which breaks anyone who implements that interface themselves.
- The `make:*` generators stop with `tenancy_unreadable` (exit 3) on a computed `enabled` in `config/tenancy.ts`, where they used to treat it as off.
