/**
 * The cache repository (Laravel's `Illuminate\Cache\Repository`): what `Cache` and
 * `Cache.store(name)` return. It wraps any {@link CacheStore} (memory, file, database, a package's
 * Redis store) and adds everything that must behave the same on every store:
 *
 * - **Tenant safety by default.** Inside a tenant context (the request's tenant, or
 *   `runWithTenant`) every key, tag and lock is that tenant's, so `Cache.remember('dashboard', …)`
 *   can never serve tenant A's dashboard to tenant B. `Cache.global()` is the explicit escape hatch
 *   for app-wide entries; `Cache.forTenant(id)` names a tenant explicitly (jobs, commands).
 *   Stores that can scope themselves (`forTenant`) do it natively; for others keys get a
 *   `t:<tenant>:` prefix, global keys may not start with `t:`, and a tenant `flush()` is refused
 *   rather than wiping every tenant.
 * - **JSON-only values** with a size limit and prototype-pollution checks (`serializer.ts`).
 * - **Laravel's API:** `get` (with a fallback), `many`, `has`/`missing`, `put` (ttl ≤ 0 forgets),
 *   `putMany`, `add`, `forever`, `increment`/`decrement`, `pull`, `forget`, `flush`, `remember`,
 *   `rememberForever`, `flexible` (stale-while-revalidate), `tags()`, `lock()`, `restoreLock()`.
 *
 * A ttl is seconds (a number) or a `Date` to expire at; omitted means forever.
 *
 * @module
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import { currentContext } from '../core/context.ts'
import { type CacheStore, isLockStore, isTenantScopableStore } from './contract.ts'
import { CacheError } from './errors.ts'
import { assertKey, assertTenantId, RESERVED_PREFIX } from './keys.ts'
import { CacheLock, newLockOwner } from './lock.ts'
import { DEFAULT_MAX_VALUE_BYTES, encodeCacheValue, isSafeCacheValue } from './serializer.ts'
import { activeTenant } from './tenant.ts'

/**
 * How long an entry lives: seconds from now, or the moment it expires. Omitted: forever.
 *
 * @example
 * const ttl: CacheTtl = 60
 * const until: CacheTtl = new Date('2026-12-01T00:00:00Z')
 */
export type CacheTtl = number | Date

/**
 * Which entries a repository addresses.
 *
 * - `auto`: the current tenant's inside a tenant context, the global ones outside (the default);
 * - `global`: always the app-wide entries (`Cache.global()`);
 * - `{ tenant }`: always that tenant's (`Cache.forTenant(id)`).
 *
 * @example
 * const scope: CacheScope = { tenant: 'acme' }
 */
export type CacheScope = 'auto' | 'global' | { readonly tenant: string }

/**
 * Options for {@link CacheRepository}.
 *
 * @example
 * new CacheRepository({ store: new MemoryCacheStore({ clock }), clock, name: 'memory' })
 */
export interface CacheRepositoryOptions {
  /** The store underneath. */
  readonly store: CacheStore
  /** The app's clock (`Date` ttls and `flexible` ages). */
  readonly clock: Clock
  /** The store's name in `config/cache.ts` (messages and `cache:clear`). Default `default`. */
  readonly name?: string
  /** The largest encoded value accepted, in bytes. Default 1 MiB. */
  readonly maxValueBytes?: number
  /** Where failed background refreshes of `flexible` are reported. */
  readonly logger?: Pick<Logger, 'warn'>
  /** Which entries to address. Default `auto`. */
  readonly scope?: CacheScope
}

/**
 * Options for {@link CacheRepository.forTenant}.
 *
 * @example
 * const options: CacheForTenantOptions = { crossTenant: true }
 */
export interface CacheForTenantOptions {
  /**
   * Allow naming a tenant other than the active one inside a request or tenant context. Only for
   * trusted code that has already authorized the target tenant (a platform admin screen); never
   * set it because a tenant id came from the request.
   */
  readonly crossTenant?: boolean
}

/** A store resolved for one call: the store (or tenant view) and the key prefix to apply. */
interface Scoped {
  readonly store: CacheStore
  /** `''`, or `t:<tenant>:` when the store can't scope itself. */
  readonly prefix: string
  /** The tenant, when there is one. */
  readonly tenant: string | undefined
  /** Whether keys are prefixed by the repository (the store has no `forTenant`). */
  readonly prefixed: boolean
}

