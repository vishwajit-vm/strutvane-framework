# fix/0.5.7-acceptance: the framework's remaining items of the 2026-12-15 acceptance run (0.5.7, from `origin/main` 74168d4, 0.5.6)

Worktree `packages/_work/fw-057`. Source: `packages/_work/_acceptance/ACCEPTANCE-2026-12-15-nodocker-api-teams.md`
(B-11 details only in the hub's private findings file). One patch changeset (`.changeset/acceptance-0-5-7.md`),
versioned as 0.5.7. PR to `main`, not merged.

## Per defect
- **B-11 (security, private file): done, as decided by the coordinator (20 Dec): log in 0.5.x, refuse in 0.6.**
  Reproduced by test on 0.5.6 (`startApplication` served production with an http APP_URL, silently). One finding text,
  `insecureAppUrl` (`src/security/boot-guards.ts`; origin only, never credentials or path), used by: `startApplication`
  (`checkServeGuards`, after boot and before the port opens: one error-level log line; with `APP_REQUIRE_HTTPS` on, a
  `BootError` `insecure_configuration` and the app shut down; `requiresHttps`: unset/empty/false/0/no/off is off, any
  other value on, so a typo fails closed), `security:check` (`https` finding fails with the same text; parsed the same
  way, so `HTTPS://` passes) and `doctor` (new app check `app-url-https`, fail). The first version's `--allow-http`
  flag / `allowHttp` option were removed (nothing needs them now). Other environments unchanged; the deprecated v1
  `startServer` path not covered. Tests: `test/runtime/production-https.test.ts`. Docs: `docs/http.md` § Serving.
  The skeleton's `.env.example` could document `APP_REQUIRE_HTTPS` (skeleton repo).
- **B-12: NOT done (held for 0.6 by the lead's 19 Dec decision, framework#55; the coordinator confirmed 20 Dec).** framework#55 has a comment pointing at 7438196. Reproduced on 0.5.6
  (`npm audit --omit=dev`: 4 moderate, esbuild <=0.24.2 via `@esbuild-kit/*` ← drizzle-kit 0.31.11, still the latest
  stable). The fix (optional peer + dev dependency, `loadDrizzleKit()` with the install command, tests) was made in
  7438196 (`npm audit --omit=dev` → 0) and reverted in cf60db9 because framework#55 records that it breaks model-first
  apps and `createTestApp` users and therefore ships in a minor. Cherry-pick 7438196 for 0.6.
- **B-18: framework parts done.** (1) `migrate` prints `registered: API /api/x` without UI/menu when `package.json`
  has no `@strutvane/ui` (`hasAdminUi`, `registeredLine(…, { ui })` in `src/runtime/resource-generation.ts`; an
  unreadable package.json keeps the old line). (3) `src/exceptions/error-page.ts`: a GET/HEAD navigation with
  `text/html` in Accept, not `wantsJson`, for a 404 gets a small HTML page (status, title, trace id; own CSP, no
  script, path never echoed); API prefix / JSON Accept / `*/*` / POST keep problem+json. (4) `OPTIONS` on a path with
  routes → 204 + `Allow` (incl. OPTIONS), no CORS headers; unknown path → 404; other methods still 405 + Allow
  (`application.ts #route`). Tests: `test/http/api-only-answers.test.ts`, `test/runtime/resource-generation.test.ts`
  (API-only describe). Docs: `docs/http.md`, `docs/crud-api.md`. (2) The `VITE_API_URL` wording of `config/api.ts` is
  written by **create-strutvane** (`src/templates/app-files.ts`), not the framework: left for that repo.
- **B-26: framework part done.** `TenantRequiredError(table, source, tenantFree?)`: inside `runWithoutTenant(reason)`
  a model query says the scope covers hand-written SQL only and (for `seeders`) names `db:seed --class … --tenant`;
  the raw-SQL text no longer says seeders "already run that way". `migrate`'s seeder retry line for `tenant_required`
  names the `--tenant` command (`seederRetryHint`, `schema-commands.ts`). Tests: `test/runtime/tenancy-check.test.ts`
  (an old-style seeder on a team table through `migrate`, real SQLite; unit cases). Docs: `docs/orm.md`. The docs-site
  page `orm-tenancy.md` (strutvane-docs) still needs the same correction.
- **permissions columns (coordinator, 20 Dec): done.** `node strut permissions` prints, per policy-less generated
  resource, the tenant column and the inferred owner column (`resourceColumns` in `src/console/commands/app/inspect.ts`,
  from `describeTable`); undescribed tables say "not described: admins only"; `--json` gains `columns`. Docs:
  `docs/crud-api.md` (owner column is inferred; check before opting in). Tests: `test/commands/app-inspect.test.ts`
  (owner_id over user_id, user_id not referencing users, no tenancy, undescribed table).
- **B-23 (`node strut setup`): not the framework's.** `setup` lives in the skeleton's `template/strut.js`; the
  release-age part was fixed by skeleton#19 (6e60400). The framework has no `setup` command. The "Ready box says
  `cd s1-api`" part is create-strutvane's.

## Security review of 72c0f3f (coordinator, 20 Dec): one low, two infos, all fixed
- **One https rule** (765cb81): `isHttpsAppUrl(url)` (`src/security/app-url.ts`: `URL.canParse` and protocol
  `https:`) now decides the session cookie's `Secure`/`__Host-` (`application.ts`), `insecureAppUrl` (start),
  `security:check` (`https` finding; the wrong comment is fixed) and `doctor` (`app-url-https`, `httpsProxyCheck`).
  `security/settings.ts` and `create-http-app.ts` already used a parsed URL (`publicUrl.protocol`). Tests in
  `test/runtime/production-https.test.ts`: a table of spellings for the helper and `insecureAppUrl`; `APP_URL=HTTPS://…`
  in production → `Secure` `__Host-` session cookie and no APP_URL log line; security:check and doctor agree.
- **`ctx.wantsJson()` uses `routerPath`** (f216a97): `/%61pi/nope` and `/%61%70%69` get problem+json for a browser
  Accept. Tests in `test/http/api-only-answers.test.ts` (both fail on the old code).
- **HTML 404 headers** (f451d9a): `errorPageResponse` (`src/exceptions/error-page.ts`) starts from the error's own
  headers and sets content type, CSP and `no-store` on top; `errorPageVaries` adds `Vary: Accept` to every 404 GET/HEAD
  answer (HTML and problem+json, since the same URL can get either). Tests in `test/http/api-only-answers.test.ts`.

## RFC notes (public surface)
- New env key `APP_REQUIRE_HTTPS` (opt-in refusal) and doctor check id `app-url-https`; `insecureAppUrl`,
  `requiresHttps`, `checkServeGuards` / `ServeGuardInput` in `src/security/boot-guards.ts` (not in a public entry).
  **Planned for 0.6:** the refusal becomes the default (production + non-https APP_URL → `insecure_configuration`),
  `APP_REQUIRE_HTTPS` then only matters for its false values or is removed; needs an RFC / changelog action note.
- `registeredLine` gains an optional 3rd argument; new `hasAdminUi` (internal module).
- `TenantRequiredError` gains an optional 3rd constructor argument (exported from `/database`).
- `node strut permissions --json` gains `columns` (`ResourceColumnsRow`); `resourceColumns` (internal module).
- HTTP: HTML 404 page for browser navigations (with `Vary: Accept` on every 404 GET/HEAD answer); `OPTIONS` → 204 + Allow. Worth a line in RFC-0003 (error shapes).
- `ctx.wantsJson()` now reads the router's percent-decoded path (behaviour fix, same signature). `isHttpsAppUrl` (internal module).

## Gate (20 Dec, after the security-review fixes, at f451d9a; the coordinator runs it 3x)
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (prefix `fw057-gate`): **exit 0**.
350/350 files, 7,335 passed, 39 skipped; coverage 96.14 / 90.82 / 96.9 / 97.31; build and dist smoke OK. No worker
crash. No `fw057*` containers or volumes left.

## Earlier gate (20 Dec, after the coordinator's decisions, at 8523349)
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL, MySQL, MariaDB; prefix
`fw057-gate`): **exit 0**. 350/350 files, 7,318 passed, 39 skipped; coverage 96.14 / 90.82 / 96.89 / 97.32; build and
dist smoke OK. No worker crash. No `fw057*` containers or volumes left. (Earlier at 065e303, before the B-11 rework and the
permissions columns: exit 0, 7,312 passed; two runs before that failed on a test typing error and the old 405 preflight
expectation, both fixed.)

## How to verify
`npx vitest run test/runtime/production-https.test.ts test/http/api-only-answers.test.ts test/runtime/resource-generation.test.ts test/runtime/tenancy-check.test.ts test/commands/docs-agent-bugs.test.ts`,
then `npm ci && STRUTVANE_TEST_DOCKER=require npm run ci`.

---

# fix/teams-generators: the framework's share of the teams acceptance defects (0.5.6, from `origin/main` dcd5a7f, 0.5.5)

Worktree `packages/_work/fw-teams`. Source: `packages/_work/_acceptance/ACCEPTANCE-2026-12-15-nodocker-api-teams.md`.
One patch changeset, versioned as 0.5.6 (`chore: version 0.5.6`). PR to `main`, not merged.

## Done (per defect)
- **B-01** (high): `make:migration create_*_table` / `make:model` write `t.tenant()` (the app's column, read as text from
  `config/tenancy.ts` by `src/console/make/app-tenancy.ts`) when tenancy is on; `--global` / `--no-tenant` write
  `{ global: true }`. `migrate`, `migrate:fresh`, `migrate:refresh` refuse a modelled table with neither before any SQL
  (`src/runtime/tenancy-check.ts`, issue `tenant_column_missing`); unmodelled tables warn; rollback never refused.
  Tests: `test/console/make-teams.test.ts`, `test/runtime/tenancy-check.test.ts`.
- **B-02** (high, framework half): `src/http/app/role-map-policy.ts` + `generatedPolicy(model)` in
  `resource-controller.ts`: a generated resource without a policy file asks the bound `PermissionProvider` (admins always;
  admins only without a provider). Provider filters become `viewScope` conditions only when exact (`true`/`false`/`and`/`or`/
  `eq` on a described column, values strictly typed by `asType`), otherwise narrowed to nothing; every row is still checked
  with `view`. New contract `ResourceCatalog` (`src/contracts/resource-catalog.ts`) bound as `ResourceCatalogToken`
  (`src/http/app/resource-catalog.ts`). Tests: `test/http/role-map-policy.test.ts` (incl. a property test: conditions never
  admit a row the filter rejects), `test/database/orm/role-map-policy.test.ts` on all four engines (owner, member, admin,
  no provider, narrowed filter, catalog descriptions).
- **B-03**: `make:policy` writes a team-role policy for a team table (`--template team`; `currentTeam`, `hasTeamRole` in
  `src/auth/gate.ts`, exported). Found and fixed on the way: `isTeamTable` read the stub's own comment (`{ global: true }`).
- **B-04**: the seeder stub of a team table skips on `migrate` with the `db:seed --class … --tenant <team id>` command; an
  end-to-end test seeds one team and skips the second run.
- **B-10**: deliberately NOT a new issue code. A hidden column a client writes stays `unknown_field`, identical to an
  unknown name (no oracle for hidden column names; the same rule as `include_not_allowed`); the app logs one warning per
  column with how to set it (`src/validation/from-metadata.ts`). The WIP's `hidden_field` code and catalog entry were removed.
- **B-14** (framework half): `src/database/access-errors.ts`: PostgreSQL 42501, MySQL/MariaDB 1044/1142/1143/1227 in
  `migrate`, `migrate:*` and `db:seed` become `DatabaseAccessError` (`database_permission_denied`, exit 5) with the GRANT
  to run and the `DB_MIGRATION_USERNAME` alternative. Tests: `test/database/access-errors.test.ts`, real servers in
  `test/runtime/database-permissions.test.ts` (PG without CONNECT, then without CREATE on `public`; MySQL/MariaDB user
  without rights).
- Docs: `docs/crud-api.md` (role-map fallback, hidden columns), `docs/database.md` (teams generators, GRANT hint), README.

## Review fixes (20 Dec, after the security review of 0e8f12f; neutral summary, details in the hub's private file)
Same branch, version stays 0.5.6 (CHANGELOG entry rewritten). Commits 4c51fe2, 2b3caf9, 45cee28.
- **Related checks** (`resource-controller.ts`: include, pivot parent, written FK): the related model's policy is resolved
  as boot resolves it, from the controller that serves it (explicit `policy` ?? `app/policies` ?? `fallbackPolicy()`),
  through a lazily built map bound as `ServedPoliciesToken` (`src/http/app/served-policies.ts`, `application.ts`
  `#collectServedPolicies`); a model no route serves → `app/policies` ?? `ADMIN_ONLY`; two controllers with different
  policies → `ADMIN_ONLY`. Test: `test/database/orm/related-policies.test.ts` (inline policy, stub `fallbackPolicy`, no route;
  member denied include / FK / attach / detach; admin allowed).
- **B-02 is opt-in** (coordinator decision for 0.5.x): default `generatedResources: 'admin-only'` (as 0.5.5);
  `generatedResources: 'role-map'` in `config/auth.ts` turns the role map on (`src/http/app/generated-resources.ts`, boot
  error `invalid_generated_resources` for any other value). `node strut permissions` lists per role (platform / in a team)
  what the opt-in would open (`roleMapExposure` in `src/console/commands/app/inspect.ts`). `doctor` was not changed: the
  permissions command is where the report lives.
- **B-01 refusal scope** (coordinator decision): only tables a pending migration makes unscopable are refused; a table
  already migrated without the column warns with the fix and never blocks; fresh/refresh check all; rollback never.
- **make:policy team template**: only when the create migration is found and has `t.tenant(`; view/update/delete and the
  list scope also require the row's tenant column to equal `currentTeam(user)` (fails closed without the column).
- **Role-map policy**: a table the catalog can't describe → admins only, provider never asked; the actor passed to the
  provider holds contract fields only; a resource name two tables share → undescribed + boot warning.
- **GRANT hints**: PostgreSQL runtime role → lead with `DB_MIGRATION_USERNAME`, only `CONNECT` offered; schema `CREATE`
  / ownership only for the migration role (also when set by `DB_MIGRATION_URL`). MySQL/MariaDB → the migration privilege set
  for the account the server named; no statement when a name needs escaping.
- `hasTeamRole` TSDoc states its reliance on the identity layer's team roles.

## Follow-up review fixes (20 Dec, after 12f276c; neutral summary, details in the hub's private file)
Commits 5f50adb, 9be59ef, 630b7b2, 7fea297, b54f036. Version stays 0.5.6.
- **N-1** related checks: a model with any serving route behind a route gate (`can:`, or the role-style aliases in
  `ROUTE_GATE_ALIASES`, `served-policies.ts`) is admins only in include / FK / pivot checks. Chosen as "any route", which is
  stricter than "every route": a gate on only some actions still can't be replayed. Documented in `docs/crud-api.md` (put the
  rule in the policy). Test: `related-policies.test.ts` variant "route gate" (generated controllers behind `can:billing`).
