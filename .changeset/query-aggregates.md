---
"@strutvane/framework": minor
---

Query builder aggregates (RFC-0014):

- `sum()`, `avg()`, `min()`, `max()` and `count(column)` next to `count()`. Integer and decimal sums come back as exact decimal text at the column's scale (`"1250.50"`), so money never rounds through a JavaScript number; averages of integer and decimal columns are computed exactly with `scale + 4` decimals, identical on every engine.
- `aggregate({ by, values, orderBy, limit }, { maxGroups })` with the spec helpers `sum`, `avg`, `min`, `max`, `count` and `bucket(column, 'hour' | 'day' | 'week' | 'month', { timeZone: 'UTC' })` from `@strutvane/framework/database`: one statement, typed rows, NULLs last, ties broken by the group keys, weeks starting on Monday. More groups than `maxGroups` (default `configureOrm({ maxAggregateGroups: 10_000 })`) are refused with `aggregate_too_many_groups`, never truncated.
- `selectRows(...columns)` returns plain, frozen, typed rows of just those columns (model casts applied, no instances), for lists and charts. Hidden columns, `with()`, `withCount()` and `cursorPaginate()` are refused after it. (Eloquent's `select()` returns partial models; that name stays free.)
- `withSignal(signal)` and `timeout(ms)` on the builder: a fired signal or an expired timeout refuses the query with `QueryAbortedError` (`query_aborted` / `query_timed_out`) before any statement is sent. Server-side cancel of a statement that is already running comes in a later release.
- Aggregates and `selectRows()` are scoped exactly like `get()` (tenant, soft deletes, global scopes, relation joins), refuse hidden columns with the same answer as a missing one, and refuse columns of the wrong kind with `not_aggregatable` or `invalid_bucket` (HTTP 400).