/** What the base class shares between the repository and tagged caches. */
interface Settings {
  readonly clock: Clock
  readonly maxValueBytes: number
  readonly logger: Pick<Logger, 'warn'> | undefined
  readonly pending: Set<Promise<void>>
}

const TENANT_PREFIX = 't:'

/**
 * The value operations every cache view has (the repository and tagged caches). Keys go through
 * {@link KeyValueCache.storeKey}, which a tagged cache uses to put items in its tag namespace.
 *
 * @example
 * const view: KeyValueCache = Cache.tags(['posts'])
 */
export abstract class KeyValueCache {
  /** What the repository and its tagged views share (clock, value limit, logger, pending work). */
  protected readonly settings: Settings

  protected constructor(settings: Settings) {
    this.settings = settings
  }

  /** The store (or tenant view) and prefix for the current call. */
  protected abstract scoped(): Scoped

  /** The key in the store for a caller's key (after `assertKey`). */
  protected abstract storeKey(scoped: Scoped, key: string): Promise<string>

  /**
   * The value, or `fallback` (called when it is a function) when missing or expired.
   *
   * @example
   * await Cache.get('stats')            // unknown
   * await Cache.get('stats', () => ({})) // the fallback when missing
   */
  async get(key: string, fallback?: unknown): Promise<unknown> {
    const scoped = this.scoped()
    const value = await this.#read(scoped, await this.#key(scoped, key))
    if (value !== undefined) return value
    return typeof fallback === 'function' ? await (fallback as () => unknown)() : fallback
  }