- **N-2** `runsAsMigrationRole` (`schema-commands.ts`): owner role only when the migration user is named and differs from the
  runtime one. Tests: unit (same username, user-less URL) + real PostgreSQL (`DB_MIGRATION_USERNAME` = app role).
- **N-3** a rejected served-policies build is cleared, so the next check rebuilds it (chosen over an eager boot build, which
  would construct every controller at boot even with a route cache). Test: a controller that fails construction once.
- **N-4** `node strut permissions` reads roles via `readAuthConfig` (config tree first, else `config/auth.ts`) and prints
  "roles not found"; `--json` gains `rolesFound`.
- **N-5** docs: includes check the target model's policy; `indexConstraints()` is not a security boundary.
- **N-6** MySQL/MariaDB GRANT: `_` / `%` in the database name escaped; app's own account → DB_MIGRATION_* advice first.
  Real MySQL/MariaDB test runs the escaped statement and migrates.
- **N-7** resource catalog memoized per schema registration and tenant column.
- **Info** `make:model --no-migration` → default policy template.

## RFC notes (public surface widened; needs an RFC / RFC-0003 + docs/17 entry)
- New contract `ResourceCatalog` / `ResourceDescription` / `ResourceColumnType` (`/contracts`) and token
  `ResourceCatalogToken` (`/core`, `strutvane.resources`): a container-token connection, so hub `docs/17` needs a row.
