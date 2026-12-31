---
"@strutvane/framework": patch
---

The queue's tables are shared framework tables under tenancy. `queue:table` now creates them `{ internal: true, global: true }`, and `migrate`, `sync` and the app at boot treat the queue's tables (default or configured names, recognised by name and columns) as global even when their migration was written before this release, so the database queue works for jobs dispatched and run inside a tenant without a new migration. A queue table that has a tenant column is left as it is, and boot logs a `queue_table_has_tenant_column` warning naming the table and how to fix it; framework 0.7 will refuse to boot with such a table.