  /**
   * Several values at once; missing ones are `undefined`. The result has no prototype, so keys such
   * as `__proto__` are plain entries.
   *
   * @example
   * const { a, b } = await Cache.many(['a', 'b'])
   */
  async many(keys: readonly string[]): Promise<Record<string, unknown>> {
    const scoped = this.scoped()
    const result = Object.create(null) as Record<string, unknown>
    const values = await Promise.all(
      keys.map(async (key) => this.#read(scoped, await this.#key(scoped, key))),
    )
    keys.forEach((key, index) => {
      result[key] = values[index]
    })
    return result
  }

  /**
   * Whether a live value exists.
   *
   * @example
   * await Cache.has('stats')
   */
  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  /**
   * Whether no live value exists.
   *
   * @example
   * await Cache.missing('stats')
   */
  async missing(key: string): Promise<boolean> {
    return !(await this.has(key))
  }

  /**
   * Store a value. A ttl of 0 or less (or a past `Date`) removes the key, as in Laravel.
   *
   * @example
   * await Cache.put('stats', { posts: 3 }, 60)
   */
  async put(key: string, value: unknown, ttl?: CacheTtl): Promise<void> {
    this.#check(value)
    const scoped = this.scoped()
    const stored = await this.#key(scoped, key)
    const seconds = this.#seconds(ttl)
    if (seconds !== undefined && seconds <= 0) {
      await scoped.store.forget(stored)
      return
    }
    await scoped.store.put(stored, value, seconds)
  }

  /**
   * Store several values with one ttl.
   *
   * @example
   * await Cache.putMany({ a: 1, b: 2 }, 60)
   */
  async putMany(values: Readonly<Record<string, unknown>>, ttl?: CacheTtl): Promise<void> {
    const entries = Object.entries(values)
    for (const [, value] of entries) this.#check(value)
    await Promise.all(entries.map(([key, value]) => this.put(key, value, ttl)))
  }

  /**
   * Store only when absent (atomic in the store); `true` when stored.
   *
   * @example
   * if (await Cache.add('welcome-mail:42', true, 3600)) await sendWelcomeMail()
   */
  async add(key: string, value: unknown, ttl?: CacheTtl): Promise<boolean> {
    this.#check(value)
    const scoped = this.scoped()
    const stored = await this.#key(scoped, key)
    const seconds = this.#seconds(ttl)
    if (seconds !== undefined && seconds <= 0) return false
    return scoped.store.add(stored, value, seconds)
  }

  /**
   * Store a value with no expiry.
   *
   * @example
   * await Cache.forever('settings', { theme: 'dark' })
   */
  forever(key: string, value: unknown): Promise<void> {
    return this.put(key, value)
  }

  /**
   * Add to a counter (atomic in the store) and return the new value. A missing counter starts at
   * `by` and gets the ttl; an existing one keeps its expiry (fixed windows).
   *
   * @example
   * await Cache.increment('visits')       // 1
   * await Cache.increment('visits', 5, 60) // 6
   */
  async increment(key: string, by = 1, ttl?: CacheTtl): Promise<number> {
    if (typeof by !== 'number' || !Number.isFinite(by))
      throw new CacheError(
        'cache_value_not_serializable',
        `increment() needs a finite number to add (got ${String(by)}).`,
        'Pass a number such as 1.',
      )
    const scoped = this.scoped()
    const stored = await this.#key(scoped, key)
    const seconds = this.#seconds(ttl)
    if (seconds !== undefined && seconds <= 0)
      throw invalidTtl('increment() needs a ttl above 0 seconds, or none.')
    return scoped.store.increment(stored, by, seconds)
  }

  /**
   * Subtract from a counter and return the new value.
   *
   * @example
   * await Cache.decrement('seats', 1)
   */
  decrement(key: string, by = 1, ttl?: CacheTtl): Promise<number> {
    return this.increment(key, -by, ttl)
  }

  /**
   * The value, then remove it. Safe for one-time values (an invite, a password-reset nonce): when
   * several callers pull one key at once, only the caller whose `forget` actually deleted the entry
   * gets the value; the others see a miss (their `fallback`). That works because every store's
   * `forget` is one atomic delete that reports whether it removed something (the
   * {@link CacheStore.forget} contract), so exactly one concurrent delete can return `true`.
   *
   * @example
   * const token = await Cache.pull('one-time:abc')
   */
  async pull(key: string, fallback?: unknown): Promise<unknown> {
    const scoped = this.scoped()
    const stored = await this.#key(scoped, key)
    const value = await this.#read(scoped, stored)
    // Read first (the delete can't return the value), then claim it: only the winner of the delete
    // may hand it out. A loser read the same value but someone else already consumed it.
    if (value !== undefined && (await scoped.store.forget(stored))) return value
    return typeof fallback === 'function' ? await (fallback as () => unknown)() : fallback
  }

  /**
   * Remove one key; `true` when something was removed.
   *
   * @example
   * await Cache.forget('stats')
   */
  async forget(key: string): Promise<boolean> {
    const scoped = this.scoped()
    return scoped.store.forget(await this.#key(scoped, key))
  }

  /**
   * Seconds until `key` expires; `undefined` when missing or stored forever.
   *
   * @example
   * await Cache.ttl('stats') // 42
   */
  async ttl(key: string): Promise<number | undefined> {
    const scoped = this.scoped()
    return scoped.store.ttl(await this.#key(scoped, key))
  }

  /**
   * The cached value, or `compute()`'s result stored for `ttl`. An `undefined` result is returned
   * but not stored. Not a lock: two callers that miss at once both compute (use `lock()` or
   * `flexible()` when that matters).
   *
   * @example
   * const stats = await Cache.remember('stats', 60, () => computeStats())
   */
  async remember<TValue>(
    key: string,
    ttl: CacheTtl | undefined,
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue> {
    const cached = await this.get(key)
    // Stored by remember() for this key from compute()'s result (JSON values).
    if (cached !== undefined) return cached as TValue
    const value = await compute()
    if (value !== undefined) await this.put(key, value, ttl)
    return value
  }

  /**
   * The cached value, or `compute()`'s result stored forever.
   *
   * @example
   * const countries = await Cache.global().rememberForever('countries', loadCountries)
   */
  rememberForever<TValue>(key: string, compute: () => TValue | Promise<TValue>): Promise<TValue> {
    return this.remember(key, undefined, compute)
  }

  /**
   * Stale-while-revalidate (Laravel's `Cache::flexible`): younger than `fresh` seconds, the value
   * is served as is; younger than `stale`, it is served at once and recomputed in the background
   * (one refresher at a time); older or missing, it is computed now.
   *
   * @example
   * const stats = await Cache.flexible('stats', [5, 60], () => computeStats())
   */
  async flexible<TValue>(
    key: string,
    [fresh, stale]: readonly [number, number],
    compute: () => TValue | Promise<TValue>,
  ): Promise<TValue> {
    if (!(Number.isFinite(fresh) && Number.isFinite(stale) && fresh > 0 && stale > fresh))
      throw invalidTtl('flexible() needs [fresh, stale] seconds with 0 < fresh < stale.')
    const scoped = this.scoped()
    const stored = await this.#key(scoped, key)
    const created = reservedKey(scoped, 'flexible', stored)
    const [value, createdAt] = await Promise.all([
      this.#read(scoped, stored),
      scoped.store.get(created),
    ])
    if (value !== undefined && typeof createdAt === 'number') {
      const age = this.settings.clock.now() - createdAt
      if (age < fresh * 1000) return value as TValue
      if (age < stale * 1000) {
        this.#track(this.#refresh(scoped, stored, created, stale, compute))
        return value as TValue
      }
    }
    const computed = await compute()
    await this.#storeFlexible(scoped, stored, created, computed, stale)
    return computed
  }

  /**
   * Wait for background work this cache started (`flexible` refreshes): for tests and graceful
   * shutdown.
   *
   * @example
   * await Cache.settle()
   */
  async settle(): Promise<void> {
    while (this.settings.pending.size > 0) await Promise.all([...this.settings.pending])
  }

  /** The key a caller's key is stored under (checked, scoped, then mapped by the view). */
  async #key(scoped: Scoped, key: string): Promise<string> {
    assertKey(key)
    assertNotTenantShaped(scoped, key)
    return this.storeKey(scoped, key)
  }

  async #read(scoped: Scoped, stored: string): Promise<unknown> {
    const value = await scoped.store.get(stored)
    // A package store decodes with JSON.parse; never hand out a prototype-pollution payload.
    return isSafeCacheValue(value) ? value : undefined
  }

  #check(value: unknown): void {
    encodeCacheValue(value, this.settings.maxValueBytes)
  }

  /** Seconds from a ttl, `undefined` for forever. */
  #seconds(ttl: CacheTtl | undefined): number | undefined {
    if (ttl === undefined) return undefined
    if (ttl instanceof Date) {
      const at = ttl.getTime()
      if (!Number.isFinite(at)) throw invalidTtl('The expiry date is invalid.')
      return (at - this.settings.clock.now()) / 1000
    }
    if (typeof ttl !== 'number' || !Number.isFinite(ttl))
      throw invalidTtl(`A ttl must be a finite number of seconds or a Date (got ${String(ttl)}).`)
    return ttl
  }

