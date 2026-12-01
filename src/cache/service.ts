/**
 * The app's caches as repositories (Laravel's `cache` binding): `app.make(CacheToken).store(name)`
 * is a {@link CacheRepository} over `CacheManagerToken`'s store of that name. The `Cache` facade
 * and the `cache:*` commands use it.
 *
 * **Why a second token next to `CacheManagerToken`:** the manager is the contract packages
 * implement (the Redis package rebinds it with its own stores); repositories add what must be the
 * same on every store (tenant scoping, JSON checks, tags, locks, `flexible`). Keeping them apart
 * means a package's store gets all of that without implementing any of it.
 *
 * One repository per store name per app, so `Cache.settle()` sees every background refresh the app
 * started.
 *
 * @module
 */
import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import { type Token, token } from '../core/container.ts'
import type { CacheManager } from './contract.ts'
import { CacheRepository } from './repository.ts'

/**
 * Named cache repositories.
 *
 * @example
 * await app.make(CacheToken).store('file').tags(['posts']).flush()
 */
export interface CacheService {
  /** The default store's name. */
  readonly defaultStore: string
  /** Every store name. */
  readonly storeNames: readonly string[]
  /** The repository for a store (the default one when omitted). */
  store(name?: string): CacheRepository
}

/**
 * The container token for the app's cache repositories.
 *
 * @example
 * app.make(CacheToken).store()
 */
export const CacheToken: Token<CacheService> = token<CacheService>('strutvane.cache.repositories')

/**
 * Options for {@link ManagedCacheService}.
 *
 * @example
 * new ManagedCacheService({ manager: () => app.make(CacheManagerToken), clock })
 */
export interface ManagedCacheServiceOptions {
  /** The manager whose stores are wrapped (resolved on each call, so a rebinding is seen). */
  readonly manager: () => CacheManager
  /** The app's clock. */
  readonly clock: Clock
  /** Where `flexible` reports failed background refreshes. */
  readonly logger?: Pick<Logger, 'warn'>
  /** `max_value_bytes` per store name (`cacheValueLimits(config)`). */
  readonly valueLimits?: ReadonlyMap<string, number>
}

/**
 * The default {@link CacheService}: one repository per store of the bound manager.
 *
 * @example
 * const caches = new ManagedCacheService({ manager: () => manager, clock })
 * await caches.store().put('k', 1)
 */
export class ManagedCacheService implements CacheService {
  readonly #options: ManagedCacheServiceOptions
  readonly #repositories = new Map<string, CacheRepository>()
  #manager: CacheManager | undefined

  constructor(options: ManagedCacheServiceOptions) {
    this.#options = options
  }

  get defaultStore(): string {
    return this.#current().defaultStore
  }

  get storeNames(): readonly string[] {
    return this.#current().storeNames
  }

  store(name?: string): CacheRepository {
    const manager = this.#current()
    const chosen = name ?? manager.defaultStore
    const existing = this.#repositories.get(chosen)
    if (existing !== undefined) return existing
    const limit = this.#options.valueLimits?.get(chosen)
    const repository = new CacheRepository({
      store: manager.store(chosen),
      clock: this.#options.clock,
      name: chosen,
      ...(limit === undefined ? {} : { maxValueBytes: limit }),
      ...(this.#options.logger === undefined ? {} : { logger: this.#options.logger }),
    })
    this.#repositories.set(chosen, repository)
    return repository
  }

  /** The manager now; repositories made for an older binding are dropped. */
  #current(): CacheManager {
    const manager = this.#options.manager()
    if (manager !== this.#manager) {
      this.#manager = manager
      this.#repositories.clear()
    }
    return manager
  }
}
