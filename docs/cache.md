# Cache

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Cache](https://strutvane-docs.vercel.app/docs/latest/cache/).

Laravel's cache, TypeScript-native. `config/cache.ts` names the stores; `Cache` (from `@strutvane/framework/facades`) is the default store and `Cache.store('file')` another one.

```ts
// config/cache.ts
export default defineConfig((env) => ({
  default: env.string('CACHE_STORE', 'file'),
  stores: {
    file: { driver: 'file' },                 // storage/framework/cache, every process on one machine
    database: { driver: 'database' },         // the cache + cache_locks tables, every server
    memory: { driver: 'memory', max_value_bytes: 65_536 },
  },
}))
```

```ts
import { Cache } from '@strutvane/framework/facades'

const stats = await Cache.remember('stats', 60, () => computeStats())   // ttl: seconds or a Date
const feed = await Cache.flexible('feed', [5, 60], () => buildFeed())   // stale-while-revalidate
await Cache.tags(['posts', `users:${user.id}`]).put('timeline', timeline, 300)
await Cache.tags(['posts']).flush()                                     // every item tagged posts
await Cache.lock('reports:monthly', 120).get(() => buildReport())      // one process at a time
await Cache.increment('visits'); await Cache.add('welcome:42', true, 3600)
```

The whole Laravel API is there: `get` (with a fallback), `many`, `has`/`missing`, `put` (a ttl of 0 or less forgets), `putMany`, `add`, `forever`, `increment`/`decrement`, `pull`, `forget`, `ttl`, `flush`, `remember`/`rememberForever`, `flexible`, `tags()`, `lock()`/`restoreLock()` (`get`, `block(seconds)`, owner-only `release`, `forceRelease`), plus a `RateLimiter` (`attempt`, `hit`, `tooManyAttempts`, `remaining`, `availableIn`, `clear`).

- **Tenant-safe by default.** Inside a tenant context (a request of a multi-tenant app, or `runWithTenant`) every key, tag and lock belongs to that tenant: `Cache.remember('dashboard', …)` is one entry per tenant, and a tenant's `Cache.flush()` empties only its own entries. `Cache.global()` is the explicit escape hatch for app-wide data (countries, feature flags); `Cache.forTenant(id)` names a tenant in jobs, commands and the scheduler (outside any request). Inside a request (with or without a tenant) or `runWithTenant`, it accepts only the active tenant and refuses any other id with `cache_tenant_conflict`, so a tenant id taken from a route parameter, header or body can't reach another tenant's cache, from a tenant's request or a central one. Trusted code that has already authorized the target tenant (a platform admin screen) opts in visibly with `Cache.forTenant(id, { crossTenant: true })`; never pass that because an id came from the request. `RateLimiter.forTenant()` follows the same rule. UUID tenant ids are lowercased (one namespace per tenant, as in the ORM). Malformed tenant ids, or an ORM tenant that differs from the request's, fail closed. Outside a tenant, `flush()` empties the whole store.
- **JSON only.** Values are `null`, booleans, finite numbers, strings, arrays and plain objects (a `Date` is stored as its ISO string). Anything JSON would silently change (`undefined` in an array, functions, `BigInt`, `NaN`, `Map`, class instances, cycles) and prototype-pollution payloads (`__proto__`, `constructor.prototype`) are refused with `cache_value_not_serializable`; reading never revives classes or code, and a poisoned entry reads as a miss. Each store keeps values up to `max_value_bytes` (default 1 MiB, `cache_value_too_large`). Keys are 1 to 1024 bytes of well-formed text (a lone UTF-16 surrogate, half of an emoji, is refused with `cache_key_invalid`, as are such tags with `cache_tag_invalid`: stores hash keys as UTF-8, where every lone surrogate becomes the same replacement character); `__sv:` is reserved for the framework. `pull()` hands a value to one caller only: when several pull one key at once, the one whose delete removed the entry gets it and the others get their fallback, so it is safe for one-time tokens.
- **Tags** use Laravel's versioned namespaces, so a flush invalidates every item stored under any set containing the tag, on every store, at once. Read an item with the same tags (any order) it was stored with. Invalidated items stay until they expire.
- **Locks** have a random owner token and always a ttl (a crashed holder can't block forever); only the owner can release (`Cache.restoreLock(name, owner)` in another process). The memory, file and database stores have locks; a store without atomic locks refuses (`cache_locks_unsupported`) instead of emulating them.
- **The database store:** `node strut cache:table && node strut migrate` creates `cache` and `cache_locks` (SQLite, PostgreSQL, MySQL, MariaDB). Keys are stored as SHA-256 digests (no case- or accent-folding collisions on MySQL), values as `MEDIUMTEXT` on MySQL/MariaDB, and `add`, `increment` and locks are atomic without table locks. Inside `transaction(…)` on the same connection, cache writes commit or roll back with it, so take locks before opening a transaction. Expiry uses each app server's clock: keep servers in sync (NTP). `cache:table` writes the default table names; edit the migration if you set `table`/`lock_table`. A database store keeps values up to 16 MiB. **The cache table has no row-level security:** every tenant's entries share one table, kept apart by a `scope` column and tenant-salted key digests that the store applies itself, not by a PostgreSQL RLS policy. Code holding the database connection (raw SQL, a reporting tool on the same role) can read every tenant's cached values. Keep highly sensitive per-tenant values (tokens, personal data) out of the database store, or use the file or Redis store for them; a database-enforced option is being decided.
- **Expired entries don't pile up.** The file and database stores keep expired entries until they are removed, and keys can come from callers (rate limits carry the client address). So about one write in 100 (`put`, `add`, `increment`) also deletes up to 100 expired entries (`prune_odds` and `prune_limit` per store in `config/cache.ts`; `prune_odds: 0` turns it off), the database store never inside your transaction. The file store also deletes an expired file when it reads it. `cache:prune-stale` still removes everything expired, locks included: schedule it daily.
- **Rate limits:** `RateLimiter.attempt()` counts first and then compares, so a burst of parallel requests can't slip past the limit; counters are global (a caller's limit holds in every tenant) unless `forTenant(id)` asks for a per-tenant quota.
- **Package stores** (`@strutvane/redis`) get all of this: the repository works over any `CacheStore`, and uses a store's optional `forTenant()`, `acquireLock()`…, `pruneStale()` when it has them.
- **Commands:** `cache:clear [--store=] [--tags=a,b] [--tenant=<id>]`, `cache:forget <key> [--store=] [--tenant=<id>]`, `cache:table [--force]`, `cache:prune-stale [--store=]` (schedule it daily for the file and database stores). Tags are per tenant: `--tags` without `--tenant` flushes the app-wide tags. `Cache.store(name).unscopedStore` is the raw store for **trusted maintenance code only** (framework commands, a package wrapping the store): it has no tenant scope, no key or value checks, and its `flush()` empties every tenant. Never use it in request handling or with a key or tenant id from user input.
