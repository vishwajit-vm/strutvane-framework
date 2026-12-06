---
'@strutvane/framework': patch
---

Fix: `APP_ENV=testing node strut migrate` (and `migrate:status`, `migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh`, `db:seed`) now work on the test database. The commands built the default connection straight from `DB_*` and never applied `DB_TEST_DATABASE`, so they changed the development database even though `APP_ENV` was resolved correctly (process environment first, then `.env`).

- One switch for the app and the commands (`foundation/test-database.ts`): under `APP_ENV=testing` the database is `test_database` from `config/database.ts`, else `DB_TEST_DATABASE` (`DB_<NAME>_TEST_DATABASE` for an extra connection). The app now also falls back to `DB_TEST_DATABASE` when `config/database.ts` sets no `test_database`.
- Fail closed, with `test_database_required` and the key to set:
  - a test database that is set but not reached (the same database as `DB_DATABASE`, however the path or name is spelled, or a `DB_URL` / `DB_MIGRATION_URL` that names its own database and wins) refuses every database command;
  - with no test database at all, `migrate:fresh`, `migrate:reset`, `migrate:refresh` and `migrate:rollback` refuse, while `migrate`, `migrate:status` and `db:seed` warn and use the database the app itself would use.
