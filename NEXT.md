# STOP 2026-12-06 ~21:45 IST (the lead: "stop now") — WIP, gate NOT run

- Branch `fix/0.4.1-acceptance`: H-01 (migrate writes hasMany/belongsToMany parent relations), H-03 (record_in_use label) committed as WIP in e64fe72; uncommitted `make:policy` table name (H-05: make.ts, migration-first.ts + test) committed in the WIP commit after it.
- Not done: H-04 (one issue for a duplicate pivot pair), H-08 (watcher doubled path), the 422 include_not_allowed fix hint, changeset, README, gate 3x, PR. H-06 stays open.
- Next: finish the above, `STRUTVANE_TEST_DOCKER=off npm run ci` 3x, open the PR. Evidence: hub `packages/_work/_acceptance/ACCEPTANCE-2026-12-06-0.4.md`.

# feat/relations-0.4: relations come from the model (RFC-0009, acceptance F-11)

## 2026-12-06 (account A, agent session): RFC-0009 accepted (hub PR #16 merged, decision #143); implemented as accepted
- **No identifier parsing at runtime (RFC §1a–1c).** `migrate` decides relations from the oxc syntax tree (`src/schema/generate/relation-ast.ts`, `classifyMember`) and writes the allow-list into `resources.json`; relation-like methods it can't accept go to `skippedRelations` with a reason (`chained`, `shape`, `arguments`, `schema`), printed by `migrate` and logged once at boot. At runtime `relationShapeOf` (a tokenizer in `src/database/orm/relation-methods.ts`, identifier-agnostic, refuses >2,000 chars and `${`) only checks the shape; `src/database/orm/relation-allow-list.ts` (`verifiedRelations`) then requires allow-listed + shape + `describe()` equal (`sameRelation`). Drift is refused (422 `include_not_allowed`) and warned once per relation, naming `node strut migrate`. No `resources.json` means nothing is includable. Registered at boot by `loadRelationAllowList` (`src/foundation/database.ts`, called from `Application#bootKernel`).
- **Pivot writes (RFC §5):** `ResourceController.assertPivotParentsUpdatable`: store needs `update` on both parents of the new row; PATCH on both parents before and after; DELETE on the stored row's parents; else 403 (`PolicyDenial`).
- **Cap (RFC §7):** `configureOrm({ maxIncludedPerParent })`, default 100, belongsToMany API includes only (`src/database/orm/include-cap.ts`, `BelongsToMany#loadCapped`: parents×max+1 rows, then one query per unfinished parent). Reported as `meta.truncated` (list) / `Strutvane-Truncated-Includes` header (one record).
- **Public types:** `RelationShape`, `RelationContract`, `RelationKind` (from `/database`), `ResourcePresentation`, `TRUNCATED_INCLUDES_HEADER` (root).
- **Tests:** `test/database/orm/relation-allow-list.test.ts` (every engine: fail closed, belongsToMany both ways, rolldown-minified bundle, drift, cap, tenancy on the pivot, attack names), `relations-include.test.ts` (HTTP: the four F-11 faults, pivot-write 403s, cap header/meta, migrate warnings), `test/schema/model-relations.test.ts` (tokenizer tables + 3,000-run fuzz, AST classification, `schema` reason), `test/foundation/database.test.ts` (`loadRelationAllowList`), `types.test.ts` (type-level).
- **Failing before (logs in `packages/_work/_test-logs/`):** `rel-before-main-e2e.log` (origin/main 0.3.4: `?include=items` 422, `orderItems`/`productTag` listed, pivots not flagged); `rel-before-draft-e2e.log` (draft 17cfb9f: pivot write without parent `update` = 201); `rel-before-draft-allowlist.log` (draft: no fail-closed, drift widens, no cap; 6 failed). Minified, tenancy and attack-name tests pass on the draft too: they guard behaviour the draft already had.
- **Gate:** see the PR description. Docker Desktop did not answer on 2026-12-06 (`docker version` timed out), so the `STRUTVANE_TEST_DOCKER=require` gate could not run here.
- **Changeset:** `.changeset/relations-from-models.md` stays **minor** (additive API + behaviour changes, 0.x). `changeset version` not run.

## 2026-12-05 (account A, agent session): done, PR open, not merged
- **What:** `?include=` names and `resources.json` relations are the model's one-line relation methods (`Order.items()` → `items`); `belongsToMany` is listed with its pivot and includable; pure pivot tables get `"pivot": true` + `sidebar.hidden` and are left out of the manifest (API kept). New ORM APIs `Model.relationNames()` and `relation.describe()`. Design: hub `docs/rfcs/0009-model-relations-in-resources.md` (hub PR #16, Draft).
- **Security rule:** a method is a relation only when its source text (file slice for `migrate`, `Function.prototype.toString` at runtime, one shared parser `src/database/orm/relation-methods.ts`) is exactly `return this.<kind>(Model, 'key', …)`. Arguments that evaluate code (`${…}` templates, `this.x`, expressions) are unreadable; the runtime then does not list the method. So no request-chosen method ever runs.
- **Tests:** `test/database/orm/relations-include.test.ts` (HTTP, every engine; failed before the change with `orderItems` vs `items`), `test/database/orm/relation-names.test.ts`, `test/schema/model-relations.test.ts` (parser accept/refuse + 2,000-run fuzz, defaults, readAppModels, generateMetadata, isPurePivot, manifest, migrate output).
- **Gate:** `STRUTVANE_TEST_DOCKER=require npm run ci` 3x green, 5,788 passed / 26 skipped each *(agent-reported)*; coverage 96.34 / 90.94 / 97.07 / 97.44. Logs: `packages/_work/_test-logs/fw-rel04-gate{1,2,3}.log`.
- **Changeset:** `.changeset/relations-from-models.md` (minor). `changeset version` not run.
- **Next:** the lead answers RFC-0009's open questions (manifest omission vs a `ui.navigation` hint; should `migrate` also write hasMany/belongsToMany); coordinator re-runs the gate 3x; PR CI on all OS; merge, version with the 0.4 train.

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
