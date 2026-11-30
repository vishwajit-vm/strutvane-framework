# v2/data-crud: the generated CRUD API, `migrate` generation, dev seeding, ORM errors as problems

Branch `v2/data-crud` (from `main` b0de9ca; `main` 79d5b78 = 0.2.0-next.2 merged in), worktree
`C:\personal_projects\strutvane-work\fw-crud`. Acceptance items (hub demo
`C:\personal_projects\strutvane-demo\ACCEPTANCE.md`): FW-5, FW-4, FW-7 / SKEL-1, FW-10.
Another branch, `v2/app-runtime` (worktree `fw-runtime`), owns dev/build/start, the manifest
(FW-6), logs, commands, storage and the tenant guard: stay out of those areas here.

## Where it stopped (2026-11-27, account A, agent session)
- Head commit **7e88804** plus **uncommitted** changes (the lead's rule for 2026-11-27: the
  office git identity was active on this machine, so nothing was committed or pushed; the next
  session commits them with the personal identity, after `node scripts/identity-check.mjs` in
  the hub prints `OK`). The last fetched `origin/v2/data-crud` is 8421ebc; whether c887bca..7e88804
  reached GitHub is **not checked** (no fetch today): check with `git ls-remote` before pushing.
- Uncommitted files (commit them together, e.g. `fix(seeding): name the seeder that stopped on an
  ORM error; request-shaped ORM usage errors are 400s`, signed off):
  - new `src/database/seeding/errors.ts` (`SeederError`, `seederFailure`);
  - `src/database/seeding/run.ts`, `src/console/framework/errors.ts`, `src/http/errors.ts`,
    `src/messages.ts`, `src/entries/database.ts`;
  - `test/runtime/dev-seeding.test.ts`, `test/http/orm-errors.test.ts`;
  - `.changeset/migrate-dev-seeding.md`, `.changeset/orm-errors-problems.md`, `README.md`, this file.

## Results (numbers)
All on Windows 11, Node 24.21.0, npm 11.19.0, Docker Desktop (Linux containers) running, so the
PostgreSQL, MySQL and MariaDB suites ran (no "skipped:" titles). *(agent-reported until the
coordinator re-runs them.)*
- Baseline on 7e88804 before today's changes: `npm run ci` green, 3,272 passed / 17 skipped,
  coverage 96.07 / 90.22 / 97.27 / 97.14, 10 min 14 s.
- With today's changes: plain `npm ci` (exit 0), then `npm run ci` **3× in a row, all exit 0**:

  | run | tests | coverage (stmts / branches / funcs / lines) | time |
  |---|---|---|---|
  | 1 | 3,286 passed / 17 skipped | 96.11 / 90.25 / 97.31 / 97.18 | 9 min 59 s |
  | 2 | 3,286 passed / 17 skipped | 96.11 / 90.25 / 97.31 / 97.18 | 7 min 26 s |
  | 3 | 3,286 passed / 17 skipped | 96.11 / 90.24 / 97.31 / 97.18 | 8 min 6 s |

  No unhandled rejections; no timeouts; nothing weakened.
- `check-code-rules` pass, `check-deps` pass, `check-package` "Package contents OK: 189 file(s)",
  publint 0.3.25 `--strict` "All good", attw 0.18.5 `--profile esm-only` exit 0 (only ignored
  resolutions), `npm audit --omit=dev --audit-level=high` exit 0 (4 moderate, unchanged).

