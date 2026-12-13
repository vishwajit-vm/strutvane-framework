# fix/0.5.1-hardening: low and info follow-ups from the 0.5.0 reviews (from `origin/main` f2c0479)

Worktree `packages/_work/fw-051`. One patch changeset (`.changeset/database-hardening-0-5-1.md`). No PR, no
merge, no `changeset version` (the coordinator does those).

## README split for 0.5.1 (2026-12-13, docs only, after c72d217)
npm keeps only about the first 64 KB of a README (0.5.0's page stopped mid-Cache). README.md is now
~23 KB (limit for this repo: under 60,000 bytes): what it is, install, quick start, **Adding packages**
(`node strut add` / `install:<name>`), a short tour with one example per area, and links. The reference
moved verbatim into `docs/*.md` (database, orm, crud-api, http, security, queues, cache, storage, mail,
notifications, scheduler, logging, package-authors, model-dsl, deferred, development); `docs/` is not
in package.json `files`, so the tarball is unchanged (`npm pack --dry-run`: 0 `docs/` files). Stale
lines fixed: `Hash` (throws `facade_not_available`), `@strutvane/logs` → `@strutvane/log-viewer`,
"goes away in 0.3"/"0.3 removes them" → a later release, `sv` → `node strut`, the generated API prefix
`/api/v1` → `/api`. `test/readme.test.ts` now points at `docs/model-dsl.md`. No changeset (the branch is
already versioned 0.5.1; the README ships with it).
Gate (*agent-reported*, `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`): run 1 exit 1 under 100% CPU
from other work (2 timing tests + 2 vitest worker-start timeouts; those 4 files then passed alone,
200/200); run 2 exit 0: 328 files, 6,884 passed, 38 skipped, coverage 96.26 / 90.99 / 97.21 / 97.41,
build and dist smoke OK.

## Done (each with a test that failed before its fix; checked by turning each fix off in turn)
1. **PostgreSQL, a statement the server keeps running after its client left (L1).** Chosen: give every
   pool connection `client_connection_check_interval` (default 1000 ms), **plus** count the orphans that
   remain. Why not "never force-close a poisoned session with no known limit": node-postgres itself
   destroys the socket of a client whose `query_timeout` fired (`Client#end()` with an active query), so
   the driver can't keep such a session open, and holding the pool place forever is no option either.
   How it is set (after the guardian review, ADR-0007 rule 3 forbids session-level `SET`/`set_config(…,
   false)`): as a **startup setting** of each connection (`-c client_connection_check_interval=N`, like the
   pool's `statement_timeout`/`lock_timeout`). Since a server that doesn't know or can't use the setting
   would refuse every connection with it, the pool asks once when it opens: a probe connection runs
   `BEGIN; SELECT pg_catalog.set_config('client_connection_check_interval', $1, true) FROM
   pg_catalog.pg_settings WHERE name = …; ROLLBACK` (`probeClientCheck`), and only on `set` does the pool get
   the startup option (`withClientCheck`, merged into a URL's own `options` parameter when it has one).
   `unavailable` (PG ≤ 13) / `refused` (no kernel support): pool as before, one warning when the pool also
   has no `statement_timeout`. A probe that can't connect fails that first statement and is not
   remembered (the next one retries). Cost: one short extra connection per pool lifetime.
   Behind a pooler (PgBouncer) the server watches the pooler's connection: documented to set
   `DB_CLIENT_CHECK_INTERVAL_MS=0` there (then give-ups are counted). Configurable:
   `DB_CLIENT_CHECK_INTERVAL_MS` (0–86400000, `0` = leave the server's setting), `clientCheckIntervalMs`.
   Also: a statement that failed **without a SQLSTATE** (`query_timeout`, a lost connection) always
   poisons its connection (fail closed; it went back to the pool before); `query_timeout` becomes
   `StatementTimeLimitError` → `query_timed_out` (503, not retried) like MySQL's client timeout; it is
   counted in `orphans` when the check is not in force. A close the server doesn't finish within 5 s is
   counted only when the connection was poisoned (an idle discard is only reported). The
   `DB_STATEMENT_TIMEOUT_MS=0` boot warning now says what really happens.
   Tests (real PG 18): `SHOW client_connection_check_interval` = `1s`; an aborted 30 s sleep with a 1 s
   `query_timeout` and no `statement_timeout` is gone within 6 s, `orphans` 0; with the check off the sleep
   keeps running and `orphans` is 1; a statement with no signal that reaches `query_timeout` is
   `query_timed_out` and the next statement runs on another backend (check off: `orphans` 1; on: 0, gone);
   pure tests of the probe outcomes (transaction-local, rolled back, closed) and of the option merge.
   Remaining window: with the check in force the backend may run up to one interval after the close
   while the pool already opened a new connection.
2. **MySQL half-open TCP and an absolute ceiling (L3).** Pools get `keepAliveInitialDelay: 30000` unless the
   app sets one (mysql2 passes `undefined`, i.e. the OS default, two hours on Linux). New optional
   `DB_RELEASE_CEILING_MS` (0–86400000, off by default, `DB_<NAME>_…` too; `releaseCeilingMs` on both
   drivers): a release waits at most that long for its statements (counted from the release, whatever
   the server limits; docs say to set it above them), then the connection is closed by force and
   counted in `orphans`. README, config TSDoc and key table.
   Tests: keep-alive delays seen by `Socket#setKeepAlive` (30000 default, 5000 when the app says);
   a ceiling of 1 s returns the place of an aborted 8 s sleep with no server limit within 4 s and
   `orphans` 1 on all three engines; config parsing / fail closed / prefixed key; pure fake-timer test.
3. **Info items.**
   - `/*!`, `/*!50000` and MariaDB `/*M!` are no longer stripped as leading comments: such a statement gets
     no hint and counts as uncovered.
   - `limitInForce`: only 1193/1238 (unknown variable) and 1044/1045/1142/1143/1227 (access denied) are
     cached as unknown and warned once; 1317, fatal errors and anything else are thrown and never cached.
     A time-out of the limit read itself closes the connection but is not an orphan (nothing of the
     caller's was sent); the black-hole ceiling test now warms the limit cache first so its MySQL orphan
     comes from the statement itself.
   - `InFlight` follows every statement on a session (`open()` per statement, `RunningStatement.limitKnown`);
     the release waits for all. The ceiling chains the known limits in send order, each counted from when
     it became known (MySQL learns it after the session-limit read; the old code counted from the start,
     which could fire up to that read's time early); none while one is unknown; a limit over one day
     counts as unknown (Node timers overflow at ~24.8 days); a second `whenIdle` is ignored and reported.
   - README + `planStatement` TSDoc: a `SELECT` calling a writing stored function is not limited by
     `MAX_EXECUTION_TIME`.
4. **Duplicate-link race (LOW-3).** `pivotUniqueLinkHint` (`src/schema/generate/metadata.ts`) and a
   `node strut migrate` warning on every run for each pure pivot without a unique index whose columns are
   within the two keys (+ tenant column), with the migration line to add. README pivot section updated.
   **Trashed links: decided none exist.** A `deleted_at` column makes a table an entity, not a pure pivot
   (`PIVOT_EXTRAS`), so a link is removed by deleting its row and may be stored again; documented in the
   helper's TSDoc and the README; a test pins `isPurePivot` false for a soft-deleting link table.
   **What `migrate` should generate for new pivots (not done here, needs a decision):** when
   `make:migration create_<a>_<b>_table` names two existing tables (Laravel's alphabetical singular
   pivot name), write the pivot stub: `t.id()`, `t.foreignId('<a>_id').constrained().cascadeOnDelete()`,
   the same for `<b>`, `t.unique(['<a>_id', '<b>_id'])`, `t.timestamps()`.

## Review (strutvane-ecosystem-guardian agent on 5dced50, 2026-12-13)
12 findings, no high. Fixed in the follow-up commit: session-level `set_config` (ADR-0007) → probe +
startup option; poisoning fails closed + `query_timeout` → `query_timed_out` + no-signal test; ceiling from
`knownAt` and chained; release-ceiling docs; idle slow closes not counted; timer overflow; per-pool check
(no round trip per connection); shared `MAX_DURATION_MS`; second `whenIdle` guard; README pool-bound
sentence qualified. Not changed: new env keys in a patch changeset (additive; coordinator to confirm the
bump) and the RFC note below.

## Gate (*agent-reported* until the coordinator re-runs it)
`STRUTVANE_TEST_DOCKER=require npm.cmd run ci` at **1e101e8**, 3 runs in a row, all exit 0 (2026-12-13
09:23–09:48 IST, no other gate in this worktree): 328 files, **6,884 passed / 38 skipped** each; coverage
96.26–96.27 / 90.98 / 97.2–97.21 / 97.42; build and both dist smoke checks OK. Logs
`packages/_work/_test-logs/fw-051-gate{1,2,3}.log`. Earlier: a sanity run before the first commit
(6,881 passed, green); a run at 88fd9ee failed once in `test/database/orm-types.test.ts` (index-signature
access in the new test, fixed in 1e101e8; log `fw-051-gate1-88fd9ee.log`); a run at 5dced50 was stopped
for the review follow-ups. That stopped run left its throwaway test containers (suffix `-24740-`) running:
not removed (the brief says never remove containers).

## For the coordinator
- New public surface (env keys `DB_CLIENT_CHECK_INTERVAL_MS`, `DB_RELEASE_CEILING_MS`; `clientCheckIntervalMs`,
  `releaseCeilingMs`, `probeClientCheck`, `withClientCheck`, `InFlight.open`): additive, shipped as a patch;
  confirm the bump and amend hub RFC-0014's implementation notes.
- Skeleton `template/.env.example`, its key list (`test/framework-env-keys.ts`), the installer env list and
  the docs site need `DB_CLIENT_CHECK_INTERVAL_MS` and `DB_RELEASE_CEILING_MS` (commented, off/default).
- Hub RFC-0014 implementation notes: the check interval, the new orphan cases, the release ceiling.

---

# fix/0.5-cancel-ceiling: pool places and server limits, second review round (from `release/0.5.0` 2de2c77)

Worktree `packages/_work/fw-cancel2`. No PR, no merge (the coordinator does those).

## Done (commits ee59d20, 0b3f290; each with a test that failed on 2de2c77)
- **F1:** `InFlight` sets its ceiling only from a limit the server is known to stop the statement by:
  PostgreSQL the pool's `statement_timeout` (a statement's own `timeoutMs` is a server limit only for a
  tenant read, so it is not used); MySQL the hint or session limit on a `SELECT`; MariaDB `SET STATEMENT`
  or the session limit. With none known there is no ceiling and no MySQL client-side timeout: the place is
  held until the statement ends. When the limit is learned after the release started waiting (the session
  limit is read first), `InFlight.limitKnown()` sets the ceiling then. Boot warning (`statementTimeoutWarning`,
  logged by `openDatabase`/`openDatabaseLazily`) for `DB_STATEMENT_TIMEOUT_MS=0`; README and changeset say it
  is not for public-API pools and that an aborted MySQL write without server cancel may still commit.
  Tests: abort waves with a pool limit (8 s) longer than `timeoutMs` + 6 s keep server connections ≤ the pool
  (failed on pg before); the locked-write test now checks that a MySQL write keeps its place while the lock
  is held and then commits (failed on MySQL before), while PostgreSQL/MariaDB stop it by their limits.
- **F2:** MySQL gives the place back whatever `release()`/`destroy()` do (a failed `release()` closes the
  connection instead, so mysql2 doesn't keep counting it); pg's release and `settleWithin`'s time-out callback
  report failures and always finish. Tests: a `release()` that throws (MySQL/MariaDB), a throwing time-out callback.
- **F3:** the session limit is used only where it applies (MySQL `max_execution_time`: SELECT only; MariaDB:
  all; `planStatement`), and is read again after a statement matching `max_(execution|statement)_time`.
  Test: a lower session limit set after the limit was read ends `SLEEP(3)` in < 2.5 s.
- **F4:** linear leading-comment pattern; test: 26 comments + `UPDATE` (exponential before: ~1 s) and
  10 000 comments both in < 200 ms.
- **F5:** `ConnectionSlots` honours `waitForConnections: false` and `queueLimit` (mysql2's messages), and a
  waiter whose signal fires leaves the queue. Test.
- **F6:** MySQL counts (`orphans`) and reports connections its client-side timeout gives up on; the black-hole
  test checks `orphans === 1` on every engine (0 on MySQL/MariaDB before).
- **F7:** a session-limit read the server refuses is cached as unknown (no hint, one warning per pool); a read
  that times out is still the statement's own failure. The hint is computed after the read, and the statement
  is not sent when the signal fired meanwhile. `maxPreparedStatements` fleet arithmetic in TSDoc and README.

## Test results (2026-12-13, *agent-reported*)
- The new tests were run on 2de2c77 (new helper APIs stubbed): the F1 storm (pg), the MySQL locked write,
  the MySQL/MariaDB black-hole orphan count, the session-limit re-read, the failed release, and every new
  pure test failed there.
- `abort-server.test.ts` (83 tests) 5x under CPU load (a parallel `vitest run test/schema test/http
  test/console` loop): first batch 4/5 (the locked-write test aborted before the write was sent under load;
  fixed in 0b3f290 by aborting once the write waits on the lock); second batch at 0b3f290: **5/5 green**,
  83 passed each (logs `packages/_work/_test-logs/fw-cancel4-load-{1..5}.log`).
- Full gate alone at 0b3f290 (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, 05:46–05:55, no other vitest
  running): **green, exit 0**, 328 files, 6,852 passed / 38 skipped, coverage 96.3 / 91.03 / 97.24 / 97.43,
  build + dist smoke OK (log `fw-cancel2-gate3.log`).

---

# fix/0.5-cancel-load: pool places under load, and the review follow-ups for cancel (from `release/0.5.0` 1a1a0ab, merged with 8ad06ec and 59a479f)

Worktree `packages/_work/fw-cancel2`. No PR, no merge (the coordinator does those).

## The two integration-gate failures: what they were
1. **PostgreSQL "aborts in waves … cancel off: 4 > 3" was a real over-limit (a).** node-postgres' pool
   (`pg-pool` `_remove`) drops a discarded client from its count *before* `client.end()` has finished, and
   mysql2's `destroy()` removes the connection from its pool at once too. A new `connect()` in that window
   opens another server connection while the old one is still closing (the extra `idle` backend in the
   failure snapshot). Fixed in the product: the pg driver closes the client itself (Terminate, wait for the
   socket to close; the backend leaves `pg_stat_activity` before that) and only then releases it; the MySQL
   driver counts its own connections (`ConnectionSlots`, `src/database/db/slots.ts`) and gives a destroyed
   one's place back only once its socket has closed (the server closed its end). Bounded by a close timeout.
   Proof: a TCP proxy test that makes a discarded connection slow to go away (1.5 s): a pool of one opened a
   second server connection on fc59954/1a1a0ab on all three engines (peak 2) and never does now (peak 1).
2. **MySQL "an aborted sleep is cancelled on the server … not gone within 3 s" was the test (b).** Opening
   the cancel connection (TCP + auth + `KILL QUERY`) can take seconds at full CPU, and the 5 s sleep met the
   MySQL per-statement limit anyway. The tests that prove a server cancel now sleep 30 s with the MySQL
   per-statement limit off and wait up to 10 s (`CANCEL_DEADLINE_MS`), so "gone before the deadline" still
   proves the cancel did it. The slot-hold, wiring and custom-transport tests abort once the statement is
   seen running and measure from when it was sent.

## Review follow-ups (commit fdd570b)
- **M-1:** MySQL/MariaDB read `@@SESSION.max_execution_time` / `@@SESSION.max_statement_time` once per
  connection (cached, bounded by the cancel timeout) and never send a per-statement limit above it
  (`planBackstop`); limits are rounded **down** to an E12-like series (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 ×
  10^k ms), so never above the caller's timeout; a statement the limit ends is `query_timed_out`
  (`StatementTimeLimitError` → `QueryAbortedError`). TSDoc in `driver.ts` and the builder's `timeout()`
  updated. Real-server test: a 1 s session limit + `timeout 60 s` on `SLEEP(3)` ends in < 2.5 s.
- **M-2:** statements with a signal or time limit get mysql2's per-query `timeout` (limit + 5 s + 1 s), which
  covers writes, `WITH` and anything the hint can't reach; MariaDB's `SET STATEMENT` also wraps writes,
  `WITH` and statements with leading comments. `InFlight.whenIdle` has a hard ceiling (limit + 5 s + 1 s,
  from when the statement started): past it the connection is closed by force, a warning is logged and the
  driver's `orphans` count goes up; pg uses it too (its pool `statement_timeout` is the limit). Tests: a
  proxy that black-holes an open connection (the place comes back by the ceiling; pg orphans = 1) and an
  aborted `UPDATE` behind a held row lock with cancel off (place back by the ceiling while the lock is held).
- **L-1:** `InFlight` reports a throwing release through the framework logger (`src/database/db/report.ts`,
  `Log.warning`, dropped when no app is booted); never an unhandled rejection. Test with fake timers.
- **L-7:** mysql2 `maxPreparedStatements: 256` per connection (an app's own option still wins).
- **Info:** `pg_catalog.set_config` / `pg_catalog.pg_settings`. New `DB_STATEMENT_TIMEOUT_MS` (also
  `DB_<NAME>_…`; 0–86400000, digits only, anything else refused): PostgreSQL's pool `statement_timeout` and
  the MySQL/MariaDB limit of a statement with a signal. README, config TSDoc and the changeset updated.
- Every new test failed on the code before its fix (checked with the drivers/config stashed and the new
  helper APIs stubbed).

## Review (strutvane-ecosystem-guardian agent on 5dced50, 2026-12-13)
12 findings, no high. Fixed in the follow-up commit: session-level `set_config` (ADR-0007) → probe +
startup option; poisoning fails closed + `query_timeout` → `query_timed_out` + no-signal test; ceiling from
`knownAt` and chained; release-ceiling docs; idle slow closes not counted; timer overflow; per-pool check
(no round trip per connection); shared `MAX_DURATION_MS`; second `whenIdle` guard; README pool-bound
sentence qualified. Not changed: new env keys in a patch changeset (additive; coordinator to confirm the
bump) and the RFC note below.

## For the coordinator
- New public surface (env keys `DB_CLIENT_CHECK_INTERVAL_MS`, `DB_RELEASE_CEILING_MS`; `clientCheckIntervalMs`,
  `releaseCeilingMs`, `probeClientCheck`, `withClientCheck`, `InFlight.open`): additive, shipped as a patch;
  confirm the bump and amend hub RFC-0014's implementation notes.
- `.env.example` (skeleton repo) and the installer env list also need `DB_STATEMENT_TIMEOUT_MS`.
- Hub RFC-0014 implementation notes: the round-down/limit-in-force rule, the ceiling and the orphan count.

## Test results (2026-12-13, *agent-reported*)
- Commits: c878b64 (pool place kept until the server closed the connection), fdd570b (review follow-ups),
  bfc2bf8 (timing checks robust at full CPU); merges ff7dca0 (8ad06ec) and 62064f4 (59a479f).
- Reproduction first: 3 runs of `abort-server.test.ts` on 1a1a0ab under another agent's gate passed (the race
  is narrow); the slow-close proxy test reproduces it deterministically (peak 2 on all three engines).
- `abort-server.test.ts` (70 tests) **5x under CPU load** (a parallel `vitest run test/schema test/http
  test/console` loop plus other agents' gates), logs `packages/_work/_test-logs/fw-cancel2-load-{1..5}.log`:
  5/5 green, 70 passed each.
- Full gate (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`):
  - gate1 (04:15–04:27, with two other agents' gates at full CPU): red, 5 tests: 3 unrelated files timed
    out or hit a MySQL lock wait (`crypto-urls`, `queue/batches`, `schema/generation`; 123/123 green re-run
    alone) and 2 timing checks in `abort-server` (made robust in bfc2bf8).
  - gate2 at bfc2bf8 (04:31–04:38, no other vitest running): **green, exit 0**, 328 files, 6,838 passed /
    38 skipped, coverage 96.34 / 91.07 / 97.22 / 97.46, build + dist smoke OK.

---

# fix/0.5-review-lows: review follow-ups for 0.5.0 (from `release/0.5.0` 8ad06ec)

Worktree `packages/_work/fw-lows`. No PR, no merge (the coordinator does those).

## Done
- `install:<name>`: exact name only (new optional `CommandDefinition.exactOnly`, same router rule as
  destructive commands); only package `<name>` may define it, others and `install:` aliases are
  dropped with a warning (`ownedInstallCommands`, `src/console/commands/packages.ts`). Changeset:
  `install-command.md` extended.
- Screens: id prefixes documented as namespaces, not a trust boundary (the kernel can't know a
  provider's package: the app lists providers, no discovery); test with two providers on one name.
- Unknown screen types: strings must be inert (`isInertString`: no backslash, no control
  character, no `scheme:` or `//` start); `url`, `src`, `link`, `action`, `…Url`, `…Href` checked
  like `endpoint`; new cases + a property test.
- TSDoc warnings on `ScreenVisibilityContext.clientAddress` and `ScreenRegistration.guests`
  (loopback alone is not local; require `APP_ENV=local`). Changeset: `admin-screens.md` extended.

## Verified
- Full gate `STRUTVANE_TEST_DOCKER=require npm run ci` once, 2026-12-13: exit 0, 328 files,
  6,814 passed / 38 skipped, coverage 96.34 / 91.06 / 97.26 / 97.47, build + dist smoke OK
  *(agent-reported until the coordinator re-runs it)*.

## Next
- Coordinator: gate 3x, merge into `release/0.5.0`.
- Hub RFC-0016 §8 answer 1 still says ids "belong" to a package; align it with the new wording.

---

# feat/admin-screens: RFC-0016 step 1, admin screens from the manifest (framework part)

Worktree `packages/_work/fw-screens`, branch `feat/admin-screens` from `release/0.5.0` fc59954. **RFC-0016 is
ACCEPTED** (decision #148, 2026-12-12, answers in its §8). Target: framework 0.5.0. One minor changeset
(`.changeset/admin-screens.md`); no PR, no merge, no `changeset version` (the coordinator does those).

## Done
- **Contract (§3.1)** in `src/contracts/manifest.ts`: `SCREENS_VERSION`, `ScreenType`, `ScreenNav`, `ScreenBase`,
  `ScreenValueFormat`, `ScreenDataKey`, `ScreenColumn`, `ScreenField`, `ScreenFilter`, `ScreenTab`, `ScreenLink`,
  `TableTimelineScreen`, `WidgetGridScreen`, `ScreenDescriptor`, `NavigationLink`; `ResourceManifest` gains optional
  `screensVersion`, `screens`, `navigation`. Label members are typed `TText` (default `string` = served), so one
  definition serves the manifest (plain text) and registrations (`ScreenText` catalog keys).
  Registration contract in `src/contracts/screens.ts`: `ScreenText`, `ScreenAudience`, `ScreenRegistration`,
  `ScreenVisibilityContext`, `ScreenRegistrar`, `ScreenRegistry`. Token `ScreenRegistryToken` in `src/core/tokens.ts`.
- **Registry (§3.3, §8 answer 1)** `src/foundation/screens.ts` (`AppScreenRegistry`, exported from the main entry):
  `for(packageName)` → registrar owning the id prefix (last segment of the npm name; two packages on one prefix =
  `screen_prefix_taken`); duplicate id / path (case-insensitive) throw at the second add naming both packages;
  `freeze()`; `entries()` sorted by id; `check(messages, conflictOf)`.
- **Validation (§3.2, §3.3)** `src/foundation/screen-validation.ts`: copy first (`structuredClone`), then validate the
  copy, then deep-freeze (getter/mutation TOCTOU safe). Same-origin endpoints, ids, params, data keys (no
  `__proto__`/`constructor`/`prototype`), icons, labels as catalog keys, page size ≤ 100, refresh minimums, unique
  filter params / tab ids / enum values, tab and link filter rules, known types member by member (unknown members
  refused), unknown types: common shape + bounded plain JSON with any `endpoint`/`href` still same-origin.
  Access rule: permission or visible; visible-only only for `audience: 'platform'` (§8 answer 5).
- **Application** (`src/foundation/application.ts`): the KERNEL provider's `register()` binds the registry (before
  every other provider registers); `#checkScreens` at the last boot step (also when the route cache is used):
  freeze, refuse a rebound token (`screen_registry_rebound`), label keys without fallback must exist
  (`unknown_screen_message`), and `screen_path_conflict` for a path inside a resource page, under the API prefix or
  `/.well-known`, or matched by a GET route. Resources for that check are collected once and shared with the manifest.
- **Manifest** (`src/http/app/manifest-screens.ts`): per request and actor, deny by default; audience (tenant =
  actor.tenantId or a resolved tenant), permission via the bound PermissionProvider (none → deny; memoised per
  request; 250 ms budget), `visible` (exactly `true`, 250 ms budget, throw/other value/timeout → hidden and logged at
  most once a minute per screen, error text never logged); labels resolved in the request locale (`has` → `format`,
  else fallback, else key), control + bidi characters removed, caps 80/200/40/80; links to unseen/uninstalled
  screens dropped, undeclared link filters dropped; sort group (ungrouped first) → order (none last) → id, code-unit
  compare. **Navigation (§8 answer 4)** served as `navigation`: permission entries via the provider (none → deny),
  `permission: null` → signed-in actors only (guests none), off-site paths dropped and logged, icons only when valid.
- Tests: `test/foundation/screens.test.ts` (95: validation, ownership/spoofing, collisions in both orders, freeze,
  catalog check, ~40 attack-style endpoint/key/prototype cases, fast-check properties), `test/app/manifest-screens.test.ts`
  (28: per actor incl. guest/no provider/tenant actor vs platform screen, visible throws/lies/rejects/hangs, locale
  per request, forged HTML label stays a string, bidi stripped, links pass, 6-permutation boot-order identity, boot
  errors), `test/contracts/screens.test-d.ts` (9, misuse fails to compile). README "Admin screens (RFC-0016)".

## Deviations from the RFC text (intent kept)
1. **No unscoped `ScreenRegistry.add`** (§3.3 shows one): §8 answer 1 makes the registry per package, so the
   interface is `for(packageName).add(…)`; the app's own screens use `for('app')`.
2. **Labels are `ScreenText` (`{ key, fallback? }`)** in registrations (§8 answer 7); the served shape is unchanged
   (plain strings). A key that no catalog defines and that has no `fallback` stops the boot.
3. **Known types refuse unknown members** (typos fail at boot); a newer optional member therefore needs a framework
   that knows it. Unknown *types* pass their members through (plain JSON, endpoints still checked).
4. **Permission checks get the same 250 ms budget** as `visible` (RFC only states it for `visible`): fail closed.
5. **Extra path conflicts**: besides resource pages, a screen path under the API prefix, under `/.well-known` or matched
   by a `GET` route also stops the boot (the server would answer there, never the UI).
6. **Navigation `permission: null`** is served to signed-in actors only (the registry's doc said "everyone"): fail closed.
7. **A rebound `ScreenRegistryToken` stops the boot** (it would skip every check).
8. The docs/17 row (RFC §9 step 1 "docs/17 row final") lives in the hub; not changed from this branch.
9. **Guests get no screen** unless the registration sets `guests: true` (new optional member; only with
   `audience: 'platform'` and a `visible` check, which then decides alone). RFC §3.3 would have let a
   `visible`-only platform screen reach guests; the security review (M1) showed `platform` = "no tenant
   context" also covers guests and tenant members with no active team. The inspector's local mode sets
   `guests: true` (RFC-0016 step 3 must do this).
10. **`ScreenVisibilityContext.signal`** (new member): aborted when the 250 ms budget runs out; each check gets its
    own frozen context.
11. **The token is bound to a facade `{ for }`**, not the registry (freeze/check/entries stay private).
12. **`app.navigation` is frozen at the last boot step** (`navigation_frozen`), since it is now served; entries
    whose name is not an id are dropped (logged).
13. **Unknown types**: config capped at 64 KB / 2000 nodes, URL-like strings refused anywhere, and their `links`
    member is never served (can't be pruned per actor).

## Security review (2026-12-13, security-reviewer agent on 8b9413f + f3f8348)
No critical/high. M1 (platform audience admitted guests) fixed (deviation 9). Lows fixed: L1 any tenantId counts
as in-tenant; L2 abort signal + no permission checks for guests; L3 navigation checked concurrently; L4 unknown
types (caps, URL-like strings, links dropped); L5 facade; L6 navigation frozen + name check; L7 frozen per-check
context with the actor captured once; L9 `\p{Cc}\p{Cf}` stripped. **L8 (placeholder values `.`/`..`/empty must
be refused before filling `{rowKey}`) is for ui (step 2)** and the RFC text: the framework only serves templates.

## Gate (agent-reported until the coordinator re-runs it)
`STRUTVANE_TEST_DOCKER=require npm.cmd run ci` at **1a893be**, 3 runs in a row, all exit 0 (2026-12-13 ~01:40–02:10 IST):
328 files, **6,713 passed, 38 skipped** each; lint, typecheck, coverage thresholds, build and dist smoke green.
(An earlier run at f3f8348 failed one test only because sources were being edited while it ran.)

## Next
- Then ui (step 2, incl. L8), inspector (3, with `guests: true` for local mode), dashboards (4) per RFC §9.

---

# release/0.5.0: framework 0.5.0 integration branch (coordinator)

Merges `feat/query-aggregates` (RFC-0014) and `feat/manifest-belongs-to-many` (RFC-0011, H-02); next: `fix/0.5-acceptance`, then RFC-0016 screens (framework part). Each branch's own notes follow.

---

# fix/0.5-cancel: query cancel and aggregates review follow-ups (from `release/0.5.0` fc59954)

Worktree `packages/_work/fw-cancel`. No PR, no merge, no `changeset version` (the coordinator does those).

## Done (each with tests that failed on fc59954 and pass here)
1. **Keep the pool slot until a cancelled statement has ended.** The caller is still rejected at once, but
   the pg and MySQL drivers release (destroy) the session only when the driver's own query promise settles
   (`InFlight` in `cancel.ts`). Cancels past `maxCancels` are **queued** (`CancelGate`, queue bounded by the
   pool size; a queued cancel whose statement already ended is dropped), not skipped. MySQL/MariaDB
   per-statement backstop when a statement has a signal or a time limit: `/*+ MAX_EXECUTION_TIME(n) */` on a
   MySQL `SELECT`, `SET STATEMENT max_statement_time=s FOR …` on MariaDB reads/writes; the value is the time
   limit (or the driver's `statementTimeoutMs`, default 5 s, for a signal alone), rounded up to 1-2-5 steps
   so mysql2's prepared-statement cache sees at most 25 variants per statement. The `cancel.ts` module notes
   were corrected. Tests (real PG 18 / MySQL 8.4 / MariaDB 11.4): aborts in waves with cancel on never take
   more than pool + `maxCancels` new server connections and every cancel lands; with cancel off never more
   than the pool and every 5 s sleep ends at its backstop; a pool of 1 makes the next query wait until the
   aborted statement ended.
2. **Server-side cancel is opt-in.** Drivers default `cancel: false` (pg gained a `cancel` option). New keys
   `DB_QUERY_CANCEL` (`true`/`1`/`false`/`0`/empty, anything else refused) and `DB_MAX_CANCELS` (0–64,
   anything else refused), also `DB_<NAME>_…`, read by `databaseSettings` and passed by `openDatabase` /
   `openDatabaseLazily`. Docs: `config.ts` key table and TSDoc, README (settings line + Cancellation bullet,
   PgBouncer/proxy warning). Tests: `test/database/config.test.ts` (parsing, fail closed, prefixed keys) and
   a real-server wiring test through `openDatabase` on all three engines.
3. **The PostgreSQL backstop never raises the limit in force.** `statementTimeout()` is now a parameterised
   `set_config('statement_timeout', $1, true)` guarded by `pg_settings` (runs only when the session's value
   is 0 or larger), so pool settings, role defaults and connection-string options all count. Test: a 5 s
   pool with `timeoutMs` 60 000 stays `5s`; 300 lowers it to `300ms`; nothing outlives the transaction.
4. **Readable fields are not in 0.5.0:** warnings in the README aggregates section (blockquote), the TSDoc
   of `aggregate()`, `selectRows()`, `sum()`/`avg()`/`min()` and every spec helper (`aggregate-spec.ts`),
   the changeset; `src/http/errors.ts` comment reworded (the 400 mapping stays, request input is not
   supported). Readable fields themselves are NOT implemented (RFC-0014 follow-up).
5. **Lows:** `killQuery` races connect + `KILL QUERY` + close against the cancel timeout and destroys the
   killer connection (also one that opens late) — tests with a silent TCP server and a stand-in connection;
   the pg CancelRequest is skipped for TLS to a non-loopback host (`cancelTarget`, unit test) and for a
   custom `stream`/`connection`/`Client` (real-server test); a driver error after an abort is kept as the
   `QueryAbortedError` `cause` (fake-driver test).
- Changeset `.changeset/query-aggregates.md` extended (cancel bullet rewritten, opt-in bullet, warning).

## Not done / for the coordinator
- `.env.example` lives in the **skeleton** repo (`template/.env.example`), and its key list
  (`test/framework-env-keys.ts`) must gain `DB_QUERY_CANCEL` and `DB_MAX_CANCELS` (and the `QUERY_CANCEL` /
  `MAX_CANCELS` suffixes): suggested lines, commented as "off by default; keep off behind PgBouncer
  transaction pooling or a MySQL proxy": `DB_QUERY_CANCEL=false`, `DB_MAX_CANCELS=2`. Also the installer's
  env list and the docs site.
- Hub RFC-0014 "Implementation notes" item 6 and the follow-up list (keys now exist; cancel opt-in; slot held
  until the statement ends; MySQL/MariaDB backstops adopted for open question 4).
- Still open from before: readable fields, cancel behind PgBouncer (needs the container), TLS-wrapped
  CancelRequest, the R4 abort-storm soak.

## Test results (this worktree, 2026-12-13, *agent-reported*)
- Commits: e449ef9 (fix: slot held until the statement ended, cancel opt-in, backstops, lows), f3a1e28 (docs:
  request-input warning, README, changeset), 8e85ab0 (test: timing measured from send, robust under load).
- `test/database/orm/abort-server.test.ts` 55 passed, `abort.test.ts` + `config.test.ts` included: 116 passed.
- The new tests were run against fc59954 (copy with the new APIs stubbed): waves (both), slot hold, DB_QUERY_CANCEL
  wiring, the 60 s vs 5 s pool limit, the custom transport, the cause and every new helper failed there.
- Gate (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, logs `packages/_work/_test-logs/fw-cancel-gate{1..4}.log`):
  - run 1 (8e85ab0's parent, e449ef9 + f3a1e28): red, 1 test (mariadb slot-hold test measured from the abort; a slow
    observer saw the statement late). Fixed in 8e85ab0 (measure from send).
  - runs 2, 3, 4 at 8e85ab0 (01:51 → 02:11): **green, exit 0**, 325 files, 6,612 passed / 38 skipped, coverage
    96.34 / 91.02–91.03 / 97.2 / 97.46, build + dist smoke OK. No other vitest process ran meanwhile.
- One earlier non-gate run (whole `test/database` + `test/http` under other agents' load) saw the MySQL waves
  test count 5 > 4 once; the cancel connection is now closed with COM_QUIT (waits for the server), and the
  test prints the busiest processlist snapshot if it ever fails again.

# feat/query-aggregates: query aggregates, buckets, selectRows and cancellation (RFC-0014, issue #41)

Worktree `packages/_work/fw-agg2`, from `main` 3d50dd1 (0.4.2). **RFC-0014 is ACCEPTED** (decision #145,
2026-12-12). Target: `@strutvane/framework` 0.5.0. One minor changeset (`.changeset/query-aggregates.md`);
`changeset version` not run, no PR (the coordinator does both: RELEASE_ENABLED is on).

## Done (each with tests on the five ORM engines: MySQL 8.4, MariaDB 11.4, PostgreSQL 18, PGlite, SQLite)
1. **Scalar aggregates** `sum`, `avg`, `min`, `max`, `count(column)` (RFC §1, §1.1): exact text sums, exact
   JS averages (`scale + 4`, half away from zero), SQLite scaled-integer decimal sums and the precision-15
   limit, `aggregate_out_of_range`. Ignore limit/offset/order like `count()`.
2. **Grouped `aggregate({ by, values, orderBy, limit }, { maxGroups })`** (RFC §1, §1.3, §3 limits) and
   **`bucket()`** with the exact §5 SQL table; UTC only; Monday weeks; NULLs last; `maxGroups + 1` refused.
3. **`selectRows()`** (RFC §1).
4. **Error codes end to end** (RFC §4 table): `ormProblem` branches in `src/http/errors.ts` and RFC-0003
   catalog titles/details in `src/messages.ts`: `aggregate_too_many_groups` 422 (`params.max`),
   `aggregate_out_of_range` 500, `query_aborted` / `query_timed_out` 503 (mapped *before* the transient
   check, so a cancelled `57014` is never a retryable 503). `not_aggregatable` / `invalid_bucket` 400;
   `invalid_aggregate` / `invalid_select` stay 500. Tests: `test/http/orm-errors.test.ts`.
5. **Cancellation, all of RFC §4 rules 1–7** (`src/database/db/cancel.ts`, `connection.ts`,
   `pg-driver.ts`, `mysql-driver.ts`, `orm/abort.ts`, `orm/builder.ts#send`):
   - `RunOptions.signal` / `timeoutMs`, `Driver.acquire({ signal })`, `DriverSession.run(…, { signal })`.
   - rule 1: refused before borrowing; rule 2: the pool wait is raced in `Connection#acquire` (a late
     connection is released untouched; works for every driver incl. the SQLite/PGlite mutex);
   - rule 3: pg sends the protocol **CancelRequest itself** (16 bytes over `node:net`, backend id + secret
     from the pg client; open question 3 answered: no `Client#cancel`, which is undocumented and prints a
     deprecation warning through `activeQuery`); MySQL/MariaDB send `KILL QUERY <threadId>` on an unpooled
     connection. The session is *poisoned* (destroyed on release) and the caller is rejected at once;
   - rule 4: a finished statement is returned; rule 5: `cancelled` flag on transaction and `session()`
     state: later statements and COMMIT refused, connection destroyed; rule 6: the builder/connection map
     to `QueryAbortedError` before anything else; rule 7: `CancelGate` caps cancel connections per pool
     (`maxCancels`, default 2, 0–64; MySQL `cancel: false` for proxies);
   - PostgreSQL backstop: a tenant statement (its own one-statement transaction) gets
     `SET LOCAL statement_timeout = <remaining ms>` when the query has a timeout;
   - eager loads of `with()` inherit the signal/deadline (AsyncLocalStorage in `abort.ts`).
   - Tests: `test/database/orm/abort-server.test.ts` (real PostgreSQL/MySQL/MariaDB: sleep aborted after
     100 ms rejects < 1 s and is gone from `pg_stat_activity` / `processlist`, backend destroyed, next query
     works; timeout; rule 4; transaction COMMIT refused + nothing kept; `session()` destroyed; full-pool
     wait; `maxCancels: 0`; a 6-statement abort storm peaks at ≤ 2 cancel connections; the pg backstop) and
     `test/database/orm/abort.test.ts` (all engines: every terminal call, eager loads, SQLite/PGlite lock
     wait, builder `timeout()` on a running statement naming the table).
6. **Security and property tests** (RFC §6.1, §6.2, §6.5): `test/database/orm/aggregate-security.test.ts`:
   S.1 WHERE text + params shared by `get()` and `aggregate()`; a hand-built aggregate AST without the tenant
   condition refused by `assertSelectScoped`; `wherePolicy` (incl. NULL actor) scoping identical to `get()`;
   fast-check S.2 over random builder states (nested where/orWhere, wherePolicy `$actor`/NULL/not,
   withTrashed/onlyTrashed) incl. top-1 order and the ungrouped row; exact sums and `avg` vs a bigint
   reference; identifier injection through aliases, group/aggregate/bucket/selectRows columns, units,
   time zones, order directions/aliases always refused with **zero statements sent**; hidden columns in
   every position; **PostgreSQL RLS under a non-owner role** (real PG and PGlite): an unscoped, forged
   `orWhere(tenant_id = B)` aggregate as tenant A sees only A. (Soft deletes and ORM tenant scoping were
   already covered in `aggregates.test.ts` / `aggregate-grouped.test.ts`.)
7. **Type-level column kinds (RFC §1.2)**: the type generator writes `kinds: { col: 'kind'; … }` per table
   (`src/schema/generate/types.ts`, `TableShapes.kinds`, `ColumnKindsOf`). With kinds: `sum`/`avg` take
   integer/bigInteger/decimal/double only, `min`/`max` the orderable kinds, group keys the groupable kinds,
   `bucket` timestamp (any unit) / date (day/week/month) columns; a `double` sum is `number | null`, others
   `string | null`. Without kinds (older generated types) the row-type checks stay. Type tests in
   `test/database/orm/types.test.ts` (`sum('title')`, `avg('name')`, `max('title')`,
   `bucket('status', 'day')`, text/JSON/raw-timestamp group keys, unknown `orderBy` alias, fallback on
   `orders` without kinds). The ORM fixture gives kinds to users/posts/projects only, on purpose.
8. **Docs**: README section "Aggregates, buckets and plain rows" (v2 data layer) and the R3 threat-model
   bullet under "Security notes"; TSDoc on every new public API; changeset extended.

## Decisions taken on RFC-0014 open questions (the RFC's recommended options; unchanged)
1. UTC only. 2. `having` deferred. 3. pg cancel: the driver writes the CancelRequest itself (see above).
4. MySQL/MariaDB per-statement backstops (`MAX_EXECUTION_TIME`, `max_statement_time`): not added.
5. Integer sums are exact `string`. 6. Only `selectRows()`. 7. Monday weeks only. 8. Ordering by an exact
`avg` refused. Own choices: helper aliases use `__`; `cursorPaginate()` after `selectRows()` refused; the
builder's own `orderBy` is ignored by `aggregate()`; `orderBy`/`limit` without `by` refused.

## Deviations from the RFC (and why)
- **No ROLLBACK after a mid-statement cancel** (rule 5 says "ROLLBACK is attempted"): the cancelled
  statement may still hold the connection, so a ROLLBACK would queue behind it (up to `statement_timeout`
  when the cancel was skipped past `maxCancels`). The connection is destroyed instead, which rolls the
  transaction back on the server. ROLLBACK *is* attempted when no statement was in flight (pre-run abort,
  and always on SQLite/PGlite, whose "destroy" can't close the single connection).
- **The caller is rejected as soon as the signal fires**; it does not wait for the server to confirm the
  cancel. The statement disappears from the server shortly after (tests poll for it).
- **`SET LOCAL statement_timeout` only on the connection's own one-statement tenant transaction**, not
  inside an app's `transaction()`: there it would outlive the statement and cut the app's later
  statements short.
- **The CancelRequest is unencrypted** even on TLS connections (what `pg`'s own `Client#cancel` and libpq
  < 17 do). It carries only the backend id and a one-time secret. TLS-wrapped cancel (PG 17+ style) is a
  follow-up.
- A caller's own `AbortSignal.timeout()` reason also yields `query_timed_out` (reason is a `TimeoutError`).
- `maxCancels` is a driver option (`pgDriver(settings, { maxCancels })`, `mysqlDriver(o, s, { maxCancels,
  cancel })`), not yet a `DB_*` env key / `config/database.ts` `pool` setting (follow-up below).

## Not done (follow-ups, in priority order)
- `scopedQuery(Model, { policy, user })` in `auth`, `Model.column(name, { readable })` and `.readableBy()`
  (RFC §2/§3 readable fields) and their type test (`Model.column(name)` without `readable`). Today hidden
  columns are refused everywhere, but there is no readable-fields binding.
- Type test "`aggregate()` after `with()` fails to compile": needs the builder type to track `with()`;
  refused at run time today (`invalid_aggregate`).
- `DB_MAX_CANCELS` / `DB_SERVER_CANCEL` (and `DB_<NAME>_…`) wiring through `src/database/config.ts`.
- Cancel behind PgBouncer (RFC §6.6; needs a PgBouncer container in the test harness), the R4 abort-storm
  **soak** (`vitest.soak.config.ts`, N minutes), TLS-wrapped CancelRequest.
- S.2 property over the `belongsToMany` pivot join (hasMany is in the property): covered by fixed tests in
  `aggregates.test.ts`/`aggregate-grouped.test.ts`, not by the generator yet.
- Precision fixtures near `10^(p-s)` with a high-precision column, SQLite int64 overflow on a real engine,
  a `double` fixture column.
- Hub: docs/20 Laravel parity row; consumers (dashboards, charts) move to the new API.

## Test results (this worktree, 2026-12-12, *agent-reported* until the coordinator re-runs them)
- `test/database/orm/abort-server.test.ts`: 29 passed (real PG 18 / MySQL 8.4 / MariaDB 11.4).
- `test/database/orm/abort.test.ts`: 28 passed (five engines).
- `test/database` + `test/http` after the cancel work: 51 files, 1,878 passed, 8 skipped.
- `aggregate-security.test.ts` + `abort-server.test.ts` + `types.test.ts` + `aggregates.test.ts` +
  `test/schema`: 18 files, 418 passed.
- Gate results: see the bottom of this file.

## How to verify
```bash
npm ci
npx vitest run test/database/orm/abort-server.test.ts test/database/orm/abort.test.ts \
  test/database/orm/aggregate-security.test.ts test/database/orm/aggregates.test.ts \
  test/database/orm/aggregate-grouped.test.ts test/http/orm-errors.test.ts
STRUTVANE_TEST_DOCKER=require npm run ci   # the full gate (30–40 min); never two framework gates at once
```

## Gate runs (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, at d89cf5b)
- Run 1 (2026-12-12 23:41–23:53, with other packages' gates and an H-02 framework gate just ending):
  **red**, 3 files / 4 tests timed out (`resource-generation` ×2 at 60 s, `relations-include` postgres at
  120 s, `resource-crud` postgres: pg pool "connection timeout" while `migrate` opened a connection);
  6,531 passed, 38 skipped. The three files re-run alone: 32/32 passed. Load, not a code failure; the
  tests were not changed.
- Run 2 (2026-12-12 23:55 → 13 Dec 00:09): **green**, exit 0. 323 files; 6,535 passed, 38 skipped.
  Coverage 96.29 stmts / 90.93 branches / 97.17 funcs / 97.41 lines. Build + dist smoke OK.
- Run 3 (00:09 → 00:23): **green**, exit 0. 6,535 passed, 38 skipped. Coverage 96.31 / 90.93 / 97.17 / 97.43.
- Run 4 (00:23 → 00:36): **green**, exit 0. 6,535 passed, 38 skipped. Coverage 96.30 / 90.94 / 97.17 / 97.43.
- Runs 2–4: three in a row green, all five engines (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in throwaway
  containers, PGlite, SQLite), `STRUTVANE_TEST_DOCKER=require`. The 38 skips are the suite's usual
  engine-specific tests (e.g. the PGlite-only time-zone session tests on the other engines).


---

# feat/manifest-belongs-to-many: the manifest describes belongsToMany relations (H-02, RFC-0011 ACCEPTED 2026-12-12, decision #146)

## 2026-12-12 (account A, agent session): merged with main 0.4.2, aligned with the accepted RFC, gated
- **Merge:** `origin/main` (0.4.2, 28 commits) merged in (fcb9614, no rebase). Conflicts only in README.md (kept both: the RFC-0011 bullets and main's H-04 "Errors are problems" text) and NEXT.md.
- **Gap closed against the accepted RFC (§3a "both paths change together"):** H-04 is on main, so a duplicate under a composite unique index is now ONE `unique_combination` issue (path `[]`, `params.fields`). `ResourceController.assertLinkIsNew` now answers the same shape (`uniqueCombinationIssue`, keys in column order) with or without the index; the HTTP test checks both pivots (indexed `product_tag`, unindexed `category_product`) on every engine. Commit ad1f87e.
- **Changeset:** `.changeset/manifest-many-to-many.md` is now **minor** with user-facing wording (ships in 0.5.0 with RFC-0014 aggregates, per the coordinator). NOTE: RFC-0011's Compatibility section still says "a patch in the 0.4 line"; the hub RFC needs a one-line amendment, and the ui peer range decision (RFC: raise the floor to the first framework that sends `relations`) now means `>=0.5.0`, while ui keeps `^0.4.0` until that release.
- **Checked against the accepted RFC, no other gap found:** contract members and docs (§1); deny-by-default rules 1–5 and each capability's conditions (§2); the final prune pass after v1 `manifest.build` hooks and as the last v2 step (§2); duplicate check runs after policy + parent `update` checks, tenant-scoped (§3a, §4).
- **Gate** (`npm ci`, then `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, Docker Desktop up; logs `packages/_work/_test-logs/fw-h02-1212-gate{1..6}.log`) *(agent-run, coordinator to re-verify)*: runs **4, 5, 6 in a row green**, each 319 files, 6,145 passed / 30 skipped, coverage 96.37–96.38 / 90.97–90.99 / 97.22 / 97.49–97.5, build + dist smoke OK. Before them: runs 1 and 2 green (same numbers); run 3 failed once in the unrelated `test/commands/schedule-process.test.ts` ("two schedule:run processes on postgres": a child process exited 1 after 25 s while the machine was at 100% CPU with another agent's gate, then `database … is being accessed by other users` at cleanup). Re-run, not changed.
- **Still open (not this branch):** the v2 `Application` manifest runs no `manifest.build` hooks and the v2 `ResourceController` no `resource.beforeWrite` (pre-existing, worth its own issue); pivot index scoping (RFC "Deferred", 0.5 line).
- **Next:** coordinator re-runs the gate 3x; PR with `Closes #29`; CI on all OS; release with 0.5.0 (do NOT merge alone: RELEASE_ENABLED).

## 2026-12-07 (account A, agent session): done, draft PR open, waits for RFC-0011 acceptance (issue #29)
- **Contract (additive, `src/contracts/manifest.ts`):** `ResourceDescriptor.relations?: readonly ResourceRelationDescriptor[]`; `ResourceRelationDescriptor { name, kind: 'manyToMany', label, target, titleField, pivot }`; `PivotDescriptor { path, foreignKey, relatedKey, maxPerPage, capabilities }`; `PivotCapabilities { list, attach, detach }`. The WIP's `foreignKeyType`/`relatedKeyType` were removed (not in the RFC; a client uses the linked resource's `id` field type). `maxPerPage` was added after the architecture review (hub #22) and is in the revised RFC.
- **Builder (`src/http/app/manifest-relations.ts`, `manifest.ts`):** per actor, deny by default (allow-listed belongsToMany on a served pure pivot; target in this actor's manifest; two different visible id keys pointing at the two primary keys; at least one capability). `list` also needs `viewAny` on both parents and a visible pivot id; `detach` needs a visible pivot id. `pruneManifestRelations` runs last in the v2 manifest and after the v1 `manifest.build` hooks (`src/openapi/manifest.ts`): drops relations whose target is gone or kind is unknown; a hidden title field falls back to `id`. `maxListPageSize()` (`src/database/orm/resource.ts`) feeds `maxPerPage` from `Application#manifest`.
- **API change (`ResourceController.assertLinkIsNew`):** a duplicate link on a pure pivot (create, or update moving a link) answers 422 `validation_failed` with `unique` on each key, with or without a unique index (the index already answered that; the review assumed 409, see RFC §3a).
- **Facts found:** the v2 `Application` manifest runs no `manifest.build` hooks and `ResourceController` runs no `resource.beforeWrite` (only the v1 `createHttpApp` path does), so auth's field rules don't reach the v2 manifest at all (pre-existing; worth its own issue). The pivot-parent check in `assertPivotParentsUpdatable` uses each parent model's discovered policy (else admins-only), while the manifest uses each parent controller's resolved policy (explicit, discovered, fallback): they differ only for a controller with an explicit policy.
- **Tests:** `test/app/manifest-relations.test.ts` (unit: shape, policies, before(), guest, hidden target, no pivot capability, routes, eq filter, fillable, pure pivot, hidden/wrong/missing keys, id casts, primary-key targets, missing/mangled `relations`, maxPerPage, pivot without id, parents not listable, sides independent, self-referential same key, prune pass incl. v1 hooks); `test/database/orm/manifest-many-to-many.test.ts` (HTTP, SQLite/Postgres/MySQL/MariaDB: manifest per actor agrees with the API, list/attach/detach requests, duplicate links with and without the index); `test/contracts/types.test-d.ts` (exact members, readonly, kinds, required pivot/page size/capabilities); `relations-include.test.ts` unchanged and green (its indexed duplicate still 422).
- **Gate:** see the PR description (3 runs, logs `packages/_work/_test-logs/fw-h02-gate{1,2,3}.log`).
- **Changeset:** `.changeset/manifest-many-to-many.md` is **patch** (RFC-0011 Compatibility: 0.4.N so add-ons' `^0.4.0` peers accept it). The task brief asked for minor; flagged to the coordinator. `changeset version` not run.
- **Next:** RFC-0011 acceptance (hub PR #22, branch `rfc/manifest-belongs-to-many`); coordinator re-runs the gate 3x; PR CI on all OS; then the ui part (`feat/belongs-to-many` in ui, nothing committed yet) with its framework peer floor raised to the release carrying this; follow-ups: pivot index scoping (RFC Deferred), v2 manifest hooks.

# perf/lazy-boot-deps: heavy dependencies off the CLI startup path (issue #35, framework part)

Worktree `packages/_work/fw-lazy`, on top of `origin/main` 9e64e68. One patch changeset
(`.changeset/lazy-boot-deps.md`); `changeset version` NOT run. Not pushed: the coordinator reviews
and pushes. The auth part of #35 is strutvane-auth#20.

## Why they were loaded (traced with a `module.registerHooks` resolve/load hook, `list` in a fresh 0.4.1 app)
Every command module is imported eagerly by `src/console/commands/builtins.ts` (`list` needs each
command's name and flags), and several of them import helpers that statically imported a heavy
package at module scope:
- `diff`, `magicast` (+ `@babel/parser`), `node-diff3`: `builtins → app/index → app/key-rotate →
  commands/env → src/devkit/index.ts → secret-files.ts / app-patcher.ts (+ config-patcher.ts) /
  merge/merge.ts`.
- `oxc-parser` (native binding): `builtins → design → packages → make/apply → registry/compiler →
  registry/analyze.ts`; also `console/project/package-migrations.ts`, `migrations/sandbox.ts`,
  `runtime/inverse-relations.ts`, `schema/generate/model-options.ts`.
- `@clack/prompts`: `builtins → doctor → framework/run.ts → framework/prompter.ts`.
- `busboy`: the CLI loads the framework's own contribution (`dist/commands.mjs`) to list its
  commands; `commands.mjs → create-http-app → route → storage/multipart.ts`.

## Done
- `src/support/lazy.ts` (new, a leaf: imports only `node:module`): `lazy(load)` memoizes a sync
  loader and forgets a failed load (next call retries); `lazyRequire<T>(specifier)` loads a
  package with `createRequire(import.meta.url)` on first call. Node >= 24 `require()`s ES modules
  synchronously and shares the instance with `import` (tested). Sync callers keep their sync
  signatures, so no public API changes.
- Lazy now: `oxc-parser` (5 files), `magicast` (2), `diff`, `node-diff3`, `busboy` (loaded before
  the temp folder and outside the parser's try, so a missing package is a 500, never a "malformed
  upload" 400), `@clack/prompts` (`await import()` on the first question in
  `createInteractivePrompter`; tests still inject their own API).
- Tests: `test/support/lazy.test.ts` (memoization, falsy values, retry after failure, ESM-only and
  CJS packages, missing package error not cached); `test/support/lazy-boot-deps.test.ts` (source
  scan: no static value import of the six packages anywhere in `src/`, plus scanner unit cases).
  `scripts/smoke-dist.mjs` (part of `npm run ci`) now runs the BUILT `strutvane list` under a
  module-load hook and fails if any of the six loads; verified it fails on the 0.4.1 dist
  ("loaded @clack/prompts, diff, magicast, node-diff3, oxc-parser") and passes on this build.

## Results (boot app = fresh 0.4.1 app, `node node_modules/@strutvane/framework/dist/console/bin.mjs list`, Windows, machine under load)
| | modules | median of 5 (ms) | runs (ms) |
|---|---|---|---|
| before (0.4.1 dist) | 753 | 1,858 | 1303, 1688, 1858, 1901, 1957 |
| after (this branch) | 705 | 1,765 | 1676, 1758, 1765, 1813, 2013 |
| after, second pair | 705 | 2,106 | 2037, 2102, 2106, 2122, 2525 |
| before, second pair | 753 | 2,255 | 2183, 2226, 2255, 2336, 2735 |

After: `diff`, `oxc-parser`, `magicast`, `@babel/parser`, `@clack/prompts`, `busboy`, `node-diff3`
= 0 modules each. Unchanged: drizzle-orm 136, zod 95, hono 31, `@hono/zod-openapi` +
`zod-to-openapi`. Timing is noisy (other agents were running); the module count is the
deterministic number. The boot app's original `dist` was restored after measuring.

## Gate
Run 1 (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, real Postgres/MySQL/MariaDB via Docker,
quiet machine): exit 0. 317 files, 6,113 passed, 30 skipped; coverage 96.35 / 90.93 / 97.2 /
97.48; build ok; both dist smoke checks pass *(agent-reported)*. Only one run (usage budget);
after it, one comment line in `prompter.ts` was re-wrapped (biome check clean). The coordinator's
3x gate is still needed.

## Not done / next (need decisions)
- **Layering:** `src/devkit/*` now imports `../support/lazy.ts`. CLAUDE.md says devkit imports only
  `contracts` (and framework modules only `contracts` + `core`); `src/console` already imports
  `src/support/` today. `support/lazy.ts` is a pure leaf, but the coordinator should confirm
  `src/support/` as an allowed shared leaf layer, or move the helper into `contracts`/`core`.
- **Root entry (needs an RFC, out of scope here):** `@hono/zod-openapi` (+ `zod-to-openapi`, the
  ~305 ms item) is still loaded by `list` because the CLI boots the app
  (`main → foundation/load.ts → the app's bootstrap → @strutvane/framework` root `index.mjs →
  create-http-app`). The root entry re-exports the whole HTTP stack. I also tried loading
  `runtime/server.ts` lazily in `src/commands.ts`: no gain while the root entry pulls it in
  (713 modules, more chunks), so it was reverted; worth redoing together with the root-entry split.
- drizzle-orm (136) comes from `runtime/migrations.ts`/`migrations/files.ts`/`repository` in
  `commands.mjs` and the root entry; zod (95) from `devkit/index.ts` schemas. Both core, left as is.
- Possible larger win: let `builtins.ts` register command metadata and import each command's
  implementation on demand (a console-internal change, no public API).

## How to verify
1. `npx vitest run test/support` (31 tests).
2. `npx tsdown && node scripts/smoke-dist.mjs` (prints "list starts without …").
3. Module count: run `list` in a fresh app with a `module.registerHooks` load hook counting
   `node_modules/<pkg>` URLs, before and after copying this `dist/` into the app.
4. Gate: `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`.


---

# Merged: fix/0.5-acceptance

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
