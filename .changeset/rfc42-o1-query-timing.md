---
"@strutvane/framework": minor
---

Query events carry when a statement was sent and which connection ran it (RFC-0042 O1). `QueryEvent` gains `startedAt` (epoch milliseconds: `performance.timeOrigin` plus the same monotonic start mark `durationMs` is measured from, so `startedAt + durationMs` is the end; never the app's `ClockToken`) and `connection` (the configured name: `default` for `DB_*`, `reports` for a declared connection, also during `migrate --database` and `db:seed`). `new Connection(driver, { name })` names a hand-built connection; without a name it reports `unnamed` (`UNNAMED_CONNECTION`), never `default`. `Connection.name` and the `ConnectionOptions` type are new, and `openDatabase` / `openDatabaseLazily` take a `name` option.

**Breaking for test fakes:** both fields are required, so code that builds `QueryEvent` objects by hand must add them. Documented in `docs/database.md` ("Query events").
