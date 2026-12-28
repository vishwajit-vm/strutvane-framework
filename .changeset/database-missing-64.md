---
"@strutvane/framework": patch
---

`migrate`, `migrate:*` and `db:seed` report a database that does not exist (PostgreSQL `3D000`, MySQL/MariaDB errno 1049) as `database_missing` with exit 5, instead of `internal_error` with exit 1 (framework#64). The catalog message and hint name the database and the `.env` key to fix (`DB_DATABASE`, `DB_URL` or `DB_MIGRATION_URL`), and `--json` `data` is `{ code, engine, where, database, keys, statements }`, where `statements` holds the one `CREATE DATABASE` statement for a database administrator to run (with `OWNER` the migration role on PostgreSQL when `DB_MIGRATION_*` is set). The app never runs it. Names are quoted for their engine; a statement is written only when the server's own message confirms the name, and a name that can't be written safely gets `statements: []` and the hint in words. No password or URL in any field. Control and format characters in a printed name or driver message are now written as `\u{…}`.

**Behaviour change (exit code):** a missing database now exits 5 instead of 1. No exit code changes meaning.
