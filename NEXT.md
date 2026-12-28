# feat/extension-points-rfc29: framework extension points for add-ons (RFC-0029), 2026-12-28

Worktree `packages/_work/fw-rfc29`, from `origin/main` 3fd71cb, rebased onto e4231e8 (#68, #75). RFC: hub `docs/rfcs/0029-framework-extension-points.md`
(accepted 2026-12-28, decision #153, all items A–L; gap 6 deferred). Not merged; `changeset version` not run.
(The previous branch's notes are in git history: `git show 3fd71cb:NEXT.md`.)

Local runs: `cmd //c "..\capped-b.cmd <command>"` under the lane-b lock (`packages/_work/.gate-lock-b`);
the full gate is GitHub CI only (decision #151).

## 0.6.0 (2026-12-28 evening)
The lead decided: framework **0.6.0** = this PR + #81 (https `APP_URL`, framework#61); 0.5.9 ships first, then the
coordinator merges both. Merged `origin/main` f6b42e0 (#67 database_missing, #73 admin guard) into this branch (only
NEXT.md conflicted; kept this branch's). Changeset is now `minor` and says it is part of 0.6.0. The "0.5 → 0.6"
upgrade notes for both PRs live in `docs/upgrading.md` on #81's branch.

## Items (RFC §11.1)
| Item | What | State |
|---|---|---|
| A | one `TenantRequiredError` (root = ORM's; v1 repository throws it with the table; hook-wrapped → 403) | done, tests `test/data/tenant-required-identity.test.ts`, `test/http/orm-errors.test.ts` |
| B | `tenantColumn()` / `tenantMode()` on `/database`, `tenancy_unknown` before boot | done, `test/foundation/tenancy-reads.test.ts` |
| C | `readAppTenancy()` / `tenancyFromSources()` in devkit; console generators use it; `tenancy_unreadable` | done, `test/devkit/app-tenancy.test.ts`, `test/console/make-teams.test.ts` |
| F | `packageModel()` + public `AnyModelClass` (untyped view) on `/database` | done, `test/database/orm/package-model.test.ts` (types + tenant guard + aggregate, 5 engines) |
| G | `ModelCatalogToken` (`src/foundation/model-catalog.ts`) | done, `test/foundation/model-catalog.test.ts`, `test/database/orm/model-catalog.test.ts` (SQLite + PostgreSQL) |
| E | redaction profiles (`strict` / `records`), `disable` / `redact` off the public types | done, `test/logging/redaction-profiles.test.ts` (+ tripwires updated) |
| H | `app.databaseEnv()` | done, `test/foundation/database.test.ts` |
| I | `killProcessTree()` (root, `src/support/process-tree.ts`; scheduler uses it) | done, `test/support/process-tree.test.ts` |
| J | `StorageDisk.exposure` + `StorageManager.isPrivate()` (+ `Storage.isPrivate`) | done, `test/storage/exposure.test.ts` |
| K | `TenantDirectory` contract + `TenantDirectoryToken` + `tenantDirectoryContract()` (`/testing`) | done, `test/contracts/tenant-directory.test.ts` |
| L | prefix-scoped local `list()` walk (`src/storage/local-list.ts`) | done, `test/storage/local-list.test.ts` (property test vs the old walk + timing) |

Also: type tests `test/foundation/extension-points-rfc29.test-d.ts`; dist check in `scripts/smoke-dist.mjs`
(one `TenantRequiredError`, one tenancy state); docs (package-authors, database, orm, logging, storage,
scheduler); changeset `.changeset/rfc-0029-extension-points.md` (patch for now, breaks listed; patch vs 0.6.0 is the lead's call).

## Review follow-up (2026-12-28, after PR #76 opened)
A review of the PR asked for stricter readings and a few narrower APIs; all done on this branch, each with tests
for the whole class (details of the review stay in the private findings file):
- tenancy text reader: string-aware `export default` search, export lists, unreadable member names, values that
  continue past the literal → `tenancy_unreadable` (`test/devkit/app-tenancy.test.ts`, `withoutStrings` in
  `test/support/source-text.test.ts`);
- disk exposure: the disk named `public`, `storage:link` targets and `public/` count as public; `storageLinks()`
  moved to `runtime/storage-config.ts` (one reading, the command re-exports it) (`test/storage/exposure.test.ts`);
- model catalog: entries carry `policy` (served policy; registered-only → `app/policies` or deny-all), non-ORM served
  resources claim their table, entries frozen (`test/foundation/model-catalog.test.ts`, real-DB test);
- `killProcessTree` sends nothing to a child that already exited (`test/support/process-tree.test.ts`);
- logs always strict: `createEmitter()` takes sanitize options (internal `emitterWith()` takes a sanitiser),
  `PipelineOptions.sanitize` has no profile; new always-on `authorizationHeader` rule
  (`test/logging/redaction-profiles.test.ts`);
- only `TenantRequiredError` is unwrapped from a `HookError` (`test/http/orm-errors.test.ts`);
- `db:seed` / `migrate --seed` decide tenancy with `configureTenancyFromFiles()` (same source order as boot; known
  only after a decision) (`test/foundation/database.test.ts`);
- CLI catalog entries for `tenancy_unknown`, `model_catalog_frozen`, `invalid_model_class`,
  `invalid_redaction_profile` (`test/console/framework.test.ts`); docs/database.md `databaseEnv()` wording.

## Next
- Open the PR, watch CI (3 OS + repeat), re-run any macOS job cancelled with 0 steps.
- After merge (the lead): add-ons switch (RFC §11.2), docs/17 rows for `ModelCatalogToken` and `TenantDirectoryToken`
  land in the hub (D23), auth implements `TenantDirectoryToken`.

## Decisions taken while implementing (list in the PR body)
- Public `tenantColumn()`/`tenantMode()` are guarded wrappers (`src/database/orm/tenancy-reads.ts`); the guard's internal
  reads in `tenant-scope.ts` stay unchecked. "Known" is process-wide state in `orm/config.ts`, set by
  `configureOrm({ tenancy })`, by `configureTenancy()` in every branch, and by the schema commands' `prepareOrm`.
- `src/support/source-text.ts` became a second shared leaf (imports nothing) so devkit reuses `withoutComments` instead
  of a copy; CLAUDE.md "Boundaries" and `test/support/source-text.test.ts` say so.
- The console generators have no `--tenancy` flag: a computed `enabled` stops them (exit 3, catalog
  `cli.error/hint.tenancy_unreadable`) and the hint says to write a literal.
- `AnyModelClass` (public) is the untyped static view (`query()` → `PackageQuery`); the internal `AnyModelClass` in
  `orm/types.ts` (typed against `TableRegistry`) is unchanged.
- `ModelCatalog` adds `invalid_model_class` (a non-ORM value given to `register()`), besides `model_catalog_frozen`.
- Developer-error codes (`tenancy_unknown`, `model_catalog_frozen`, `invalid_redaction_profile`) carry their fix in the
  message, like every `BootError` / `OrmUsageError`; only the CLI-facing devkit code got a catalog entry.
- `killProcessTree()` resolves early once the whole POSIX group is gone (polls with signal 0); the scheduler's public
  `killGraceMs` option keeps its name (renaming it would break apps), only the internal runner option is `graceMs`.
- `src/schedule/system-tool.ts` moved to `src/support/system-tool.ts` (a leaf shared by the scheduler and process-tree).
- The shutdown-flush fixture no longer passes `sanitize: { redact: false }` (not public any more).
