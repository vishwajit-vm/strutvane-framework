---
'@strutvane/framework': minor
---

The 0.3 cache, Laravel's cache in TypeScript. `Cache` and `Cache.store(name)` now return a
`CacheRepository` over any store (memory, file, the new `database` store, or a package's such as
`@strutvane/redis`):

- **Tenant-safe by default:** inside a tenant context (the request's tenant or `runWithTenant`)
  keys, tags and locks are that tenant's, so `Cache.remember('dashboard', …)` can no longer serve
  one tenant's data to another. `Cache.global()` is the explicit escape hatch,
  `Cache.forTenant(id)` names a tenant (only the same tenant inside a tenant's request). Stores scope themselves through an optional
  `forTenant()`; for stores without it keys are prefixed and a tenant-wide `flush()` is refused.
- **API:** `get` with a fallback, `many`, `missing`, `putMany`, `forever`, `pull`, `ttl`,
  `increment`/`decrement` with a ttl, ttls as seconds or a `Date` (0 or less forgets),
  `flexible` (stale-while-revalidate), `tags()` with correct invalidation on every store, atomic
  `lock()` / `restoreLock()` (`get`, `block`, owner-only `release`, `forceRelease`), and a
  `RateLimiter` (`attempt`, `hit`, `tooManyAttempts`, `remaining`, `availableIn`, `clear`).
- **JSON only:** values that JSON would silently change (functions, `BigInt`, `NaN`, `Map`, class
  instances, cycles) and prototype-pollution payloads are refused with
  `cache_value_not_serializable`; `max_value_bytes` per store (default 1 MiB) with
  `cache_value_too_large`. The memory store now hands out copies, never live references.
- **Database store:** `{ driver: 'database' }` on SQLite, PostgreSQL, MySQL and MariaDB, with the
  `cache` and `cache_locks` tables from `node strut cache:table`. Keys are SHA-256 digests (no
  collation surprises), `add`/`increment`/locks are atomic without table locks.
- **File store:** tenant folders, cross-process locks, `pruneStale()`.
- **Commands:** `cache:clear --tags=a,b --tenant=<id>`, `cache:forget --tenant=<id>`,
  `cache:table`, `cache:prune-stale`.
- **Schema builder:** `t.mediumText()` and `t.longText()` (MEDIUMTEXT/LONGTEXT on MySQL and
  MariaDB, TEXT elsewhere).
- New exports: `CacheRepository`, `TaggedCache`, `CacheLock`, `RateLimiter`, `CacheToken`,
  `ManagedCacheService`, `DatabaseCacheStore`, `cacheTablesMigration`, `CacheError`,
  `LockTimeoutError`, the optional store capabilities (`TenantScopableCacheStore`,
  `CacheLockStore`, `PrunableCacheStore`) and their guards.

Upgrading: code that typed `Cache.store()` as `CacheStore` keeps working (the repository has every
store method; `.unscopedStore` is the raw store). Cached values that are not plain JSON now throw instead of
being silently changed. Keys starting with `__sv:` are reserved.