## Done (each with tests; the earlier items were each seen failing first)
- **FW-5** ORM models serve `ResourceController` (`src/database/orm/resource.ts`,
  `src/http/app/resource-controller.ts`, `src/auth/gate.ts`), with the authorization controls:
  - `index` ANDs the policy's `viewScope(user)` (the SQL form of `view`) into the query and checks
    each row with `view`; boot stops with `view_scope_missing` for a record-reading `view`
    without one; a `view` hiding its record parameter fails closed (500) at the first list
    (probe record). No `total` when `view` drops rows the scope let through.
  - `store`/`update` write and re-read the row through `view` (+ `update`) in one transaction
    (`ResourceModel.transaction`); a row that left the caller's reach is a 403 and rolled back.
  - client-sent foreign keys must name rows the caller may `view` under the related policy
    (`ResourceModel.reference`, via the model's `belongsTo`); missing and invisible answer
    alike (422 `not_found`); boot stops with `unresolved_reference` for a writable foreign key
    without a relation; `migrate` warns earlier.
  - field-level read rules `readableFields(user)` on lists, single records, includes, and on
    filter/sort/search/fields; includes limited by the related policy's scope and `view`
    (admins-only fallback, like the generated API).
  - Tests: `test/database/orm/resource-access.test.ts` (fast-check property over random policies,
    rows and actors: 25 runs on SQLite, 6 per server engine; boot checks; the generated policies
    booted from the `make:policy` text), `test/database/orm/resource-crud.test.ts` (4 engines).
    Each control was removed once to see the property fail: it did every time (2026-11-25).
  - `make:policy` works in migration-first apps (default / owner / readonly class policies,
    each with `viewScope`).
- **FW-4** `migrate` writes the machine-owned `routes/resources.gen.ts` (checksum first line),
  links it once into `routes/api.ts` (or prints the two lines when `api.ts` has another shape),
  never overwrites a hand-edited file (warning with the way back; CRLF checkouts count as
  unchanged), respects a removed link, an own controller and `static readonly api = false`, and
  prints `registered: API /api/v1/<resource> · UI /<resource> · menu "<Label>"` for each new
  resource with `apiPrefix` read from `bootstrap/app.ts`. Types: `.strutvane/types/models.d.ts`
  (unchanged, already generated). **UI:** `@strutvane/ui` (checked on ui `main` f802ccb, read
  only) reads only the manifest `/.well-known/strutvane.json`; it has no `ui:sync`, `ui.gen.ts`
  or `resources/ui/*.ui.ts` reader, so no per-resource UI file is generated (the blueprint §2.4
  step 5 files would be dead code today). The manifest is built by `v2/app-runtime` from the
  routes a `ResourceController` serves. `test/runtime/resource-generation.test.ts` (including
  "the generated routes serve requests: admins only until a policy exists").
- **FW-7 / SKEL-1** in `APP_ENV=local`, `migrate` runs the seeders `DatabaseSeeder` calls that
  never ran and are not empty, once each, each in its own transaction, recorded in the reserved
  `seeders` table (also by `db:seed`); a failing seeder is rolled back alone and retried next
  time; generated seeders skip a table that already has rows.
  **New today:** a seeder that stops on an ORM error is a `SeederError` (code `seeder_failed`)
  naming the seeder, with the ORM's message and a hint (for a unique violation: skip rows that
  are already there, or `migrate:fresh --seed`); the CLI prints it as the app's problem (exit
  code FAILURE, no "Unexpected error … report the bug"); other errors (a `TypeError` in the
  seeder) pass through unchanged for their stack trace; `migrate`'s warning keeps the ORM's own
  message. Proven on **SQLite, PostgreSQL, MySQL and MariaDB** (`test/runtime/dev-seeding.test.ts`
  "seeding is safe to run again on …": migrate seeds once, a second migrate seeds nothing, a
  second `db:seed` is a `SeederError` with `UniqueViolationError` on `['email']`, rendered without
  "Unexpected error", and the row count and ledger are unchanged).
- **FW-10** ORM errors as problems (`src/http/errors.ts`): unique → 422 `unique` issue on the
  column (409 `conflict` when the engine doesn't name it), on all 4 engines through the CRUD API
  **and** a plain `Customer.create()` route (`resource-crud.test.ts`); reference missing → 422
  `not_found`, in use → 409 `record_in_use`; `ModelNotFoundError` 404, `TenantRequiredError` 403,
  `MassAssignmentError` 422 `unknown_field`, `CastError` 422 `invalid`, `invalid_tenant_id` 400.
  **New today:** every `OrmUsageError` a request value can cause through a hand-written controller
  (`unknown_column`, `invalid_page`, `invalid_page_size`, `invalid_cursor`, `invalid_direction`,
  `invalid_operator`, `invalid_filter`, `too_many_values`, `search_too_long`, `sort_too_long`) is
  a 400 `bad_request` (catalog detail now "a name or a value"); usage errors only app code can
  cause (`no_connection`, `unknown_relation`, `raw_sql_not_template`, …) stay 500 on purpose.
  The ORM's message never reaches the client (asserted per case). `test/http/orm-errors.test.ts`.
- Changesets (minor, pre `next`, `changeset version` NOT run): crud-orm-resources,
  orm-errors-problems, make-policy-v2, migrate-generates-crud, migrate-dev-seeding. README:
  "The generated CRUD API".

## Failures / decisions kept (on purpose)
- `transaction()` stays required on a `ResourceModel` (fail closed: no write without a
  rollback-able re-check).
- `unknown_column` → 400 even when it is a typo in the app's own `viewScope` (the cause, with the
  ORM message, is logged).
