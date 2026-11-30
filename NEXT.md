# v2/cache: the 0.3 cache (Laravel's cache, TypeScript-native)

Branch `v2/cache`, local only, from framework `main` 79d5b78 (0.2.0-next.2). **Nothing is
committed** (the lead's instruction: the office git identity is active). Every change is an
uncommitted file in this worktree (`C:\personal_projects\strutvane-work\fw-cache`).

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
  review M2): an id from user input can't read across tenants. Outside requests it names any tenant.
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
`cd C:\personal_projects\strutvane-work\fw-cache && npm ci && npm run ci` (Docker on for the real
servers), or just the cache suites:
`npx vitest run test/cache test/commands/cache-commands.test.ts test/commands/cache-store.test.ts test/facades test/schema/text-size.test.ts`.
