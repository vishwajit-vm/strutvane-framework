# 0.3.2 patch: fixes from the 0.3 acceptance run (2026-12-05)

Worktree `C:\personal_projects\strutvane\packages\_work\fw-032`, branch `fix/0.3.2-acceptance`, on
top of `origin/main` 0.3.1. Source: `packages/_work/_acceptance/ACCEPTANCE-2026-12-05-0.3.md` (hub
workspace). Patch changeset only; `changeset version` run (0.3.2). G-01 left alone (PR #18).

## Done (each with a test that fails without its fix)
- **G-03** `queue:work` / `queue:failed` (and `queue:forget`, `queue:flush`) on an app with no
  queue tables: exit 3, `queue_tables_missing`, hint `node strut queue:table, then node strut
  migrate` (`src/queue/errors.ts` `isMissingTableError`/`missingQueueTables`, `worker.ts`,
  `console/commands/app/queue.ts`). Tests: `test/commands/queue.test.ts`, `test/queue/robustness.test.ts`.
- **G-04** `--max-time` stops an idle worker too (the sleep and the error back-off are capped by
  the time left). Tests: same files.
- **G-05** `queue:work --once` (= `--max-jobs=1 --stop-when-empty`; with `--max-jobs` a usage error).
- **G-06 / F-23** every generated file type-checks: `t.string(…).primary()` (`StringColumnBuilder`),
  the factory stub has no unused parameters, the alter/blank migration stubs have no unused
  `t`/`schema`. Test: `test/runtime/generated-files-typecheck.test.ts` (real `tsc`), `test/schema/types.test-d.ts`.
- **G-08** `models` / `permissions` say a table without a policy serves admins only (the generated
  controller's fallback), or the own controller's. Test: `test/commands/app-inspect.test.ts`.
- **G-09** `routes` in an app is the `route:list` listing; `route:list` names the
  `http.onRequest` hooks that answer paths before routing. Test: `test/commands/route-list-hooks.test.ts`.
- **G-11** `skip(reason)` in `SeedContext`; a skipped seeder is reported `Skipped …`, never
  recorded; the `--seeder` stub uses it. New factories are filled from the migration
  (`src/runtime/factory-generation.ts`), so the first migrate seeds. Tests:
  `test/runtime/dev-seeding.test.ts`, `test/runtime/factory-generation.test.ts`.
- **F-13** no false drift after `migrate:rollback`: drift compares with the schema of the
  migrations that ran (`appliedState`). Tests: `test/runtime/applied-state.test.ts`, `dev-seeding.test.ts`.
- **F-16** `filter[field]=value` means `eq`. Test: `test/database/orm/resource-crud.test.ts`.
- **F-24 (part)** `make:resource` in an app points to `make:controller X --resource`. Test:
  `test/console/make-migration-first.test.ts`.

## Deferred to 0.4
- **G-09 rest:** listing `/api/auth/*` itself needs the hook to declare its paths (an RFC
  amendment to the `http.onRequest` contract, then an auth change).
- **F-24 rest:** `make:test` still writes the v1 template (`createTestApp({ resources: [] })`),
  tied up with F-25 (`npm test` in a new app).
- **Filter docs:** `crud-search.md` (docs site) also describes a comma `in` list and
  `filter[trashed]=with|only`; neither is implemented. Fix the docs or implement them in 0.4.

## Follow-ups (other repos, not changed here)
- **skeleton (G-03 default, G-07):** ship the queue tables by default like Laravel's jobs
  migration (RFC-0006 allows it): add `database/migrations/0001_01_01_000002_create_queue_tables.ts`
  with `queueTablesMigration()`'s output, and set `QUEUE_CONNECTION=database` with a current comment
  in `.env.example` (fixes G-07's stale text). Then a fresh app's `queue:work` works at once.

## Gate
See the PR description for the 3 runs.