  async #storeFlexible(
    scoped: Scoped,
    stored: string,
    created: string,
    value: unknown,
    stale: number,
  ): Promise<void> {
    if (value === undefined) return
    this.#check(value)
    await scoped.store.put(stored, value, stale)
    await scoped.store.put(created, this.settings.clock.now(), stale)
  }

  async #refresh<TValue>(
    scoped: Scoped,
    stored: string,
    created: string,
    stale: number,
    compute: () => TValue | Promise<TValue>,
  ): Promise<void> {
    const guard = reservedKey(scoped, 'refreshing', stored)
    try {
      if (!(await scoped.store.add(guard, 1, Math.min(stale, 30)))) return
      try {
        await this.#storeFlexible(scoped, stored, created, await compute(), stale)
      } finally {
        await scoped.store.forget(guard)
      }
    } catch (error) {
      // A background refresh must never crash the process; the stale value keeps being served.
      // Keys can carry user data (an e-mail, a search), so the log gets a digest, not the key.
      this.settings.logger?.warn('cache.flexible.refresh_failed', {
        key_digest: sha256(stored).slice(0, 16),
        // The name and code only: a driver error's message can carry SQL or tenant values.
        error_name: error instanceof Error ? error.name : typeof error,
        ...(typeof error === 'object' && error !== null && 'code' in error
          ? { error_code: String(error.code) }
          : {}),
      })
    }
  }

  #track(work: Promise<void>): void {
    this.settings.pending.add(work)
    void work.finally(() => this.settings.pending.delete(work))
  }
}

