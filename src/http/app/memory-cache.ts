/**
 * The in-memory {@link CacheStore}: the `memory` store, what tests use, and the rate limiter's
 * counter store when the app binds no cache. One process only; clusters use the file, database or
 * Redis store.
 *
 * - **Values are copies.** Entries are kept as encoded JSON and decoded on every read, so a caller
 *   that mutates what it read (or what it stored) can't change the cache, and the memory store
 *   behaves exactly like the shared stores (a `Date` comes back as a string everywhere).
 * - **Tenants:** {@link MemoryCacheStore.forTenant} is a view on the same memory whose keys, locks
 *   and `flush()` belong to one tenant. Scopes are length-prefixed in the internal key, so no key
 *   of one scope can spell a key of another.
 * - **Bounded:** expired entries are dropped when touched and swept when the store is full, and
 *   the oldest entries go first after that, so a flood of distinct keys (rotating addresses) can't
 *   grow memory without limit. Locks are bounded too, but a live lock is never evicted: when the
 *   store is full of live locks a new one is refused (as if taken), never handed out twice.
 * - **Locks** ({@link CacheLockStore}) are atomic within the process (JavaScript runs one thing at
 *   a time); they don't coordinate several processes.
 *
 * @module
 */
import type {
  CacheLockStore,
  CacheStore,
  PrunableCacheStore,
  TenantScopableCacheStore,
} from '../../cache/contract.ts'
import { assertStoreKey, assertTenantId } from '../../cache/keys.ts'
import { decodeCacheValue } from '../../cache/serializer.ts'
import type { Clock } from '../../core/clock.ts'

interface Entry {
  text: string
  expiresAt: number | undefined
}

interface LockEntry {
  readonly owner: string
  readonly expiresAt: number
}

/** What every view of one memory store shares. */
interface Shared {
  readonly entries: Map<string, Entry>
  readonly locks: Map<string, LockEntry>
  readonly clock: Clock
  readonly max: number
}

/**
 * Options for {@link MemoryCacheStore}.
 *
 * @example
 * const options: MemoryCacheStoreOptions = { clock, maxEntries: 10_000 }
 */
export interface MemoryCacheStoreOptions {
  /** The app's clock (expiry). */
  readonly clock: Clock
  /** The most entries (and, separately, locks) kept. Default 100 000. */
  readonly maxEntries?: number
}

/**
 * The in-memory cache store.
 *
 * @example
 * const store = new MemoryCacheStore({ clock })
 * await store.increment('throttle:api:ip:203.0.113.7', 1, 60) // 1
 * await store.forTenant('acme').put('dashboard', { open: 3 })
 */
