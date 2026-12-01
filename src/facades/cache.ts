/**
 * The `Cache` facade: the current app's caches (`config/cache.ts`), Laravel's `Cache::`.
 *
 * Every call goes to the default store's repository unless `Cache.store(name)` picks another.
 * Inside a tenant context (a request of a multi-tenant app, or `runWithTenant`) keys, tags and
 * locks are that tenant's automatically; `Cache.global()` addresses app-wide entries.
 *
 * @module
 */
import type { CacheLock } from '../cache/lock.ts'
import type {
  CacheForTenantOptions,
  CacheRepository,
  CacheTtl,
  TaggedCache,
} from '../cache/repository.ts'
import { type CacheService, CacheToken } from '../cache/service.ts'
import { type FacadeBinding, resolveFacade } from './facade.ts'

const binding: FacadeBinding<CacheService> = {
  facade: 'Cache',
  token: CacheToken,
  provides: 'the cache',
  install:
    'The app binds the cache from config/cache.ts when it boots; bind your own manager with app.container.value(CacheManagerToken, manager).',
}

/**
 * What the `Cache` facade offers: the default store's repository, plus `store(name)`.
 *
 * @example
 * const cache: CacheFacade = Cache
 */
export interface CacheFacade {
  /** The value, or `fallback` (called when a function) when missing or expired. */
  get(key: string, fallback?: unknown): Promise<unknown>
  /** Several values at once; missing ones are `undefined`. */
  many(keys: readonly string[]): Promise<Record<string, unknown>>
  /** Whether a live value exists. */
  has(key: string): Promise<boolean>
  /** Whether no live value exists. */
  missing(key: string): Promise<boolean>
  /** Store a value (ttl omitted: forever; 0 or less: forget). */
  put(key: string, value: unknown, ttl?: CacheTtl): Promise<void>
  /** Store several values with one ttl. */
  putMany(values: Readonly<Record<string, unknown>>, ttl?: CacheTtl): Promise<void>
  /** Store only when absent; `true` when stored. */
  add(key: string, value: unknown, ttl?: CacheTtl): Promise<boolean>
  /** Store a value with no expiry. */
  forever(key: string, value: unknown): Promise<void>
  /** Add to a counter and return the new value. */
  increment(key: string, by?: number, ttl?: CacheTtl): Promise<number>
  /** Subtract from a counter and return the new value. */
  decrement(key: string, by?: number, ttl?: CacheTtl): Promise<number>
  /** The value, then remove it. */
  pull(key: string, fallback?: unknown): Promise<unknown>
  /** Remove one key; `true` when something was removed. */
  forget(key: string): Promise<boolean>
  /** Seconds until `key` expires (`undefined`: missing or forever). */
  ttl(key: string): Promise<number | undefined>
  /** Remove every entry of the current scope (a tenant's, or the whole store outside one). */
  flush(): Promise<void>
  /** The cached value, or `compute()`'s result stored for `ttl`. */
  remember<TValue>(
    key: string,
    ttl: CacheTtl | undefined,
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue>
  /** The cached value, or `compute()`'s result stored forever. */
  rememberForever<TValue>(key: string, compute: () => TValue | Promise<TValue>): Promise<TValue>
  /** Stale-while-revalidate: fresh for `fresh` s, served stale (and refreshed) until `stale` s. */
  flexible<TValue>(
    key: string,
    window: readonly [number, number],
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue>
  /** A view whose items belong to these tags (`tags(...).flush()` invalidates them). */
  tags(names: string | readonly string[]): TaggedCache
  /** An atomic lock (stores with locks: memory, file, database). */
  lock(name: string, seconds: number, owner?: string): CacheLock
  /** Rebuild a lock from its owner token, to release it elsewhere. */
  restoreLock(name: string, owner: string): CacheLock
  /** The default store, addressing app-wide entries even inside a tenant context. */
  global(): CacheRepository
  /**
   * The default store, addressing one tenant's entries. Inside a request only the active tenant
   * (or `{ crossTenant: true }` in trusted code); any tenant in jobs and commands.
   */
  forTenant(tenantId: string, options?: CacheForTenantOptions): CacheRepository
  /** Wait for background work (`flexible` refreshes) of the default store. */
  settle(): Promise<void>
  /** A store's repository by name (the default store when omitted). */
  store(name?: string): CacheRepository
}

const current = (member: string): CacheRepository => resolveFacade(binding, member).store()

/**
 * Cache through the current app's default store, or a named one.
 *
 * `remember` is not a lock: two requests that miss at the same moment both compute. Guard with
 * `Cache.lock()` (or use `flexible`) when computing twice is harmful. Values are JSON, so a `Date`
 * comes back as a string.
 *
 * @example
 * const stats = await Cache.remember('stats', 60, () => computeStats())
 * await Cache.tags(['posts']).flush()
 * await Cache.store('file').forget('stats')
 */
export const Cache: CacheFacade = Object.freeze({
  get: (key: string, fallback?: unknown): Promise<unknown> => current('get').get(key, fallback),
  many: (keys: readonly string[]): Promise<Record<string, unknown>> => current('many').many(keys),
  has: (key: string): Promise<boolean> => current('has').has(key),
  missing: (key: string): Promise<boolean> => current('missing').missing(key),
  put: (key: string, value: unknown, ttl?: CacheTtl): Promise<void> =>
    current('put').put(key, value, ttl),
  putMany: (values: Readonly<Record<string, unknown>>, ttl?: CacheTtl): Promise<void> =>
    current('putMany').putMany(values, ttl),
  add: (key: string, value: unknown, ttl?: CacheTtl): Promise<boolean> =>
    current('add').add(key, value, ttl),
  forever: (key: string, value: unknown): Promise<void> => current('forever').forever(key, value),
  increment: (key: string, by?: number, ttl?: CacheTtl): Promise<number> =>
    current('increment').increment(key, by, ttl),
  decrement: (key: string, by?: number, ttl?: CacheTtl): Promise<number> =>
    current('decrement').decrement(key, by, ttl),
  pull: (key: string, fallback?: unknown): Promise<unknown> => current('pull').pull(key, fallback),
  forget: (key: string): Promise<boolean> => current('forget').forget(key),
  ttl: (key: string): Promise<number | undefined> => current('ttl').ttl(key),
  flush: (): Promise<void> => current('flush').flush(),
  remember: <TValue>(
    key: string,
    ttl: CacheTtl | undefined,
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue> => current('remember').remember(key, ttl, compute),
  rememberForever: <TValue>(
    key: string,
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue> => current('rememberForever').rememberForever(key, compute),
  flexible: <TValue>(
    key: string,
    window: readonly [number, number],
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue> => current('flexible').flexible(key, window, compute),
  tags: (names: string | readonly string[]): TaggedCache => current('tags').tags(names),
  lock: (name: string, seconds: number, owner?: string): CacheLock =>
    current('lock').lock(name, seconds, owner),
  restoreLock: (name: string, owner: string): CacheLock =>
    current('restoreLock').restoreLock(name, owner),
  global: (): CacheRepository => current('global').global(),
  forTenant: (tenantId: string, options?: CacheForTenantOptions): CacheRepository =>
    current('forTenant').forTenant(tenantId, options),
  settle: (): Promise<void> => current('settle').settle(),
  store: (name?: string): CacheRepository => resolveFacade(binding, 'store').store(name),
})