/**
 * The cache repository.
 *
 * @example
 * const cache = new CacheRepository({ store: new MemoryCacheStore({ clock }), clock })
 * await cache.remember('stats', 60, () => computeStats())
 * await cache.tags(['posts']).flush()
 */
export class CacheRepository extends KeyValueCache {
  readonly #store: CacheStore
  readonly #name: string
  readonly #scope: CacheScope

  constructor(options: CacheRepositoryOptions) {
    super({
      clock: options.clock,
      maxValueBytes: options.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES,
      logger: options.logger,
      pending: new Set(),
    })
    const scope = options.scope ?? 'auto'
    if (typeof scope === 'object') assertTenantId(scope.tenant)
    this.#store = options.store
    this.#name = options.name ?? 'default'
    this.#scope = scope
  }

  /** The store's name in `config/cache.ts`. */
  get storeName(): string {
    return this.#name
  }

  /**
   * **Trusted code only.** The raw store underneath, with every protection of the repository
   * switched off: no tenant scope (inside a tenant's request it still addresses the global entries
   * and, through `forTenant()`, any tenant), no key, value or size checks, and a `flush()` that
   * empties the whole store, every tenant included.
   *
   * It exists for framework maintenance (`cache:prune-stale`) and for a package that wraps the
   * store. Never reach it from request handling, and never pass it a key or tenant id that came from
   * user input: use the repository (`Cache`, `Cache.forTenant(id)`), which checks both.
   *
   * @example
   * const store = Cache.store('file').unscopedStore
   * if (isPrunableStore(store)) await store.pruneStale()
   */
  get unscopedStore(): CacheStore {
    return this.#store
  }

  /**
   * The same store, always addressing app-wide entries, even inside a tenant context. Use it for
   * data that really is shared (feature flags, exchange rates), never for per-tenant data.
   *
   * @example
   * await Cache.global().rememberForever('countries', loadCountries)
   */
  global(): CacheRepository {
    return this.#with('global')
  }

  /**
   * The same store, addressing one tenant's entries (jobs and commands that run outside a request).
   *
   * Inside a request (any request context, with or without a tenant) or a tenant context
   * (`runWithTenant`), only the active tenant can be named: any other id is refused with
   * `cache_tenant_conflict`. So a tenant id that reached a handler from user input (a route
   * parameter, a header, a body field) can't read, write or flush another tenant's cache, on a
   * tenant's request or on a central one. Trusted code that really works across tenants inside a
   * request (a platform admin screen whose authorization already checked the target tenant)
   * passes `{ crossTenant: true }`, which makes that decision visible in review.
   *
   * Outside any request or tenant context (queued jobs, console commands, the scheduler) any
   * tenant can be named.
   *
   * @example
   * await Cache.forTenant(tenant.id).forget('dashboard') // in a job or a command
   * await Cache.forTenant(target.id, { crossTenant: true }).forget('dashboard') // platform admin
   */
  forTenant(tenantId: string, options: CacheForTenantOptions = {}): CacheRepository {
    assertTenantId(tenantId)
    const id = normalizeTenantId(tenantId)
    if (options.crossTenant !== true) {
      const active = activeTenant()
      const inRequest = currentContext() !== undefined
      if (
        (active !== undefined && normalizeTenantId(active) !== id) ||
        (active === undefined && inRequest)
      )
        throw new CacheError(
          'cache_tenant_conflict',
          active === undefined
            ? "Code that handles a request can't name a tenant's cache: the id could come from user input."
            : "A tenant's request can't address another tenant's cache.",
          'Use Cache (it follows the request tenant), do cross-tenant work in a queued job or a console command, or, in trusted code that has authorized the target tenant, pass Cache.forTenant(id, { crossTenant: true }).',
        )
    }
    return this.#with({ tenant: id })
  }

