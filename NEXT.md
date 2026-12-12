# feat/query-aggregates: query aggregates, buckets, selectRows and cancellation (RFC-0014, issue #41)

Worktree `packages/_work/fw-agg2`, from `main` 3d50dd1 (0.4.2). **RFC-0014 is ACCEPTED** (decision #145,
2026-12-12). Target: `@strutvane/framework` 0.5.0. One minor changeset (`.changeset/query-aggregates.md`);
`changeset version` not run, no PR (the coordinator does both: RELEASE_ENABLED is on).

## Done (each with tests on the five ORM engines: MySQL 8.4, MariaDB 11.4, PostgreSQL 18, PGlite, SQLite)
1. **Scalar aggregates** `sum`, `avg`, `min`, `max`, `count(column)` (RFC §1, §1.1): exact text sums, exact
   JS averages (`scale + 4`, half away from zero), SQLite scaled-integer decimal sums and the precision-15
   limit, `aggregate_out_of_range`. Ignore limit/offset/order like `count()`.
2. **Grouped `aggregate({ by, values, orderBy, limit }, { maxGroups })`** (RFC §1, §1.3, §3 limits) and
   **`bucket()`** with the exact §5 SQL table; UTC only; Monday weeks; NULLs last; `maxGroups + 1` refused.
3. **`selectRows()`** (RFC §1).
4. **Error codes end to end** (RFC §4 table): `ormProblem` branches in `src/http/errors.ts` and RFC-0003
   catalog titles/details in `src/messages.ts`: `aggregate_too_many_groups` 422 (`params.max`),
   `aggregate_out_of_range` 500, `query_aborted` / `query_timed_out` 503 (mapped *before* the transient
   check, so a cancelled `57014` is never a retryable 503). `not_aggregatable` / `invalid_bucket` 400;
   `invalid_aggregate` / `invalid_select` stay 500. Tests: `test/http/orm-errors.test.ts`.
5. **Cancellation, all of RFC §4 rules 1–7** (`src/database/db/cancel.ts`, `connection.ts`,
   `pg-driver.ts`, `mysql-driver.ts`, `orm/abort.ts`, `orm/builder.ts#send`):
   - `RunOptions.signal` / `timeoutMs`, `Driver.acquire({ signal })`, `DriverSession.run(…, { signal })`.
   - rule 1: refused before borrowing; rule 2: the pool wait is raced in `Connection#acquire` (a late
     connection is released untouched; works for every driver incl. the SQLite/PGlite mutex);
   - rule 3: pg sends the protocol **CancelRequest itself** (16 bytes over `node:net`, backend id + secret
     from the pg client; open question 3 answered: no `Client#cancel`, which is undocumented and prints a
     deprecation warning through `activeQuery`); MySQL/MariaDB send `KILL QUERY <threadId>` on an unpooled
     connection. The session is *poisoned* (destroyed on release) and the caller is rejected at once;
   - rule 4: a finished statement is returned; rule 5: `cancelled` flag on transaction and `session()`
     state: later statements and COMMIT refused, connection destroyed; rule 6: the builder/connection map
     to `QueryAbortedError` before anything else; rule 7: `CancelGate` caps cancel connections per pool
     (`maxCancels`, default 2, 0–64; MySQL `cancel: false` for proxies);
   - PostgreSQL backstop: a tenant statement (its own one-statement transaction) gets
     `SET LOCAL statement_timeout = <remaining ms>` when the query has a timeout;
   - eager loads of `with()` inherit the signal/deadline (AsyncLocalStorage in `abort.ts`).
   - Tests: `test/database/orm/abort-server.test.ts` (real PostgreSQL/MySQL/MariaDB: sleep aborted after
     100 ms rejects < 1 s and is gone from `pg_stat_activity` / `processlist`, backend destroyed, next query
     works; timeout; rule 4; transaction COMMIT refused + nothing kept; `session()` destroyed; full-pool
     wait; `maxCancels: 0`; a 6-statement abort storm peaks at ≤ 2 cancel connections; the pg backstop) and
     `test/database/orm/abort.test.ts` (all engines: every terminal call, eager loads, SQLite/PGlite lock
     wait, builder `timeout()` on a running statement naming the table).