- Includable models' policies are not boot-checked: a record-reading `view` without `viewScope`
  there is a 500 at the first include (fail closed).
- A `resources.gen.ts` without the checksum line (only apps generated from this branch's early
  WIP) counts as hand-edited: delete it once and migrate rewrites it.
- `db:seed` (without `--class`) still runs every seeder again, like Laravel; the ledger only
  stops `migrate` from repeating them. A seeder that is not safe to re-run now fails with its
  name and the fix instead of a generic error.
- No end-to-end run against a packed tarball in a real skeleton app was done here; the in-process
  app tests above cover migrate → routes → requests. The demo acceptance re-run waits for both
  branches to be merged.

## What the skeleton must change (SKEL-1, FW-7)
- `template/database/seeders/user.seeder.ts` on skeleton `fix/demo` is already re-runnable
  (looks each sample e-mail up first); keep it. `migrate` seeds once in `local`, so the
  installer's `migrate --seed` can stay (`--seed` records what ran).
- Every hand-written resource policy needs `viewScope()` next to a record-reading `view()`. The
  skeleton's `UserPolicy.view(actor, user)` has none, but `users` is internal (never an auto
  resource), so it boots.
- `bootstrap/app.ts` keeps `apiPrefix: '/api/v1'`: the registered line and the manifest use it.
- **Existing apps (the demo):** policies written by 0.2.0-next.1/next.2 `make:migration` have
  `view(user, _record)` and no `viewScope`, so boot stops with `view_scope_missing` (by design,
  with the fix in the message). Add `viewScope(user) { return user !== null }` to each, or
  regenerate them.

## Merging with v2/app-runtime (checked earlier with `git merge-tree`, not merged)
Conflicts in `NEXT.md`, `src/foundation/application.ts` and `src/database/seeding/run.ts`
(app-runtime wraps seeding in `runWithoutTenant('seeders', …)`; keep that, and use it for the
dry run in `seedersCalledBy` and for `seedPending` too). Today's `run.ts` change is inside
`context.call` (the `seederFailure` wrap) and in `seedPending`'s catch, away from app-runtime's
lines; `src/console/framework/errors.ts` and `src/http/errors.ts` are not touched there.

## Next
1. Hub `node scripts/identity-check.mjs` → `OK`, then commit today's files (list above), signed
   off, and push `v2/data-crud`.
2. Coordinator re-runs the gate 3× (numbers above are agent-reported until then).
3. Merge `v2/app-runtime` and this branch (framework first), resolve the three conflicts, gate 3×.
4. Re-run the demo acceptance (FW-4/5/7/10 and SKEL-1 should flip); add `viewScope` to the demo's
   generated policies first.

## How to verify
```bash
npm ci
npm run ci        # 3x in a row; Docker (Linux containers) for the PostgreSQL/MySQL/MariaDB suites
npx vitest run test/database/orm/resource-access.test.ts test/database/orm/resource-crud.test.ts \
  test/runtime/resource-generation.test.ts test/runtime/dev-seeding.test.ts test/http/orm-errors.test.ts
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/*.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/*.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
```

# v2/gaps: what add-ons and the docs agent hit in 0.2.0-next.1

Branch `v2/gaps` (from `main` 8b896f0, `main` e395315 merged in). Not pushed by the agent; the
coordinator pushes. Evidence: the NEXT.md files of redis, search, social-login, log-viewer,
import-export and health (their `v2/*` branches).

