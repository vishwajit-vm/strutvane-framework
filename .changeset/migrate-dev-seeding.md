---
'@strutvane/framework': minor
---

In development (`APP_ENV=local`) `node strut migrate` runs the seeders `DatabaseSeeder` calls that haven't run in this database yet, once each (acceptance FW-7), and remembers them in a new `seeders` table; `db:seed` and `migrate --seed` record what they run too, so nothing is seeded twice by accident. A seeder whose `run()` is still empty waits until it has content; one that fails is rolled back alone, reported with the command to retry, and tried again by the next migrate. Nothing is seeded outside development. The `seeders` table is reserved (a migration may not create it) and never appears in the schema drift report. Seeders written by `make:migration --seeder` / `make:model` skip a table that already has rows, so `db:seed` can run again safely (SKEL-1). New exports in `@strutvane/framework/database` internals: `seedPending`, `seedersCalledBy`, `isEmptySeeder`.
