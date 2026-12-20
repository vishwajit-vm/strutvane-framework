# fix/0.5.5-dx-errors: migration error DX, interrupted MySQL migrations, test hygiene (from `origin/main` 864767c, 0.5.4)

Worktree `packages/_work/fw-055`. One patch changeset (`.changeset/dx-errors-0-5-5.md`), released as 0.5.5.
Another agent may work on `fix/multi-project-dev` (dev/port/services code only); this branch doesn't touch those files.

## Done
1. **Unknown migration builder methods (D-19).** `src/schema/method-guard.ts`: `schema`, `t` and every column
   builder are a typed Proxy over the real object (known methods unchanged, chains stay guarded, `#private`
   fields work, `then`/`toJSON` probes stay `undefined`). Unknown calls throw `SchemaError` `unknown_method`
   with the call (`t.email('email')`), a translation table for Laravel/Knex names, did-you-mean
   (`closestMatch`), the column-type list and a docs link. `replayMigrations` attributes any thrown error to
   its migration and reads `file.ts:line:col` from the stack (`attributeToMigration`, `locationInStack`);
   plain JS errors become `migration_error`. The worker passes `location`; the sandbox keeps it only when it
   is `<named migration>:<n>:<n>`. `Model(table, options)` reports unknown option keys with a Node warning
   `STRUTVANE_UNKNOWN_MODEL_OPTION` (an error from 0.6: throwing in a patch would break apps that booted);
   non-object options throw `invalid_model_options`. Docs: `docs/database.md` § Column types and modifiers. Type tests: unknown
   methods still fail to compile. A test checks the make:migration stubs and the docs samples.
2. **framework#53.** `src/migrations/statement-effect.ts` reads every MySQL/MariaDB statement shape the DDL
   compiler writes and probes `information_schema`. A created object counts as applied only when it matches the
   statement (column base type/length/nullability, index columns/uniqueness, FK columns/target); a same-named
   object made some other way is `unclear` (review finding: a failed statement and a kill leave the same progress). `runner.ts` `settleInterrupted`: on resume (up and
   rollback) the next statement is `applied` → recorded + skipped (event `already-applied`), `pending` → run,
   `unclear` → `migration_interrupted` with the check and the exact `UPDATE`, `unknown` shape → run as before
   (failure hints now include the `UPDATE` to record it by hand). Rollbacks now set `undo_progress = 0`
   before their first statement (a kill after statement 1 left no trace before: found by the new test).
   A rollback whose first statement fails resets `undo_progress` to NULL; `migrate` after a half-done rollback
   names `migrate:rollback`. Tests `test/migrations/v2/interrupted.test.ts` on real MySQL 8.4 + MariaDB 11.4: simulated kill after every
   up and down statement, the unclear case, and a real SIGKILL of a child process.
3. **Test hygiene.** `test/helpers/temp-dir.ts` (tracked temp dirs removed after each file, pass or fail),
   leak fixes (orm-errors apps never shut down, wiring, app-services, schedule, project-fixture, …), static
   guard `test/helpers/temp-dir-hygiene.test.ts`; Docker test containers removed with `rm -f -v`, labelled
   `strutvane.test=1`, prefix from `STRUTVANE_TEST_CONTAINER_PREFIX`, `DOCKER_CLI_HINTS=false`.
4. **D-20: held for 0.6 (the lead, 19 Dec: a patch must not break models-first apps or `createTestApp`
   users).** drizzle-kit is a regular dependency again, exactly as on main; the 0.5.5 changelog doesn't
   mention it. Tracked in framework#55. Audit notes for 0.6: drizzle-kit 0.31 pulls `@esbuild-kit/esm-loader`
   → `esbuild@~0.18` (GHSA-67mh-4wv8-2f99, moderate); no stable drizzle-kit without `@esbuild-kit` exists
   (latest 0.31.11; 1.0.0-beta.24 drops it but is beta); an `overrides` pin of esbuild inside
   `@esbuild-kit/core-utils` would be untested against its loader. The prepared change (optional peer
   `>=0.31.11 <0.32` + dev dependency, `loadDrizzleKit()` with a friendly error, a test) is in commit 67feece,
   to cherry-pick for 0.6; with it `npm audit --omit=dev` was 0 vulnerabilities.
5. The framework never spawns `docker` itself (grep), so `DOCKER_CLI_HINTS` is only set in the test helpers.
   The "What's next: Gordon" hint comes from the app's own `docker compose` calls (skeleton/installer).

6. **19 Dec (finishing agent).** The rollback start-mark reset had landed in the transactional
   (PostgreSQL/SQLite) catch; it is now in the MySQL/MariaDB catch and clears the mark only when
   `statementState` shows the first statement still `pending` (an error alone doesn't prove it didn't run:
   the simulated kill after statement 0 caught this). The recorder isolation test expects the guarded
   builder's `unknown_method` answer for `operations`, `recorded`, `seal`. Unknown-method labels name
   `mediumText`/`longText`/`foreignUuid` as written. Versioned 0.5.5 (`npx changeset version`, lockfile lines 3 and 9).

