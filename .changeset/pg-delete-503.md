---
"@strutvane/framework": patch
---

A busy or briefly unreachable database now answers 503 `service_unavailable` with `Retry-After: 2` instead of a bare 500 `internal_error`. This covers an exhausted pool (node-postgres "timeout exceeded when trying to connect"), connect, statement, lock and query read timeouts, lost or refused connections, server shutdowns, too many connections, and deadlocks or serialization failures, on PostgreSQL, MySQL/MariaDB and SQLite (busy/locked). Before, a CRUD `DELETE` on a starved machine answered 500. That told clients the app was broken when retrying the same request would have worked. The driver's message still goes only to the server log. Bugs and configuration mistakes (syntax, permissions, an unknown host, a protocol violation) stay 500.
