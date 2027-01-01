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

## Merging with PR #205
Both PRs touch `src/routing/route.ts`, `src/routing/router.ts`, `src/database/orm/config.ts`,
`src/database/orm/resource.ts` (`ListOptions`: #205 adds `onlyTrashed`, this branch adds `base`; keep both),
`src/http/app/resource-controller.ts`, `src/http/app/manifest.ts`, `src/contracts/manifest.ts`, `src/messages.ts`,
`src/runtime/resource-generation.ts` (both read `static api = {…}`; keep one reader), `docs/crud-api.md`, README,
NEXT.md. Resolve by keeping both blocks.

## Verify
`npm ci && npm run ci`; Docker engines for the server suites (`STRUTVANE_TEST_DOCKER=off` runs SQLite/PGlite only).
