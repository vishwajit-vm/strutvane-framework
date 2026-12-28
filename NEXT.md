# feat/extension-points-rfc29: framework extension points for add-ons (RFC-0029), 2026-12-28

Worktree `packages/_work/fw-rfc29`, from `origin/main` 3fd71cb. RFC: hub `docs/rfcs/0029-framework-extension-points.md`
(accepted 2026-12-28, decision #153, all items A–L; gap 6 deferred). Not merged; `changeset version` not run.
(The previous branch's notes are in git history: `git show 3fd71cb:NEXT.md`.)

Local runs: `cmd //c "..\capped-b.cmd <command>"` under the lane-b lock (`packages/_work/.gate-lock-b`);
the full gate is GitHub CI only (decision #151).

## Items (RFC §11.1)
| Item | What | State |
|---|---|---|
| A | one `TenantRequiredError` (root = ORM's; v1 repository throws it with the table; hook-wrapped → 403) | done, tests `test/data/tenant-required-identity.test.ts`, `test/http/orm-errors.test.ts` |
| B | `tenantColumn()` / `tenantMode()` on `/database`, `tenancy_unknown` before boot | done, `test/foundation/tenancy-reads.test.ts` |
| C | `readAppTenancy()` / `tenancyFromSources()` in devkit; console generators use it; `tenancy_unreadable` | done, `test/devkit/app-tenancy.test.ts`, `test/console/make-teams.test.ts` |
| F | `packageModel()` + public `AnyModelClass` (untyped view) on `/database` | code done; tests pending |
| G | `ModelCatalogToken` | todo |
| E | redaction profiles (`strict` / `records`), `disable` / `redact` off the public types | todo |
| H | `app.databaseEnv()` | todo |
| I | `killProcessTree()` (root, `src/support/process-tree.ts`) | todo |
| J | `StorageDisk.exposure` + `StorageManager.isPrivate()` | todo |
| K | `TenantDirectory` contract + `TenantDirectoryToken` | todo |
| L | prefix-scoped local `list()` walk | todo |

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