  /**
   * Remove every entry of the current scope: inside a tenant, that tenant's entries only; outside,
   * the whole store (every tenant included). A tenant flush on a store that can't scope itself is
   * refused (`cache_tenant_flush_unsupported`) instead of wiping everyone.
   *
   * @example
   * await Cache.flush()
   */
  async flush(): Promise<void> {
    const scoped = this.scoped()
    if (scoped.prefixed && scoped.tenant !== undefined)
      throw new CacheError(
        'cache_tenant_flush_unsupported',
        `The "${this.#name}" store can't remove only one tenant's entries; flushing it would remove every tenant's.`,
        'Use tags for what you need to clear (Cache.tags([...]).flush()), forget keys one by one, or use a store with tenant support (memory, file, database, redis).',
      )
    await scoped.store.flush()
  }

  /**
   * A view whose items belong to these tags; `tags(...).flush()` invalidates every item stored
   * under any set containing one of them. Read items back with the same tags (in any order).
   *
   * @example
   * await Cache.tags(['posts', 'users:7']).put('feed', feed, 300)
   * await Cache.tags(['posts']).flush() // the feed is gone
   */
  tags(names: string | readonly string[]): TaggedCache {
    return new TaggedCache(this.settings, () => this.scoped(), normalizeTags(names))
  }

  /**
   * An atomic lock in this store (and scope). Requires a store with locks (memory, file, database).
   *
   * @example
   * await Cache.lock('reports:monthly', 120).get(() => buildReport())
   */
  lock(name: string, seconds: number, owner: string = newLockOwner()): CacheLock {
    assertKey(name)
    const scoped = this.scoped()
    assertNotTenantShaped(scoped, name)
    const store = scoped.store
    if (!isLockStore(store))
      throw new CacheError(
        'cache_locks_unsupported',
        `The "${this.#name}" store has no atomic locks.`,
        'Use a store with locks for Cache.lock() (memory, file or database: Cache.store("database").lock(...)), or the locks of the package that provides this store.',
      )
    return new CacheLock(store, `${scoped.prefix}${name}`, seconds, owner)
  }

  /**
   * Rebuild a lock from its owner token (in the process that should release it).
   *
   * @example
   * await Cache.restoreLock('import', job.lockOwner).release()
   */
  restoreLock(name: string, owner: string): CacheLock {
    return this.lock(name, 1, owner)
  }

