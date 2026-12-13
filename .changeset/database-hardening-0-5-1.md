---
"@strutvane/framework": patch
---

Database connection and pivot follow-ups:

- PostgreSQL 14+: every pooled connection gets `client_connection_check_interval` (new `DB_CLIENT_CHECK_INTERVAL_MS`, default 1000 ms; `0` leaves the server's setting; `pgDriver(settings, { clientCheckIntervalMs })`), so a statement whose connection was closed (for example after the client-side query timeout with `DB_STATEMENT_TIMEOUT_MS=0`) stops on the server too. It is set after connecting and only where the server lists the setting, so older servers and PgBouncer are unaffected. A statement that reached node-postgres' `query_timeout` now always gets its connection closed instead of returned to the pool. The `DB_STATEMENT_TIMEOUT_MS=0` boot warning describes this correctly.
- `orphans` (and a logged warning) now also counts a connection given up by the client-side query timeout without that check in force, and a discarded connection the server did not close within 5 s. A MySQL/MariaDB connection that does not answer the session-limit read is closed but no longer counted: nothing of the caller's was sent.
- MySQL/MariaDB pools set TCP keep-alive after 30 s of silence by default (`keepAliveInitialDelay`; the app's own value wins).
- New optional `DB_RELEASE_CEILING_MS` (off by default; also `releaseCeilingMs` on both drivers): the longest a released connection waits for its aborted statement when no server limit is known; past it the connection is closed and counted in `orphans`.
- A pooled session follows every statement it is running, not only the last one, before its place is given back.
- MySQL/MariaDB: a statement that starts with an executable comment (`/*! … */`, `/*M! … */`) is no longer taken for a `SELECT`. Reading the session's own limit caches "unknown" only when the server doesn't know the variable or the account may not read it; any other failure is the statement's own and is not cached. The README notes that MySQL's `MAX_EXECUTION_TIME` doesn't cover a `SELECT` that calls a writing stored function.
- `node strut migrate` warns about each pure pivot table without a unique index on its two keys, with the migration line to add (`t.unique(['product_id', 'tag_id'])`); only the index settles two requests that store the same link at once. The README documents that pure pivots have no soft deletes, so there are no trashed links.