## Done (each with tests that fail on 0.2.0-next.1)
- **A. Extension points** (`test/foundation/extension-points.test.ts`, `test/devkit/app-patcher.test.ts`,
  `test/database/orm/events.test.ts`, app-level event test in `test/database/orm/app-database.test.ts`):
  - root exports: `allows`, `authorize`, `hasAdminRole`, `Policy`, `PolicyDenial`, `PolicyRegistry`
    (+ `registry.allows()`/`authorize()`, deny without a policy), `PolicyRegistryToken`,
    `RateLimitStoreToken`, `UsedSignatureStoreToken`, `MemoryUsedSignatureStore`, `MemoryCacheStore`;
    `AuthUser` was already there. `/testing`: `testClient` (+ `AppTestClient`, `AppTestResponse`).
  - model events `<model>.created/.updated/.deleted/.restored` as **domain events on the app's
    EventBus, after commit** (dropped on rollback), with tenant + actor; `modelEventName()`;
    `afterCommit()` / `Connection.afterCommit()` (`/database`).
  - `app.env(name)` (merged env, readable in `register()`); `app.config()` works there too.
  - `app.addMessages(...catalogs)`: live package layer under app + built-in messages.
  - `CacheDriverRegistryToken` (`extend('redis', factory)`), stores pass their whole entry.
  - devkit `createAppPatcher` / `context.app` for `bootstrap/providers.ts` + `config/index.ts`
    (AST-located, idempotent, reversible, fail-safe with printed manual lines).
- **B. Storage** (`test/storage/public-disk.test.ts`, `test/commands/storage-link.test.ts`):
  `config/filesystems.ts` read at boot, public disks served at their url path (`/storage/...`),
  `node strut storage:link [--force]`. Also fixed: active content with a parametrised/odd-case type
  was served inline by signed links (`isActiveContent`, regression test in `hardening.test.ts`).
- **C. Docs-agent bugs** (`test/commands/docs-agent-bugs.test.ts`, `test/console/make-migration-first.test.ts`):
  `--force-debug` on start/dev, 415 `{expected}`, `route:list` `throttle:60,1`, Schema/Migration/
  Sandbox errors keep their hint in the CLI, `make:model/factory/seeder` write v2 shapes,
  `app.previous_keys: env.optional(...)` unset no longer reads as "undefined".
- **D.** 5 changesets (4 minor, 1 patch; pre `next`, `changeset version` NOT run), README
  ("Storage", "For package authors: extension points").

