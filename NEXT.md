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
