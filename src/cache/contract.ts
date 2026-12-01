/**
 * The cache contract: what `Cache`, the rate limiter (CONSISTENCY #21: limits live in the cache so
 * they hold across processes) and `node strut cache:clear` talk to.
 *
 * Stores are swappable behind {@link CacheStore}: memory (one process, the test default), file
 * (`storage/framework/cache`, shared by every process on one machine) and, from 0.3, the database
 * and `@strutvane/redis`. The manager picks one by name (`cache:clear --store=file`).
 *
 * @module
 */
import { type Token, token } from '../core/container.ts'

/**
 * One cache store. Values are JSON-serialisable; `ttlSeconds` omitted means "forever".
 *
 * @example
 * await store.put('stats', { posts: 3 }, 60)
 */
export interface CacheStore {
  /** The value, or `undefined` when missing or expired. */
  get(key: string): Promise<unknown>
  /** Whether a live value exists. */
  has(key: string): Promise<boolean>
  /** Store a value. */
  put(key: string, value: unknown, ttlSeconds?: number): Promise<void>
  /** Store only when absent (atomic within the store); `true` when stored. */
  add(key: string, value: unknown, ttlSeconds?: number): Promise<boolean>
  /**
   * Add `by` to a counter (atomic within the store) and return the new value. A missing or expired
   * counter starts at 0 and gets `ttlSeconds`; an existing one keeps its expiry (fixed windows).
   */
  increment(key: string, by?: number, ttlSeconds?: number): Promise<number>
  /** Seconds until `key` expires, `undefined` when missing or without expiry. */
  ttl(key: string): Promise<number | undefined>
  /**
   * Remove one key; `true` when a live entry was removed. Must be one atomic delete that reports
   * its own result: when several callers forget the same key at once, exactly one gets `true`.
   * `Cache.pull()` relies on it to hand a one-time value to one caller only.
   */
  forget(key: string): Promise<boolean>
  /** Remove everything in this store. */
  flush(): Promise<void>
}

/**
 * Optional: a store that can hand out a view scoped to one tenant. Every key, lock and `flush()`
 * of the view belongs to that tenant only, and no key of one tenant (or of the global scope) can
 * name an entry of another. The repository uses it for tenant scoping when a store has it
 * (memory, file, database, and `@strutvane/redis`'s store, whose `forTenant` has this shape);
 * without it, the repository prefixes keys itself and refuses tenant-wide flushes.
 *
 * @example
 * if (isTenantScopableStore(store)) await store.forTenant('acme').flush() // acme's entries only
 */
export interface TenantScopableCacheStore extends CacheStore {
  /** The same store, scoped to `tenantId` (1–128 of `A-Z a-z 0-9 _ -`). */
  forTenant(tenantId: string): CacheStore
}

/**
 * Optional: atomic locks (Laravel's `LockProvider`). Each method is one atomic step in the store,
 * which is what makes `release()` safe: a lock that expired and was taken by someone else is never
 * deleted by its previous owner.
 *
 * @example
 * if (isLockStore(store)) await store.acquireLock('report', owner, 60)
 */
export interface CacheLockStore {
  /** Take `name` for `owner` when it is free or expired; `true` when taken. */
  acquireLock(name: string, owner: string, ttlSeconds: number): Promise<boolean>
  /** Free `name` only when `owner` holds it; `true` when freed. */
  releaseLock(name: string, owner: string): Promise<boolean>
  /** Free `name` whoever holds it. */
  forceReleaseLock(name: string): Promise<void>
  /** Who holds `name` now, or `undefined` when nobody does (or it expired). */
  lockOwner(name: string): Promise<string | undefined>
}

/**
 * Optional: a store that keeps expired entries on disk or in a table until something removes them
 * (`node strut cache:prune-stale`).
 *
 * @example
 * if (isPrunableStore(store)) await store.pruneStale() // 12
 */
export interface PrunableCacheStore {
  /** Delete expired entries and expired locks; returns how many were removed. */
  pruneStale(): Promise<number>
}

/**
 * Does the store offer {@link TenantScopableCacheStore.forTenant}?
 *
 * @example
 * isTenantScopableStore(new MemoryCacheStore({ clock })) // true
 */
export function isTenantScopableStore(store: CacheStore): store is TenantScopableCacheStore {
  return typeof (store as Partial<TenantScopableCacheStore>).forTenant === 'function'
}

/**
 * Does the store offer atomic locks ({@link CacheLockStore})?
 *
 * @example
 * isLockStore(new FileCacheStore({ directory, clock })) // true
 */
export function isLockStore(store: CacheStore): store is CacheStore & CacheLockStore {
  const candidate = store as Partial<CacheLockStore>
  return (
    typeof candidate.acquireLock === 'function' &&
    typeof candidate.releaseLock === 'function' &&
    typeof candidate.forceReleaseLock === 'function' &&
    typeof candidate.lockOwner === 'function'
  )
}

/**
 * Does the store offer {@link PrunableCacheStore.pruneStale}?
 *
 * @example
 * isPrunableStore(store) && (await store.pruneStale())
 */
export function isPrunableStore(store: CacheStore): store is CacheStore & PrunableCacheStore {
  return typeof (store as Partial<PrunableCacheStore>).pruneStale === 'function'
}

/**
 * The cache manager: named stores plus the default one.
 *
 * @example
 * await app.make(CacheManagerToken).store('file').flush()
 */
export interface CacheManager {
  /** The default store's name (`config/cache.ts` `default`, else `memory`). */
  readonly defaultStore: string
  /** Every configured store name. */
  readonly storeNames: readonly string[]
  /** A store by name (default store when omitted); throws a friendly error for unknown names. */
  store(name?: string): CacheStore
}

/**
 * The container token for the cache manager.
 *
 * @example
 * app.make(CacheManagerToken).store()
 */
export const CacheManagerToken: Token<CacheManager> = token<CacheManager>('strutvane.cache')
