# release/0.3: framework 0.3 integration (queues + mail/notifications + scheduler + cache)

## Finished (2026-12-01, account A, agent session)
- **`origin/main` 8feaabe (0.2.0-next.5, PR #12 acceptance fixes) merged in**, no-ff. Only
  conflict: this file (both sides kept; the fix/acceptance-blockers notes follow below). The
  stricter CSRF check (token always required) broke no 0.3 test; nothing was weakened.
  `package.json` is 0.2.0-next.5; the 0.3 changesets stay pending (`changeset version` not run).
- The app restart killed the previous run; the coordinator saved the work as WIP 1f3bdd4.
- **Feature interaction, reviewed and finished** (on top of the WIP f3a080c):
  - Queued notifications run on the app queue: `src/foundation/queued-notifications.ts` binds
    `NotificationQueueToken` at kernel boot (after providers registered, so a provider's own
    binding wins) and registers the job `strutvane.notification.send`; the worker hands the
    payload to `deliverQueued()` (registered types only, same id, tenant/locale restored).
    **Fixed:** the binding passed `afterCommit: false` explicitly, which overrode a queue
    connection configured with `afterCommit: true` (a job pushed inside the transaction, e.g. to
    Redis, for data that may still roll back). Now `afterCommit` is passed only when `true`; the
    connection default decides otherwise (test proves it fails with the old code).
  - New tests in `test/commands/queued-notifications.test.ts`: class queue + delay honoured (test
    clock), the connection's `afterCommit` default kept, a worker never builds an unregistered
    type (job fails, nothing delivered), plus the WIP's two tests.
  - Scheduled jobs: `schedule.job(Job.with(data))` dispatches through the app queue
    (`test/schedule/queue-jobs.test.ts`); refused payloads fail the task. The scheduler does not
    use cache locks (it has its own `ScheduleLockStore`), so there is no cache interaction to wire.
  - Queued mailables: kept as the WIP simplified them (not bound by the framework; a mailable
    registry needs mail RFC-0007). Stale "bound by the 0.3 queue module" texts fixed in
    `mail/contract.ts`, `facades/mail.ts`, `notifications/queue.ts`, the manager hint and the
    `mail` / `notifications` changesets.
- **Integration bugs the gate found and fixed:**
  - Empty `QUEUE_CONNECTION=` (or blank `default`) stopped boot with `queue_connection_unknown ""`,
    breaking #132's "an empty key never breaks boot" (`app-connections.test.ts`). Now empty =
    unset (`src/queue/config.ts`, test in `test/commands/queue.test.ts`).
  - `schedule-process.test.ts` on PostgreSQL ran `APP_ENV=production` as the `postgres`
    superuser, which main's #132 runtime-role check refuses (`schedule_locks_unavailable`). The
    check stays; the test takes the documented opt-out `DB_UNSAFE_PRIVILEGED_ROLE=true`.
- **Secrets scan:** the 11 credential-like URLs this branch adds (mail settings/tests,
  notification tests, `queue/stores.ts`, `queue/hardening.test.ts`) now carry
  `// trufflehog:ignore`. **But** the unmarked lines also exist in the merged commits 3448f2a
  (v2/mail), 50420d5 (notifications fixes) and 3ff0241 (v2/queues), and the PR scan reads every
  commit: open the PR from a squashed branch (as auth#8 → #9) or expect the scan to fail.
- **Storage test made deterministic:** `test/storage/local-sidecar.test.ts` left a served
  response body unread, so its file handle stayed open and Windows refused the overwrite's rename
  (EPERM) once in a gate run. The test now cancels the bodies; `src/storage` is unchanged (same
  as main). Open question: overwriting a file on Windows while a download of it is still
  streaming fails with EPERM (a production edge, from 0.2's local disk).

## Results (2026-12-01, on the merge of origin/main 8feaabe)
Windows 11, Node 24.21.0, npm 11.19.0, Docker running (PostgreSQL, MySQL, MariaDB, Mailpit
suites ran; no "(skipped: …)" titles; no test containers left). `npm ci` exit 0, then
`STRUTVANE_TEST_DOCKER=require npm run ci` 3× in a row, all exit 0 (lint, tsc, tests + coverage,
tsdown, dist smoke) *(agent-reported until the coordinator re-runs it)*:

| run | tests | coverage (stmts / branches / funcs / lines) | time |
|---|---|---|---|
| 1 | 5,724 passed / 26 skipped (294 files) | 96.29 / 90.87 / 97.04 / 97.39 | 356 s |
| 2 | 5,724 passed / 26 skipped | 96.29 / 90.88 / 97.04 / 97.39 | 313 s |
| 3 | 5,724 passed / 26 skipped | 96.29 / 90.87 / 97.04 / 97.38 | 338 s |

Earlier attempts (before the main merge) failed on: the two real integration bugs above (fixed),
MySQL/MariaDB admin connections timing out in the test helper under machine load (another job
was running; re-run green), and the storage EPERM flake (fixed in the test).

## Open items
1. Hub RFCs: mail (RFC-0007, incl. a mailable registry so `Mail.queue()` can run on the
   framework queue), notifications (RFC-0008), cache.
2. Scheduler lock-store decision: the scheduler uses its own `schedule_locks` table
   (`ScheduleLockStore`, same shape as the queue's `QueueLockStore`); whether the default should
   be the queue's store, the cache's locks or Redis is undecided.
3. The 0.3 version line (lead's decision; `changeset version` not run).
4. queue-dashboard's `@strutvane/framework` peer range must move to the version this ships as.
5. PR secrets scan: unmarked fake credential URLs live in the merged commits 3448f2a, 50420d5
   and 3ff0241 (marked now in later commits); open the PR from a squashed branch or the scan
   will likely fail.
6. `src/core/errors/legacy-codes.ts` warns "Uppercase codes stop being accepted in 0.3": that
   breaking change is not done on this branch (decide before tagging 0.3).
7. Hub doc 18 §5.2 vs doc 12 on CSRF (from fix/acceptance-blockers, below).
8. PR `release/0.3` → `main` (PR-only); wait for all checks incl. macOS before merging.

## Where it stopped before (2026-11-30 ~20:45 IST, stopped by the lead)
- Branch from `origin/main` 606e977 (= 0.2.0-next.4). Merged, no-ff, in order: `v2/queues` (56fb023), `v2/mail` incl. notifications + review fixes (801ddb2), `v2/scheduler` (473e112), `v2/cache` incl. review fixes (b8882f3). Conflicts were resolved by the integration agent keeping both sides.
- **Uncommitted at the stop, committed as WIP:** feature-interaction work: `src/foundation/queued-notifications.ts` (notifications through the queue), changes in `application.ts`, `mail/contract.ts`, `mail/manager.ts`, `notifications/queue.ts`, `test/cache/pruning.test.ts`, README, new tests `test/commands/queued-notifications.test.ts`, `test/schedule/queue-jobs.test.ts`, changeset `release-0-3-integration.md`.
- **Not verified:** the gate was running when the lead said stop; no result recorded. Treat this branch as untested.

(Its "Next" list is done above; the open items replace it.)

---

# fix/acceptance-blockers: defects from the 2026-12-01 acceptance run (0.2.0-next.5)

Branch `fix/acceptance-blockers` from `origin/main` 606e977 (= 0.2.0-next.4), worktree
`C:\personal_projects\strutvane\packages\_work\fw-acc`. Report with repro steps:
`packages/_work/_acceptance/ACCEPTANCE-2026-12-01.md` (app in `_acceptance/acc-app`).
Version bumped to **0.2.0-next.5** (`npx changeset version`; changesets in `.changeset/pre/`).
Not merged, no PR (the coordinator merges after verifying the gate 3×).

## Done (each with a test that fails on next.4)
- **F-01** `linkApiRoutes()` (`src/runtime/resource-generation.ts`) now detects a real, used
  `import … from './resources.gen.ts'` in comment-free code (`src/support/source-text.ts`
  `withoutComments`), not the text `resources.gen`; edits are placed by offsets in the
  comment-free copy. An existing but unlinked generated file prints the two lines on every
  migrate (`unlinked`). Tests: `test/runtime/resource-generation.test.ts` (skeleton's real
  `routes/api.ts`, verbatim), `test/support/source-text.test.ts` (class + fuzz).
- **F-02** `Application.#collectManifestResources` uses controller policy → app/policies →
  `fallbackPolicy()` (ADMIN_ONLY), the controller's own order. Test: the generated-routes test
  asserts admin sees the resource, member and guest see nothing.
- **F-05** SQLite rebuilds of referenced tables are no longer refused (`src/schema/ddl/ddl.ts`);
  the migrator runs any rebuild with `PRAGMA foreign_keys = OFF` outside the transaction,
  `PRAGMA foreign_key_check` inside (fail closed), foreign keys back on, on a pinned session
  (`ddlTransaction` in `src/migrations/runner.ts`). Test: `test/migrations/v2/referenced-rebuild.test.ts`
  (the report's migrations, every engine; RESTRICT/CASCADE/SET NULL children + self reference;
  broken reference rolls back).
- **F-06 / F-15** generated validation bounds decimals (precision/scale, `too_big`) and
  `t.integer()` (±2^31); ORM casts refuse the same (`CastError`); new `ValueViolationError`
  maps CHECK / out-of-range / too-long engine errors to 422. Tests: `test/database/orm/resource-crud.test.ts`
  ("values a column cannot hold", every engine), `test/database/orm/casts-range.test.ts`,
  `test/http/orm-errors.test.ts`.
- **F-07** the CSRF token is required for every unsafe cookie request (`src/http/csrf.ts`); fetch
  metadata / Origin is an extra refusing layer. Finding: the acceptance script's "no Origin"
  cases actually sent the default same Origin (client.mjs merges `origin: BASE` first); a real
  no-Origin request was already refused. The real gap was "same Origin, no/wrong token" passing,
  which blueprint §5.2 allowed and the security model (doc 12) did not. Tests:
  `test/app/protections.test.ts` (whole class, json + form), `test/http/csrf.test.ts`.
- **F-08** (coordinator) manifest fields carry literal column defaults as `schema.default`
  (`src/http/app/manifest.ts`). Test: `test/app/manifest.test.ts` against the acceptance app's
  real resources.json (`test/app/fixtures/acceptance/resources.json`).
- **add channel** (coordinator) `releaseChannel()` maps `next` to `latest` like the release
  script (decision #131), so `node strut add redis` installs `@strutvane/redis`. Tests updated in
  `test/console/{units,packages,commands}.test.ts`.
- **F-09** `make:policy` default keeps the admin `before()`; readonly is read-only for everyone.
  **F-10** the registry accepts class policies. **F-12** `warehouses` → `Warehouse`.

## Results
Windows 11, Node 24.21.0, npm 11.19.0, Docker running (PostgreSQL, MySQL, MariaDB suites ran:
no "skipped:" titles). `npm ci` exit 0, then `STRUTVANE_TEST_DOCKER=require npm run ci` 3× in a
row, all exit 0 *(agent-reported until the coordinator re-runs it)*:

| run | tests | coverage (stmts / branches / funcs / lines) | time |
|---|---|---|---|
| 1 | 4,428 passed / 18 skipped (240 files) | 96.22 / 90.51 / 97.18 / 97.35 | 276 s |
| 2 | 4,428 passed / 18 skipped | 96.23 / 90.55 / 97.20 / 97.35 | 364 s |
| 3 | 4,428 passed / 18 skipped | 96.23 / 90.55 / 97.20 / 97.35 | 294 s |

An earlier attempt failed once on a real test (`test/schema/tenancy.test.ts` still expected the
old SQLite rebuild refusal); fixed before the three green runs. No load timeouts seen.

## Left / follow-ups
- The `strutvane` launcher package (npx repo) has its own copy of the release-channel rule
  (`launcher.ts`); it needs the same `next` → `latest` change there (other repo).
- Hub docs disagree on CSRF: blueprint §5.2 (doc 18) says "same-origin `Sec-Fetch-Site`, an
  exact `Origin`, or a session-bound token"; doc 12 says tokens for unsafe methods. This branch
  follows doc 12; doc 18 §5.2 needs an update (hub, ADR or decision entry).
- Auth and other add-ons that relied on same-origin headers instead of the token in their own
  tests should be re-run against 0.2.0-next.5 before release.
- Not done: hasMany relation fields in the manifest (optional), F-03/F-04/F-08 UI side,
  F-11, F-13, F-14, F-16..F-27. The manifest still offers `restore: false` (no resource route).


---

# v2/app-runtime: a generated app runs end to end (demo acceptance blockers)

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

# v2/env-connections: every `.env` key, several databases, connection safety (CONSISTENCY #132)

Branch `v2/env-connections` (worktree `strutvane-work/fw-env`), head 46f7def plus **uncommitted
work** (2026-11-27: the office git identity was active, so the lead asked for no commits, pushes
or `gh` today). Based on the older `v2/gaps` b0de9ca, which is now in framework `main` (79d5b78,
0.2.0-next.2); **not rebased or merged** yet (that needs commits). Spec: hub
`spikes/CONSISTENCY-2026-11-15.md` #132, hub `docs/rfcs/0007-database-connections.md` (Draft),
ADR-0007 rule 4.

## Done

### Committed before today (28290f6, 0631fc9, 07723e0, WIP 46f7def)
- `config/database.ts` → `connections`: each extra connection reads `DB_<NAME>_*` (config wins
  over `.env`; `password`/`url` only from `.env`, `secret_in_config` otherwise;
  `DB_<NAME>_TEST_DATABASE` under `APP_ENV=testing`).
- `DatabaseManager` / `DatabaseManagerToken`: lazy, checked on first use (never at boot), one
  connection per name, closed on shutdown, not cached when configuration fails.
- ORM: `db.connection(name?)`, `connectionNamed`, `runWithConnections`, `useConnection(c, name)`,
  `forgetConnection`; model option `connection`; `Model.on(name)`.
- CLI: `--database=<name>` on migrate, migrate:status, rollback, reset, refresh, fresh, db:seed.
- Tests on SQLite, PGlite, MySQL 8.4, MariaDB 11.4, PostgreSQL 18; README; changeset
  `named-database-connections.md` (minor).

### Uncommitted (2026-11-27), finishing the WIP "connection settings"
1. **Empty keys never break boot; first use names the key.** The default connection now fails its
   first use with `invalid_database_config` (a `BootError` whose hint lists every key), like the
   extra ones (`database_not_configured`, `unknown_connection`, `invalid_connection_name`,
   `secret_in_config`). Settings are read with the app's `APP_ENV` (passed explicitly; the CLI uses
   `--env`/`APP_ENV`).
2. **TLS per connection** (`src/database/config.ts`): a server on this machine (`localhost`,
   `127.x`, `::1`, a socket, a URL without a host) may use any mode, so local Docker
   `DB_SSLMODE=disable` keeps working. In production (`APP_ENV=production` or unset) a server on
   another machine defaults to `verify-full`; `disable`/`prefer` are refused unless
   `DB_UNSAFE_NO_TLS=true` (`DB_<NAME>_UNSAFE_NO_TLS`). Outside production the mode is used as
   configured, except `prefer` to another machine, which means `require` (Node drivers can't fall
   back, so `prefer` would otherwise silently be plaintext; local hosts and Docker `disable` are
   unaffected). URL `sslmode`/`ssl-mode`/`ssl` become the mode and are removed from the URL; other
   `ssl*` URL parameters are refused (`DB_SSL_CA` is the one way). Whether a URL's server is on
   this machine is decided from every endpoint the driver would use: the host part and any
   `host`/`hostaddr`/`socketPath` query parameter (so `postgres://u@localhost/app?host=remote`
   counts as remote). Opt-out flags accept only `true`/`1`/`false`/`0`/empty.
3. **Owner credentials for migrations**: `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` +
   `DB_MIGRATION_PASSWORD` (`DB_<NAME>_MIGRATION_*`), used by `migrate`, `migrate:status`,
   `migrate:rollback/reset/refresh/fresh` and `db:seed` (`migrationSettings()`;
   `src/runtime/schema-commands.ts` → `commandDatabase`). The migration URL gets the TLS rules
   for its own host and may not carry TLS parameters; a password without a user is refused.
4. **PostgreSQL runtime role** (`src/database/runtime-role.ts` reads the catalog;
   `src/foundation/database-safety.ts` decides): when a connection opens (lazy driver
   `afterOpen`, before its first statement) a role that is a superuser, has the role attribute
   that exempts it from row-level security, is a member of a role with either (it can `SET ROLE`
   to it), or owns (or is a member of the owner of) a tenant table with the app's tenant column
   is refused in production with `privileged_database_role` (hint names the connection's own
   keys), unless `DB_UNSAFE_PRIVILEGED_ROLE=true`; elsewhere one warning per open in the app log.
   A refused engine is closed and the next statement opens and checks again (lazy-driver fix).
   Applies to the default and every named connection.
5. **`tenancyAudit(db, { column })`** (`src/migrations/rls.ts`): the tenant column is a parameter
   (`team_id` works; default `tenant_id`), ownership counts role membership (`MEMBER`), and
   `auditConnection(connection)` adapts an ORM connection.
6. **`node strut security:check`** adds, per connection: `database:<name>` (bad settings fail;
   an unconfigured extra connection is skipped), `database-tls:<name>` (mode and host; plaintext
   to another machine fails in production unless accepted, warns otherwise; `require` warns),
   `database-migration-tls:<name>` (the same for the owner URL, when set), `database-role:<name>` and `tenancy:<name>` (PostgreSQL; connects once; unreachable = warning).
   `--offline` skips the server checks. **`doctor` is unchanged on purpose:** it is the static
   project check in `src/console` (layering: console may use only contracts/core/devkit, and its
   own header assigns database checks to framework commands); `security:check` is that command.
7. Connection names whose keys would overlap are refused: `migration`, `test`, and
   `<name>_migration` / `<name>_test` next to a declared `<name>`.
8. Exports: `migrationSettings`, `tlsReport`, `isLoopbackHost`, `inspectRuntimeRole`,
   `runtimeRoleReasons` + types (`/database`); `auditConnection`, `AuditDatabase`,
   `TenancyAuditOptions` (root). README ("Connection safety, per connection"; tenancyAudit line),
   changeset `.changeset/database-connection-safety.md` (minor).

### Tests added
- `test/database/connection-safety.test.ts` (no server): TLS matrix host (9 kinds) × APP_ENV (5)
  × DB_SSLMODE (6) = 390 cases (incl. `host`/`hostaddr` URL parameters and host lists), URL TLS parameters, opt-out flags, owner credentials, the default
  connection's error, overlapping names, `inspectRuntimeRole`, `runtimeRoleGuard` (production
  refuses superuser/owner/member of a privileged role, warns locally, accepted with the flag, catalog error destroys the
  session, lazy driver closes a refused engine and re-checks), `databaseFindings` on fakes.
- `test/database/orm/app-safety.test.ts` (real PostgreSQL 18, roles and databases created per run
  and dropped): migrate with `DB_MIGRATION_URL` and `DB_REPORTS_MIGRATION_URL` → tables owned by
  the owner role, runtime role owns nothing; production runs as the runtime role on both
  connections; superuser / RLS-exempt role / owner / member of the RLS-exempt role each refused
  in production, warned locally, accepted with the flag; the extra connection's error names `DB_REPORTS_*`; `tenancyAudit` with `team_id`
  (runtime role clean, owner flagged, `NO FORCE` flagged); `security:check` findings per
  connection; `DB_SSLMODE=disable` to 127.0.0.1 in production.

## Results (2026-11-27, Windows 11, Node 24.21.0, npm 11.19.0, Docker Desktop; agent-reported)
- `npm ci`, then `STRUTVANE_TEST_DOCKER=require npm run ci` **3x in a row on the final code, all
  exit 0** (real MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in uniquely named containers, removed
  after): each 198 test files, **3,713 passed / 17 skipped**, no unhandled rejections; coverage
  (stmts/branches/funcs/lines) run 1 96.37/90.76/97.15/97.36, run 2 96.38/90.77/97.15/97.36,
  run 3 96.37/90.75/97.15/97.36 (all above the 90/90/85/90 thresholds). Biome: 3 warnings, all in untouched
  files (unchanged from before).
- An earlier full run on the first version of this diff was also green (3,589 passed); the
  review fixes came after it, so it is not counted.
- `check-code-rules`, `check-deps`: pass. `npm pack` → 191 files, `check-package`: OK.
  publint 0.3.25 `--strict`: all good. attw 0.18.5 `--profile esm-only`: all green.
  `npm audit --omit=dev --audit-level=high`: exit 0 (4 moderate, unchanged from `main`).
- Failures along the way (all fixed, none weakened): a superuser listed every table as "owned"
  (pg counts a superuser as a member of every role; now only the attributes are named); the gate
  was stopped once mid-run to apply the review fixes (its orphaned vitest workers and that run's
  containers were removed).

## Review (strutvane-ecosystem-guardian, read-only, on the first version of this diff)
Fixed: a URL `host` parameter counted as local (now every endpoint decides); `prefer` outside
production to another machine was plaintext (now `require`); membership in a privileged role was
not reported (now `can SET ROLE to …`); the owner URL's TLS was not in `security:check` (now
`database-migration-tls:<name>`); TSDoc gaps; a certificate-parameter message named a key that
does not exist. Layering, error model, `console.*`/`any`/non-null, secrets, cleanup: no findings.
Not changed (noted): after a refusal in production every statement opens a new pool and reads
the catalog again (no backoff); a refusal is a configuration error, so this was left simple.

## Half-done / not done
- Nothing half-done in the code. Not committed (see top).
- Not rebased onto framework `main` 79d5b78 (expected conflicts: README, NEXT.md, maybe
  `src/foundation/application.ts`).

## Next
1. When the personal identity is back (`node scripts/identity-check.mjs` OK): commit by path on
   `v2/env-connections` (suggested: `feat(database): connection safety per connection (TLS,
   runtime role, owner for migrations)`), signed off; rebase or merge onto `main`; re-run the
   gate 3x; push; review with the security-reviewer agent.
2. Hub: RFC-0007 to Accepted with these keys; integration map §3 row for `DatabaseManagerToken`;
   docs/12 note that the runtime role is checked at connect time.
3. Skeleton (not this repo): `.env.example` and `config/database.ts` must list the keys below.
4. Installer (`src/templates/env.ts`, not this repo): the same keys; generated secrets only in
   `.env`. Docker mode keeps `DB_SSLMODE=disable` (works: local/testing are not production). The
   opt-in production Dockerfile/compose with host `db` needs TLS, or `DB_UNSAFE_NO_TLS=true`
   written explicitly with a comment. For PostgreSQL in Docker, consider an init script creating
   an owner role and a runtime role so local runs show no role warning.
5. Later (not in #132): per-connection migration folders (`--path`), read replicas.

### Keys the skeleton `.env.example` and installer `env.ts` must list
Secrets empty in `.env.example`: `*_PASSWORD`, `*_URL`, `*_MIGRATION_URL`, `*_MIGRATION_PASSWORD`.
- Default: `DB_CONNECTION`, `DB_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_TEST_DATABASE`,
  `DB_USERNAME`, `DB_PASSWORD`, `DB_SOCKET`, `DB_SSLMODE`, `DB_SSL_CA`, `DB_MIGRATION_URL`,
  `DB_MIGRATION_USERNAME`, `DB_MIGRATION_PASSWORD`, `DB_MIGRATION_LOCK_TIMEOUT`,
  `DB_MIGRATION_REPLAY_TIMEOUT`, `DB_UNSAFE_NO_TLS`, `DB_UNSAFE_PRIVILEGED_ROLE`.
- Each extra connection (`MYSQL`, `PGSQL`, `SQLITE`, or the app's own name): `DB_<NAME>_DRIVER`,
  `_URL`, `_HOST`, `_PORT`, `_DATABASE`, `_TEST_DATABASE`, `_USERNAME`, `_PASSWORD`, `_SOCKET`,
  `_SSLMODE`, `_SSL_CA`, `_MIGRATION_URL`, `_MIGRATION_USERNAME`, `_MIGRATION_PASSWORD`,
  `_UNSAFE_NO_TLS`, `_UNSAFE_PRIVILEGED_ROLE`.
- Comments to carry: the `UNSAFE` keys are explicit production opt-outs (leave empty); the
  `MIGRATION_*` keys are the owner role used only by migrate/seed; the runtime role needs
  `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> IN SCHEMA public GRANT SELECT, INSERT, UPDATE,
  DELETE ON TABLES TO <app>` (and `USAGE, SELECT ON SEQUENCES`).

## How to verify
```bash
cd strutvane-work/fw-env
npm ci
npm run ci        # 3x in a row; Docker (Linux containers) for the PostgreSQL/MySQL/MariaDB suites
npx vitest run test/database/orm/resource-access.test.ts test/database/orm/resource-crud.test.ts \
  test/runtime/resource-generation.test.ts test/runtime/dev-seeding.test.ts test/http/orm-errors.test.ts

STRUTVANE_TEST_DOCKER=require npx vitest run test/database/connection-safety.test.ts \
  test/database/orm/app-safety.test.ts test/database/orm/app-connections.test.ts \
  test/database/orm/named-connections.test.ts test/data/rls.test.ts test/commands/security.test.ts
STRUTVANE_TEST_DOCKER=require npm run ci     # 3x in a row
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/*.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/*.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
```

# v2/gaps: what add-ons and the docs agent hit in 0.2.0-next.1

Branch `v2/app-runtime`, cut from `v2/gaps` b0de9ca, with `v2/logging` f3e28b8 **merged** (not
rewritten) and `main` 79d5b78 (0.2.0-next.2) merged in (1d43576), so the changesets already released
sit in `.changeset/pre/`. Head **cd6f01e** (same as `origin/v2/app-runtime`). Evidence for the demo
items: `C:\personal_projects\strutvane-demo\ACCEPTANCE.md`.

## Status (2026-11-27)
- Every demo item below and the hardening items are done, each with tests, all committed at cd6f01e.
- This session changed **no source or test file**: only this NEXT.md (uncommitted, see "Not
  committed"). The gate is green 3x in a row at cd6f01e (3,796 passed each run; numbers below),
  *(agent-reported)* until the coordinator re-runs it.

## Not committed (on purpose)
- The office git identity was active on this machine on 2026-11-27, so the project lead asked for
  no commit, push or `gh` call. **This NEXT.md is the only uncommitted change.** Next session (after
  `node scripts/identity-check.mjs` prints OK in the hub): commit it with
  `git commit -s -m "docs(next): app-runtime gate 3x green, open questions"` and push.

## Done: demo blockers (each with tests that fail on 0.2.0-next.1)
- **FW-1 / FW-2** `dev` and `build` boot `bootstrap/app.ts` (no `strutvane.config.ts` needed); `dev`
  mounts the project's Vite on the app port. `test/runtime/app-runtime.test.ts`.
- **FW-3** `start` serves `dist/web` (static + SPA fallback, caching, page CSP) via
  `Application.serveUi()`; routes and hooks win; API paths stay problem+json. Same file, including
  the demo layout (`apiPrefix: '/api/v1'`, auth routes under `/api/v1/auth`, manifest, UI, one port).
- **FW-6** `GET /.well-known/strutvane.json` from the application (`src/http/app/manifest.ts`):
  resources = `ResourceController` routes under the API base; fields from `.strutvane/resources.json`;
  per-actor capabilities from the API's own policies; nothing for an actor who may do nothing.
  `test/app/manifest.test.ts` (also with `/api/v1`: `app.apiVersion` = `v1`, still at the origin).
- **FW-8** logs to `storage/logs`: merged `v2/logging` (its suites run as their own Vitest project,
  serially, after the framework project).
- **FW-9** maintenance 503 not reported as an error. `test/exceptions/handler.test.ts`.
- **FW-11** `doctor`, `models`, `permissions`, `registry:build` on an application.
  `test/commands/app-inspect.test.ts`.
- **FW-14** `node strut design:use <crisp|vivid>`. Same file.
- **DOCK-2** with no `publicUrl`, request URLs used the bind address, so `0.0.0.0` failed the
  trusted-host check. Request URLs now use loopback for a wildcard bind; the `Host` header is still
  checked against loopback, the `APP_URL` host and `trustedHosts`. The bind comes from `--host`,
  `config('app.host')` or `APP_HOST`. `test/runtime/app-runtime.test.ts` ("DOCK-2").

## Done: hardening (each reproduced red first, then green)
- **Hand-written SQL and tenancy** (18763ef): with tenancy on, `connection.run(sql…)` and `whereRaw`
  naming a tenant table need an active tenant (`tenant_required`; unscopable table:
  `tenant_scope_missing`). Deliberate tenant-free work: `runWithoutTenant(reason, fn)` (exported
  from `/database`, reported to `onUnsafeTenancy` as `kind: 'scope'`), entered by the migration lock,
  `runSeeders` without a tenant, the v2 schema commands and every command in `app.commands`.
  `Application.handle` leaves it, so HTTP requests never inherit it. Tests:
  `test/database/orm/tenancy.test.ts`, `test/database/orm/app-database.test.ts` (SQLite, PGlite,
  MySQL, MariaDB, PostgreSQL), `test/foundation/foundation.test.ts`.
- **CSRF on groupless routes** (f3035dc): `app.addRoutes()` without a group gets `csrf`;
  `.withoutMiddleware('csrf')` opts out and shows in `route:list --security`.
  `test/app/protections.test.ts`.
- **Storage** (e60f293, 4ec741d, d218ca1, feb5f83, cd6f01e): inline only for display-only types,
  stored types are one plain media type (`test/storage/served-type.test.ts`); no XSRF cookie on
  shared-cacheable responses; metadata and partial uploads in `<parent>/.strutvane-disks/<name>/`,
  old in-root folders moved out on first use, tolerant of another process moving them first
  (`test/storage/local-sidecar.test.ts`); default `local` root `storage/app/private`; nested or
  shared local roots refused at boot (`invalid_filesystems_config`); `storage:link` refuses a folder
  with private files, `--force` doesn't override (`test/runtime/app-services.test.ts`,
  `test/commands/storage-link.test.ts`).
- **Value-based log redaction** (26216a3): core's `serializeError` redacts error
  name/message/stack/code and the cause chain. `test/core/logger-value-redaction.test.ts`.
- Changesets: `.changeset/app-runtime.md`, `app-runtime-hardening.md` (minor), `v2-logging.md`.
  `changeset version` NOT run (release time only).

## Results (2026-11-27, Windows 11, Node 24.21.0, npm 11.19.0, Docker Desktop 29.8.2 Linux engine)
All at cd6f01e after a plain `npm ci`. *(agent-reported until the coordinator re-runs them)*
- `npm run ci` (biome → tsc → vitest + coverage → tsdown → dist smoke):
  - run 1: exit 0, **228 files, 3,796 passed, 18 skipped**, 643 s; coverage
    96.40 / 90.88 / 97.24 / 97.48 (statements / branches / functions / lines; floor 90/90/85/90).
  - run 2: exit 0, **228 files, 3,796 passed, 18 skipped**, 461 s; coverage
    96.40 / 90.89 / 97.24 / 97.48.
  - run 3: exit 0, **228 files, 3,796 passed, 18 skipped**, 766 s; coverage
    96.39 / 90.88 / 97.24 / 97.48.
  - **3 green runs in a row**, 0 failed, no unhandled errors; tsdown build and the dist smoke test
    ("the replay sandbox works from dist/") passed each time.
  - The real-engine suites ran (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in containers named
    `strutvane-fw-test-<engine>-<pid>-<id>`, removed by the global teardown after each run).
  - biome: 0 errors, 3 warnings (`useOptionalChain` suggestions in test code, unchanged).
- `check-code-rules.mjs` OK, `check-deps.mjs` OK.
- `npm pack`: 219 files, 2.0 MB; `check-package.mjs`: "Package contents OK: 219 file(s)".
- publint 0.3.25 `--strict` on the tarball: "All good!".
- attw 0.18.5 `--profile esm-only` on the tarball: exit 0 (every subpath 🟢 for node16-ESM and
  bundler; node10 / node16-CJS ignored by the profile).
- `npm audit --omit=dev --audit-level=high`: exit 0; 4 moderate (esbuild ≤0.24.2's dev server via
  drizzle-kit → @esbuild-kit), unchanged from `main`.

## Failures and how they were handled
- The 2026-11-25 run 1 had 8 failures, all test timeouts while the CPU sat at 100% (those files
  passed alone, 259/259). On 2026-11-27 run 1 shared the machine with another job's database run
  (two sets of `strutvane-fw-test-*` containers at once, CPU at 100%), and every test passed inside
  the existing 60 s test/hook timeouts. So no test was changed: no timeout raised, no assertion
  touched. If a timeout comes back under load, profile that file alone first
  (`npx vitest run <file> --reporter=verbose`) before giving it a longer, commented timeout.

## Open questions for the project lead
1. **API prefix.** The framework default stays **`/api`** (CONSISTENCY #33). The demo, the DX docs,
   auth's docs and the UI's default `apiUrl` use **`/api/v1`**. `/api/v1` works when configured
   (`withRouting({ apiPrefix: '/api/v1' })`; covered by the FW-3 demo-layout test and the manifest
   test). Decide: (a) keep `/api` as the framework default and have the skeleton set `/api/v1`
   (today's state), or (b) move the default to `/api/v1` (needs an ADR / CONSISTENCY change and a
   changeset). Either way the hub needs a record for "/api/v1 in generated apps".
2. **Paths beside a versioned API base.** With `apiPrefix: '/api/v1'`, the UI excludes only
   `/api/v1/**`, so a `GET /api/anything-else` (for example a UI still configured for `/api`) gets
   `index.html` with 200 instead of a 404 problem; non-GET requests are still 404 problems. This is
   what `test/runtime/dev-ui.test.ts` asserts today (`/api` and `/api/v10` are UI paths). Option:
   when the base ends in `/vN`, also exclude its parent (`/api`). Not changed here: it changes a
   tested contract.
3. **DOCK-1** (Docker on Windows: the ownership check refuses the bind-mounted project). Options:
   1. trust the root when `STRUTVANE_IN_CONTAINER=1` **and** the root is the compose `working_dir`
      (`/app`) **and** the process is not root;
   2. the installer writes `STRUT_UID=0`/`STRUT_GID=0` on Windows hosts (no framework change, but
      the check is off in those containers);
   3. the app on a named volume inside the container (also helps DOCK-3), the bind mount only for
      source sync. Most work, safest.
4. Carried over from `v2/logging` (still open): default output is now
   `storage/logs/strutvane-YYYY-MM-DD.log` instead of JSON on stdout; request logging (one line per
   request, RFC-0004 §1) not ported (framework `http.onResponse` hook or log-viewer?); `log:clear`
   is not marked `destructive`; a `custom` channel fails `config:cache` with `invalid_logging_config`.

## Notes for other repos (what they must change)
- **skeleton** (`packages/skeleton`, checked on `fix/tenant-role-scopes` d2ed748):
  - `template/config/filesystems.ts` still has `local: { root: 'storage/app' }` next to
    `public: { root: 'storage/app/public' }`. With this branch that **stops the boot** with
    `invalid_filesystems_config`. Change it to `root: 'storage/app/private'` and ship
    `template/storage/app/private/.gitignore` (`*` + `!.gitignore`). The sidecar folder
    `storage/app/.strutvane-disks/` is already ignored by `template/storage/app/.gitignore` (`*`).
  - Set `withRouting({ apiPrefix: '/api/v1' })` if the lead keeps option 1(a); `routes/web.ts`
    registers `/` (welcome), which wins over the UI's `/`: drop it with `--ui admin`. Optional
    `host: env.string('APP_HOST', '')` in `config/app.ts`.
- **installer** (`packages/create-strutvane`, checked on `fix/tenant-role-scopes` f261703): two
  commands it uses **exist nowhere** in the framework (grep of `src/` at cd6f01e):
  - `node strut db:prepare --json` is **run** for "your own server" databases
    (`src/steps/database.ts:188`), so that install path fails today;
  - `node strut docker:prod` is **printed** (`src/templates/project.ts:372`,
    `src/templates/workflow-files.ts:146,173`).
  Either the installer stops using them or the framework builds them (`db:prepare` belongs with
  #132 / the env-connections work: roles, TLS; `docker:prod` with ADR-0021).
- **auth / add-ons:** a package route added with `addRoutes()` and no group is now CSRF-checked;
  webhooks and token-only endpoints taking cross-site POSTs need `.withoutMiddleware('csrf')`. Raw
  SQL on tenant tables outside a tenant needs `runWithTenant` or `runWithoutTenant(reason)` (console
  commands already run in one). `install:redis`/`install:files` must come from those packages;
  auth to confirm `install:teams`, `token:create`, `user:password`.
- **ui:** filter operator `null` in resources.json is published as `isNull` + `isNotNull`; only
  call `/auth/tenants` with tenancy (UI-2); the manifest may list zero resources until FW-4/FW-5
  land: show the shell, not an error.
- **FW-13** (`migrate`'s v1 description) left alone: `migrate` belongs to `v2/data-crud`.

## URL contract (framework ↔ ui ↔ auth)
- Manifest: the origin's `/.well-known/strutvane.json`, whatever the API base. `app.apiVersion` is
  the base's version segment (`apiVersionOf`). Resource `path` is relative to the API base.

## Hub follow-ups (the hub owns these files)
- Integration map (docs/17): `runWithoutTenant` (a tenancy scope packages may enter for CLI work);
  from `v2/gaps`: tokens `CacheDriverRegistry`, `RateLimitStore`, `UsedSignatureStore`,
  `PolicyRegistry`, `app.addMessages()`; domain event `<model>.restored`, events delivered after
  commit; devkit `context.app`.
- CONSISTENCY entries: `storage/app/private`, the `/api/v1` demo prefix (open question 1).

## Carried-over follow-ups (not on this branch)
1. Before the generated CRUD API calls the ORM: an allow-list for request-driven `?include=`
   relation names, opt-in totals and an offset cap for `paginate()` (hub `docs/12` §3.2).
2. Commands a provider registers in `register()` are not in the CLI yet; `withCommands()` ones are.
3. Node 24 has no `--allow-net`: the replay sandbox closes the network in-process. Revisit when the
   minimum Node moves.
4. A richer session-driver contract for redis needs an RFC (auth consumes it).

## Next
1. Commit this NEXT.md (identity-check OK first), push.
2. Coordinator: re-run the gate 3x (`npm ci`, `npm run ci`, Docker on), then merge to `main` with
   the other demo branches (`v2/data-crud`, env-connections) in release order; `changeset version`
   at release time; the lead approves the npm release.
3. Lead: answer open questions 1–3; then the skeleton and installer changes above; re-run the demo
   acceptance (`strutvane-demo/acceptance`) and flip the `it.fails` tests that now pass.

## How to verify
```bash
npm ci
npm run ci        # 3x in a row; Docker on for the MySQL/MariaDB/PostgreSQL suites
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/strutvane-framework-0.2.0-next.2.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/strutvane-framework-0.2.0-next.2.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
# the branch's own suites:
npx vitest run test/database/orm/tenancy.test.ts test/database/orm/app-database.test.ts \
  test/app/protections.test.ts test/storage test/commands/storage-link.test.ts \
  test/runtime/app-runtime.test.ts test/runtime/app-services.test.ts test/core/logger-value-redaction.test.ts
```

Real-server suites start uniquely named containers and remove them after.
