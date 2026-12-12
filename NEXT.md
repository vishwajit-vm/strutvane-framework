# fix/0.5-acceptance: framework fixes from the 2026-12-12 acceptance run (for 0.5.0)

Worktree `packages/_work/fw-acc5`, branch `fix/0.5-acceptance` from `origin/main` 3d50dd1 (0.4.2).
Defects: `packages/_work/_acceptance/ACCEPTANCE-2026-12-12.md` (local). One patch changeset per
item; `changeset version` NOT run, no PR (framework has `RELEASE_ENABLED=true`: version and merge
only through the release flow).

## Done (one commit per item, plus review follow-ups)
| Item | Commits | What |
|---|---|---|
| J-05 | e519ec9, + review fix | `node strut install:<name>` for every installed dependency (contributor name) whose package.json declares `strutvane.installer`; same code path as `add` (`runPackageInstaller`: compat, containment, answers, `--dry-run --diff`, registry refresh). A package's own `install:<name>` (auth) is kept; another plugin claiming the name loses, with a collision warning. Unknown names: `unknown_installer`, `installer_package_missing`, `installer_not_dependency`, `no_installer`, `installer_use_add` (catalog messages + hints). |
| J-02 | 0eb8254, d9f38e0 | `make:model` keeps an existing create migration (says so) and writes only missing files; `make:migration create_<t>_table` for an existing table is refused (exit 4 `migration_exists`). "Existing" follows create/drop/rename in each migration's `up()` in order, so a dropped table can be recreated. The replay's `table_exists` now names the creating migration and says to delete a duplicate (`SchemaError.table`, additive). |
| J-01 | ddf0cd7, fbfdbad | Factory filler creates a missing parent factory (model exists, not internal, no cycle, every required column fakeable; parents of parents too), written before its children; refills a factory still exactly as generated (this version's or 0.4's text), atomically, re-reading first. Notes say exactly what to do; self-references get `.for(model, 'col')`. README updated. |
| J-06 | 925f99f | Under RFC-0009 §2 (unchanged): manifest gives an FK whose target has no resource no `relation-picker` (plain integer); `migrate` no longer warns on every run about relations to internal tables, and says once, when it writes `author()`, that it works in code but is not includable. |
| J-19 | 05266b8, + tests | "fix: the CSRF check also compares the Origin header on API writes" (wording kept neutral). Present Origin must be APP_URL's, the request's own, or in `csrf.origins`. |
| J-09 (low) | e3188a0 | No DEP0190 on Windows `add`/`remove` (shell line built from the already-checked args). |
| J-14 (low) | a737e4b | `make:model` in an app writes the promised feature test; help/examples are app-first, field specs marked v1-only. |
| J-15 (low) | 5685602 | `env:check` skips keys the example also leaves empty (except `APP_KEY`); `--strict` unchanged. |

## Not done
- **J-16 / H-08 (doubled `.env` path in the dev watcher):** the message is printed by Node's own
  watch mode (`--watch-path` on a file joins the path with the file name; reproduced on Node
  24.21). The restart is right. Fixing the text needs either piping the watch child's output
  (loses the TTY for Vite and the app) or our own `.env` watcher that restarts the child (risky on
  Windows: grandchildren survive a killed watch parent). Left as documented in `src/commands.ts`.

## Open question (J-06, needs a decision beyond RFC-0009)
RFC-0009 §2 says a relation whose related table is internal (`users`) is never listed or
includable. A usable **author picker** in admin forms and `?include=author` need a new rule, e.g.:
include `users` only through the users resource that `@strutvane/auth` serves (its policy decides
`viewAny`/`view`, its visible fields only: never `password`, tokens, 2FA secrets; deny by default),
and point the manifest's `relation.target` at that resource. That is an RFC change (framework +
auth + ui), so it is not done here.

## Review notes (agent reviews 2026-12-13; nothing critical/high)
- Fixed: drop-then-recreate false positive (J-02); parent-first + atomic refill (J-01); install
  name collisions and the undeclared-package hint (J-05); extra CSRF cases (default port, two
  Origin values, kernel path).
- Kept on purpose: J-19 refuses an untrusted Origin even with `Sec-Fetch-Site: same-origin`
  (consistent with the auth endpoints, which already refuse it at sign-in, so a misconfigured
  proxy/`APP_URL` already fails there). A 419 still gives no reason; a warn-level log with the
  expected/received origin could help (not done).
- `add` runs the installer of a package that is in node_modules but not in package.json (older
  behaviour, unchanged here); `install:<name>` refuses it.
- J-15: empty secrets documented empty (DB_PASSWORD…) are no longer warned about without `--strict`.

## Full gate (2026-12-13, 3 runs in a row at b3d4863, `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`)
All 3 exit 0 (02:25, 02:32, 02:42 IST): 317 files, 6,141 passed, 30 skipped each; coverage
96.36 / 90.97 / 97.21 / 97.49 (statements / branches / functions / lines); build and dist smoke OK.
Logs: `packages/_work/_test-logs/fw-acc5-gate-{1,2,3}.log`.

## Tests (targeted, docker off unless noted)
- `test/console` 22 files: 457 passed (before J-14/J-15); later runs of the touched files all green.
- runtime/app/schema/console: 81 files, 1,192 passed, 6 skipped.
- J-01 on SQLite + PostgreSQL (`dev-seeding.test.ts -t J-01`, real PG container): 2 passed.
- csrf + kernel + protections + notifications http: all green.

## Next
1. Coordinator: review, `changeset version` (0.5.0 with the other 0.5 branches), PR, merge.
2. Hub: decide the J-06 question (RFC amendment).
