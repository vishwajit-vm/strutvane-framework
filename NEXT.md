# feat/query-aggregates: query aggregates, buckets and selectRows (RFC-0014, issue #41)

Worktree `packages/_work/fw-agg`, from `main` 3d50dd1 (0.4.2). RFC-0014 is a **draft** (hub branch
`rfc/query-aggregates`), so: no PR, no merge, no release until the lead accepts it. One minor
changeset (`.changeset/query-aggregates.md`); `changeset version` not run.

## Done (each with tests on all five ORM engines: MySQL 8.4, MariaDB 11.4, PostgreSQL 18, PGlite, SQLite)
1. **Scalar aggregates** `sum`, `avg`, `min`, `max`, `count(column)` on the builder
   (`src/database/orm/aggregates.ts`, `builder.ts#scalar`). Exact integer/decimal sums are selected
   as text (`CAST(SUM(c) AS TEXT)`, `CAST(… AS CHAR)` on MySQL) and parsed with one strict regex
   (fail closed, `aggregate_format`). SQLite sums decimals as scaled integers
   (`SUM(CAST(ROUND(c * 100) AS INTEGER))`, factor computed with bigint, re-checked as a power of
   ten in the compiler) and refuses precision > 15 (`not_aggregatable`). Exact `avg` = bigint
   division in JS, `scale + 4` decimals, half away from zero. Counts above 2^53-1 and engine
   overflows → `AggregateOutOfRangeError` (`aggregate_out_of_range`). Scalar aggregates ignore
   limit/offset/order like `count()`.
2. **Grouped `aggregate({ by, values, orderBy, limit }, { maxGroups })`** with spec constructors
   `sum/avg/min/max/count/bucket` exported from `@strutvane/framework/database`
   (`src/database/orm/aggregate-spec.ts`). New AST items `aggregate`, `groupKey`, plus
   `SelectAst.groupBy` / `aggregateOrder`; everything still goes through `#ast` → `#compile` →
   `assertSelectScoped`. ORDER BY uses the numeric expression (never the text cast), NULLs last
   (PostgreSQL `NULLS LAST`, others `(x IS NULL), x`), ties by every `by` key ascending. On MySQL
   a group key is ordered by its select alias (MySQL 8's ONLY_FULL_GROUP_BY doesn't match a GROUP BY
   expression nested inside `(x IS NULL)`; found by the MySQL tests). `maxGroups` defaults to
   `configureOrm({ maxAggregateGroups })` = 10,000 (1–1,000,000); runs with `LIMIT maxGroups + 1`
   and throws `AggregateTooManyGroupsError` (`aggregate_too_many_groups`). Refused with
   `invalid_aggregate`: builder `limit`/`offset`/`with`/`withCount`/`selectRows`, ordering by an
   exact avg, `limit` > maxGroups, `limit` without `by`, bad aliases (must match
   `^[a-z](?:[a-z0-9]|_(?!_)){0,49}$`; `__` is reserved for the ORM's helper columns), duplicate
   aliases, non-spec values.
3. **`bucket(column, unit, { timeZone: 'UTC' })`**: the exact SQL table of RFC §5 in
   `src/database/sql/compile.ts` (`BUCKET_SQL`), per dialect × timestamp/date × unit. Keys come back
   as `Date` (timestamps) or `YYYY-MM-DD` (date columns), parsed strictly (`readBucket`).
   `invalid_bucket` for unknown units, non-UTC zones, `hour` on a date column, non-date columns.
   Tested against a JS reference over boundary instants (29 Feb, Sunday 23:59:59.999 → Monday,
   month end 23:30, hour edges), and on PGlite under `America/Los_Angeles` and
   `Pacific/Kiritimati` sessions for timestamp **and** date columns.
4. **`selectRows(...columns)`**: plain frozen rows typed `Readonly<Pick<Row, …>>`, model casts
   applied (`#readColumn`, also now used for min/max and group keys). Refuses hidden columns,
   `with`/`withCount` (either order), `aggregate()` and `cursorPaginate()` after it
   (`invalid_select`).
5. **`withSignal(signal)` / `timeout(ms)`, first slice** (`src/database/orm/abort.ts`): RFC §4 rules 1
   and 4 on every driver. The check sits in `builder.ts#runOptions()`, which every statement the
   builder sends calls right before `connection.run` (get/first/find/count/scalar/aggregate/paginate/
   cursorPaginate/selectRows). `QueryAbortedError` (`query_aborted`, `cause` = signal reason;
   `query_timed_out`, `timedOut: true`). `timeout(ms)` sets a deadline when called (1 ms – 1 day).
6. HTTP: `not_aggregatable` and `invalid_bucket` added to `REQUEST_SHAPED_USAGE` (400), with tests.
7. Type-level tests in `test/database/orm/types.test.ts` (`scalarAggregates`, `groupedAggregates`,
   `plainRows`): typos, `sum('created_at')`, `min('is_admin')`, `bucket(date, 'hour')`,
   `bucket(number, 'day')`, `timeZone: 'Europe/Berlin'`, unknown `orderBy` alias, missing
   `values`, writes to read-only rows.

## Decisions taken on RFC-0014 open questions (the RFC's recommended options)
1. Time zones: UTC only (`{ timeZone: 'UTC' }` typed, re-checked at run time).
2. `having`: deferred (not implemented).
3. `pg` cancel: not reached yet (see "Not done"); the RFC recommends asking node-postgres for a supported AbortSignal either way.
4. MySQL/MariaDB per-statement backstops: not reached yet.
5. Integer sums: returned as exact `string` (RFC §1.1 table), not `number`.
6. Eloquent-style `select()`: left for a later RFC; only `selectRows()` exists.
7. Week start: Monday (ISO 8601) only.
8. Ordering by an exact avg: refused (`invalid_aggregate`).
Own choices (not in the RFC): helper aliases use `__` (`<alias>__count` for exact avg), so user
aliases can't contain `__`; `cursorPaginate()` after `selectRows()` is refused in v1 (cursor values
need the order columns, which plain rows may not carry); the builder's own `orderBy` is ignored by
`aggregate()` (like `count()`); `orderBy`/`limit` in a spec without `by` are refused (`invalid_aggregate`).