7. **20 Dec: refused statements are never adopted (security review of PR #54).** `src/migrations/statement-rejection.ts`
   (`isDefiniteRejection`: a server errno that isn't connection-level, a timeout, a shutdown or a killed query) and
   `src/migrations/resume-marks.ts`: two nullable MySQL/MariaDB-only columns on `migrations`, `rejected_at` (the
   statement the server last refused; cleared by the next successful statement) and `statements_checksum` (the run's
   statement list; set on insert and at rollback start, cleared when `up` completes). They're added to existing tables
   by `migrate` and by rollbacks, and older versions still work with the table. When a resume finds the refused statement's
   change in place it raises `migration_interrupted` (undo it, or record it on purpose); creates, renames and drops are all
   covered. A changed statement list raises `migration_changed`, and rows without a checksum resume as before.
   Did-you-mean helpers skip inputs longer than 64 characters.
   Tests: `interrupted.test.ts` (every up/down statement made elsewhere first, the CREATE TABLE included; a mark cleared
   by a later success; changed statements for migrate and rollback; an older table gets the columns),
   `test/migrations/statement-rejection.test.ts`, `test/support/suggestions.test.ts`.

8. **20 Dec: follow-up security review of 7bbeeef (f6c10a5, verified here).**
   - L1: on resume, when `rejected_at` is the next statement and its state is `pending`/`unknown`, the mark is cleared
     (`clearRejection`) before the statement runs again. Test: refused once, cause fixed, applied and killed before
     recording → the next run resumes normally (`already-applied`).
   - L2: `isDefiniteRejection` is an allowlist of "already exists / doesn't exist" errnos (1050, 1051, 1054, 1060,
     1061, 1022, 1068, 1091, 1146, 1826, plus MariaDB 1005 only with InnoDB errno 121). Everything else is not definite.
     The interrupted tests assert each real server refusal is on the allowlist.
   - L3: `statements_checksum` stores `up:<sha256>` / `down:<sha256>` (column `VARCHAR(80)`); the other direction counts as
     absent; an unprefixed value is compared as before (`compareRunChecksum`).
   - Info1: the rejectedAt block applies only when the statement creates something (`createsSomething`: create table/column/
     index/FK, renames); a refused drop whose object is gone is recorded and skipped.
   - Info2: a changed compiled list raises `migration_statements_changed` (own message + hint with the `UPDATE`);
     `migration_changed` stays "file changed". (MigrationError messages live in code; there is no catalog for them.)
   - Info3: `ensureResumeColumns` adds both columns in one `ALTER` under `SET SESSION lock_wait_timeout = 30` (restored in
     `finally`); a 1205 becomes `migration_locked` naming the session to close; a 1060 race re-checks once. Test holds the
     metadata lock from a second connection.
   - CHANGELOG 0.5.5 entry edited (version unchanged).

## Gate (20 Dec, finishing agent; the coordinator runs it 3x)
At f6c10a5 (item 8), `npm ci && npm run ci` through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL,
MySQL 8.4, MariaDB 11.4; prefix `fw0555`): exit 0 on the first run. 341 files, 7,165 passed, 39 skipped; coverage
96.09 / 90.71 / 96.84 / 97.28; build and dist smoke OK. No `fw0555*` containers or volumes left. Before it,
`interrupted.test.ts` + `runner.test.ts` alone: 150 passed, 2 skipped (the server-only lock test on the embedded engines).

Earlier, at 7bbeeef, `npm ci && npm run ci` with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL, MySQL 8.4, MariaDB 11.4;
container prefix `fw0555`): exit 0. 341 files, 7,146 passed, 39 skipped; coverage 96.09 / 90.71 / 96.82 / 97.28;
build and dist smoke OK. Earlier runs on this branch failed only on (a) a `code: '…'` literal in a TSDoc example
(fixed, 7bbeeef) and (b) timing tests this branch doesn't touch, each green when re-run alone through the slot runner:
`abort-server.test.ts` (100/100) and `schedule/runner.test.ts` "a timeout stops the whole process tree" (12/12).
No `fw0555*` containers left. PR #54 (not merged).

## How to verify
`STRUTVANE_TEST_CONTAINER_PREFIX=fw0555-t STRUTVANE_TEST_DOCKER=require npx vitest run test/migrations/v2/interrupted.test.ts test/schema/method-guard.test.ts test/database/orm/model-options.test.ts`, then the full gate `npm run ci`.

## Review (ecosystem guardian, 15 Dec) — handled
- Fixed: name-only resume check; rollback start mark; Model options now a warning in 0.5.x; ModelOptions keys
  tied to the type (`Record<keyof ModelOptions, true>`).
- drizzle-kit as an optional peer: decided by the lead, 0.6 (framework#55).
- Not done (Low): RFC note for the widened public unions (`MigrationEvent` 'already-applied',
  `MigrationErrorCode` 'migration_interrupted', `SchemaErrorCode` 'unknown_method'/'migration_error');
  two did-you-mean helpers (`support/str.ts` closestMatch, `orm/suggest.ts` closest; both predate
  this branch, with different thresholds, so merging them changes existing messages). Column labels: fixed.

## Next
- Set aside by the lead (not this repo): skeleton / create-strutvane setting `DOCKER_CLI_HINTS=false`.
- 0.6: drizzle-kit as an optional peer (framework#55).
- multipart: cleanup now retries and never replaces the upload error (done); a folder that still can't be
  removed is not reported anywhere yet (follow-up: a warning without contents).
- When drizzle-kit 1.0 is stable, move the v1 planner to it (no `@esbuild-kit`).