- New error codes: `database_permission_denied` (`DatabaseAccessError`), issue code `tenant_column_missing`.
- New root exports `currentTeam`, `hasTeamRole` (`roleMapPolicy` stays internal); new CLI
  flags `make:migration --global`, `make:model --no-tenant`, `make:policy --template team`.
- New `config/auth.ts` key `generatedResources: 'admin-only' | 'role-map'` and boot error code
  `invalid_generated_resources`; internal tokens `GeneratedResourcesToken` (`strutvane.generatedResources`) and
  `ServedPoliciesToken` (`strutvane.servedPolicies`) are not exported from a public entry. `policyStub` (console make)
  takes a 4th `{ tenantColumn }` argument. `node strut permissions --json` gains `exposure`, `access` and `rolesFound`.
- New exports in `src/http/app/served-policies.ts` (`ROUTE_GATE_ALIASES`, `isRouteGate`) and `readAuthConfig`
  (`generated-resources.ts`): internal modules, not in a public entry.

## Not in this branch (other repos / later)
- **auth** must consume `ResourceCatalogToken` to build its role-map `schemas` (`tenantId` / `ownerId`); until then a
  teams app's tenant-wildcard and `{ own: true }` grants still fail closed for generated resources (B-02 end to end).
- **create-strutvane**: the installer half of B-14 (its own-server check output).
- Framework items from the same report not taken here: B-11 (private file), B-12, B-18, B-23's `node strut setup` part, B-26.

