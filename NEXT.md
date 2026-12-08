# STOP 2026-12-07 ~20:20 IST (weekly usage cap) — gate NOT finished, coordinator review NOT done
- One commit per item: H-05 6efb9ba, H-01 hint b6624a1, H-03/H-04 aa94db9, H-08 a62e046, README + patch changeset a83feac (issues #28, #30, #31, #32, #34). Pre-review gate run green (6,073 passed, agent-reported); the next run had 17 timeouts from four gates at once. Next: coordinator review (post on GitHub), gate 3x on a quiet machine, fold in fix/queue-max-time (H-06, #33), PR with Closes lines, changeset version, merge → stage 0.4.1.

# fix/0.4.1-acceptance: follow-ups from the 0.4 acceptance run (2026-12-07, agent session)

Worktree `packages/_work/fw-041`, on top of `origin/main` 44a8ed5 (0.4.0). One patch changeset
(`.changeset/acceptance-0-4-1.md`); `changeset version` NOT run. Evidence: hub
`packages/_work/_acceptance/ACCEPTANCE-2026-12-06-0.4.md` (H-01, H-03, H-04, H-05, H-08).

## Done (each with a test that fails without its fix)
- **H-01 (#28) `migrate` writes the parent side.** `src/runtime/inverse-relations.ts` (new:
  plan + add-only insertion by syntax tree), `fillModelStubs` in `src/runtime/model-generation.ts`,
  wired in `fillModels` (`src/runtime/schema-commands.ts`); names from `hasManyRelationName` /
  `belongsToManyRelationName` (`src/schema/generate/metadata.ts`). Tests:
  `test/runtime/inverse-relations.test.ts`, `test/runtime/shop-relations.test.ts` ("H-01: the
  parent models get hasMany and belongsToMany…", "every include works…"),
  `test/runtime/generated-models.test.ts` (issue #13 suite, `Customer.orders()`).
- **H-01 include hint.** `validation.include_not_allowed` in `src/messages.ts` names every
  condition (one-line method, `node strut migrate`, permission to view) without saying which one
  failed (no enumeration). Test: shop-relations "every include works…" (`?include=lines`).
- **H-03 (#30) `record_in_use` label.** `ResourceController.destroy` passes `this.label()`;
  the generic mapping uses `singularLabelOf(table)` (`src/http/errors.ts`). Tests:
  `test/http/orm-errors.test.ts` "record_in_use names the singular label…", shop-relations.
- **H-04 (#31) composite unique = one issue.** `uniqueCombinationIssue` in `src/http/errors.ts`,
  catalog `validation.unique_combination`. Tests: orm-errors "a unique index over several
  columns…", `test/database/orm/relations-include.test.ts` (duplicate pivot pair, every engine),
  shop-relations.
- **H-05 (#32) `make:policy` table.** `policyStubFor` (`src/console/commands/make.ts`),
  `policyStub(…, names)` (`src/console/make/migration-first.ts`). Test:
  `test/console/make-migration-first.test.ts` "H-05: …".
- **H-08 (#34) watcher path.** `APPLICATION_WATCH` watches `.strutvane` (folder), `devWatchArgs`
  in `src/commands.ts`. Test: `test/runtime/dev-watch.test.ts` (spawns Node's watch mode and reads
  its log line). `.env` is still a file watch (its folder is the project root), so Node still
  doubles that one name; documented in the code.
- README (migrate fills the parent side; include hint; composite unique; record_in_use label).

## Review fixes (2026-12-08, review on PR #36; each with a test that fails without it)
- **1** a model file that can't be read or written (read-only, EBUSY) is a skip (`<file> could not be written: <code>`), so the "add by hand" warning prints and migrate succeeds; writes are atomic (`writeFileAtomic`, mode kept). Tests: inverse-relations "a model file another program holds open (EBUSY)…", "a read-only model file…"; shop-relations "a read-only parent model…".
- **6** `sameInverse` removed; the step uses the exported `sameRelation` (`relation-methods.ts`). Pure refactor, so no new failing test: inverse-relations "a relation the model already declares, under any name…" covers it.
- **7** a skip whose planned name is taken (member, column, model base) suggests `<name>Rows()` in the warning (`SkippedInverse.example`; no example when no valid name exists). Tests: inverse-relations "a member with the planned name: the example suggests a free name…", "a column with the name…"; shop-relations "a parent model with a member of the planned name…".
- **4** (a) a pure pivot with one written `belongsTo` reports an unplannable entry for the parent that has a model (`halfPivot`); (b) an internal parent table (`internal` flag or `isInternalTable`) gets no method and a reason instead of "so ?include= works" (`includable: false`; the warning drops "to include it"). Tests: inverse-relations "a pure pivot with only one parent model…", "an internal parent table (…)…" ×2.
- **2** `validation.include_not_allowed` is the short `Including "{relation}" is not allowed.` again; the developer hint is logged once per model table (`warnRefusedInclude` in `relation-allow-list.ts`, through the boot-registered logger; why a log and not a debug-only hint is in its TSDoc). `parseInclude` dedupes, caps at `MAX_INCLUDES` (10, moved from `resource-routes.ts` to `list-query.ts` and shared), and echoes only `/^[A-Za-z][A-Za-z0-9_]{0,63}$/` names (the rest: one `invalid` issue). README + changeset updated. Tests: wiring "include: refused names give a bounded set of issues…" (4), relation-allow-list "a refused include: a short message…, the fix hint logged once per model", shop-relations (short message).
- **5** test-only: table `customers` with label "Client" (model overrides `static metadata()`); DELETE in use says "This client…". Fails ("This customer…") when the H-03 try/catch in `ResourceController.destroy` is removed. Test: shop-relations "H-03: a label that differs from the table is the one record_in_use names".
- **8** test-only: `test/queue/database.test.ts` title states the real bounds (1.9–3.5 s); `test/runtime/dev-watch.test.ts` finds the log line by the path alone (no "Change detected in" wording) and still fails with the old file watch (`.strutvane/resources.json`).
- **9** the placeholder under "Gate" replaced with "See the PR description."
- Not here: finding 3 (RFC-0003 amendment for `unique_combination`, `path: []`) is the coordinator's, in the hub. Same class as finding 1 but not in the review: `fillModelStubs` (`model-generation.ts`) still writes a stub with plain `writeFileSync` and no error handling.
- Targeted tests only here (the full gate is the coordinator's).

## Gate
See the PR description.

## Next
- Coordinator re-runs the gate 3x; PR CI on all OS; merge; version with `changeset version`.
- Still open from the acceptance run: H-02 (belongsToMany in the manifest/ui), H-06
  (`queue:work --max-time` stops late), H-07 (installer).

# fix/queue-max-time: `queue:work --max-time` stops on time (acceptance H-06, issue #33)

## 2026-12-07 (account A, agent session): done, PR open, not merged
- **Root cause (measured, not guessed).** In the 0.4 acceptance app (`_acceptance/e2e-0.4/demo04`, framework 0.4.0), timestamped output of `node strut queue:work --max-time=5` showed "Processing…" at 5.5–10.9 s and "Worker stopped (max-time)" exactly 5.00 s later, three runs in a row. The worker's idle loop was already on time; the extra 5–30 s is **app load before the worker starts** (`loadApplication` importing `bootstrap/app.ts`'s module graph: a CPU profile shows ~4.3 s in it, mostly file `open` and package.json reads on a busy Windows machine; `--once` and `--stop-when-empty`, which never sleep, took 1–21 s the same way). `--max-time` counts from the worker's start, like Laravel's daemon.
- **Real gaps fixed in the worker (`src/queue/worker.ts`)** — same class of bug, each with a test that fails without the fix: (1) the `--rest` pause was not cut to the time left (`--rest=60 --max-time=2` ran 60 s); (2) the limit was not re-checked after the `queue:restart` read, so a slow cache read could let a job start past the limit.
- **Visibility (`src/console/commands/app/queue.ts`):** the "Processing" line adds `app ready in N.N s` and the stop line adds `in N.N s`, so boot time and work time are told apart; `--max-time` help says it counts work time after boot. README queue commands bullet updated.
- **Tests:** `test/queue/worker.test.ts` "Worker --max-time deadline (H-06)" on fake timers: idle at max-time 5/sleep 3, 3/1, 2/60 stops at exactly the limit (not 1 ms early, not later) with no timer left; rest cut; no job past the limit after a slow restart read; a running job that outlasts the limit finishes. `test/queue/database.test.ts`: real SQLite, real clock, resting and idle worker with `--max-time=2` stop in 1.9–3.5 s (failed before: 60.0 s). `test/commands/queue-signal.test.ts`: the real-process run prints the timing notes.
- **Changeset:** `.changeset/queue-max-time-on-time.md` (patch). `changeset version` not run.
- **Gate:** see the PR description (logs `packages/_work/_test-logs/fw-h06-gate{1,2,3}.log`).
- **Next / follow-up (not in this PR):** the slow, variable boot is the real cost the acceptance saw. Candidates: lazy-load heavy modules that every command imports (the auth package pulls in the `@peculiar/*` x509/asn1 stack for passkeys at load, through `@simplewebauthn/server`), and measure `loadApplication` per module. Worth its own issue.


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
