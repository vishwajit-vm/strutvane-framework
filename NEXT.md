# feat/relations-0.4: relations come from the model (RFC-0009, acceptance F-11)

## 2026-12-05 (account A, agent session): done, PR open, not merged
- **What:** `?include=` names and `resources.json` relations are the model's one-line relation methods (`Order.items()` → `items`); `belongsToMany` is listed with its pivot and includable; pure pivot tables get `"pivot": true` + `sidebar.hidden` and are left out of the manifest (API kept). New ORM APIs `Model.relationNames()` and `relation.describe()`. Design: hub `docs/rfcs/0009-model-relations-in-resources.md` (hub PR #16, Draft).
- **Security rule:** a method is a relation only when its source text (file slice for `migrate`, `Function.prototype.toString` at runtime, one shared parser `src/database/orm/relation-methods.ts`) is exactly `return this.<kind>(Model, 'key', …)`. Arguments that evaluate code (`${…}` templates, `this.x`, expressions) are unreadable; the runtime then does not list the method. So no request-chosen method ever runs.
- **Tests:** `test/database/orm/relations-include.test.ts` (HTTP, every engine; failed before the change with `orderItems` vs `items`), `test/database/orm/relation-names.test.ts`, `test/schema/model-relations.test.ts` (parser accept/refuse + 2,000-run fuzz, defaults, readAppModels, generateMetadata, isPurePivot, manifest, migrate output).
- **Gate:** `STRUTVANE_TEST_DOCKER=require npm run ci` 3x green, 5,788 passed / 26 skipped each *(agent-reported)*; coverage 96.34 / 90.94 / 97.07 / 97.44. Logs: `packages/_work/_test-logs/fw-rel04-gate{1,2,3}.log`.
- **Changeset:** `.changeset/relations-from-models.md` (minor). `changeset version` not run.
- **Next:** the lead answers RFC-0009's open questions (manifest omission vs a `ui.navigation` hint; should `migrate` also write hasMany/belongsToMany); coordinator re-runs the gate 3x; PR CI on all OS; merge, version with the 0.4 train.

# release/0.3: framework 0.3 integration (queues + mail/notifications + scheduler + cache)

## STOPPED 2026-12-02 ~15:20 IST at the lead's 13% weekly cap (coordinator)
- Everything below is committed as WIP and pushed (no merge). **Gate status (`STRUTVANE_TEST_DOCKER=require npm run ci`, logs `packages/_work/_test-logs/fw-030-gate-*.log`):** c1 5,743 passed / 26 skipped; c2 the same; c3 5,722 passed / 26 skipped of 5,769 (21 tests not reported: the run did not finish cleanly, check the log); d1 interrupted by the stop. So NOT 3x green yet.
- **Next:** re-run the gate 3x on a quiet machine; then push, wait for all PR checks incl. macOS, mark PR #14 ready, merge (release workflow stages 0.3.0), the lead approves. Then merge the other session's framework `fix/vapt-hardening` (it branches from main).

