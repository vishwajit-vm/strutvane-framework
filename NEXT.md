# 0.3.4 patch: follow-ups from the 0.3 acceptance run and the 0.3.x docs review (2026-12-06)

Worktree `C:\personal_projects\strutvane\packages\_work\fw-034`, branch `fix/0.3.4-followups`, on
top of `origin/main` b8e781d (0.3.3 + the notification test fix). One patch changeset
(`.changeset/followups-0-3-4.md`); `changeset version` NOT run. 0.3.3 is staged and waits for the
lead, so this PR is not merged.

## Done (each with a test that fails without its fix, or pins documented behaviour)
- **F-24 `make:test` in an app**: skeleton-style `tests/feature/<name>.test.ts` (boots the app,
  `app.handle()`, `migrateTestDatabase()` when `tests/support/test-database.ts` exists) or
  `--unit` `tests/unit/<name>.test.ts`; `--model`, `--force`, `--e2e` refused in an app. v1
  projects keep `templates.ts`. Code: `src/console/make/app-test-stubs.ts`,
  `src/console/commands/make.ts` (`makeAppTest`). Test: `test/commands/make.test.ts` (real tsc).
- **list-query comment**: `src/contracts/list-query.ts` shows the repeated-key form. Tests pin
  both parsers (`test/http/wiring.test.ts`, `test/database/orm/resource-crud.test.ts`); they pass
  before and after (doc fix).
- **`queue_job_unknown` hint**: names `app/jobs/` and `app.make(QueueManagerToken).jobs.register(Job)`
  in a provider's `boot()` (`src/queue/registry.ts`). Test: `test/commands/queue.test.ts`.
- **`MAIL_LOG_BODIES` docs**: comments and README match `resolveMailConfig` (development
  environments `local`/`development`/`testing`/`test` by default; the key wins both ways). No
  behaviour change, the code does not write bodies by default outside development. Test:
  `test/mail/config.test.ts`.
- **Configured framework table names are internal**: `src/foundation/framework-tables.ts`
  (`configuredFrameworkTables`, `readConfiguredFrameworkTables`), `src/foundation/config-file.ts`
  (shared `config/<name>.ts` reader; `readDatabaseConfig` uses it), `withInternalTables` /
  `snapshotWithInternalTables` in `src/schema/internal-tables.ts`; applied by `migrate`,
  `migrate:*`, `sync` (`replayForGeneration` in `src/runtime/schema-commands.ts`) and at boot
  (`loadSchemaSnapshot(basePath, names)` from `Application#bootKernel`). The scheduler lock table
  has no setting, so there is nothing to read for it. Test: `test/schema/framework-tables.test.ts`
  (end to end on SQLite with old-style migrations).

## Behaviour note
- At boot, an app whose `routes/resources.gen.ts` (written by an older version) still routes a
  ResourceController to a configured framework table now stops with `internal_table_exposed`, as
  it already did for the default names. `node strut migrate` regenerates the file without it.

## Gate
See the PR description for the 3 runs.
