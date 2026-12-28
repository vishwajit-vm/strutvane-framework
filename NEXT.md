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
