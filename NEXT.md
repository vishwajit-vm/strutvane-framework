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

---

# fix/0.5.8-cli-errors: CLI database errors (0.5.8, from `origin/main` 6e21c65, 0.5.7)

Worktree `packages/_work/fw-058`. Issues framework#59, #60, #62. One patch changeset
(`.changeset/cli-database-errors-0-5-8.md`), versioned as 0.5.8. PR to `main`, not merged.
(The 0.5.7 notes are in git history: `git show 6e21c65:NEXT.md`.)

## Done
- **#60 own codes for an unreachable database and a refused login.** New `src/database/connection-errors.ts`:
  `connectionFailure(error, engine)` (cause chain + one level of `AggregateError`, bounded, cycle-safe),
  `DatabaseConnectionError` (`code`, `engine`, `engineName`, `where`, `username`, `keys`, `detail`; not exported from a
  public entry), `connectionError`, `redactDetail`. Recognised: socket codes ECONNREFUSED, ETIMEDOUT, EHOSTUNREACH,
  ENETUNREACH, ENOTFOUND, EAI_AGAIN, ECONNRESET; PostgreSQL 57P03 and node-postgres "Connection terminated…" /
  "timeout expired" / "timeout exceeded when trying to connect"; mysql2 PROTOCOL_CONNECTION_LOST → `database_unreachable`;
  PostgreSQL 28P01, 28000 and MySQL/MariaDB errno 1045, 1698 → `database_login_failed`; SQLite (`node:sqlite`
  `ERR_SQLITE_ERROR`, primary code 14 CANTOPEN, 26 NOTADB, 8 READONLY) → `database_unreachable`, never a login.
  Wired in `accessTranslator` (`src/runtime/schema-commands.ts`, `migrate`, `migrate:*`, `db:seed`): a missing GRANT
  first (MySQL 1044 at connect names the database), then connection failures; `connectionTarget(settings, runtime)`
  builds where/keys/secrets (`commandDatabase` now also returns `runtime`). CLI (`src/console/framework/errors.ts`):
  matched by name + documented string fields → exit 5, params `engine/where/user/keys/detail`, `--json` data
  `{ code, engine, where, keys }` (+ `user` for a login), and an optional `CliFailure.variant` (`sqlite`) that picks
  `cli.error.<code>.<variant>` / `cli.hint.<code>.<variant>` in `renderMessages` (`run.ts`). Catalog entries in
  `src/console/framework/messages.ts`. Secrets (after the review, below): a refused login shows only the driver
  code; otherwise a configured password/URL in any of its spellings in the driver's text → only the driver code, then
  "(driver message not shown)"; otherwise credentials in any `scheme://…@` (greedy) and `password=`/`pwd=` are
  removed. The driver error is never kept as `cause`.
- **#59 `data.grants`.** `toFailure` adds `grants: string[]` (always present for `database_permission_denied`,
  possibly `[]`) and `grantsFor: 'runtime' | 'migration'` (new `DatabaseAccessError.grantsFor`) to the hinted-error data.
  Tools show them with the hint (documented). Compatible with create-strutvane 0.5.5 (`deniedStatements` takes them when
  each entry is exactly one statement; test reproduces its quote-aware rule).
- **#62.** `exit-codes.ts` TSDoc: 1 includes a failed migration/seeder; 3 includes hinted errors and `OrmUsageError`;
  5 = `database_permission_denied`, `database_unreachable`, `database_login_failed`. `OrmUsageError` (by name + string
  code) → its own code, message as detail, exit 3, data `{ code, message }`. Nothing renumbered.
- Docs: `docs/database.md` § "When a database command fails: codes and exit codes" (table + data shapes + no-secrets rule).
- Tests: `test/database/connection-errors.test.ts` (classification per engine, redaction, CLI rendering,
  `connectionTarget`), `test/database/access-errors.test.ts` (grants in data, one statement each),
  `test/console/framework.test.ts` (OrmUsageError, variant fallback), `test/runtime/database-connection-errors.test.ts`
  (real engines: closed port for pgsql/mysql/mariadb by keys, URL and `localhost`; SQLite missing folder / folder /
  not-a-db; refused login on the Docker PostgreSQL 18, MySQL 8.4, MariaDB 11.4 by URL, keys and `DB_MIGRATION_*`;
  every rendered text, hint, envelope, message and stack checked for the passwords and URLs),
  `test/runtime/database-permissions.test.ts` (`data.grants` on real servers).