6. **Security and property tests** (RFC §6.1, §6.2, §6.5): `test/database/orm/aggregate-security.test.ts`:
   S.1 WHERE text + params shared by `get()` and `aggregate()`; a hand-built aggregate AST without the tenant
   condition refused by `assertSelectScoped`; `wherePolicy` (incl. NULL actor) scoping identical to `get()`;
   fast-check S.2 over random builder states (nested where/orWhere, wherePolicy `$actor`/NULL/not,
   withTrashed/onlyTrashed) incl. top-1 order and the ungrouped row; exact sums and `avg` vs a bigint
   reference; identifier injection through aliases, group/aggregate/bucket/selectRows columns, units,
   time zones, order directions/aliases always refused with **zero statements sent**; hidden columns in
   every position; **PostgreSQL RLS under a non-owner role** (real PG and PGlite): an unscoped, forged
   `orWhere(tenant_id = B)` aggregate as tenant A sees only A. (Soft deletes and ORM tenant scoping were
   already covered in `aggregates.test.ts` / `aggregate-grouped.test.ts`.)
7. **Type-level column kinds (RFC §1.2)**: the type generator writes `kinds: { col: 'kind'; … }` per table
   (`src/schema/generate/types.ts`, `TableShapes.kinds`, `ColumnKindsOf`). With kinds: `sum`/`avg` take
   integer/bigInteger/decimal/double only, `min`/`max` the orderable kinds, group keys the groupable kinds,
   `bucket` timestamp (any unit) / date (day/week/month) columns; a `double` sum is `number | null`, others
   `string | null`. Without kinds (older generated types) the row-type checks stay. Type tests in
   `test/database/orm/types.test.ts` (`sum('title')`, `avg('name')`, `max('title')`,
   `bucket('status', 'day')`, text/JSON/raw-timestamp group keys, unknown `orderBy` alias, fallback on
   `orders` without kinds). The ORM fixture gives kinds to users/posts/projects only, on purpose.
8. **Docs**: README section "Aggregates, buckets and plain rows" (v2 data layer) and the R3 threat-model
   bullet under "Security notes"; TSDoc on every new public API; changeset extended.

## Decisions taken on RFC-0014 open questions (the RFC's recommended options; unchanged)
1. UTC only. 2. `having` deferred. 3. pg cancel: the driver writes the CancelRequest itself (see above).
4. MySQL/MariaDB per-statement backstops (`MAX_EXECUTION_TIME`, `max_statement_time`): not added.
5. Integer sums are exact `string`. 6. Only `selectRows()`. 7. Monday weeks only. 8. Ordering by an exact
`avg` refused. Own choices: helper aliases use `__`; `cursorPaginate()` after `selectRows()` refused; the
builder's own `orderBy` is ignored by `aggregate()`; `orderBy`/`limit` without `by` refused.