export class MemoryCacheStore
  implements CacheStore, TenantScopableCacheStore, CacheLockStore, PrunableCacheStore
{
  #shared: Shared
  /** `''` for the global scope, the tenant id for a tenant view. */
  #scope = ''
  /** What every internal key of this scope starts with. */
  #prefix: string = scopePrefix('')

  constructor(options: MemoryCacheStoreOptions) {
    this.#shared = {
      entries: new Map(),
      locks: new Map(),
      clock: options.clock,
      max: options.maxEntries ?? 100_000,
    }
  }

  /**
   * The same memory, scoped to one tenant: its keys, locks and `flush()` are that tenant's only.
   *
   * @example
   * await store.forTenant('acme').flush() // other tenants keep their entries
   */
  forTenant(tenantId: string): MemoryCacheStore {
    assertTenantId(tenantId)
    const view = new MemoryCacheStore({ clock: this.#shared.clock, maxEntries: 1 })
    view.#shared = this.#shared
    view.#scope = tenantId
    view.#prefix = scopePrefix(tenantId)
    return view
  }

  async get(key: string): Promise<unknown> {
    const entry = this.#live(key)
    return entry === undefined ? undefined : decodeCacheValue(entry.text)
  }

  async has(key: string): Promise<boolean> {
    return this.#live(key) !== undefined
  }

  async put(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    this.#set(key, encode(value), this.#expiry(ttlSeconds))
  }

  async add(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    if (this.#live(key) !== undefined) return false
    this.#set(key, encode(value), this.#expiry(ttlSeconds))
    return true
  }

  async increment(key: string, by = 1, ttlSeconds?: number): Promise<number> {
    const entry = this.#live(key)
    const current = entry === undefined ? undefined : decodeCacheValue(entry.text)
    if (entry === undefined || typeof current !== 'number') {
      this.#set(key, encode(by), this.#expiry(ttlSeconds))
      return by
    }
    // Fixed windows: an existing counter keeps its expiry.
    const next = current + by
    entry.text = encode(next)
    return next
  }

  async ttl(key: string): Promise<number | undefined> {
    const entry = this.#live(key)
    if (entry?.expiresAt === undefined) return undefined
    return Math.max(0, Math.ceil((entry.expiresAt - this.#shared.clock.now()) / 1000))
  }

  async forget(key: string): Promise<boolean> {
    const existed = this.#live(key) !== undefined
    this.#shared.entries.delete(this.#internal(key))
    return existed
  }

  /** The global store: everything, every tenant included. A tenant view: that tenant only. */
  async flush(): Promise<void> {
    if (this.#scope === '') {
      this.#shared.entries.clear()
      return
    }
    for (const key of [...this.#shared.entries.keys()])
      if (key.startsWith(this.#prefix)) this.#shared.entries.delete(key)
  }

  async pruneStale(): Promise<number> {
    const now = this.#shared.clock.now()
    let removed = 0
    for (const [key, entry] of [...this.#shared.entries])
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.#shared.entries.delete(key)
        removed++
      }
    for (const [key, lock] of [...this.#shared.locks])
      if (lock.expiresAt <= now) {
        this.#shared.locks.delete(key)
        removed++
      }
    return removed
  }

  async acquireLock(name: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const key = this.#internal(name)
    const now = this.#shared.clock.now()
    const held = this.#shared.locks.get(key)
    if (held !== undefined && held.expiresAt > now) return false
    this.#shared.locks.delete(key)
    // Live locks are never evicted (that would let two holders run at once): when every slot holds
    // a live lock, the new one is refused, as if it were taken.
    if (this.#shared.locks.size >= this.#shared.max)
      for (const [name, lock] of this.#shared.locks)
        if (lock.expiresAt <= now) this.#shared.locks.delete(name)
    if (this.#shared.locks.size >= this.#shared.max) return false
    this.#shared.locks.set(key, { owner, expiresAt: now + ttlSeconds * 1000 })
    return true
  }

  async releaseLock(name: string, owner: string): Promise<boolean> {
    const key = this.#internal(name)
    const held = this.#shared.locks.get(key)
    if (held === undefined || held.owner !== owner || held.expiresAt <= this.#shared.clock.now())
      return false
    this.#shared.locks.delete(key)
    return true
  }

  async forceReleaseLock(name: string): Promise<void> {
    this.#shared.locks.delete(this.#internal(name))
  }

  async lockOwner(name: string): Promise<string | undefined> {
    const held = this.#shared.locks.get(this.#internal(name))
    if (held === undefined || held.expiresAt <= this.#shared.clock.now()) return undefined
    return held.owner
  }

  /**
   * The key in the shared map: the scope, length-prefixed, then the key. Keys are checked like in
   * the stores that hash them (well-formed UTF-16), so every store accepts the same keys.
   */
  #internal(key: string): string {
    assertStoreKey(key)
    return `${this.#prefix}${key}`
  }

  #live(key: string): Entry | undefined {
    const internal = this.#internal(key)
    const entry = this.#shared.entries.get(internal)
    if (entry === undefined) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.#shared.clock.now()) {
      this.#shared.entries.delete(internal)
      return undefined
    }
    return entry
  }

  #set(key: string, text: string, expiresAt: number | undefined): void {
    const internal = this.#internal(key)
    this.#shared.entries.delete(internal)
    makeRoom(this.#shared.entries, this.#shared.max, this.#shared.clock.now(), (entry) =>
      entry.expiresAt === undefined ? Number.POSITIVE_INFINITY : entry.expiresAt,
    )
    this.#shared.entries.set(internal, { text, expiresAt })
  }

  #expiry(ttlSeconds: number | undefined): number | undefined {
    return ttlSeconds === undefined ? undefined : this.#shared.clock.now() + ttlSeconds * 1000
  }
}

/**
 * `<length>:<scope>|`: length-prefixed, so the scope `a` with key `b|c` and the scope `a|b` with
 * key `c` can never produce the same internal key.
 */
function scopePrefix(scope: string): string {
  return `${scope.length}:${scope}|`
}

function encode(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined)
    throw new TypeError(
      'Cache values must be JSON-serialisable (not undefined, a function or a symbol).',
    )
  return text
}

/** Drop expired items, then the oldest, until there is room for one more. */
function makeRoom<TItem>(
  map: Map<string, TItem>,
  max: number,
  now: number,
  expiresAt: (item: TItem) => number,
): void {
  if (map.size < max) return
  for (const [key, item] of map) if (expiresAt(item) <= now) map.delete(key)
  for (const key of map.keys()) {
    if (map.size < max) break
    map.delete(key)
  }
}
