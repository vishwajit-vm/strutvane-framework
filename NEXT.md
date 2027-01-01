# feat/rfc42-w1-safe-writes: RFC-0042 W1, `Builder.update()` and `Builder.lockForUpdate()`

Worktree `packages/_work/fw07-w1`. **2027-01-01: based on `release/0.7.0`** (origin/release/0.7.0 merged in, b1a0ccb), and
PR #150 retargeted to `release/0.7.0`; it is folded into the 0.7.0 integration PR #176. Target **0.7.0**: one minor
changeset (`.changeset/rfc42-w1-safe-writes.md`), folded into the 0.7.0 CHANGELOG on the integration branch.

## Done
- `src/database/orm/builder.ts`: `update(values)` returns the rows **matched** (a compare-and-set). Order of checks:
  shape → own condition → values (casts, `toDatabase`, refused columns, `updated_at` from the clock) → tenant scope
  (`assertSelectScoped`) → `compileUpdate` with the builder's WHERE (soft deletes, global scopes, tenant AND-ed outside).
  Constraint errors are translated as on save. No model events fire.
  `lockForUpdate()`: reads add `FOR UPDATE` (not on SQLite), refused outside a transaction, refused on counts,
  aggregates, pages and joins (`lock_unsupported_query`).
- `src/database/orm/safe-writes.ts`: the refusal rules and their messages in one place (`update_without_condition`,
  `update_forbidden_column`, `update_unsupported`, `lock_unsupported_query`). These are developer errors
  (`OrmUsageError`, a 500 to clients), so they follow the ORM's inline-message convention, not the client catalog.
- `src/database/db/connection.ts`: `RunOptions.lock`. On SQLite, `BEGIN` is now sent with the transaction's first
  statement, and statements started together share that one BEGIN. If the first statement locks, it is
  `BEGIN IMMEDIATE`, retried asynchronously (busy timeout 0, growing pause) for up to `SQLITE_LOCK_BUSY_TIMEOUT_MS` or the
  statement's `timeoutMs`; the signal ends the wait; the connection's busy timeout is put back right after the BEGIN.
  The SQLite driver's `release(true)` rolls back a transaction the session left open. A `lockForUpdate()` inside a
  `whereHas()` callback → `lock_unsupported_query`. A lock after another statement → `lock_unsupported`; a lock outside a transaction → `lock_outside_transaction`.
- `src/database/sql/{ast,compile}.ts`: `SelectAst.lock`, `FOR UPDATE` after paging.
- `src/database/db/mysql-driver.ts`: `withFoundRows()` always sets `CLIENT_FOUND_ROWS` (affected = matched).
- Docs: `docs/orm.md` "Safe writes: `update()` and `lockForUpdate()`". Type tests in `test/database/orm/types.test.ts` (`safeWrites`).
- Tests: `test/database/orm/safe-writes.test.ts` (every engine): matched counts, same-value counts, soft deletes,
  global scopes, casts and JSON, the clock, every refused shape (and no UPDATE sent), a property test against get(),
  a compare-and-set race, tenancy (id and crafted OR), no tenant, PG RLS under a non-owner role, lock refusals,
  FOR UPDATE only on the locked read, lock wait (pooled engines), and a cap that holds under concurrency.
  `test/database/sqlite-lock.test.ts`: cross-process lock wait (a child Node process holds `BEGIN IMMEDIATE`),
  a non-locking transaction still fails fast, `lock_unsupported`, lazy BEGIN/empty transaction, `withFoundRows`.

## Hardening after the security review (2027-01-01)
- Review findings (1 medium, 3 low, 1 info) are recorded only in the private findings file. All are addressed on
  this branch, each with regression tests for the class: `test/database/sqlite-lock.test.ts` (statements started
  together, a property test over mixes, a statement left running, event-loop liveness while waiting, signal and
  timeout, busy timeout kept after a failed and a retried lock, driver `release(true)`), and
  `test/database/orm/safe-writes.test.ts` (lock inside a relation subquery). Docs: `docs/orm.md` (lock by key).
- A second review of the hardening commit (findings also recorded privately) led to a follow-up commit: a locking
  SQLite transaction's COMMIT waits asynchronously like its BEGIN; a throwing `db.onQuery()` listener no longer fails
  the statement (process warning `STRUTVANE_QUERY_LISTENER_FAILED`); `release(true)` also restores the busy timeout;
  a lock inside a `where()` group or a global scope is refused; a BEGIN stops retrying once the transaction ended;
  an abort during the wait also cancels a pinned `session()`. Tests in the same two files. `QUERY_LISTENER_WARNING` and
  `SQLITE_LOCK_BUSY_TIMEOUT_MS` are exported from `/database`.
- The CI formatting failure in `test/database/orm/types.test.ts` is fixed.
- Local (`STRUTVANE_TEST_DOCKER=off`, `--maxWorkers=2`): 13 files (connection, sqlite-lock, abort, safe-writes,
  transactions, server-rollback, relations, types, cache contract/tenancy/locks/repository) 692 passed, 199 skipped;
  after the follow-up: 24 files (adds tenancy, dialects, query-builder, queue) 1,008 passed, 441 skipped; sqlite-lock 3x green;
  `tsc --noEmit` root + ORM tsconfig clean; biome clean. The new sqlite-lock tests fail (8) on the pre-fix code.

## Verified locally (before the hardening)
- `tsc --noEmit` (root and `test/database/orm/tsconfig.json`): clean. biome: clean.
- In-process engines only (`STRUTVANE_TEST_DOCKER=off`): safe-writes 31 passed; sqlite-lock 6 passed.
- Docker engines (MySQL, MariaDB, PostgreSQL) and neighbour suites (transactions, tenancy, query builder, dialects,
  migrations v2, cache, queue): not run locally (the coordinator stopped local suites: laptop overloaded). They rely on
  GitHub CI, which runs the full suite on real servers.

## Next
- Evidence: GitHub CI on #150 and #176 (decision #175). Do not merge #176 before the add-ons accept `^0.7`.
- Hub follow-up (not here): docs/20 parity row for `update()` / `lockForUpdate()`.
