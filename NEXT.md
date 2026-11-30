# v2/cache: the 0.3 cache (Laravel's cache, TypeScript-native)

Branch `v2/cache`, from framework `main` 79d5b78 (0.2.0-next.2). The cache itself is committed
as 62c8e3f. The 2026-11-30 review fixes below are **uncommitted** in this worktree
(`C:\personal_projects\strutvane\packages\_work\fw-cache`); the coordinator commits them.

## Cache design

### What existed (0.2.0-next.2)
- `CacheStore` contract (`get/has/put/add/increment/ttl/forget/flush`), `CacheManager`
  (`store(name)`), `CacheDriverRegistry.extend()`, `MemoryCacheStore` (held live references),
  `FileCacheStore` (sha-256 file names, atomic rename, per-key `wx` lock file), `Cache` facade with
  `remember`, `cache:clear`, `cache:forget`. No tags, no locks, no database store, **no tenant
  scoping** (private finding: `Cache.remember('dashboard', …)` in a multi-tenant app was a global
  key, so tenant B could be served tenant A's dashboard).
- `@strutvane/redis` 0.2.0-next.1 rebinds `CacheManagerToken` with its own manager whose
  `store()` returns a plain `RedisCacheStore` (it has `forTenant(id)`, `many`, `putMany`,
  `flexible`; no compare-and-delete lock API on the store).

### Layers (Laravel's Store / Repository split)
1. **Store** (`CacheStore`, unchanged required methods, so every existing driver keeps working)
   plus **optional capabilities**, detected at run time:
   - `forTenant(tenantId): CacheStore`: a view whose keys, tags, locks and `flush()` belong to one
     tenant. The shape is exactly what `RedisCacheStore` already has, so Redis tenants are
     isolated by Redis key spaces (`…cache:t:<id>:`) with no change to the redis repo.
   - `CacheLockStore` (`acquireLock/releaseLock/forceReleaseLock/lockOwner`): atomic
     compare-and-delete per store. Memory, file and database implement it.
   - `PrunableCacheStore.pruneStale()`: delete expired entries and locks (file, database).
2. **Repository** (`CacheRepository`, what `Cache` and `Cache.store(name)` return): key checks,
   JSON-only values, tenant scoping, `remember/rememberForever/flexible`, `many/putMany`,
   `increment/decrement`, `pull`, `forever`, `tags()`, `lock()/restoreLock()`, `global()`,
   `forTenant()`. It works over **any** store, including a package's.

### Tenant safety by default (ADR-0007 spirit: fail closed)
- The tenant comes from the ORM tenant (`runWithTenant`, set per request when tenancy is on) or
  the request context's `tenant.id`. If both exist and differ: `cache_tenant_conflict` (never guess).
- Inside a tenant context every key, tag and lock is that tenant's. Outside, keys are global.
- `Cache.global()` is the explicit escape hatch (shared lookups, app-wide flags).
  `Cache.forTenant(id)` targets a tenant explicitly (jobs, console commands).
- How the scope is made:
  - store has `forTenant` → use it (memory: separate namespace map; file: `t-<sha256(id)[:32]>/`
    sub-folder; database: `scope` column = sha-256 of the tenant id; redis: its key space);
  - store without it → keys are prefixed `t:<id>:` and global keys may not start with `t:`
    (no aliasing). `flush()` inside a tenant on such a store **throws**
    `cache_tenant_flush_unsupported` instead of wiping every tenant.
- Tenant ids: 1–128 of `A-Z a-z 0-9 _ -` (same rule as `@strutvane/redis`); anything else is
  refused, so an id can never smuggle a separator or a path.
- Root `flush()` (global scope) empties the whole store, every tenant included (Laravel's and the
  redis store's semantics); `cache:clear` is guarded in production.

### Keys
- Non-empty strings, at most 1024 UTF-8 bytes (redis's limit), no NUL. Keys starting with `__sv:`
  are reserved for the framework (tag versions, flexible timestamps): a user key can never forge
  a tag namespace. Stores never use keys as paths or SQL: file names and database primary keys are
  sha-256 digests (also dodges MySQL's case-/accent-folding collations and length limits).

### Values (JSON only)
- Encoded by the repository before any store sees them: `null`, booleans, finite numbers,
  strings, arrays, plain objects, and objects with `toJSON` (a `Date` comes back as a string).
  Refused with `cache_value_not_serializable`: `undefined` at the top, functions, symbols,
  `BigInt`, `NaN`/`Infinity`, cycles, `__proto__` own keys, `constructor.prototype` objects,
  depth > 64. Refused with `cache_value_too_large`: encoded size above the repository's
  `max_value_bytes` (default 1 MiB).
- Decoded with `parseJsonSafely` (depth/keys limits, refuses `__proto__`). Reading never revives
  classes or code. A corrupt or foreign value reads as a miss, never a crash. Values from a store
  we don't own (redis) are checked again on read (`__proto__` → miss).
- The memory store now keeps encoded JSON, so a caller mutating a cached object can't change the
  cache (it used to hand out live references).

### Tags (correct invalidation on every store)
- Laravel's namespace scheme: each tag has a random version id at `__sv:tag:<name>` (created with
  atomic `add`); a tagged item lives at `__sv:tagged:<sha256(versions)>:<key>`. `tags(T).flush()`
  replaces the version of every tag in `T`, so every item stored under any tag set containing one
  of them becomes unreachable at once, on any store. Tag sets are de-duplicated and sorted, so
  `tags(['a','b'])` and `tags(['b','a'])` are the same set. Tags live inside the tenant scope.
- Trade-off (Laravel's too): invalidated entries stay until they expire (forever ones until a full
  flush); `cache:prune-stale` removes expired ones.

### Locks
- `Cache.lock(name, seconds, owner?)` → `get(callback?)`, `block(seconds, callback?)` (polls,
  then `cache_lock_timeout`), `release()` (only by the owner: atomic compare-and-delete),
  `forceRelease()`, `owner`, `isOwnedByCurrentProcess()`; `Cache.restoreLock(name, owner)`.
- Owners are 128-bit random tokens. A positive ttl is required (a crashed holder must not block
  forever). Memory: one process; file: every process on the machine (per-key `wx` lock file
  around the compare-and-set); database: every process (`cache_locks` primary key + conditional
  `UPDATE … WHERE expiration <= now` takeover + `DELETE … WHERE owner = ?`).
- A store without lock support (published redis 0.2.0-next.1): `cache_locks_unsupported` with a
  hint, never a racy emulation.

### flexible (stale-while-revalidate)
- `flexible(key, [fresh, stale], compute)`: value at `key` (ttl = stale), created-at at
  `__sv:flexible:<key>`. Fresh → served; stale → served and refreshed in the background (one
  refresher per key via `add` on a guard key); missing/expired → computed now. Background failures
  go to the framework logger (key digest only), never an unhandled rejection. `settle()` awaits
  pending refreshes (tests, graceful shutdown).

### Stores
- `memory`, `file`, `database` (new), plus package drivers (`redis`).
- database: tables `cache (key varchar(64) pk, scope varchar(64), value mediumtext, expiration
  bigint null)` and `cache_locks (key varchar(64) pk, scope varchar(64), owner varchar(64),
  expiration bigint)` from `node strut cache:table`; SQLite, PostgreSQL, MySQL and MariaDB. Needs
  `t.mediumText()` (added to the schema builder: MEDIUMTEXT on MySQL/MariaDB, TEXT elsewhere),
  because MySQL TEXT stops at 64 KiB.

### Commands
- `cache:clear [--store=] [--tags=a,b] [--tenant=<id>]`, `cache:forget <key> [--store=] [--tenant=]`,
  `cache:table [--force]`, `cache:prune-stale [--store=]`.

### Rate limiter backing
- `RateLimiter` (Laravel's `RateLimiter::attempt/hit/tooManyAttempts/attempts/remaining/
  availableIn/clear`) over a repository; global by default (limits are about callers, and keys
  carry the caller), `forTenant()` for per-tenant quotas. The `throttle` middleware keeps
  `RateLimitStoreToken`.

### Decisions taken while building (and why)
- Tag / flexible / guard keys hash the caller's key (`__sv:tagged:<ns>:<sha256(key)>`), so a
  1 KiB user key still fits Redis's 1 KiB key limit.
- `Cache.forTenant(other)` inside a tenant's request throws `cache_tenant_conflict` (security
  review M2). Since round 2 (L-A) the same holds inside *any* request context, tenant or not,
  unless trusted code passes `{ crossTenant: true }`. Outside requests it names any tenant.
- UUID tenant ids are lowercased (the ORM does the same); other ids keep their case.
- `RateLimiter.attempt()` counts first, then compares (review M1: check-then-hit let a parallel
  burst through). A refused attempt counts too.
- The memory store never evicts a live lock; when full of live locks a new one is refused (review L2).
- `CacheRepository.unscopedStore` (not `.store`): the raw store's `flush()` empties every tenant (L7).
- The database store retries a statement on a deadlock / lock-wait timeout outside a transaction
  (found by the multi-process test: MySQL reports `ER_LOCK_DEADLOCK` when inserts of one key meet a
  delete). Inside a transaction the error goes up (the engine rolled the transaction back).
- The cache tables are `{ internal: true, global: true }`: without `global` the ORM statement guard
  refuses the cache's SQL inside every tenant request of a tenancy app (test proves both).
- `max_value_bytes` ≤ 64 MiB, and ≤ 16 MiB − 1 for a database store (MEDIUMTEXT).

## Security review round 2 fixes (2026-11-30, agent session; uncommitted)

### Fixed (each with tests)
- **M-B `pull()` one-time values:** `pull` now reads, then returns the value only if *its own*
  `forget` deleted the entry; losers get their fallback. Contract made explicit on
  `CacheStore.forget` (one atomic delete that reports its result). Checked: memory (synchronous
  check-and-delete), file (under the key lock), database (`DELETE … WHERE key = ? AND live`,
  `rowsAffected`), and `@strutvane/redis` 0.2.0-next.1 (`UNLINK` count > 0; read only, not edited).
  Tests: contract "exactly one of 24 concurrent forgets" and "exactly one of 50 parallel pulls"
  (3 rounds, two store objects for shared stores) on every store kind.
- **M-C unbounded expired entries:** new `src/cache/prune-lottery.ts`. File and database stores
  run a lottery on `put`/`add`/`increment` (default 1 in 100 deletes up to 100 expired; options
  `pruning: { odds, limit, random }`, config `prune_odds` / `prune_limit`, `0` = off). Database:
  table-wide `DELETE … LIMIT` (MySQL/MariaDB) or a limited sub-select (PostgreSQL/SQLite), outer
  `expiration <= now` re-checked so a re-written row survives; entries first, then locks; never
  inside the caller's transaction; best effort. File: samples up to 4×limit random entry files of
  the folder being written, deletes expired ones under their own key lock (after the writer's lock
  is released). File reads (`get`/`has`/`ttl`) delete an expired file under its key lock
  (re-checked). Tests: `test/cache/pruning.test.ts` (lottery maths and checks, limit honoured, live
  and forever entries kept, add/increment take part, odds 0, a 240-key stream stays bounded,
  database locks + no prune inside a transaction, file read deletion) on file and every database
  engine; config validation in `cache-commands.test.ts`.
  **For the skeleton (a different repo; not edited here):** schedule `cache:prune-stale` daily in
  the generated app's schedule once the scheduler lands; the lottery bounds growth but doesn't
  remove everything (file-store locks are only pruned by the command).
- **L-C lone surrogates:** `assertKey` refuses `!isWellFormed()` keys (and so lock names), tags are
  checked in `normalizeTags`, and every store checks keys again (`assertStoreKey` in memory, file,
  database), reserved `__sv:` keys included. Whole-class tests: every repository entry point × 5
  ill-formed strings × 4 repository shapes, and every store method on every store kind.
- **L-G database lock expiry:** `Math.ceil(now + ttl*1000)` for locks and entries (`#expiry` was
  `Math.round`; ceil never shortens). Contract test with 10.5 ms and 1.25 s locks and a 1.0005 s
  entry on every store kind.
- **L-A `forTenant`:** inside **any** request context (also central requests with no tenant) or a
  `runWithTenant` context, only the active tenant may be named; anything else is
  `cache_tenant_conflict` unless trusted code passes `{ crossTenant: true }` (also on the facade
  and `RateLimiter.forTenant`; new exported type `CacheForTenantOptions`). The id check still
  applies with the opt-in. `unscopedStore` stays public (cache:prune-stale and packages need it)
  but its TSDoc and the README now say "trusted maintenance code only" and why. README claim about
  user input corrected. Tests in `repository.test.ts`.
- **M-A (documented only, decision below):** README and `database-store.ts` TSDoc say the cache
  table holds every tenant without RLS and what that means.

### Decision needed from the lead: M-A, tenant isolation of the database cache table
The `cache` table is `global` (no `tenant_id`, no RLS); tenants are separated only by the store's
`scope` column and tenant-salted key digests. Any SQL on the app's connection that ignores the
scope (a bug, raw SQL, a reporting tool on the same role) can read other tenants' cached values.
Options:
- **(a) Database-enforced:** add a nullable `tenant_id uuid` (or keep `scope`) and a PostgreSQL
  RESTRICTIVE policy `tenant_id IS NULL OR tenant_id = app.tenant_id` with `ENABLE` + `FORCE`, the
  store setting the tenant per statement like the ORM. Matches ADR-0007; PostgreSQL only (MySQL,
  MariaDB and SQLite stay as today); needs the store to run tenant statements through the
  tenant-setting path, and the global-row exception must be reviewed (NULL rows readable by all).
- **(b) Per-tenant encryption:** encrypt tenant-scoped values with a key derived by HKDF from
  `APP_KEY` and the tenant id (`Encrypter` exists). Works on every engine and also protects backups;
  costs CPU per read/write, key rotation must re-key or tolerate misses (a cache can just miss),
  and it doesn't stop row deletion or counting.
- **(c) Document only** (done now): keep sensitive per-tenant data out of the database store.
- **Recommendation: (b)** as the default for tenant-scoped values on the database store: it works
  on all four engines, needs no tenant plumbing in the store, and a cache tolerates a miss on key
  rotation; add (a) later for PostgreSQL apps that want defence in depth. Needs a short RFC
  (cache RFC, see below) before implementation.

### Still open (not done in this session)
- Review findings **L-B, L-D, L-E, L-F** (details in the private findings file).
- **The cache RFC is missing in the hub** (`docs/rfcs/`): public API added in 0.3 (repository,
  store capabilities, `forTenant` options, prune lottery config) needs one before release.
- The full gate (`npm run ci`) was not run (another heavy gate was running); only targeted suites.

### Test results (agent-reported, 2026-11-30; targeted runs only, full gate not run)
- `STRUTVANE_TEST_DOCKER=require npx vitest run test/cache test/commands/cache-commands.test.ts
  test/commands/cache-store.test.ts test/facades test/foundation/exports.test.ts
  test/readme.test.ts`: **15 files, 304 passed, 0 skipped** (memory, file, SQLite, PGlite,
  PostgreSQL 18, MySQL 8.4, MariaDB 11.4), 139 s. Containers removed afterwards.
- `npx tsc --noEmit`: clean. `npx biome check .`: no errors (3 pre-existing warnings in untouched
  test files: `test/console/generators.test.ts`, `test/http/conditional-permissions.test.ts`).

## Status (2026-11-29, agent session; nothing committed)

### Done
- Schema builder: `t.mediumText()`, `t.longText()` (`textSize` in `ColumnDef`, DDL, snapshot,
  drift check).
- `src/cache/`: `errors.ts`, `keys.ts`, `tenant.ts`, `serializer.ts`, `contract.ts` (optional
  capabilities + guards), `repository.ts` (`CacheRepository`, `TaggedCache`, `KeyValueCache`),
  `lock.ts`, `rate-limiter.ts`, `service.ts` (`CacheToken`, `ManagedCacheService`),
  `database-store.ts`, `tables.ts`, `file-store.ts` (tenant folders, locks, prune), `store.ts`
  (`database` driver, `max_value_bytes`, `cacheValueLimits`), `drivers.ts`; memory store rewritten
  (`src/http/app/memory-cache.ts`).
- Facade `Cache` → repositories; app binds `CacheToken`; commands `cache:clear --tags --tenant`,
  `cache:forget --tenant`, `cache:table`, `cache:prune-stale`; root exports.
- Tests (`test/cache/*`, `test/commands/cache-commands.test.ts`, `test/schema/text-size.test.ts`,
  facade type tests): store contract on memory, file, SQLite, PGlite, PostgreSQL 18, MySQL 8.4,
  MariaDB 11.4; tenant attack suite on every store; repository API; property tests (JSON
  round-trip, decode fuzz, model-based tags); 4 child processes × 8 on one lock (file, PostgreSQL,
  MySQL, MariaDB); tenancy-app ORM guard. Cache suites: 13 files, 243 tests green (agent-reported,
  run 11:40).
- Security review (security-reviewer agent): 0 critical/high; M1, M2, L1–L4, L6–L8 and the
  16 MiB cap fixed with tests; L5 (server clocks) documented.
- README "Cache" section, changeset `.changeset/cache-0-3.md` (minor, pre `next`), CLAUDE.md line.

### Gate evidence (agent-reported; STOPPED by the coordinator at the usage cap, 12:27)
- Run 1 (11:4x–12:07): **green**. Lint, typecheck, 204 files / 3436 passed / 17 skipped,
  coverage 96.35 / 90.83 / 97.18 / 97.36 (src/cache 96.98 / 92.33 / 100 / 98.63), build, dist smoke.
- Run 2 (12:07–12:26): **red, 1 test**: `test/migrations/v2/runner.test.ts > migrator on mysql >
  rows survive renames and the SQLite table rebuild on the way down` (238 s: timed out under load;
  other worktrees' gates were running at the same time). Not a cache test, and the migrator code
  is untouched by this branch except `textSize` in DDL (that test uses no text sizes). Treat as
  load flakiness until a quiet re-run says otherwise.
- Run 3: not started (the loop stops on red). **The 3× green gate is NOT done.**
- Every test container this agent started was removed by the test setup (none left).

### Next (in order)
1. On a quiet machine: `npm ci && npm run ci` 3× in a row. If the MySQL migrator test fails again
   in isolation (`npx vitest run test/migrations/v2/runner.test.ts`), investigate before merging.
2. Coordinator: review the diff, commit on `v2/cache` with the personal identity, push.

### Left / follow-ups
- `@strutvane/redis` (not touched): could implement `CacheLockStore` on its store (Lua
  compare-and-delete) so `Cache.lock()` works on Redis; it already satisfies `forTenant`.
  Its own manager binds `CacheManagerToken`; `CacheToken` wraps it automatically.
- Not done: `cache:table --table=` (custom names need an edited migration), a `RateLimiter`
  facade, `Cache.memo()`, Redis-style physical tag cleanup (invalidated entries expire instead).
- Pre-existing (not in this change): `src/cache/file-lock.ts` stale-takeover race between
  `isStale` and `renameSync` (review note); the SQLite driver has no busy timeout, so a SQLite
  file shared by several processes can report "database is locked" (the store retries a few times).
- Nothing committed or pushed (lead's instruction); the coordinator commits from this worktree.

### How to verify
`cd C:\personal_projects\strutvane\packages\_work\fw-cache && npm ci && npm run ci` (Docker on for
the real servers), or just the cache suites (`STRUTVANE_TEST_DOCKER=require` to insist on the
servers; `test/cache` includes the new `pruning.test.ts`):
`npx vitest run test/cache test/commands/cache-commands.test.ts test/commands/cache-store.test.ts test/facades test/schema/text-size.test.ts`.