## Not done (next, in this order)
- **Server-side cancel for `withSignal`/`timeout`** (RFC §4 rules 2, 3, 5–7): not implemented. Eager-load
  queries of `with()` don't carry the signal yet (they run on relation builders). Needs `RunOptions.signal`,
  `Driver.acquire({ signal })`, `DriverSession.run(…, { signal })`, the `cancelled` flag on
  transaction/session state, pg CancelRequest via a `Query` instance + `maxCancels`, MySQL
  `KILL QUERY`, the 503 HTTP branch for `QueryAbortedError`, and the PostgreSQL
  `SET LOCAL statement_timeout` backstop. Biggest remaining piece; do it as its own commit series.
- `Model.column(name, { readable })` and `.readableBy(fields)` (RFC §3 readable fields) and
  `scopedQuery(Model, { policy, user })` in `auth` (RFC §2/§3). Today aggregates refuse hidden
  columns but have no readable-fields binding.
- Type generator `TableShapes.kinds` (RFC §1.2): without it, `sum()` on an integer vs double column
  types as `string | number | null`, and `sum('title')` on a text column is caught only at run time.
- HTTP branches + RFC-0003 catalog messages for `aggregate_too_many_groups` (422) and
  `aggregate_out_of_range` (500); today they fall through to the generic ORM error mapping.
- Property tests with fast-check (RFC §6.1) over random builder states; today S.2 is checked by a
  fixed in-memory fold test, not a generator.
- RLS-under-app-role aggregate test on PostgreSQL (RFC §6.2), `toSql()` WHERE-sharing test, a hand-built
  aggregate AST without a tenant reference rejected by `assertSelectScoped`.
- Precision tests near `10^(p-s)` with a high-precision fixture column, SQLite int64 overflow on a
  real engine, a `double` fixture column (none exists in the fixtures yet).
- Docs page, docs/20 Laravel parity row, threat-model section (R3) in the security docs.

## Test results (this worktree, 2026-12-09, all *agent-reported* until the coordinator re-runs them)
Real servers through the Docker harness (default `auto`; all five engines ran, none skipped):
- New suites: `aggregates.test.ts` 97; `aggregate-grouped.test.ts` 207 (199 passed + 8 skipped: the
  PGlite-only time-zone session tests on the other four engines); `select-rows.test.ts` 25;
  `abort.test.ts` 19 (run together with orm-types).
- `npx vitest run test/database` on the final code (with the orderBy-without-by fix): 30 files,
  1,524 passed, 8 skipped. (After the abort commit, `test/database` + `test/http/orm-errors.test.ts`:
  31 files, 1,556 passed, 8 skipped.)
- `test/database test/http test/query test/foundation test/schema test/readme.test.ts
  test/runtime/generated-files-typecheck.test.ts` at 6ee11f2: 74 files, 2,178 passed, 9 skipped,
  1 failed. The one failure was orm-types compiling `abort.test.ts`, written during that run before
  `withSignal` existed; it passes since cacfed7.
- `test/security test/facades test/app test/data test/testing test/exceptions test/support`:
  66 files, 1,999 passed, 8 skipped.
- `test/runtime test/migrations test/routing test/model`: 51 files, 674 passed, 3 skipped.
- `biome check .` clean; `tsc --noEmit` clean (root and `test/database/orm/tsconfig.json`);
  `tsdown` + `scripts/smoke-dist.mjs` OK.
- **The full gate (`STRUTVANE_TEST_DOCKER=require npm run ci`, with coverage) was NOT run**: not enough time
  before the 04:30 stop. Not run at all: test/cache, commands, console, contracts, core, devkit, logging, mail,
  notifications, queue, schedule, soak, storage, helpers. Coverage thresholds unchecked.

## How to verify
```bash
npm ci
npx vitest run test/database/orm/aggregates.test.ts test/database/orm/aggregate-grouped.test.ts \
  test/database/orm/select-rows.test.ts test/database/orm-types.test.ts test/http/orm-errors.test.ts
STRUTVANE_TEST_DOCKER=require npm run ci   # the full gate (30–40 min)
```
