# feat/rfc42-w1-safe-writes: RFC-0042 W1, `Builder.update()` and `Builder.lockForUpdate()`

Worktree `packages/_work/fw07-w1`. **Stacked on `feat/rfc42-e2-orm-clock`** (framework#123), because `update()`
sets `updated_at` with E2's `ormNow()`. Target **0.7.0**: one minor changeset (`.changeset/rfc42-w1-safe-writes.md`),
not versioned. **Merge after framework 0.6.0 ships and after E2 (#123).** Once E2 is merged, this PR's diff shrinks to W1 alone.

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
  statement. If that statement locks, it is `BEGIN IMMEDIATE` with `PRAGMA busy_timeout = 5000`
  (`SQLITE_LOCK_BUSY_TIMEOUT_MS`), and the old value comes back at the end. If restoring it fails, the connection is
  destroyed. A lock after another statement → `lock_unsupported`; a lock outside a transaction → `lock_outside_transaction`.
- `src/database/sql/{ast,compile}.ts`: `SelectAst.lock`, `FOR UPDATE` after paging.
- `src/database/db/mysql-driver.ts`: `withFoundRows()` always sets `CLIENT_FOUND_ROWS` (affected = matched).
- Docs: `docs/orm.md` "Safe writes: `update()` and `lockForUpdate()`". Type tests in `test/database/orm/types.test.ts` (`safeWrites`).
- Tests: `test/database/orm/safe-writes.test.ts` (every engine): matched counts, same-value counts, soft deletes,
  global scopes, casts and JSON, the clock, every refused shape (and no UPDATE sent), a property test against get(),
  a compare-and-set race, tenancy (id and crafted OR), no tenant, PG RLS under a non-owner role, lock refusals,
  FOR UPDATE only on the locked read, lock wait (pooled engines), and a cap that holds under concurrency.
  `test/database/sqlite-lock.test.ts`: cross-process lock wait (a child Node process holds `BEGIN IMMEDIATE`),
  a non-locking transaction still fails fast, `lock_unsupported`, lazy BEGIN/empty transaction, `withFoundRows`.

## Verified locally
- `tsc --noEmit` (root and `test/database/orm/tsconfig.json`): clean. biome: clean.
- In-process engines only (`STRUTVANE_TEST_DOCKER=off`): safe-writes 31 passed; sqlite-lock 6 passed.
- Docker engines (MySQL, MariaDB, PostgreSQL) and neighbour suites (transactions, tenancy, query builder, dialects,
  migrations v2, cache, queue): not run locally (the coordinator stopped local suites: laptop overloaded). They rely on
  GitHub CI, which runs the full suite on real servers.

## Next
- Watch CI on the PR; rerun cancelled macOS jobs / Windows 3221225477 with `gh run rerun --failed`. Do not merge.
- Hub follow-up (not here): docs/20 parity row for `update()` / `lockForUpdate()`.