## 2026-12-02 (account A, agent session): PR #14 made releasable as 0.3.0
Branch `release/0.3-pr` (PR #14), worktree `packages/_work/fw-030`.
- **Merged `origin/main` 030fc5d (0.2.0-next.6, PR #15 e2e-relations)**, no-ff. Only conflict:
  this file (both sections kept). Code, CHANGELOG and package.json merged cleanly.
- **macOS CI failure, root cause:** `test/schedule/scheduler.test.ts` "runs exec() tasks with the
  app as working directory" compared the child's `process.cwd()` with the temp folder as a string.
  On macOS `os.tmpdir()` is under `/var`, a symlink to `/private/var`, and a child's cwd is the
  OS's physical path, so the strings differ (`/private/var/...` vs `/var/...`). Test bug, not a
  scheduler bug (the scheduler passes `cwd: app.basePath` unchanged). **Fix:** compare real paths
  (`realpathSync.native`, case-insensitive on Windows) and a new test runs the task in an app root
  reached through a link (`test/helpers/linked-root.ts`: symlink on POSIX, junction on Windows), so
  the class reproduces on Linux too, not only on macOS.
- **Flaky test found by the gate, fixed:** `test/schedule/runner.test.ts` "does not wait forever
  for pipes a grandchild keeps open" used a 500 ms timeout that had to fire after the child exited;
  under load node's start alone took longer, so `timedOut` was true. `runProcess` got an internal
  `pipeDrainMs` option (default 2 s, unchanged; `runner.ts` is not exported) and the test uses a
  3 s timeout with a 4 s drain window and a 15 s grandchild.
- **Version 0.3.0 (plain 0.x, the lead 2026-12-01):** `npx changeset pre exit`; the 113 consumed
  pre-release changesets in `.changeset/pre/` removed (each one's text was checked to be in
  CHANGELOG.md under a `0.2.0-next.N` heading; changesets 3 would otherwise fold all of them into
  the new entry); `package.json` version set to the pre line's base `0.2.0` before
  `npx changeset version`, because from `0.2.0-next.6` a `minor` changeset gives `0.2.0`
  (`semver.inc('0.2.0-next.6', 'minor')`; tried, it produced 0.2.0), and 0.2.0 is never published.
  Result: **0.3.0**, CHANGELOG `## 0.3.0` with the six 0.3 changesets (all `minor`).
  `strutvane.compat` → `^0.3.0` (the framework's own compat test requires it); lockfile root
  version synced. `.github/scripts/publish-if-new.mjs` (synced, unchanged): `distTagFor('0.3.0')`
  is `latest`, and 0.3.0 > the current `latest` 0.2.0-next.6, so it stages 0.3.0 as `latest`.

### Results (2026-12-02, Windows 11, Node 24.21.0, npm 11.19.0, Docker)
`npm ci` exit 0, then `STRUTVANE_TEST_DOCKER=require npm run ci` *(agent-reported)*:
RESULTS_PLACEHOLDER

### Open items (this branch)
1. Coordinator: re-run the gate, check PR #14 CI (macOS), then mark ready and merge (release
   workflow stages 0.3.0 as `latest`; the lead approves on npmjs.com).
2. Hub RFCs: mail (RFC-0007, incl. a mailable registry so `Mail.queue()` runs on the framework
   queue), notifications (RFC-0008), cache.
3. Scheduler lock store: own `schedule_locks` table today; the queue's store, cache locks or Redis
   as the default is undecided.
4. queue-dashboard: `@strutvane/framework` peer range `^0.2.0-next.0` → `^0.3.0` (its branch
   `v2/queue-dashboard`), and every add-on's `strutvane.compat` / peer range for the 0.3 train.
5. `src/core/errors/legacy-codes.ts` still says "Uppercase codes stop being accepted in 0.3"; that
   breaking change is NOT in 0.3.0. Decide: drop them now or change the text to a later version.
6. Other repos still in changesets pre mode exit at their next release (same `0.2.0` baseline
   step if they want 0.3.0).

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

(The fix/acceptance-blockers notes that followed here are in `git show 8feaabe:NEXT.md`.)

# fix/e2e-relations: the last end-to-end blockers (issue #13), 0.2.0-next.6

Branch `fix/e2e-relations` from `origin/main` 8feaabe (= 0.2.0-next.5, PR #12 merged), worktree
`C:\personal_projects\strutvane\packages\_work\fw-e2e`. Repro app (everything from npm):
`packages/_work/_e2e/shop` (not edited); verified on a copy, `packages/_work/_e2e/shop-copy`.
Version bumped to **0.2.0-next.6** (`npx changeset version`; changeset `.changeset/pre/e2e-relations.md`).
Pushed, not merged, no PR (the coordinator merges after verifying the gate 3x).

## Root cause of the boot error
`referenceOf()` (`src/database/orm/resource.ts`, the `catch` around
`model.relation(...).relatedModel()`) swallowed **every** `OrmUsageError` into `undefined`.
In the shop app, resolving `Order.customer()` validates `Customer`'s options, and `Customer`
listed `is_active` in `fillable` without `allowSensitive` (`sensitive_fillable`, a privilege-like
name). That error became "Order has no relation that says which model that is" in
`checkResourceAccess()` (`src/http/app/resource-controller.ts`). The schema snapshot was loaded
and the relation was found; it was not a load-order problem and not PR #12.
Found with a throwaway script in the app (deleted afterwards): `Order.relation('customer')`
threw `OrmUsageError: Customer lists "is_active" as fillable ...`.

## Done
- `referenceOf()` returns `undefined` only for `unknown_relation`; other errors propagate, and a
  relation pointing at another table throws `reference_mismatch`.
- `checkResourceAccess()` wraps such an error in `BootError('unresolved_reference')` whose message
  names the relation and carries the ORM's reason (and `cause`).
- New `src/runtime/model-generation.ts`: `migrate` and `sync` fill a new table's model while it is
  byte for byte the `make:migration` stub (CRLF tolerated and kept): `fillable` = migration columns
  minus keys, managed timestamps, tenant column, secrets, hidden, privilege-like names; one
  `belongsTo` per constrained `*_id` foreign key, named like the column, importing the parent
  model (named export, single model per table). No parent model / name clash / no `_id` suffix:
  no relation and the key stays out of `fillable`. Left-out columns are listed in a comment.
  `pristineModelStub()` duplicates `modelStub()` (console may not import runtime and vice versa);
  a test pins them equal.
- README bullets; doc comments in `schema-commands.ts`, `migration-stubs.ts`, `resource-controller.ts`.

## Tests
- `test/runtime/generated-models.test.ts`: the shop app's exact migrations and models, real
  `migrate`, generated `routes/resources.gen.ts`, real boot and requests on SQLite. The first test
  fails on next.5 (checked by reverting the two src files: message was "has no relation").
  Also: wrong-table relation message, fixed model boots, migrate fills stubs once (sync too, never
  an edited model), resources.json agrees, filled models serve include / 409 / 422s.
- `test/runtime/model-generation.test.ts`: fillable rules, relations (self reference, two keys to
  one parent, user_id relation without fillable, clashes, default export, two models on a table),
  CRLF, idempotence, stubs left when nothing to fill, internal tables.

## App verification (shop-copy, tarball of this branch, port 3012)
- Edited models as in the issue: boot stops with the real reason (`Customer lists "is_active" as
  fillable ... allowSensitive`).
- Models reset to the stubs, `node strut sync`: both filled (Customer `['name', 'email']`,
  is_active left out; Order 4 columns + `customer()`).
- Admin sign-in 200; POST customer 201; POST order 201; `?include=customer` 200 with the customer;
  `is_active` 422 `unknown_field`; duplicate email 422 `unique`; `total: 123456789.00` 422
  `too_big`; unknown `customer_id` 422 `not_found`; DELETE referenced customer 409
  `record_in_use`; after deleting the order, DELETE customer 204.

## Gate
`npm ci`, then `STRUTVANE_TEST_DOCKER=require npm run ci` (logs `packages/_work/_test-logs/fw-e2e-gate-{1..4}.log`), *agent-reported*:
- run 1: 4,445 passed, 1 failed: `test/logging/midnight.test.ts` "timed out in 60000ms" while its
  wall time was 4,949 s; the laptop slept during the run (load/environment, not this change).
- runs 2, 3, 4 (keep-awake on): 242 files, 4,446 passed, 18 skipped, lint + typecheck + coverage +
  build + dist smoke green, 3 in a row (232 s, 224 s, 233 s).

## Follow-ups (not done here)
- Boot does not validate each resource model's own options (`Model.settings()`); a misconfigured
  model with no foreign key pointing at it fails on first use (500), not at boot.
- The 409 detail reads "This customers is still referenced" (table name, not the singular label).
- `release/0.3` may also want 0.2.0-next.6: the coordinator picks the order.
