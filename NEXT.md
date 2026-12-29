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

## Review follow-up 2 (2026-12-29, 0.6.0 train review)
- `killProcessTree()`: a child that leads no process group (not spawned `detached`) now also gets SIGKILL after
  `graceMs`, as the TSDoc said. Tests: a stubbed run on every OS, and a real POSIX child that ignores SIGTERM.
- `readAppTenancy()` / `tenancyFromSources()`: a `config/index.ts` whose default export is not an object literal
  is `tenancy_unreadable` whether or not its text says `tenancy` (the message names the fix). Test added.
- Model catalog: TSDoc and docs/package-authors.md say the `policy` is not a sign-in check (add-on routes refuse
  guests themselves); the TSDoc example now passes `authorize(policy, ability, user, model)` in the right order.
- Merged `origin/main` c9af499 (0.5.9) first; see the merge commit for the resolved files.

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

# fix/queue-flaky-and-path-redaction: flaky `--max-time` test (#79) + secret path segments (#56)

Worktree `packages/_work/fw-flaky-redact`, cut from `origin/main` e4231e8, `origin/main` f6b42e0 merged in.
One patch changeset (`.changeset/secret-path-segments.md`), **not versioned** (no `changeset version` here).

## Done
- **#79** (`test/queue/database.test.ts`): the real-time `--max-time=2` test wraps the driver so the second job is
  only on offer 250 ms after the deadline. Cause: the rest's timer can wake a few ms before the worker's own
  `Date.now()` says the limit is reached (seen on Windows CI), and the worker then rightly took the waiting job.
  Asserts unchanged (reason `max-time`, `processed: 1`, 1.9–3.5 s) plus: the held job is still queued afterwards.
  No worker change: taking a job a few ms before the limit is within the limit.
- **#56**: `src/core/logger/secret-paths.ts` (`registerSecretPathSegments`, `redactSecretPaths`, exported from
  `/core` and `/log`), applied in `redactString` (every log record, core fallback logger and pipeline), the exception
  handler's logged path and problem `instance`, the v1 `createHttpApp` 404/500 `instance` and log path, and the
  error page's `redactPath`. Docs: `docs/logging.md` "Secret path segments" (incl. nginx for reverse proxies).
  Tests: `test/core/secret-paths.test.ts` (66: validation, matching, except, encoded/backslash/dot/empty/repeated
  segments, malformed `%`, fast-check property, 1 MB hostile inputs + 4× scaling check, pipeline/logger/handler/page).

