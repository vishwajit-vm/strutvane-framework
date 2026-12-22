---
"@strutvane/framework": patch
---

MySQL/MariaDB transactions: a deadlock (errno 1213) or lock-wait timeout (1205) inside a nested `transaction()` (a savepoint) now surfaces the server's own error instead of `ER_SP_DOES_NOT_EXIST`, so deadlock-retry logic and the transient-error check (HTTP 503) see it (#65). The server rolls the whole transaction back in that case, so the framework now records it: every later statement in that transaction is refused with code `transaction_rolled_back` (its `cause` is the original error) instead of silently autocommitting, and the outermost `transaction()` rolls back and rethrows the original error even if the callback caught it. A lock-wait timeout ends the whole transaction whatever `innodb_rollback_on_timeout` says (fail closed). PostgreSQL and SQLite are unchanged.
