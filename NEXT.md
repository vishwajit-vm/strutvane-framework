# v2/queues: queues and background work (0.3, RFC-0006)

Branch from `main` e395315. Design: hub `docs/rfcs/0006-queues-and-background-work.md` (Draft, hub
commit 01f1f6a). Never merged or pushed by the implementing agent.

## 2026-11-27 hardening session (paused by the coordinator at the usage window). UNCOMMITTED
Review follow-up (5 medium, 9 low; details only in the hub's private findings file). Nothing
committed or pushed (office identity active). All files below are saved on disk.
- **Done in code (uncommitted):**
  - M1 reservations: `RESERVATION_MARGIN_SECONDS = 5` and `checkTimeoutFits()` (manager.ts) at
    dispatch and for `--timeout` (worker.ts): timeout must be at most retryAfter - 5. A
    `Reservation` helper (manager.ts) counts the pre-handler work against the reservation, renews
    it before the handler (and before failed()), passes the remaining budget to the handler as
    `limitMs` (runner.ts), and acts on renewal results: `lost` (false or throwing) means the
    handler is not run / the worker does not wait. Without `extend`, the grace is capped at what
    is left of the reservation.
  - M2: new `src/queue/deadline.ts` (`withDeadline`, `settledWithin`); failed() runs with a
    deadline and abort signal; a hook that never settles sets `ProcessResult.stuck`, and the
    worker exits 2 after acknowledging. The worker-side schema check has a deadline too; one that
    never settles leaves the job reserved (`abandoned`).
  - M3: new `src/queue/completed.ts` (ledger, memory + `queue_completed` table, 7-day default
    retention, pruned every 500 writes; config `completed: { table, retentionDays }`). Ids are
    recorded before ack; a recorded id is not run again (outcome `duplicate`, event
    `queue.job.skipped` reason "already completed") and only its idempotent follow-ups repeat.
    Envelopes older than the retention (counted from the new signed `notBefore`, else
    `dispatchedAt`) go to the failed store as `queue_job_expired`. `retryFailed` re-signs as a
    new job with id `deriveId(id, 'retry')`, fresh `dispatchedAt`, shifted `retryUntil`.
    `queue_completed` added to `createQueueTables` and the `queue:table` migration.
  - M4: follow-ups return ok/retry; a transient follow-up failure releases the job for 10 s
    instead of acking (it comes back as `duplicate` and finishes the follow-ups); `QueueError`s
    stay permanent (logged, acked). Batch callbacks are pushed before `claimFinished` /
    `claimCaught`; `MemberResult.state` and `BatchStatus.caught` added (batches.ts).
  - M5: `dispatchBatch` respects afterCommit per member (and viaOutbox), defers an empty batch's
    finish, cancels the batch on rollback or on a failed after-commit push.
  - L1 connection.ts: after-commit entries carry their transaction level; a savepoint rollback
    drops exactly its own (and nested) entries; a late registration into a rolled-back savepoint
    runs onRollback. L2: envelope connection/queue must match the reservation (else poison); the
    outbox relay decodes and routes by the signed envelope, and a row that does not verify goes
    to the failed store and is marked. L3: the schema check runs in scope + tenant; errors other
    than `queue_payload_invalid` are retryable attempts. L4: `describeError` redacts
    (`redactText`: sensitive key=value pairs, URL credentials, Bearer/Basic) and bounds the
    message (2000 chars) and stack (20 frames). L5: unique + viaOutbox in a transaction releases
    the lock on rollback. L6: deadline timers are no longer unref'd. L7: `queue:retry` reports
    `refused` records (exit 1) and goes on; the derived retry id never collides with the old
    row. L8: unique-lock release failures are logged and never fail the job. L9: the sync path
    skips failed() when the timed-out handler doesn't stop within the grace.
  - Error code `queue_job_expired` (errors.ts).
- **Tests written:** new `test/queue/hardening.test.ts` (42 tests, green on its own run);
  `test/queue/database.test.ts` +8 per engine (crash between ledger and ack with a second pool,
  restored-backup replay + prune, batch finish after a crash, batch in a real transaction, unique
  outbox rollback, 3 savepoint after-commit cases); `onDatabase` now uses the DB ledger, batches
  and outbox; `test/queue/migration.test.ts` (ledger table on every engine);
  `test/commands/queue.test.ts` (`queue:retry all` with a record that doesn't verify);
  `test/commands/queue-signal.test.ts` (real process: a handler waiting on nothing exits 2).
  Existing tests updated to the new behaviour (duplicate deliveries no longer re-run; follow-up
  failures come back instead of being acked; the `--timeout` margin).
- **Resumed the same day:**
  - Real-process tests (`test/commands/queue-signal.test.ts`) dispatched on the fixed test clock
    (2026-11-14) while the worker ran on the real clock: 13 days apart, past the 7-day retention,
    so the jobs were refused as `queue_job_expired`. Fixed in the test (`realClockApp`: the
    dispatching app uses `systemClock`, like a real app). Not a code change; it documents that
    dispatching and working processes must share a clock (RFC amendment below).
  - One earlier run had PGlite's migration test take 308 s while other agents loaded the
    machine; it passed in seconds alone and in every later run (not reproduced).
  - More tests for the less common paths in `hardening.test.ts` (48 now) and the ledger's
    automatic prune on every engine.
  - README queue section and `.changeset/queues.md` updated (neutral wording).
- **Results (verified by this session):**
  - `test/queue` + `test/commands/queue.test.ts` + `test/commands/queue-signal.test.ts` with
    Docker: 12 files, 360 passed / 5 skipped, 80 s. Per engine, `database.test.ts`: MySQL,
    MariaDB, PostgreSQL 19/19; SQLite, PGlite 17 + 2 skipped (second-pool cases need a server);
    `migration.test.ts` green on all 5. The ledger prune test green on all 5.
  - Coverage (queue suites + test/database, `src/queue/**`): deadline.ts 100%; completed.ts
    95.9 stmts / 88.6 branches / 100 funcs / 100 lines; manager.ts 95.6 / 90.7 / 94.2 / 96.6
    (before the last 6 tests were added).
  - `biome check` and `tsc --noEmit` clean.
  - **Gate: plain `npm ci`, then `npm run ci` 3× in a row, all exit 0** (Docker on, real
    MySQL/MariaDB/PostgreSQL): each run 200 files, 3492 passed / 22 skipped, coverage
    96.2 stmts / 90.58 branches / 96.85 funcs / 97.18 lines (run 2: 90.59 / 97.19), build and
    dist smoke OK; 578 s, 562 s, 707 s. No test containers left behind.
- **Failures:** none open.
- **Next (in order):**
  1. Commit with the personal identity (identity-check OK), e.g. `feat(queue): timeouts and
     worker robustness` for the earlier work and `fix(queue): reservations, completed-job
     ledger, batch finishing and failed-job redaction` for this one (neutral wording).
  2. Apply the RFC-0006 amendments below in the hub.
  3. A fresh read-only review of src/queue and src/database/db/connection.ts against the
     private findings file, then the ecosystem guardian on the diff.
  4. Still open from the RFC: `queue:work --tries/--backoff`, the per-worker log file, class
     jobs, `maxExceptions`.

## RFC-0006 amendments to apply in the hub (written 2026-11-27; the hub file is edited later)
Each item says what the RFC text becomes; mark them *amended 2026-11-27* in the hub.
- **§1.3 / §2 envelope:** new optional signed field `notBefore` (epoch ms; only on a delayed
  dispatch, a delayed chain step or a delayed batch member). Envelope age counts from it.
- **§3 dispatch:** `afterCommit` also applies to batch members (per member, like a single
  dispatch); `viaOutbox` members go into the outbox in the caller's transaction. An empty batch
  inside a transaction finishes after the commit when the default connection is `afterCommit`.
  A rollback (or a failed push after commit) cancels the batch. A unique job dispatched with
  `viaOutbox` inside a transaction gives its lock back on rollback (the lock store may not be
  the app connection).
- **§3 `Connection.afterCommit`:** each callback belongs to the transaction level (transaction
  or savepoint) it was registered at. A savepoint that rolls back drops its own callbacks and
  those of savepoints inside it, never those of the levels around it, whatever order siblings
  registered in. A callback registered after its savepoint rolled back runs `onRollback`.
- **§4 per-job steps:** (1) decode and verify; the signed `connection` and `queue` must match
  the connection and queue the job was reserved from (else poison, `queue_payload_tampered`).
  (1a) completed-job ledger check (§7.5). (1b) age check: older than the ledger retention →
  failed store as `queue_job_expired`, not run (`queue:retry` re-signs it). (1c) schema check in
  the app scope and the job's tenant, with the job timeout as deadline: `queue_payload_invalid`
  is poison; any other error, or running out of time, is a failed attempt (backoff, retries); a
  check that never settles within the grace keeps the job reserved and the worker exits 2.
  (2) attempt check. (3) unique lock `until: 'processing'` released (a failing release is
  logged; the lock runs out by `for`). (4) **renew the reservation** (`extend`), then run the
  handler with `min(timeout, remaining reservation - 5 s)`.
- **§4 timeouts:** the config check becomes `timeout <= retryAfter - 5`
  (`queue_timeout_not_below_retry_after`, also for `--timeout`). The 5 s margin covers the grace
  and small clock differences. A renewal that returns false or throws means the reservation is
  gone: the handler is not started (outcome `lost`), and after a timeout the worker doesn't wait
  for the grace (exit 2 if the handler still runs). Drivers without `extend` get the original
  reservation only: the handler's limit and the grace are cut to what is left of it, and a job
  with nothing left is released without running. Deadline timers keep the process alive, so a
  handler waiting on nothing can't let the worker exit 0 mid-job.
- **§4 `failed()`:** runs in the app scope and tenant, inside a renewed reservation, with the job
  timeout as deadline and an aborted `ctx.signal` on timeout. A hook that doesn't stop within the
  grace is left running: the job is still recorded and acknowledged, then the worker exits with
  code 2. Skipped (and logged) when the data couldn't be checked. On `sync`, `failed()` runs only
  once a timed-out handler has stopped (else skipped, logged).
- **§7.1 batches:** member rows report their state (`MemberResult.state`); `BatchStatus` gains
  `caught`. `onSuccess`/`onFinish` are pushed **before** `finished_at` is set, and `onFailure`
  (with the cancel) **before** `caught_at`, with derived ids, so a crash in between repeats the
  pushes instead of losing them. Only a member whose recorded state is `failed` can trigger
  `onFailure`.
- **§7.2 failed jobs:** the stored error's message (2,000 characters) and stack (20 frames) are
  bounded, and secret-looking values are redacted (sensitive `key=value` / `key: value` /
  `"key":"value"` pairs, URL credentials, `Bearer`/`Basic` values). `queue:retry` re-signs the
  job as a **new job**: id `deriveId(oldId, 'retry')`, fresh `dispatchedAt`, `retryUntil` moved by
  the same amount, `notBefore` dropped. `queue:retry all` reports records that don't verify (or
  name an unknown job or connection) as `refused`, keeps them, and exits 1.
- **§7.3 follow-ups:** a follow-up that fails with a `QueueError` (a job renamed in a later
  deploy) is logged, reported and the job acknowledged; any other error releases the job for
  10 s, and it comes back as `duplicate` to finish only its follow-ups.
- **New §7.5 completed-job ledger:** table `queue_completed (connection, id, outcome,
  completed_at)`, unique `(connection, id)`, index on `completed_at`; created by `queue:table`.
  The worker records an id (`succeeded` / `failed`) **before** acknowledging. A delivery of a
  recorded id is not run again (outcome `duplicate`, event `queue.job.skipped` reason
  `already completed`); its idempotent follow-ups (next chain step, unique lock, batch
  bookkeeping) run again, which also finishes a job whose worker stopped after recording it.
  Retention: 7 days by default (`completed: { table, retentionDays }`, 1–3650), pruned every 500
  writes per process. Clocks of dispatching and working processes must agree to well within the
  retention (they already must agree within `retryAfter`). Memory ledger under `sync`/tests.
- **§8 outbox relay:** rows are routed by the decoded, verified envelope (connection, queue, id),
  never by the unsigned columns; a row that doesn't verify goes to the failed store and is
  marked dispatched.
- **§10 contract:** `ProcessResult.outcome` adds `duplicate`; `ProcessResult.stuck` marks a
  `failed()` hook still running; `QueueManagerOptions.completed` (the ledger).
- **§12 events:** `queue.job.skipped` with reason `already completed`; `queue.job.queued` with
  reason `retry of <id>`.
- **§13 threat table, new rows:** a signed envelope written back after it ran (failed_jobs copy,
  outbox reset, restored backup) → ledger + age check; a row moved to another queue or
  connection → signed routing compared at reservation; a hook or schema check that never
  settles → deadlines + exit 2; secrets in stored errors → redaction.

## 2026-11-27 session (stopped at the usage cap). ALL CHANGES UNCOMMITTED on top of ede99ea
The office git identity was active, so nothing was committed (the lead's instruction). Commit
these files with the personal identity first (identity-check OK), as `feat(queue): timeouts and
worker robustness`.
- **Done (uncommitted):**
  - The WIP (ede99ea) brought to green: biome formatting; `Worker` refuses a driverless (`sync`)
    connection in its constructor (the loop now backs off on errors, so it used to retry forever);
    the abandoned-job test rewritten (abandoned = still reserved, no failed row; after retryAfter it
    fails with `queue_max_attempts_exceeded`).
  - `queue:work` exits 2 even when a stuck handler keeps the event loop alive: an unref'd 2 s
    `process.exit` (`onStuckHandler` dep for tests) in `src/console/commands/app/queue.ts`.
  - Events `queue.worker.idle` (once per idle stretch) and `queue.batch.finished` (`batchId`,
    reason succeeded/failed/cancelled), RFC §12.
  - Driver contract case: a driver declaring `preservesIds` keeps the pushed id.
  - Tests: new `test/queue/robustness.test.ts` (25: worker back-off, stop during back-off,
    throwing restart signal, restart-by-value, unwritable failed store, option validation, sync
    timeout final, reservation kept during grace, outbox timer relay + transient pause + missing
    table, chain/batch follow-up failures, failed() in scope+tenant, per-tenant unique locks,
    hashed keys, copied-row replay, non-preservesIds driver, Infinity/-0 edited rows, -0 at
    dispatch, retry routed by envelope, registerQueueDriver replace, the two events);
    `test/queue/database.test.ts` +4 per engine (unique lock back on rollback incl. savepoint,
    late afterCommit after rollback/drain, copied row, attempts at INT max) and the SQL `LIMIT`;
    `test/queue/worker.test.ts` +1; `test/commands/queue-signal.test.ts` real-process stuck
    handler exits 2 (every OS).
  - README queue section (timeouts, worker survival, restart marker, per-tenant unique locks,
    outbox timer) and `.changeset/queues.md` updated.
- **Results (verified by this session):** queue suites 267 passed / 5 skipped (before the event
  tests; then robustness+batches+worker 70/70). Full gate `npm run ci` **run 1 green**: 199 files,
  3396 passed / 22 skipped, coverage 96.08 stmts / 90.46 branches / 96.65 funcs / 97.07 lines,
  build + dist smoke OK, 326 s. Real MySQL/MariaDB/PostgreSQL ran (Docker). **Runs 2 and 3 not
  done** (stopped at the cap; run 2 killed mid-way, its containers removed).
- **Failures seen:** none open. (A first real-process run hung because the test-side job had the
  default 60 s timeout; fixed: the timeout is signed at dispatch.)
- **Security review (read-only agent, 2026-11-27):** 0 critical, 0 high, 5 medium, 9 low, all
  UNFIXED. Details only in the hub's private findings file (2026-11-27 section).
- **Next (in order):**
  1. Commit the above with the personal identity; then gate 2 more times (3× total).
  2. Fix the 5 medium review findings, each with a whole-class test, then re-review.
  3. RFC-0006 amendments (hub): §4 timeouts (abandoned stays reserved, exit 2 forced, sync timeout
     final), §4.1 restart marker compared by value, §5 key `queue:unique:<tenant|_>:<job>:<sha256>`,
     §8 relay every 5 s while busy / transient errors pause 30 s, §10 `preservesIds`, §3
     `afterCommit(fn, { onRollback })`, §12 the two new events.
  4. Not done from the RFC: `queue:work --tries/--backoff`, per-worker log file, class jobs,
     `maxExceptions`.

## Done
- Contract types in `src/contracts/queue.ts` (`QueueDriver`, `ReservedJob`, `PushOptions`,
  `QueueLockStore`): the `@strutvane/redis` proposal plus optional `id` (idempotent push),
  `extend`, `close`.
- `src/queue/`: `errors.ts` (`QueueError`, lowercase codes + hints), `payload.ts` (plain-data and
  secret-key checks, canonical JSON, HMAC-signed envelope, prototype-pollution refusal), `job.ts`
  (`defineJob`, `JobCall`, options, `backoffDelay`), `registry.ts`, `tokens.ts`, `events.ts`,
  `runner.ts` (one attempt: tenant, scope, timeout + abort signal), `manager.ts` (connections,
  dispatch, afterCommit hook point, unique locks, chains + catch with derived ids, sync path,
  poison handling, failed store, `retryFailed`), `worker.ts` (loop, SIGTERM-style `stop()`,
  memory/max-jobs/max-time/stop-when-empty, restart signal, timed-out exit code 2),
  `drivers/memory.ts`, `drivers/database.ts` (CAS claim, reservation-token ack/release),
  `stores.ts` (memory + database failed-job and lock stores), `tables.ts` (`createQueueTables`
  DDL + the `queue:table` migration text), `driver-contract.ts` (runner-agnostic contract cases).
- Tests `test/queue/`: payload 37, lifecycle 31, driver contract 60 (memory + SQLite + PGlite +
  real MySQL 8.4 / MariaDB 11.4 / PostgreSQL 18 with two pools racing). *(agent-reported)*

- App wiring: `src/queue/config.ts` (`config/queue.ts` reader, `QUEUE_CONNECTION`, default `sync`
  under APP_ENV=testing else `database`, `registerQueueDriver` for add-ons, lazy database driver /
  failed store / lock store), bound in `Application#bootKernel` (a bad config stops boot).
- `Connection.afterCommit()` (runs after COMMIT once the session is released; savepoint rollback
  drops its callbacks) and `afterCommit` dispatch.
- `app/jobs` discovery (`src/queue/discover.ts`), commands `queue:table`, `queue:work`,
  `queue:restart`, `queue:failed`, `queue:retry`, `queue:forget`, `queue:flush`, `queue:clear`
  (`src/console/commands/app/queue.ts`), `Queue` and `Bus` facades (`src/facades/queue.ts`).
- More tests: worker 11, database stores/afterCommit/two-worker exactly-once on all 5 engines,
  app + commands 9. *(agent-reported)*

- Public surface: `@strutvane/framework/queue` (src/entries/queue.ts, tsdown entry, package.json
  export), `queueDriverContract` on `/testing`; README "Queues (RFC-0006)"; changeset
  `.changeset/queues.md` (minor). RFC amendments committed in the hub (4e60a8a).
- Real-process tests (test/commands/queue-signal.test.ts): `node strut queue:work --stop-when-empty`
  on every OS; SIGTERM drains the running job (POSIX only, skipped on Windows).

- Batches (`src/queue/batches.ts`: memory + database repositories, member CAS, claimed
  then/catch/finally jobs signed in every member's envelope, `ctx.batch()`, `Bus.batch`,
  `Bus.findBatch`) and the transactional outbox (`src/queue/outbox.ts`: `viaOutbox`, claimed relay
  run by idle workers, turns itself off once when the table is missing); `queue:prune-batches`,
  `queue:prune-outbox`; the `queue:table` migration now also creates `job_batches`,
  `job_batch_jobs` and `queue_outbox`, and test/queue/migration.test.ts runs it through the v2
  migrator on every engine.
- SIGTERM drain verified on Linux in a `node:24` container (test/commands/queue-signal.test.ts).

## Next (in order)
1. Full gate (`npm run ci`) 3× (coverage thresholds 90/90/85/90 for the new files).
2. Security review of src/queue (security-reviewer agent) and the ecosystem guardian on the diff.
3. `@strutvane/redis`: replace its experimental `src/queue/contract.ts` with the framework's types
   and run `queueDriverContract({ usesClock: false, idempotentPush: false })` (redis repo, after
   this merges and the framework is published).
4. Skeleton: `QUEUE_CONNECTION` in `.env.example` and the queue migration in new apps.
5. Per-process worker log file once ADR-0022 logging is on main; class jobs (RFC §1.2);
   `maxExceptions`.

## How to verify
```bash
npm ci
npx vitest run test/queue            # needs Docker for the MySQL/MariaDB/PostgreSQL cases
npm run ci                           # the full gate (lint, typecheck, coverage, build, smoke)
```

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