## Security review of 844aef3 (coordinator, 20 Dec): low and info items, all fixed
- **L-1** A withheld driver message now says only "(driver message not shown)", never why. `database_login_failed`
  always shows only the driver code (`28P01`, `28000`, `ER_ACCESS_DENIED_ERROR (errno 1045)`), never its text.
  `driverCode` shows only identifier-like codes. docs/database.md "No secrets" documents what can't be hidden: a
  password equal to the user name, or one that is a common driver word. There is no existing check that refuses such
  passwords; checked `src/database/config.ts`, `src/security` and `src/foundation`.
- **L-2** `secretForms` adds the WHATWG `new URL().password` form and the strict form (`!'()*~` escaped).
  `redactDetail` compares with `%XX` in one case and also against the percent-decoded text. `URL_CREDENTIALS` is greedy
  up to the last `@` before a space. Tests cover `p*ss`, `p'ss`, `p(a)ss!~`, `p@ss`, non-ASCII, lower/upper hex,
  `%61` for "a", an unencoded `@` and `/`.
- **L-3** `DatabaseConnectionError` never has a `cause`, and the TSDoc no longer claims `--verbose` shows it. A test
  checks that no own field, the message, the stack or the failure holds a configured secret. The test covers an
  `AggregateError` inner error, a cause chain and extra driver fields.
- **I-1** `data.grantsFor`. create-strutvane 0.5.5 (origin/main 969dfbd) reads only `message`, `hint`, `grants` from
  `data` (`Reflect.get` by name), so an unknown field is ignored.
- **I-2** CHANGELOG has a "Behaviour change (exit codes)" line. docs/database.md says meanings never change, and that
  these failures moved to the code whose meaning fits them.
  - **What create-strutvane 0.5.5 (origin/main 969dfbd) does:** it never branches on exit 1. It checks `code === 0`.
    Then it reads `--json` codes and driver words; `exitCode === 3` with an explained code is its "project" cause.
  - **With 0.5.8, `database_unreachable`:** the code isn't `internal_error`, so `commandFailure` gives cause `other`.
    `migrate.ts` then shows "node strut migrate --seed failed (exit code 5): <message>" with the framework's hint.
    `database.ts` then shows "could not use … (exit code 5)" with that hint.
  - **With 0.5.8, `database_login_failed`:** `connectionProblem` (`migrate:status` check) still finds "login-refused"
    for `28P01` and `ER_ACCESS_DENIED_ERROR` (its `LOGIN_REFUSED` regex matches those codes), but not for `28000` or
    `errno 1698`, which become `other` with the framework's hint.
  - **`OrmUsageError` at exit 3** becomes its "project" cause ("stopped on the app's own files or settings").
  - Nothing is mislabelled as a bug. A create-strutvane patch should read the codes.
- **I-3** `safeDecode` for the URL user and path (`connectionUser`, `accessTarget`, `urlPassword`), with a test
  (`postgres://us%zzer:…`).

## Re-review of 7847ffe (coordinator, 21 Dec): one low and two info items, all fixed (cfb3f8a)
- **1 (Low)** The URL-credential pattern backtracked quadratically on long hostile text. Now:
  - driver text over `MAX_DETAIL_LENGTH` (2,000) is never shown: only the driver code and "(driver message not shown)". It is
    never cut first, so a secret past the cut can't slip by.
  - `stripUrlCredentials` replaces the pattern: one left-to-right `indexOf` scan, with the last `@` of each run found on
    the same forward pass (a backward `lastIndexOf` could run past the run). Same output as the old pattern; a test
    lists the edge cases.
  - Tests time 100 KB of "a://", of letters, of "a:// " and of mixed runs (each a few ms here; bound 250 ms).
  - `KEYWORD_PASSWORD` is unchanged; it only ever sees text within the limit.
- **2 (Info)** `encoded()` wraps `encodeURIComponent` (a lone surrogate throws `URIError`). The URL password setter
  doesn't throw (it writes U+FFFD). Tested with 'p\uD800w'.