## Verified locally (Windows, lane b, `STRUTVANE_TEST_DOCKER=off`, before the main merge; the merge only added an import)
- biome check: clean (1,066 files); `tsc --noEmit` and `tsc --noEmit -p test/database/orm/tsconfig.json`: clean.
- Targeted files (secret-paths, queue/database, exceptions/*, logging/redact*, internal-redaction,
  core logger-value-redaction + sensitive-keys, http orm-errors + transient-database-errors), 3 clean runs:
  15 files, 539 passed / 71 skipped each. One extra run in between failed only because the laptop entered
  Modern Standby (19:31–21:10): a pglite `beforeEach` hook timed out and two vitest workers did not start; re-run green.
- `test/queue/database.test.ts` 10× in a row: 39 passed / 71 skipped each.

## Next
1. GitHub CI on all OS is the full evidence (decision #151). Re-run cancelled macOS jobs if runners are short.
2. auth can then drop its own `problemInstance` regex and call
   `registerSecretPathSegments([{ pattern: 'team-invitations/{token}', except: ['accept'] }, 'email-link/{token}',
   'reset-password/{token}'])` in its provider (separate auth PR, after this framework version is published).
3. Public API is additive (`/core`, `/log`); if the lead wants an RFC note for it, extend RFC-0004 §6 in the hub.

# feat/database-missing-64: `database_missing` for the CLI (framework#64, from `origin/main` d4cbe72, 0.5.8)

Worktree `packages/_work/fw-dbmissing`. One patch changeset (`.changeset/database-missing-64.md`), **not versioned**
(0.5.8 is still staged; `changeset version` is the release step). PR to `main`, not merged.

## Done
- `src/database/connection-errors.ts`: `database_missing` joins `ConnectionFailureCode`. PostgreSQL `3D000`, MySQL/MariaDB
  errno 1049 (never SQLite). Order in a chain: login refused > missing > unreachable. `ConnectionTarget` gains `database`,
  `databaseKeys`, `owner?`. `DatabaseConnectionError` gains `database` (`''` for other codes) and frozen `statements`.
  `createDatabaseStatements(engine, name, owner?)` (internal, exported for tests): PostgreSQL `CREATE DATABASE "n" [OWNER "r"];`
  (`"` doubled; refused: empty, `\p{Cc}\p{Cf}\p{Zl}\p{Zp}`, ill-formed, > 63 bytes); MySQL/MariaDB
  ``CREATE DATABASE `n` CHARACTER SET utf8mb4;`` (backtick doubled; refused also: > 64 chars, trailing space, non-BMP).
  A statement only when the server's English message names exactly the configured database (fail closed).
- `src/runtime/schema-commands.ts` `connectionTarget`: `database` decoded as the driver does (node-postgres `decodeURI`,
  so `%3B` stays as written; mysql2 `decodeURIComponent`; PostgreSQL URL without a path → the user's name), `databaseKeys`
  (`DB_MIGRATION_URL` / `DB_URL` / `DB_DATABASE`), `owner` only for a PostgreSQL owner role (`runsAsMigrationRole`).
- CLI (`src/console/framework/errors.ts`, `messages.ts`): exit 5, `data` `{ code, engine, where, database, keys, statements }`;
  catalog `cli.error.database_missing`, `cli.hint.database_missing` (with `{statement}`), `cli.hint.database_missing.manual`
  (variant when `statements` is `[]`). `exit-codes.ts` TSDoc lists it. Docs: `docs/database.md`.
- Tests: `test/database/database-missing.test.ts` (classification, quoting with hostile names + read-back of the created
  name, refusals, 2,000-run fuzz, CLI data/message/hint, no secrets, look-alikes, `connectionTarget`);
  `test/runtime/database-missing.test.ts` (real PostgreSQL 18 / MySQL 8.4 / MariaDB 11.4: hostile name by keys and URL in
  `migrate:status`, `migrate`, `db:seed`; the statement run as the admin, then the command succeeds; PostgreSQL owner role:
  `OWNER`, then the role migrates). One 0.5.8 assertion (3D000 → not mapped) now expects `database_missing`.

## Security review (security-reviewer agent, 23 Dec, read-only): no critical/high/medium; lows fixed
- L1 names printed unfiltered: the name in the message and `data.database`, and the driver's words (`detail`, every
  code), now write `\p{Cc}\p{Cf}\p{Zl}\p{Zp}` as `\u{…}` (`displayName`).
- L2/L3 a 3D000/1049 for another database, or an unreadable (translated) message: `database` is the server's reported
  name when readable; a statement only when the reported name equals the configured one (unreadable → none, `manual`).
- L4 MySQL: no statement for a name with a backslash (some clients read it as an escape inside backticks).
- L5 a configured secret inside the database or owner name: `database` `''` ("(name not shown)"), no statement.
- Info not acted on: non-UTF8 PostgreSQL clusters; with no `DB_MIGRATION_*` the created database belongs to the admin
  (the next run then gets the GRANT hint); `OWNER` needs the admin to be able to `SET ROLE` to it on PostgreSQL 16+.

## Verification (23 Dec, coordinator-agent runs; mark *(agent-reported)* until re-run)
- Real servers, `STRUTVANE_TEST_DOCKER=require`: `test/runtime/database-missing.test.ts` +
  `database-connection-errors.test.ts` 16/16 (PostgreSQL 18, MySQL 8.4, MariaDB 11.4), on the final code.
- Local gate `npm run ci`, run 1 green (01:19-01:38 IST): 354 files, 7,434 passed, 39 skipped, coverage
  96.15/90.83/96.9/97.33, build + dist smoke. That tree differs from the PR commit only by one reworded test comment.
- Later runs on the PR commit failed only on load timeouts in unrelated suites, while other sessions' gates held the CPU
  at ~93%: `testing-database.test.ts` (PostgreSQL migrate, 180 s; Docker Desktop then answered 500 to every API call),
  `generated-typecheck.test.ts` (tsc, 347 s; again 393 s in run 4), and in run 4 also `entries` type exports (tsc,
  286 s) and `testing-database.test.ts` "DB_TEST_DATABASE is not set" (child `strut` processes, 24 s). Each passes
  alone (`testing-database.test.ts` 10 passed, 1 skipped, Docker off) and in CI. Docker was not restarted (shared).
  **Still to do: the gate 3x in a row on a quiet machine.**
- PR CI: every `verify` job green (ubuntu 24/26 with the real servers: `database-missing.test.ts` 4/4), `repeat` 3x
  green, package-check green. **`security` fails on `npm audit`: a new high advisory for mysql2 <=3.24.6
  (GHSA-f763-mv98-7rv9, fixed in 3.27.0, outside the current range). Not caused by this branch; `main` needs a
  dependency fix PR first.** The secrets scan step was skipped because the audit step failed before it.

## Known limits / follow-ups
- MySQL answers a login with no rights on a missing database with 1044, not 1049: stays `database_permission_denied`.
- `accessTarget` (GRANT hints) still decodes the URL path with `decodeURIComponent` and defaults a path-less PostgreSQL URL
  to `DB_DATABASE`; node-postgres differs in both (pre-existing, not changed here).
- create-strutvane: read `database_missing` and offer `data.statements` during setup (issue text). Hub docs/09 §1.4 and
  RFC-0027 addendum: exit 5 also covers `database_missing`. strutvane-docs: list the code.

## 2026-12-28: merged `origin/main` 6deb136 (mysql2 >=3.27.0 and `database_public_key_required`, framework#69/#70)
- Conflicts in `connection-errors.ts`, `schema-commands.ts`, the CLI `errors.ts` / `exit-codes.ts` / `messages.ts`, `docs/database.md`:
  both codes kept. Order in a chain: public key required > login refused > missing > unreachable. The CLI variant is
  `sqlite`, else `manual` (a missing database with no statement), else the framework's own (`pinned_key`). The
  `detail` keeps `displayName` and main's rule (a sign-in that needs the key shows only the driver code).
- The mysql2 audit failure above is fixed on `main` by #69.

---

# fix/mysql-savepoint-deadlock-65: deadlock inside a savepoint (framework#65, PR #68)

Worktree `packages/_work/fw-sp65`, from `origin/main` d4cbe72. Patch changeset
`.changeset/mysql-savepoint-deadlock.md`. PR #68, not merged. Stopped by the stop protocol on 2026-12-23 ~03:25 IST.

## Done
- `src/database/db/server-rollback.ts` (`abortsWholeTransaction`: errno 1213/1205, MySQL family only) and
  `TransactionRolledBackError` (`src/database/orm/errors.ts`, code `transaction_rolled_back`, not exported).
- `Connection` records the server rollback at any depth: the savepoint skips `ROLLBACK TO SAVEPOINT`; later
  statements are refused; the outermost `transaction()` sends ROLLBACK and rethrows the original error.
- Tests: `test/database/server-rollback.test.ts` (scripted driver, 25 tests) and
  `test/database/orm/transaction-server-rollback.test.ts` (real servers).
- Local gate run 1 at bf5abe2 green (Windows, `STRUTVANE_TEST_DOCKER=off`, Docker Desktop not responding):
  349 files passed / 5 skipped, 6,295 tests passed / 1,183 skipped.
- CI on bf5abe2: windows node 24/26 green. On ubuntu, MySQL 8.4 and PostgreSQL 18 real-server tests passed
  (the fix is proven on MySQL). **MariaDB** deadlock test timed out (180 s) waiting in the INNODB_TRX lock-wait
  probe, and the 1205 test then failed on the leftover lock.

## Half-done (this WIP commit)
- The test now waits for the lock only on PostgreSQL (`pg_locks`); on MySQL/MariaDB it pauses 500 ms
  (InnoDB picks the lighter transaction as victim whatever the order); the probe has a 20 s deadline.
  Lint and typecheck are clean; **not verified on MariaDB yet**: check the CI ubuntu jobs on this commit.

## Not done / next
1. CI ubuntu (node 24 + 26) green on this commit, especially the mariadb block of
   `transaction-server-rollback.test.ts`. If MariaDB still hangs: run it alone with Docker
   (`npx vitest run test/database/orm/transaction-server-rollback.test.ts`), check which connection is the victim.
2. Local gate 3x green. Run 1 green; run 2 (bf5abe2, 02:57-03:22) FAILED: 6 tests timed out under machine load
   (5+ other gates running), none in the database layer: logging `process.test.ts` SIGTERM flush, `make.test.ts`
   x2 (generated files type-check), `package-migrations.test.ts`, `seeding.test.ts`, `server-limits.test.ts`
   (19700 vs 20000). Re-run the gate 3x on a quiet machine before merging.
3. `security (audit, secrets)` fails on every branch: new high advisory for `mysql2` <=3.24.6 (fix 3.27.0,
   outside the range): separate dependency-bump PR. Unrelated to this PR.
4. Review, then merge (the lead/coordinator). Do not run `changeset version` here.
6. 2026-12-28: item 1 fixed. Cause of the MariaDB hang: A's first write was row 99, past B's range (ids 2..20).
   MariaDB's range scan also locks the first row past the range's end (MySQL 8.0.18+ does not), so B waited for A at
   its first UPDATE, before the deadlock, and the test hung until the lock-wait timeout. A now writes row 0, below the
   range. Locally (Docker, real MySQL 8.4 / MariaDB 11.4 / PostgreSQL 18): `transaction-server-rollback.test.ts` +
   `server-rollback.test.ts` 35 passed / 5 skipped (before: 2 failed, both MariaDB).
5. 2026-12-28: merged `origin/main` 6deb136 (mysql2 >=3.27.0, framework#69) into this branch; only NEXT.md conflicted
   (this section kept on top, main's notes below). Item 3 is fixed on `main` by #69.

---

# fix/mysql2-3.27: mysql2 floor >=3.27.0 (GHSA-f763-mv98-7rv9) + MySQL sign-in without TLS (#70), 2026-12-27

Worktree `packages/_work/fw-mysql2`, from `origin/main` d4cbe72. PR framework#69, not merged (the coordinator merges;
`changeset version` not run). (The 0.5.8 notes are in git history: `git show d4cbe72:NEXT.md`.)

## Done
- `peerDependencies.mysql2` `>=3.24.6` -> `>=3.27.0` (still optional); `devDependencies.mysql2` 3.24.6 -> 3.27.0;
  lockfile re-resolved, registry.npmjs.org only.
- `test/database/driver-floors.test.ts` (3 tests, pass): the peer floor and the devDependency stay >= 3.27.0.
- Patch changeset `.changeset/mysql2-ghsa-f763.md`.
- Audit: before (origin/main lockfile) `npm audit --omit=dev --audit-level=high` exit 1 (mysql2 high; 1 low, 4 moderate,
  1 high); after exit 0 (1 low, 4 moderate); plain `npm audit --audit-level=high` exit 0. CI runs the `--omit=dev` form.
- Own SQL: the framework pins `NO_BACKSLASH_ESCAPES` on every MySQL/MariaDB session (`sessionSettings`), i.e. the
  affected mode, but its own parameterised SQL uses `execute()` (prepared, not affected); `query()` is used only without
  values; DDL writes backslash-bearing values as hex literals. Apps calling `query(sql, values)` on old mysql2 were exposed.
- Advisory note: the GitHub advisory lists the first patched version as 3.25.0; 3.27.0 (2026-12-15) was chosen as floor.

## Done 2026-12-27: framework#70 on this branch (RFC-0007 amendment 1, hub PR #76, not merged)
- Cause verified from mysql2's release notes: **3.26.0 (2026-11-30)** "require opt-in to retrieve the server RSA public
  key without TLS" (error code `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`). A socket or TLS counts as secure for mysql2; MariaDB's
  default plugins don't ask for the key. Note: on MySQL 8 a **wrong password** also takes the full sign-in, so without
  an opt-in it also reports the key error, not 1045.
- New `.env` keys (per connection prefix too; env only): `DB_SERVER_PUBLIC_KEY` (PEM file path; checked: readable,
  PEM public key, RSA, not a private key, <= 16 KiB) and `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` (off by default; anything but
  true/1, false/0 or empty is a problem). URL params `allowPublicKeyRetrieval` / `serverPublicKey` are refused, naming
  the keys (mysql2 applies URL params over options). `security:check` adds a note when retrieval is on for plaintext
  to another machine.
- Structure (the lead: SOLID, scalable): `src/database/env-values.ts` holds the shared `DB_*` parsers (`value`, `flag`,
  `wholeNumberOf`, `fileOf`; moved out of `config.ts`, so `DB_SSL_CA` and `DB_SERVER_PUBLIC_KEY` read files the same
  way); `src/database/mysql-public-key.ts` holds every MySQL specific (read the keys, refuse URL params, option mapping,
  security:check note, PEM check); `config.ts` only calls it for `mysql`/`mariadb` (`DatabaseSettings extends
  MysqlPublicKeySettings`; `mysqlOptions` spreads `mysqlPublicKeyOptions`, exported @internal for tests), so the
  PostgreSQL and SQLite paths are unchanged. Classification stays in `connection-errors.ts`, text in the CLI catalog.
- New CLI code `database_public_key_required` (exit 5, `src/database/connection-errors.ts`, catalog in
  `src/console/framework/messages.ts`): only the driver code is shown; the hint names `{prefix}SSLMODE=require`,
  `{prefix}SERVER_PUBLIC_KEY`, `{prefix}ALLOW_PUBLIC_KEY_RETRIEVAL=true`. `DatabaseConnectionError.prefix` added.
- Tests: the test servers' readiness ping allows retrieval (local throw-away servers; it also warms the root cache);
  `database-permissions` and `database-connection-errors` (refused login) opt in for the accounts they create;
  new `test/database/mysql-public-key.test.ts` (15 unit tests: flag fail-closed, prefix, PEM checks, URL refusal,
  security:check, error mapping, CLI render) and a real-server block in `test/runtime/database-connection-errors.test.ts`
  (MySQL 8.4: no opt-in -> the new code, also for a wrong password; opt-in, pinned key and `DB_SSLMODE=require` sign in;
  a wrong pinned key -> `database_login_failed`; MariaDB: a new account needs nothing). Focused real-server run: 18 passed.
- Unrelated flake fixed: `test/schedule/locks.test.ts` "withoutOverlapping across connections" used a 100 ms sleep that
  raced under load (timed out at 180 s on MariaDB in a gate run); it now waits for the first task to start.
- Docs: `docs/database.md` (keys, codes table, new section "MySQL sign-in without TLS"); changeset rewritten (floor +
  opt-in + upgrade note).

## Done 2026-12-27 (later): security review follow-ups (6 items, each with tests)
1. MySQL/MariaDB URL parameters are an allowlist (`src/database/mysql-url.ts`): only `connectTimeout`, `socketPath`
   (exact spelling) and the TLS mode (handled by `splitUrlTls`). Everything else is a problem naming the parameter. The
   test reads mysql2's `validOptions` from the installed `lib/connection_config.js`, so a new mysql2 option is refused by
   default. `charset`/`timezone` are refused too (the session pins utf8mb4 and UTC).
2. Hint, docs and changeset order the fixes: `DB_SSLMODE=verify-full` (with `DB_SSL_CA`; the cert must name the host),
   then `DB_SERVER_PUBLIC_KEY`, then retrieval. `require` is noted as only protecting against passive listeners.
3. `security:check` (`tlsReport`) fails for plaintext to another machine while retrieval is on, in any environment and
   even with `DB_UNSAFE_NO_TLS` (documented in the table in `config.ts` and in docs/database.md).
4. `fileOf` (`src/database/env-values.ts`): stat, then open non-blocking + `fstatSync`, a regular file is required,
   size <= limit is checked before reading, and at most that many bytes are read. Limits: `DB_SERVER_PUBLIC_KEY` 16 KiB,
   `DB_SSL_CA` 1 MiB. Tests: a large file, a folder, `/dev/zero` and a FIFO (POSIX only; skipped on Windows).
5. `database_login_failed` gets the hint variant `pinned_key` (`cli.hint.database_login_failed.pinned_key`) when
   `DB_SERVER_PUBLIC_KEY` is set (`ConnectionTarget.pinnedPublicKey` -> `DatabaseConnectionError.variant`).
6. Sizes are measured in bytes (fstat), not characters; the character check was removed from `publicKeyProblem`.
- Wiring: `test/database/mysql-public-key-wiring.test.ts` (mysql2 replaced by a recorder) shows the probe of
  `openDatabase` (and the migration connection) and `killQuery` (default and injected connector) get the options.
- Hub RFC PR #76 updated to match (a7994cf).

## Gate (local, real servers via Docker)
- First attempt: exit 1, 1 failed (the schedule-lock race above), 7421 passed. Count restarted after the fix.
- Run 1 (before the module refactor): exit 0, 7422 passed, 39 skipped (354 files). Run 2 was stopped for the
  refactor; the count restarted after it.
- After the refactor, 3x in a row (`npm ci` + `npm run ci`, real MySQL 8.4 / MariaDB 11.4 / PostgreSQL 18 in Docker):
  run 1, 2 and 3 each exit 0, 354 files, 7424 passed, 39 skipped.

- After the security review fixes (fde7d5d), first 3x attempt: run 1 and 2 exit 0 (7437 passed, 40 skipped), run 3
  failed on a load-sensitive test (abort-server, server cancel on, mysql) that passed alone (56 passed); count restarted.
  The restarted runs were stopped from outside when the machine overheated (no test failures).
- From 2026-12-28 the coordinator stopped local full gates (CPU limit). Instead, targeted unit runs with Docker off
  (STRUTVANE_TEST_DOCKER=off, capped wrapper, 6 cores): 17 related files, 16 passed + 1 skipped file, 802 tests passed,
  34 skipped; biome check and tsc --noEmit exit 0. Full verification (all OS, real servers, repeat 3x) is GitHub CI.

## Next
- Check PR CI on fde7d5d+ (ubuntu real servers, repeat 3x; re-run macOS jobs cancelled with 0 steps). Coordinator: review hub PR #76 (RFC-0007 amendment 1), then merge #69.
- Follow-ups (other repos): skeleton/installer `.env`/`.env.example` gain the two keys (#132); decide whether the
  local Docker MySQL uses `DB_SSLMODE=require` or `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`. auth#42's integration job
  likely needs the same opt-in for its test servers.
- Other repos whose origin/main lockfile resolves mysql2 3.24.6 (dev-only): charts, dashboards, queue-dashboard.

---

# perf/command-boot-35: faster `node strut` start in an app (framework#35, from `origin/main` 6db8bac)

Worktree `packages/_work/fw-boot-35`. One patch changeset (`.changeset/command-boot-35.md`), **not versioned**. PR to
`main`, not merged.

## Measured first (Windows laptop, Node 24.21, 2026-12-28, lane b; another suite ran in lane c)
- `scripts/measure-boot.mjs` (new): a skeleton-shaped app (SQLite, no add-ons) in a temp folder with the BUILT package
  installed (dist copied, node_modules linked), each command in a fresh process; `--compare <before checkout>` runs the
  two builds in turns; `--trace` counts modules per package.
- CPU profile of `list` before: Node's module loader 1,439 ms (42%), file `open` 823 ms (24%), GC 217 ms, `stat` 104 ms;
  the framework's and the app's own code about 150 ms. So module COUNT is the cost, as the issue's profile said.
- Module graph of `list` before: 377 modules: drizzle-orm 136, zod 95, framework dist chunks 78, hono 31. drizzle-orm came
  in through the root entry: `src/index.ts` re-exports `src/schema/compile.ts` (v1 schema compiler), which imported
  drizzle-orm at load; only v1 migration planning calls it.

## Done
- `src/support/lazy.ts`: `lazyImport()` (requires the package's ESM build via `import.meta.resolve`, same instance as
  `import`; `require` would load drizzle's CJS copy). `src/schema/compile.ts` loads drizzle-orm, pg-core, sqlite-core on
  the first compile.
- Tests: `test/support/lazy.test.ts` (lazyImport), `test/support/lazy-boot-deps.test.ts` (source scan now also
  drizzle-orm/-kit and the drivers, subpaths count), `test/console/command-boot.test.ts` (real processes from source in
  a skeleton-shaped app under a load hook: list, route:list, app command, --version, help load no drizzle, driver or
  generator-only package; fails on origin/main for the three app commands), `test/console/command-boot.perf.test.ts`
  (test:perf; min < 5 s, median < 10 s from source), `scripts/smoke-dist.mjs` (built root, /database, /schema entries).
- Docs: `docs/development.md` § "Command start-up time (issue #35)".
- Tried and dropped: Node's compile cache (`module.enableCompileCache()` in `bin.ts`, cache in `node_modules/.cache`,
  private-folder checks after a security review). Interleaved A/B: `list` 1,459 ms with it vs 1,403 ms without (no
  gain), `--version` 1,106 vs 892 ms (slower). Reverted in this branch; the history keeps it.

## Results (interleaved, 5 rounds each, two passes; medians, ms)
| command | before | after | modules before → after |
|---|---|---|---|
| `list` | 3,730 / 3,803 | 2,145 / 1,729 | 377 → 241 |
| `route:list` | 3,792 / 3,752 | 1,561 / 1,856 | 375 → 239 |
| `migrate:status` | 4,453 / 4,499 | 2,174 / 2,561 | 385 → 249 |
| `about` | 857 / 1,393 | 921 / 1,422 | 157 → 157 |
| `--version` | 847 / 1,981 | 837 / 2,814 | 157 → 157 (noise; nothing changed there) |

## Left for later (not in this branch)
- Remaining cost of an app command: file opens (444 ms) and module loader (390 ms) for 241 modules; zod (95 files) is
  used at module level across the root entry (model schemas, HTTP validation, OpenAPI).
- Commands that load no app (`--version`, `about`, `make:*` help) still load every built-in command's implementation
  (1.8 MB of framework chunks + zod) because `builtins.ts` imports them all; lazy command modules would fix that.
- The skeleton's `strut.js` starts a second Node process for every framework command (an in-process import would save
  one Node start).

## How to verify
`npx tsdown`, then `node scripts/measure-boot.mjs --runs 5 --trace --compare <checkout of origin/main, built>`;
`npx vitest run test/console/command-boot.test.ts test/support`; `npm run test:perf`.

---

# fix/v2-hooks-44: `manifest.build` and `resource.beforeWrite` on the v2 Application (framework#44)

Worktree `packages/_work/fw-hooks-44`, from `origin/main` e4231e8. Patch changeset `.changeset/v2-hooks-44.md`.
Not merged (the coordinator merges; `changeset version` not run).

## Done
- `test/database/orm/v2-hooks.test.ts` (SQLite + PostgreSQL/MySQL/MariaDB via Docker): failed on `origin/main` (no handler
  ran; the manifest was served unadapted), passes with the fix. Unit tests for the hooks option in `test/app/manifest.test.ts`.
- `ResourceController` runs `resource.beforeWrite` (module-private `runBeforeWrite`) after policy + validation, before
  reference checks / `prepareFor*` / any write; v1 payload. `buildAppManifest` takes `hooks`; `Application#manifest` passes
  `HooksToken`; handlers run before `pruneManifestRelations`; a payload without a manifest fails closed.
- Docs: `docs/crud-api.md`.

## Other hooks of hub docs/17 §4 on the v2 runtime (not fixed here)
- `resource.beforeQuery`, `resource.serialize`: not run by the v2 `ResourceController`. Not the same wiring: v2 scopes with
  `Constraint` (policy `viewScope`), not `QueryFilter`, and serialises model instances through `present()` / `readableFields`.
  Auth's `auth.fieldRead` therefore does nothing on v2. Needs its own issue (+ RFC: translate filters, or deprecate in favour
  of policy `readableFields`).
- `errors.unhandled`, `upload.validated`, `resource.after*`, `cli.register`: run by neither runtime (planned in docs/17).
- `http.onRequest`, `http.onResponse`: already run by v2.

## Next
1. CI on all OS green on the PR; coordinator review + merge.
2. Hub docs/17 §4 table row `manifest.build` still says "The v2 runtime runs no handlers": update in the hub (blueprint-sync).

