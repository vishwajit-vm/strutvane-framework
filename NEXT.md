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
  `src/console/framework/messages.ts`. Secrets: a configured password/URL (plain, URL-encoded, decoded) anywhere in
  the driver's text → the text is replaced by the driver code (`ECONNREFUSED`, `errno 1045`, `SQLite code 14`) and
  the driver error is not kept as `cause`; otherwise credentials in any `scheme://user:pass@` and `password=`/`pwd=`
  are removed.
- **#59 `data.grants`.** `toFailure` adds `grants: string[]` (always present for `database_permission_denied`,
  possibly `[]`) to the hinted-error data. Compatible with create-strutvane 0.5.5 (`deniedStatements` takes them when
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

## Not done / follow-ups (other repos)
- **RFC-0027 (hub#64) needs a 0.5.8 addendum** for the new codes, `data.grants` and the exit-code decision. Proposed
  text: see "RFC-0027 addendum" below.
- Hub `docs/09-cli-reference.md` §1.4: exit 5 = the three database codes (the RFC-0027 PR currently says
  "only `database_permission_denied`").
- **create-strutvane:** read `error.code` `database_unreachable` / `database_login_failed` (and `data.keys`) instead of
  the driver text. With 0.5.5 as released, `commandFailure` treats any code other than `internal_error` as
  "explained", so an unreachable server falls to cause `other` (it still shows the framework's message and hint, which
  no longer say "report the bug"); `connectionProblem` still sees "login-refused" because the message keeps the
  driver's words.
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
> **`--json` `data`:** `database_unreachable` → `{ code, engine, where, keys }`; `database_login_failed` → `{ code, engine, where, user, keys }`; `database_permission_denied` gains `grants: string[]` (each one complete statement, `[]` when none; the same statements the hint shows); an `OrmUsageError` → `{ code, message }`. `engine` is `pgsql | mysql | mariadb | sqlite`; `where` is host:port (a URL's host without credentials), the socket or the SQLite file; `keys` names the `.env` keys to check (with the connection's prefix).
>
> **Messages (CLI catalog, RFC-0003):** `cli.error.database_unreachable` "Could not reach the {engine} server at {where}: {detail}" (SQLite: the `cli.error.database_unreachable.sqlite` variant "Could not open the SQLite database {where}: {detail}"); `cli.hint.database_unreachable` "Start the database server, or point {keys} in .env at the one that runs, then run the command again." (SQLite variant: check `{keys}`, the folder must exist and the file be a SQLite database this user may read and write); `cli.error.database_login_failed` "The {engine} server at {where} refused the login for user "{user}": {detail}"; `cli.hint.database_login_failed` "Check the user name and password in {keys} in .env …". The CLI gains an internal catalog *variant* (`cli.error.<code>.<variant>`, falling back to the plain key).
>
> **Secrets:** no password, `DB_URL` or connection string in the message, hint, `data` or `--verbose` output. The driver's words are kept (tools that matched them keep working) with credentials in any URL and `password=` removed; when a configured password or URL still appears, only the driver's error code is shown and the driver error is not kept as `cause`.
>
> **Not changed:** a missing database (`3D000`, 1049) stays `internal_error` (a `database_missing` code is a candidate for a later release); a SQLite file that doesn't exist in an existing folder is still created.

## Gate (20 Dec; the coordinator runs it 3x)
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL 18, MySQL 8.4, MariaDB 11.4;
prefix `fw058-gate`) at 2a07231: **exit 0**. 352/352 files, 7,388 passed, 39 skipped; coverage 96.14 / 90.81 / 96.91 /
97.32; build and dist smoke OK; 857 s. No `fw058*` containers or test volumes left. The first run (at 11a5599) failed one
test: `test/core/error-codes-source.test.ts` read the TSDoc example `{ code: 'ECONNREFUSED' }` in
`connection-errors.ts` as an uppercase error code; the example was reworded (2a07231), everything else passed (7,387).