- **3 (Info)** `DatabaseAccessError` keeps no `cause`. Its message passes the driver text through `redactDetail` (the
  connection's secrets, the same limit), else the driver code + "(driver message not shown)". `AccessTarget` gains
  `secrets` (from `connectionTarget`). The raw text is still read to pick the GRANT statement, never shown. The
  "<Engine> refused (the migration role|the role) …" prefix the installer matches is unchanged. Tests: no cause, a
  configured secret, an unconfigured URL, MySQL code + errno, over the limit.

## CI on PR #63 at 4d7f40f (22 Dec): two jobs failed, both fixed; the work moved to one commit on a new branch
- **security (audit, secrets):** TruffleHog reported fake connection strings in the new redaction tests and TSDoc
  examples. Every line with a `scheme://user:password@` string now carries `// trufflehog:ignore` on the same line (two
  test assertions were split so the formatter keeps the marker next to the string). The scan reads every commit of a
  PR, so the final tree went to `fix/0.5.8-cli-errors-v2` as a single commit on `origin/main`; PR #63 was closed in favour
  of the new PR.
- **verify (ubuntu, node 24): `abort-server.test.ts` "aborts in waves with server cancel off" (PostgreSQL), peak 5 > 3.**
  Not caused by this PR (nothing under `src/database/db` or the ORM changed; it had not failed in the earlier CI runs
  checked). Cause: the peak counts every session that appears in the test database while the waves run, and earlier
  tests' pools stay open until `afterAll`. An acquire whose caller was aborted can't be cancelled (`Pool.connect()`), so
  the 60-wave test before it can still open connections seconds later on a slow runner. The failing snapshot had one
  wave sleep active plus three idle sessions and one starting, which this pool of 3 can't produce on its own. A
  clean local run peaks at exactly its three wave-1 sleeps. Fix: `quiet()` closes the earlier pools and waits (up to
  15 s, failing with the sessions it saw) until the database has no session but the observer, before each of the
  three session-counting tests. No timeout was raised.

## Not done / follow-ups (other repos)
- **RFC-0027 (hub#64) needs a 0.5.8 addendum** for the new codes, `data.grants` and the exit-code decision. Proposed
  text: see "RFC-0027 addendum" below.
- Hub `docs/09-cli-reference.md` §1.4: exit 5 = the three database codes (the RFC-0027 PR currently says
  "only `database_permission_denied`").
- **create-strutvane:** read `error.code` `database_unreachable` / `database_login_failed` (and `data.keys`) instead of
  the driver text. With 0.5.5 as released, `commandFailure` treats any code other than `internal_error` as
  "explained", so an unreachable server falls to cause `other` (it still shows the framework's message and hint, which
  no longer say "report the bug"); `connectionProblem` still sees "login-refused" for `28P01` and
  `ER_ACCESS_DENIED_ERROR` (shown as codes), not for `28000` / `errno 1698`. Details in the review section above.
- strutvane-docs: the CLI/database pages should list the two codes.
- Not covered: a missing database (PostgreSQL `3D000`, MySQL 1049) stays `internal_error` (a candidate
  `database_missing` code, with the create statement, for a later release); TLS handshake errors; commands outside
  `migrate`/`migrate:*`/`db:seed` (`doctor`, `security:check`, `permissions` keep their own handling).

## RFC-0027 addendum (proposed text for hub#64)

> ### 3.4a Addendum: framework 0.5.8 (framework#59, #60, #62)
>
> | Code | Thrown as | Where | CLI exit | HTTP |
> |---|---|---|---|---|
> | `database_unreachable` | `DatabaseConnectionError` (`code`, `engine`, `engineName`, `where`, `username`, `keys`, `detail`; not exported) | `migrate`, `migrate:*`, `db:seed`: socket errors `ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`; PostgreSQL `57P03` and node-postgres "Connection terminated…" / "timeout expired"; mysql2 `PROTOCOL_CONNECTION_LOST`; SQLite `SQLITE_CANTOPEN` (14), `SQLITE_NOTADB` (26), `SQLITE_READONLY` (8) | **5** | Unchanged: 500 `internal_error`, no host or user |
> | `database_login_failed` | `DatabaseConnectionError` | same commands: PostgreSQL `28P01`, `28000`; MySQL/MariaDB errno 1045, 1698; never SQLite | **5** | Unchanged |
> | every `OrmUsageError` code (e.g. `invalid_model_options`) | `OrmUsageError` | any command it reaches | **3** | Unchanged |
>
> **Exit code 5, revised for 0.5.8:** 5 = the database refused or could not be reached: `database_permission_denied`, `database_unreachable`, `database_login_failed`. This is the meaning docs/09 §1.4 originally gave 5 ("connection"), so no released meaning changes: before 0.5.8 these failures were `internal_error` (exit 1, "unexpected"), and a failed migration or seeder stays 1. docs/09 §1.4 says so; the framework's `exit-codes.ts` TSDoc was corrected in 0.5.8.
>
> **`--json` `data`:** `database_unreachable` → `{ code, engine, where, keys }`; `database_login_failed` → `{ code, engine, where, user, keys }`; `database_permission_denied` gains `grants: string[]` (each one complete statement, `[]` when none; the same statements the hint shows) and `grantsFor: 'runtime' | 'migration'` (whose rights they are); tools show `grants` with the hint, never alone; an `OrmUsageError` → `{ code, message }`. `engine` is `pgsql | mysql | mariadb | sqlite`; `where` is host:port (a URL's host without credentials), the socket or the SQLite file; `keys` names the `.env` keys to check (with the connection's prefix).
>
> **Messages (CLI catalog, RFC-0003):** `cli.error.database_unreachable` "Could not reach the {engine} server at {where}: {detail}" (SQLite: the `cli.error.database_unreachable.sqlite` variant "Could not open the SQLite database {where}: {detail}"); `cli.hint.database_unreachable` "Start the database server, or point {keys} in .env at the one that runs, then run the command again." (SQLite variant: check `{keys}`, the folder must exist and the file be a SQLite database this user may read and write); `cli.error.database_login_failed` "The {engine} server at {where} refused the login for user "{user}": {detail}"; `cli.hint.database_login_failed` "Check the user name and password in {keys} in .env …". The CLI gains an internal catalog *variant* (`cli.error.<code>.<variant>`, falling back to the plain key).
>
> **Secrets:** no password, `DB_URL` or connection string in the message, hint, `data` or `--verbose` output, and the error never carries the driver's error object (`cause`).
> - A refused login shows only the driver's error code (`28P01`, `28000`, `ER_ACCESS_DENIED_ERROR (errno 1045)`), never its text.
> - Other failures show the driver's words with credentials in any URL (up to the last `@` before a space) and `password=` removed.
> - When a configured password or URL appears in those words, only the driver's error code is shown, followed by "(driver message not shown)". The check covers the value as written, URL-encoded (including the strict `!'()*~` form and the WHATWG URL form), hex escapes in either case, and the percent-decoded text.
> - Driver text longer than 2,000 characters is never shown (only the driver's error code); it is never cut before the check. The credential removal is linear in the text.
> - `database_permission_denied` shows the driver's words under the same rules and does not keep the driver's error as `cause`.
>
> Documented limits: the user name is shown, so a password equal to it can't be hidden. A password that is a common driver word hides those messages.
>
> **Behaviour change:** in a patch release, these failures move from exit 1 to 5, and `OrmUsageError` moves from 1 to 3. No exit code changes meaning.
>
> **Not changed:** a missing database (`3D000`, 1049) stays `internal_error` (a `database_missing` code is a candidate for a later release); a SQLite file that doesn't exist in an existing folder is still created.

## Gate (21–22 Dec; the coordinator runs it 3x)
On `fix/0.5.8-cli-errors-v2` (one commit on `origin/main` 6e21c65; same code as below plus the CI fixes), once
through the slot runner with `STRUTVANE_TEST_DOCKER=require`: **exit 0**. 352/352 files, 7,399 passed, 39 skipped;
coverage 96.15 / 90.81 / 96.91 / 97.33; build and dist smoke OK; 684 s. `abort-server.test.ts` alone, 3 runs: 100/100,
98/100 (two other MySQL/MariaDB timing tests over their bounds while three other test stacks ran on the machine),
100/100.

After the re-review fixes, at cfb3f8a (+ this NEXT.md only): `npm run ci` once through the slot runner with
`STRUTVANE_TEST_DOCKER=require` (prefix `fw058-gate`): **exit 0**. 352/352 files, 7,399 passed, 39 skipped; coverage
96.16 / 90.82 / 96.91 / 97.33; build and dist smoke OK; 869 s. No `fw058*` containers or volumes left.

Before the re-review, at a8a1bf1:
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL 18, MySQL 8.4, MariaDB 11.4;
prefix `fw058-gate`) at a8a1bf1: **exit 0**. 352/352 files, 7,391 passed, 39 skipped; coverage 96.15 / 90.8 / 96.91 /
97.33; build and dist smoke OK; 772 s. No `fw058*` containers left.

Earlier (20 Dec, at 2a07231, before the review): exit 0, 7,388 passed, 39 skipped; coverage 96.14 / 90.81 / 96.91 / 97.32.
The run before it (at 11a5599) failed one test only: the source scan `test/core/error-codes-source.test.ts` read a TSDoc
example `{ code: 'ECONNREFUSED' }` as an uppercase error code (reworded; the review commit hit the same scan with an
`ER_ACCESS_DENIED_ERROR` example, also reworded before the gate).