## Gate (20 Dec, after the follow-up fixes, at b54f036; the coordinator runs it 3x)
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL, MySQL 8.4, MariaDB 11.4;
prefix `fwteams-gate3`): **exit 0**. 348/348 files, 7,271 passed, 39 skipped; coverage 96.13 / 90.81 / 96.89 / 97.31; build
and dist smoke OK. No worker crash this run. No `fwteams*` containers or volumes left. (After it only NEXT.md and CHANGELOG
text changed.)

## Earlier gate (20 Dec, after the first review fixes, at 45cee28)
`npm run ci` once through the slot runner with `STRUTVANE_TEST_DOCKER=require` (real PostgreSQL, MySQL 8.4, MariaDB 11.4;
prefix `fwteams-gate2`): lint and typecheck clean; tests 347/348 files passed, 7,255 passed, 39 skipped, 0 failed; coverage
96.11 / 90.75 / 96.88 / 97.31. **Exit 1** from one vitest error: the fork worker running `test/http/request-timeout.test.ts`
died with a native crash (exit code 3221225477, 0xC0000005) under load, before reporting. That file alone: 5/5 passed.
The build and dist smoke (skipped by the stopped gate) were then run alone: OK. Not a clean single run, so the coordinator's
3x is the evidence. Earlier, at 0e8f12f: exit 0, 7,227 passed. New/changed real-server files alone (`database-permissions`,
ORM `related-policies`, ORM `role-map-policy`): 43/43. No `fwteams*` containers or volumes left.

## How to verify
`STRUTVANE_TEST_CONTAINER_PREFIX=fwteams-t STRUTVANE_TEST_DOCKER=require npx vitest run test/runtime/database-permissions.test.ts test/database/orm/related-policies.test.ts test/database/orm/role-map-policy.test.ts test/database/access-errors.test.ts test/commands/app-inspect.test.ts test/database/orm/resource-crud.test.ts test/http/role-map-policy.test.ts test/console/make-teams.test.ts test/runtime/tenancy-check.test.ts`, then `npm ci && npm run ci`.

---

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
