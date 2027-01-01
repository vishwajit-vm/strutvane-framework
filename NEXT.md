# feat/resource-related-queries: RFC-0046 part 2 (items 6–9)

Worktree `packages/_work/fw-related`, branch `feat/resource-related-queries` from `origin/main` c8c0ae2 (framework
0.7.1). Part 1 (items 1–5, the extras) is framework PR #205 (`feat/resource-api-extras`); both ship in 0.8.0 with
RFC-0048 (storage parity). Spec: hub `docs/rfcs/0046-resource-api-extras.md` §5, §6, §8 (hub PR #135, merged).

## Done
- `?include=*`, nested includes (depth cap, per-hop access, per-parent caps on every to-many hop and the shared row
  budget in nested / `*` requests), `?withCount=` (constrained `Builder.withCount({ … })`), the related list route
  (`relations` option, `related` action, `Model.paginateRelated`), `relatedQueries = false`, `configureOrm` limits,
  manifest `relationRoutes`, generator opt-in (`relatedRoutes` in `config/api.ts`, `api.relations` per model).
- Tests: `test/database/orm/related-queries.test.ts` (ORM, every engine), `related-queries-http.test.ts` (HTTP with
  policies, every engine), `test/runtime/resource-generation.test.ts` (generator), `test/routing/types.test-d.ts`.
- Docs: `docs/crud-api.md` § "Related data", README pointer. Changeset: minor.

## Merged with PR #205
PR #205 (part 1, the extras) was merged into `main` first; `origin/main` is merged into this branch. Conflicts were
resolved by keeping both: `ListOptions` has `base` and `onlyTrashed`; `ResourceOptions` has `extras` then `relations`;
related routes come after the extras' member routes; both `static api` keys go through one reader
(`readApiValue` in `src/runtime/resource-generation.ts`).

## Verify
`npm ci && npm run ci`; Docker engines for the server suites (`STRUTVANE_TEST_DOCKER=off` runs SQLite/PGlite only).