## Integration-map rows the hub needs (docs/17; describe only, the hub owns the map)
- §3 tokens: `CacheDriverRegistry` (framework; redis adds `redis`), `RateLimitStore` and
  `UsedSignatureStore` (framework default memory/cache; redis may replace), `PolicyRegistry`
  (framework; add-ons such as search read the app's policies), `MessageCatalog` row: packages
  register through `app.addMessages()`.
- §5 domain events: `<model>.created/.updated/.deleted` emitted by the framework already listed; add
  `.restored`, and note they are delivered **after commit** (in-process bus; the outbox is later).
- §6.1 / installers: `context.app` (devkit) edits `bootstrap/providers.ts` and `config/index.ts`.

## Deferred (and why)
- A richer session-driver contract for redis (`read/write/touch/destroy`): not in this brief; needs
  an RFC because auth consumes it.
- Provider-registered commands in the CLI (follow-up 2 below) and request logging (log-viewer's
  proposal): separate work.
- Add-on repos still carry their own patch helpers until they move to `context.app`.

## Gate (2026-11-20, Windows, Node 24, at b5c4317; agent-reported until the coordinator re-runs)
- `npm ci`, then `npm run ci` 3x in a row: each 3,221 passed / 17 skipped, coverage above
  90/90/85/90 (run 1: 96.36/90.74/97.28/97.36), no unhandled rejections.
- An earlier run found an unhandled rejection in the new events test (a test-only race, fixed in
  b5c4317); nothing was weakened.
- check-code-rules, check-deps, pack + check-package (187 files), publint 0.3.25 --strict,
  attw 0.18.5 esm-only: all pass. `npm audit --omit=dev --audit-level=high`: exit 0 (4 moderate,
  esbuild's dev server, unchanged from main).

## Next
- Coordinator: re-run the gate, push, review; `changeset version` only at release time.
- Hub: the integration-map rows above. Add-ons: move their patch helpers to `context.app`, use
  `app.env()`, `app.addMessages()`, `CacheDriverRegistryToken`, model events and `afterCommit()`.

## How to verify
Same as below ("How to verify"): `npm ci`, `npm run ci` 3x, code-rules/deps/package checks,
publint --strict, attw, `npm audit --omit=dev --audit-level=high`.

# v2/merge-0.2: what is left after the merge

`v2/app-core` and `v2/data-layer` merged into one release candidate for `@strutvane/framework`
0.2.0-next.0 (lockstep core train, CONSISTENCY #128). Status and gate evidence: hub `STATE.md`.

## Follow-ups (not in 0.2.0-next.0)
1. Before the generated CRUD API (v2 HTTP layer) calls the ORM: an allow-list for request-driven
   `?include=` relation names, and opt-in totals plus an offset cap for `paginate()` (hub `docs/12`
   §3.2).
2. Commands a service provider registers in `register()` are not in the CLI yet (it would need a
   boot per CLI call); an app's own `withCommands()` commands are.
3. Node 24 has no `--allow-net`: the replay sandbox closes the network with in-process barriers
   there. Revisit when the minimum Node version moves.

## fix/ci-cross-platform (Windows and macOS CI for 0.2.0-next.0)
- **Done:**
  - The real-server global setup (`test/helpers/db-servers.ts`) needs Docker with Linux
    containers. A server that can't start is skipped, with the reason in the test title.
    `STRUTVANE_TEST_DOCKER=require` and Linux CI still fail loudly.
  - `realRoot()` resolves the project root once, which fixes the macOS `/var` → `/private/var`
    failures. Linked-root suites cover this on every OS (a junction on Windows).
  - The idempotency TTL test uses `createTestApp({ clock })`.
  - The Biome reflow tests get 90 s per call.
- **Left:** push the branch, confirm the Windows and macOS CI jobs, then merge into `main`. On
  Windows the real-server suites are skipped by design: GitHub's Windows runners only have
  Windows containers.

## How to verify
```bash
npm ci
npm run ci        # 3x in a row; needs Docker for the MySQL/MariaDB/PostgreSQL suites
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/*.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/*.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
```

## fix/release-0.2 (0.2.0-next.0 release blockers from the skeleton; branched from fix/ci-cross-platform)
Stopped 2026-11-18 at the usage limit; not pushed. Commits: compat 8e88e94, replay timeout 2ec0b7a,
Application database 2cd9d0b, ConfigOf/RoutesOf e937372, then this WIP commit (resources.json).
- **Done (committed, targeted suites green; full gate NOT run yet):**
  1. compat `^0.2.0-next.0`; CLI never refuses itself; hints derive the range from the CLI version
     (`compatRangeFor`); `test/console/compat.test.ts` (verified red on the old range).
  2. Application database: lazy `DatabaseConnectionToken` from config/database.ts over DB_*,
     schema.json + tenancy at boot, `runWithConnection` per request/command, tenant scope per
     request, closed on shutdown. `test/database/orm/app-database.test.ts` green on SQLite,
     PostgreSQL, MySQL, MariaDB; `test/database/lazy-driver.test.ts`, `test/foundation/database.test.ts`.
  4. `ConfigOf`/`RoutesOf` exported; public-entry tsc test (verified red without) + test-d.
  5. `--replay-timeout` / `DB_MIGRATION_REPLAY_TIMEOUT` (1 s..10 min, default 10 s);
     `test/runtime/replay-timeout.test.ts`. Changesets for 1, 2, 4, 5; README updated.
- **Done: 3. resources.json** (WIP 2492d9f + follow-up): `INTERNAL_TABLES` shared with the resource
  controller, model-derived fillable/hidden (`model-options.ts`), real primary key;
  `test/schema/resources-from-models.test.ts` green. **Decision (coordinator, 2026-11-18): `users`
  and `teams` stay on INTERNAL_TABLES (F-01 wins); auth provides its own users screen.** Documented
  in README.
- **Next:** the gate:
  `npm run ci` 3x (≈8.5 min each; baseline was green apart from a failure caused by a mid-run
  edit), once with `STRUTVANE_TEST_DOCKER=off`; code rules, deps, pack + check-package, publint
  --strict, attw esm-only, `npm audit --omit=dev --audit-level=high` (commands in "How to verify"
  above). Skeleton follow-ups: delete its `acceptCompatOnce()` + KNOWN BUG test; regenerate its
  .strutvane (users now internal); add `DB_MIGRATION_REPLAY_TIMEOUT` to its .env.example/config.
