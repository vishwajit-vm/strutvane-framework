---
"@strutvane/framework": minor
---

RFC-0027 §10 Q3 and Q4 (0.6, framework#86).

- **Unknown `Model()` option keys stop the boot (`invalid_model_options`).** In 0.5.x a key such as `fillabel` or Eloquent's `guarded` was a Node warning (`STRUTVANE_UNKNOWN_MODEL_OPTION`) and was ignored, so the model silently lost its fillable or hidden columns. The error is thrown when the model file is imported, so `node strut` commands exit 3 and name the fix (did-you-mean, or where the Eloquent setting lives). The warning code is gone.
- **Two tables sharing one resource type stop the boot only with the role-map opt-in (`ambiguous_resource_type`).** When `generatedResources` is `'role-map'` and one of the clashing tables (`people` and `persons` both give `person`) is served by the generated controller without a policy file, the opt-in would silently not apply to it, so boot stops (exit 3). Otherwise (the default `'admin-only'`, or every such model has a policy file or its own controller) the boot warning stays, because that case already fails closed (admins only).
- **`schema.table(name, fn, { global: true })`** marks an existing table as shared reference data every team may read, without rolling back its create migration. It compiles to no SQL (a global table has no tenant column, so no row-level security to change), refuses a table with a tenant column like `schema.create(…, { global: true })`, and refuses `{ global: false }`: a table can't be unmarked in place. New type `AlterTableOptions` (`@strutvane/framework/schema`). The teams `migrate` warning for an already migrated table without a tenant column now names this fix instead of a rollback.
- **`node strut permissions` and `node strut doctor` list every global table**, because marking one widens access: a "Global tables" line and `data.globalTables` (string array) in `permissions --json`, and an `ok` doctor check `global-tables` when there is at least one.

**Upgrading from 0.5.x:**

- Run `node strut models` or boot the app once: a model with an unknown option now stops with `invalid_model_options`. Remove or rename the key (the message says which one and what it probably meant).
- If `generatedResources` is `'role-map'` and boot stops with `ambiguous_resource_type`, give each model the message names a policy file (`node strut make:policy <Model>`), or rename one of the tables in a new migration (write the policy files first, or set `generatedResources` back to `'admin-only'` while you migrate).
- One-time sign-out from 0.5.7 (reminder, RFC-0027 §3.7.2): an app whose https `APP_URL` was not written with a lower-case `https:` at its very start (for example `HTTPS://app.example.com`) gets `Secure` cookies and the `__Host-` session cookie name since 0.5.7, so its users sign in again once. Apps with a lower-case `https://` `APP_URL` are unchanged.
