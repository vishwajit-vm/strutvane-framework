# What's deferred

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Items not implemented yet, and what happens if you use them today.

| Item | Status |
|---|---|
| Queued mailables, mail views, API mail drivers, a realtime broadcaster | Not implemented yet. Queues are in (see [queues.md](queues.md)); the cache is complete (memory, file and database stores; Redis through `@strutvane/redis`); mail sends now through `smtp`, `log` and `array`; notifications deliver through `mail`, `database` and (with an add-on) `broadcast`; queued notifications run on the queue (job `strutvane.notification.send`). Queued mailables (`Mail.queue()`) need a mailable registry first. |
| MySQL in the v1 runtime | v1's `connectDatabase({ driver: 'mysql' })` throws `NotImplementedError`; migration-first apps use MySQL through the ORM (`DB_CONNECTION=mysql`). |
| Azure Entra ID (passwordless) Postgres | `auth: { kind: 'azure-entra' }` is part of the config shape and throws `NotImplementedError` for now. |
| Relation paths in filters (`customer.name`), sparse fieldsets, `PUT` | Rejected clearly (`relation_path_unsupported`, `unknown_parameter`) or not routed. Bulk writes, export, options, count and the trash are in, opt-in ([crud-api.md](crud-api.md#extra-routes-options-count-export-bulk-and-trash-rfc-0046-opt-in)). |
| Locale-aware sorting, case folding beyond ASCII | Text sorts by code point and case-insensitive matching folds ASCII only, identically on every engine. |
| Custom actions, ETags | Planned. (Rate limiting is the `throttle` middleware, 60 requests a minute on the `api` group by default; request timeouts are the kernel's 30 s and the [server limits](security.md#behind-a-proxy).) Postgres statements have a default timeout; SQLite and PGlite have none. |
| Rollback for v1 migrations | v1's hand-written migrations (`.sql`, `defineMigration`) have no rollback; migration-first apps have the Schema builder and `migrate:rollback`. |
| Custom routes in OpenAPI | Custom routes are served but not documented in `/openapi.json` yet. |
