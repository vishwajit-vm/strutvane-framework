# feat/resource-api-extras: RFC-0046 resource API extras, part 1 (2027-01-01)

Worktree `packages/_work/fw-api-extras`, branch `feat/resource-api-extras` from `origin/main` 7915473, with
`origin/main` merged in before the PR. Design: hub RFC-0046 (hub#135, proposed, not accepted yet). The notes of
earlier branches are in git history: `git show <branch head>:NEXT.md`.

## Done (PR 1: RFC-0046 items 1–5)
- Opt-in extras on `Route.apiResource(..., { extras })`: `options`, `count`, `export`, `bulk` (store, update,
  delete), `trash` (trashed list, bulk restore, force delete). Each inherits `only`/`except` and `middlewareFor()`
  from the action it extends; collection extras are registered before `/{id}`.
- `ResourceController` actions, `resource-extras-support.ts` (query narrowing, batch reading, export stream with
  idle/total deadlines), `csv.ts` (`csvCell`, formula-safe, separator-aware).
- `configureOrm` limits `maxBatchSize`, `maxExportRows`, `maxOptionsPerPage`, `exportTimeoutSeconds`; manifest
  capabilities + `limits`; role map `export` / `forceDelete`; `migrate` writes extras only with
  `resourceExtras: true` in `config/api.ts` or a model's `static api = { extras }`.
- Boot check `extra_skips_override`. Security review done; every medium fixed, the rest recorded privately.
- Tests: `test/routing/resource-extras.test.ts`, `test/http/resource-extras-support.test.ts`,
  `test/database/orm/resource-extras.test.ts` (SQLite, PostgreSQL, MySQL, MariaDB),
  `test/runtime/resource-extras-generation.test.ts`, type tests in `test/routing/types.test-d.ts`.

## Next (PR 2: RFC-0046 items 6–9, not started)
- `?include=*`, nested includes (depth 2, policy at every hop, caps only for the new forms), the related list
  route `GET /<path>/{id}/<relation>` (`relationRoutes`), `?withCount=`; attack tests for each.
- ui: the screens are tracked in strutvane-ui#48 / #47 (comments link this PR).

## How to verify
`npm ci && npm run ci`; the real-engine suite needs Docker for PostgreSQL/MySQL/MariaDB
(`STRUTVANE_TEST_DOCKER=off` runs SQLite only).