## Deviations from the RFC (and why)
- **No ROLLBACK after a mid-statement cancel** (rule 5 says "ROLLBACK is attempted"): the cancelled
  statement may still hold the connection, so a ROLLBACK would queue behind it (up to `statement_timeout`
  when the cancel was skipped past `maxCancels`). The connection is destroyed instead, which rolls the
  transaction back on the server. ROLLBACK *is* attempted when no statement was in flight (pre-run abort,
  and always on SQLite/PGlite, whose "destroy" can't close the single connection).
- **The caller is rejected as soon as the signal fires**; it does not wait for the server to confirm the
  cancel. The statement disappears from the server shortly after (tests poll for it).
- **`SET LOCAL statement_timeout` only on the connection's own one-statement tenant transaction**, not
  inside an app's `transaction()`: there it would outlive the statement and cut the app's later
  statements short.
- **The CancelRequest is unencrypted** even on TLS connections (what `pg`'s own `Client#cancel` and libpq
  < 17 do). It carries only the backend id and a one-time secret. TLS-wrapped cancel (PG 17+ style) is a
  follow-up.
- A caller's own `AbortSignal.timeout()` reason also yields `query_timed_out` (reason is a `TimeoutError`).
- `maxCancels` is a driver option (`pgDriver(settings, { maxCancels })`, `mysqlDriver(o, s, { maxCancels,
  cancel })`), not yet a `DB_*` env key / `config/database.ts` `pool` setting (follow-up below).

## Not done (follow-ups, in priority order)
- `scopedQuery(Model, { policy, user })` in `auth`, `Model.column(name, { readable })` and `.readableBy()`
  (RFC §2/§3 readable fields) and their type test (`Model.column(name)` without `readable`). Today hidden
  columns are refused everywhere, but there is no readable-fields binding.
- Type test "`aggregate()` after `with()` fails to compile": needs the builder type to track `with()`;
  refused at run time today (`invalid_aggregate`).
- `DB_MAX_CANCELS` / `DB_SERVER_CANCEL` (and `DB_<NAME>_…`) wiring through `src/database/config.ts`.
- Cancel behind PgBouncer (RFC §6.6; needs a PgBouncer container in the test harness), the R4 abort-storm
  **soak** (`vitest.soak.config.ts`, N minutes), TLS-wrapped CancelRequest.
- S.2 property over the `belongsToMany` pivot join (hasMany is in the property): covered by fixed tests in
  `aggregates.test.ts`/`aggregate-grouped.test.ts`, not by the generator yet.
- Precision fixtures near `10^(p-s)` with a high-precision column, SQLite int64 overflow on a real engine,
  a `double` fixture column.
- Hub: docs/20 Laravel parity row; consumers (dashboards, charts) move to the new API.

## Test results (this worktree, 2026-12-12, *agent-reported* until the coordinator re-runs them)
- `test/database/orm/abort-server.test.ts`: 29 passed (real PG 18 / MySQL 8.4 / MariaDB 11.4).
- `test/database/orm/abort.test.ts`: 28 passed (five engines).
- `test/database` + `test/http` after the cancel work: 51 files, 1,878 passed, 8 skipped.
- `aggregate-security.test.ts` + `abort-server.test.ts` + `types.test.ts` + `aggregates.test.ts` +
  `test/schema`: 18 files, 418 passed.
- Gate results: see the bottom of this file.

## How to verify
```bash
npm ci
npx vitest run test/database/orm/abort-server.test.ts test/database/orm/abort.test.ts \
  test/database/orm/aggregate-security.test.ts test/database/orm/aggregates.test.ts \
  test/database/orm/aggregate-grouped.test.ts test/http/orm-errors.test.ts
STRUTVANE_TEST_DOCKER=require npm run ci   # the full gate (30–40 min); never two framework gates at once
```

## Gate runs (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, at d89cf5b)
- Run 1 (2026-12-12 23:41–23:53, with other packages' gates and an H-02 framework gate just ending):
  **red**, 3 files / 4 tests timed out (`resource-generation` ×2 at 60 s, `relations-include` postgres at
  120 s, `resource-crud` postgres: pg pool "connection timeout" while `migrate` opened a connection);
  6,531 passed, 38 skipped. The three files re-run alone: 32/32 passed. Load, not a code failure; the
  tests were not changed.
- Run 2 (2026-12-12 23:55 → 13 Dec 00:09): **green**, exit 0. 323 files; 6,535 passed, 38 skipped.
  Coverage 96.29 stmts / 90.93 branches / 97.17 funcs / 97.41 lines. Build + dist smoke OK.
- Run 3 (00:09 → 00:23): **green**, exit 0. 6,535 passed, 38 skipped. Coverage 96.31 / 90.93 / 97.17 / 97.43.
- Run 4 (00:23 → 00:36): **green**, exit 0. 6,535 passed, 38 skipped. Coverage 96.30 / 90.94 / 97.17 / 97.43.
- Runs 2–4: three in a row green, all five engines (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in throwaway
  containers, PGlite, SQLite), `STRUTVANE_TEST_DOCKER=require`. The 38 skips are the suite's usual
  engine-specific tests (e.g. the PGlite-only time-zone session tests on the other engines).