  protected scoped(): Scoped {
    const tenant =
      this.#scope === 'global'
        ? undefined
        : this.#scope === 'auto'
          ? activeTenant()
          : this.#scope.tenant
    if (tenant === undefined)
      return {
        store: this.#store,
        prefix: '',
        tenant: undefined,
        prefixed: !isTenantScopableStore(this.#store),
      }
    assertTenantId(tenant)
    const id = normalizeTenantId(tenant)
    if (isTenantScopableStore(this.#store))
      return { store: this.#store.forTenant(id), prefix: '', tenant: id, prefixed: false }
    return { store: this.#store, prefix: `${TENANT_PREFIX}${id}:`, tenant: id, prefixed: true }
  }

  protected async storeKey(scoped: Scoped, key: string): Promise<string> {
    return `${scoped.prefix}${key}`
  }

  #with(scope: CacheScope): CacheRepository {
    const repository = new CacheRepository({
      store: this.#store,
      clock: this.settings.clock,
      name: this.#name,
      maxValueBytes: this.settings.maxValueBytes,
      ...(this.settings.logger === undefined ? {} : { logger: this.settings.logger }),
      scope,
    })
    return repository
  }
}

/**
 * A tagged view of a cache (Laravel's `Cache::tags`). Each tag has a random version in the store;
 * items live under a namespace made from the versions of their tags, so flushing a tag (a new
 * version) makes every item stored under it unreachable at once, on any store, without listing
 * keys. Invalidated items stay until they expire (forever ones until a full flush or
 * `cache:prune-stale` can't see them; Laravel's trade-off too).
 *
 * @example
 * const posts = Cache.tags(['posts'])
 * await posts.remember('latest', 60, () => latestPosts())
 * await posts.flush()
 */
export class TaggedCache extends KeyValueCache {
  readonly #resolve: () => Scoped
  readonly #names: readonly string[]

  /** Use `Cache.tags()`; this is what it returns. */
  constructor(settings: Settings, resolve: () => Scoped, names: readonly string[]) {
    super(settings)
    this.#resolve = resolve
    this.#names = names
  }

  /** The tags, de-duplicated and sorted. */
  get names(): readonly string[] {
    return this.#names
  }

  /**
   * Invalidate every item stored under any tag set containing one of these tags.
   *
   * @example
   * await Cache.tags(['posts']).flush()
   */
  async flush(): Promise<void> {
    const scoped = this.#resolve()
    await Promise.all(
      this.#names.map((name) => scoped.store.put(tagKey(scoped, name), newVersion())),
    )
  }

  protected scoped(): Scoped {
    return this.#resolve()
  }

  protected async storeKey(scoped: Scoped, key: string): Promise<string> {
    const versions = await Promise.all(this.#names.map((name) => this.#version(scoped, name)))
    const namespace = sha256(versions.join('|'))
    return `${scoped.prefix}${RESERVED_PREFIX}tagged:${namespace}:${sha256(key)}`
  }

  /** The tag's current version, created atomically when it has none. */
  async #version(scoped: Scoped, name: string): Promise<string> {
    const key = tagKey(scoped, name)
    const current = await scoped.store.get(key)
    if (isVersion(current)) return current
    const fresh = newVersion()
    if (await scoped.store.add(key, fresh)) return fresh
    const winner = await scoped.store.get(key)
    if (isVersion(winner)) return winner
    // Unreadable (corrupt or evicted between the calls): a new version only ever invalidates.
    await scoped.store.put(key, fresh)
    return fresh
  }
}

const VERSION = /^[A-Za-z0-9_-]{22}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * One spelling per tenant: UUIDs are lowercased (the ORM's `runWithTenant` does the same), so a
 * resolver that hands out `0190A6C2-…` and a job that uses `0190a6c2-…` share one namespace.
 * Other ids are kept as they are (`Acme` and `acme` may be different tenants).
 */
function normalizeTenantId(id: string): string {
  return UUID.test(id) ? id.toLowerCase() : id
}

/** On a store the repository prefixes itself, a global key or lock may not spell a tenant's. */
function assertNotTenantShaped(scoped: Scoped, key: string): void {
  if (scoped.prefixed && scoped.tenant === undefined && key.startsWith(TENANT_PREFIX))
    throw new CacheError(
      'cache_key_invalid',
      `Global keys can't start with "${TENANT_PREFIX}" on this store: they could name a tenant's entry.`,
      'Rename the key, or address the tenant with Cache.forTenant(id).',
    )
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION.test(value)
}

function newVersion(): string {
  return randomBytes(16).toString('base64url')
}

function tagKey(scoped: Scoped, name: string): string {
  return `${scoped.prefix}${RESERVED_PREFIX}tag:${sha256(name)}`
}

/** A framework entry tied to a stored key (hashed: the store's key length limit still holds). */
function reservedKey(scoped: Scoped, kind: string, key: string): string {
  return `${scoped.prefix}${RESERVED_PREFIX}${kind}:${sha256(key)}`
}

/** Check, de-duplicate and sort tag names, so `['b','a']` and `['a','b','a']` are one set. */
function normalizeTags(names: string | readonly string[]): readonly string[] {
  const list = typeof names === 'string' ? [names] : [...names]
  if (list.length === 0)
    throw new CacheError(
      'cache_tag_invalid',
      'Cache.tags() needs at least one tag.',
      'Pass the tags the items belong to, for example Cache.tags(["posts"]).',
    )
  for (const name of list)
    if (
      typeof name !== 'string' ||
      name === '' ||
      // A lone surrogate hashes like U+FFFD: two different tags would share one version.
      !name.isWellFormed() ||
      Buffer.byteLength(name, 'utf8') > 256
    )
      throw new CacheError(
        'cache_tag_invalid',
        `${JSON.stringify(typeof name === 'string' ? name.slice(0, 40) : name) ?? 'undefined'} is not a valid tag.`,
        'Tags are non-empty strings of well-formed text (no lone UTF-16 surrogates) of at most 256 bytes, such as "posts" or "users:7".',
      )
  return Object.freeze([...new Set(list)].sort())
}

function invalidTtl(message: string): CacheError {
  return new CacheError(
    'cache_ttl_invalid',
    message,
    'Pass seconds (a number) or a Date; leave it out to keep the value forever.',
  )
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
