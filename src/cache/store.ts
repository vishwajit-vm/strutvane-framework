/**
 * The cache manager: named stores from `config/cache.ts`, bound as the default
 * `CacheManagerToken` (a provider's own binding, such as the Redis package's, wins).
 *
 * ```ts
 * // config/cache.ts
 * export default defineConfig((env) => ({
 *   default: env.string('CACHE_STORE', 'file'),
 *   stores: {
 *     file: { driver: 'file' },
 *     database: { driver: 'database' },
 *     memory: { driver: 'memory' },
 *   },
 * }))
 * ```
 *
 * Three drivers ship:
 * - `memory`: one process, bounded (the framework's `MemoryCacheStore`); the default without a
 *   config file, and what tests use;
 * - `file`: `storage/framework/cache` (or `path`), shared by every process on one machine, with
 *   atomic `add`/`increment`/locks across processes (`FileCacheStore`);
 * - `database`: the `cache` and `cache_locks` tables (`node strut cache:table`; `table` and
 *   `lock_table` rename them) on the app's connection, shared by every server
 *   (`DatabaseCacheStore`).
 *
 * Every store may set `max_value_bytes` (default 1 MiB): the largest value `Cache` stores there.
 * File and database stores may set `prune_odds` (default 100: about one write in 100 also deletes
 * up to `prune_limit`, default 100, expired entries; `0` turns it off).
 *
 * `memory` and `file` always exist (a config can repoint them). Packages add drivers
 * (`@strutvane/redis`'s `redis`) through the {@link CacheDriverRegistry} (`cache/drivers.ts`), and
 * a store then names that driver. Stores are created on first use, so an app that never touches the
 * file store never creates its folder. A bad config (unknown driver, a default that names no
 * store, a bad table name or limit) stops boot with a friendly error instead of failing on the
 * first cache call.
 *
 * @module
 */
import { isAbsolute, join } from 'node:path'
import type { Clock } from '../core/clock.ts'
import type { Connection } from '../database/db/connection.ts'
import { BootError } from '../foundation/boot-error.ts'
import { MemoryCacheStore } from '../http/app/memory-cache.ts'
import { closestMatch } from '../support/str.ts'
import type { CacheManager, CacheStore } from './contract.ts'
import { DatabaseCacheStore, DEFAULT_CACHE_TABLES } from './database-store.ts'
import type { CacheDriverFactory } from './drivers.ts'
import { FILE_CACHE_FOLDER, FileCacheStore } from './file-store.ts'
import type { CachePruneLottery } from './prune-lottery.ts'

export { MemoryCacheStore } from '../http/app/memory-cache.ts'
export { FILE_CACHE_FOLDER, FileCacheStore } from './file-store.ts'

/**
 * The drivers a store can use: the built-in `memory`, `file` and `database`, or one a package
 * registered.
 *
 * @example
 * const driver: CacheDriver = 'file'
 */
export type CacheDriver = 'memory' | 'file' | 'database' | (string & {})

const DRIVERS: readonly string[] = ['memory', 'file', 'database']

/** The largest `max_value_bytes` a store may set: 64 MiB (a cache is not blob storage). */
const MAX_VALUE_BYTES_CEILING = 64 * 1024 * 1024

/** The database store's ceiling: MySQL and MariaDB MEDIUMTEXT holds 16 MiB. */
const DATABASE_VALUE_CEILING = 16 * 1024 * 1024 - 1

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/**
 * One store in `config/cache.ts`.
 *
 * @example
 * const store: CacheStoreConfig = { driver: 'file', path: 'storage/framework/cache' }
 */
export interface CacheStoreConfig {
  readonly driver: CacheDriver
  /** File stores only: the folder, relative to the app (or absolute). */
  readonly path?: string
  /** Database stores only: the entries table. Default `cache`. */
  readonly table?: string
  /** Database stores only: the locks table. Default `cache_locks`. */
  readonly lock_table?: string
  /** The largest encoded value `Cache` stores here, in bytes. Default 1 MiB. */
  readonly max_value_bytes?: number
  /**
   * File and database stores: about one write in `prune_odds` also deletes expired entries
   * (default 100; `0` turns it off, then schedule `cache:prune-stale` often).
   */
  readonly prune_odds?: number
  /** File and database stores: the most expired entries one write-time prune deletes. Default 100. */
  readonly prune_limit?: number
  /** Settings for a package driver (passed to its factory as they are). */
  readonly [option: string]: unknown
}

/**
 * The shape of `config/cache.ts`.
 *
 * @example
 * const cache: CacheConfig = { default: 'file', stores: { file: { driver: 'file' } } }
 */
export interface CacheConfig {
  /** The default store's name. Default `memory`. */
  readonly default?: string
  readonly stores?: Readonly<Record<string, CacheStoreConfig>>
}

/**
 * What {@link createCacheManager} needs.
 *
 * @example
 * createCacheManager({ basePath: '/srv/blog', clock, config: app.config('cache') })
 */
export interface CacheManagerOptions {
  /** The app root: relative file-store paths resolve against it. */
  readonly basePath: string
  /** The app's clock, for expiry. */
  readonly clock: Clock
  /** The `cache` config tree (unchecked: it is validated here). Omitted means the defaults. */
  readonly config?: unknown
  /** Drivers packages registered (`CacheDriverRegistry.factories`). */
  readonly drivers?: ReadonlyMap<string, CacheDriverFactory>
  /** The app's database connection, for `database` stores (resolved on first use). */
  readonly connection?: () => Connection
}

/**
 * The built-in cache manager.
 *
 * @example
 * const manager = new StoreCacheManager(new Map([['memory', () => store]]), 'memory')
 * await manager.store().put('k', 1)
 */
export class StoreCacheManager implements CacheManager {
  readonly defaultStore: string
  readonly #factories: ReadonlyMap<string, () => CacheStore>
  readonly #stores = new Map<string, CacheStore>()

  constructor(factories: ReadonlyMap<string, () => CacheStore>, defaultStore: string) {
    if (!factories.has(defaultStore)) throw unknownStore(defaultStore, [...factories.keys()])
    this.#factories = factories
    this.defaultStore = defaultStore
  }

  get storeNames(): readonly string[] {
    return [...this.#factories.keys()].sort()
  }

  store(name: string = this.defaultStore): CacheStore {
    const existing = this.#stores.get(name)
    if (existing !== undefined) return existing
    const factory = this.#factories.get(name)
    if (factory === undefined) throw unknownStore(name, this.storeNames)
    const created = factory()
    this.#stores.set(name, created)
    return created
  }
}

/**
 * Build the cache manager from the `cache` config tree, checking it.
 *
 * @example
 * const manager = createCacheManager({ basePath, clock, config: { default: 'file' } })
 * manager.store('file') // FileCacheStore in storage/framework/cache
 */
export function createCacheManager(options: CacheManagerOptions): CacheManager {
  const drivers = options.drivers ?? new Map<string, CacheDriverFactory>()
  const config = readConfig(options.config, drivers)
  const stores: Record<string, CacheStoreConfig> = {
    memory: { driver: 'memory' },
    file: { driver: 'file' },
    ...config.stores,
  }
  const factories = new Map<string, () => CacheStore>()
  for (const [name, store] of Object.entries(stores)) {
    const custom = drivers.get(store.driver)
    factories.set(name, () => {
      if (store.driver === 'memory') return new MemoryCacheStore({ clock: options.clock })
      if (store.driver === 'file')
        return new FileCacheStore({
          directory: folder(
            options.basePath,
            typeof store.path === 'string' ? store.path : FILE_CACHE_FOLDER,
          ),
          clock: options.clock,
          pruning: pruningOf(store),
        })
      if (store.driver === 'database') return databaseStore(name, store, options)
      // readConfig only lets registered drivers through, so `custom` exists here.
      if (custom === undefined) throw unknownDriver(name, store.driver, drivers)
      return custom(store, { store: name, basePath: options.basePath, clock: options.clock })
    })
  }
  return new StoreCacheManager(factories, config.default ?? 'memory')
}

/**
 * The `max_value_bytes` of every store that sets one (checked like the rest of the config).
 *
 * @example
 * cacheValueLimits({ stores: { file: { driver: 'file', max_value_bytes: 65536 } } }).get('file') // 65536
 */
export function cacheValueLimits(config: unknown): ReadonlyMap<string, number> {
  const limits = new Map<string, number>()
  if (typeof config !== 'object' || config === null) return limits
  const stores = (config as Record<string, unknown>)['stores']
  if (typeof stores !== 'object' || stores === null) return limits
  for (const [name, entry] of Object.entries(stores)) {
    const limit = valueLimit(name, entry)
    if (limit !== undefined) limits.set(name, limit)
  }
  return limits
}

function databaseStore(
  name: string,
  store: CacheStoreConfig,
  options: CacheManagerOptions,
): DatabaseCacheStore {
  const connection = options.connection
  if (connection === undefined)
    throw new BootError(
      'cache_database_unavailable',
      `The "${name}" cache store uses the database, but this app has no database connection.`,
      'Configure config/database.ts and DB_* in .env, or use the file store (CACHE_STORE=file).',
    )
  return new DatabaseCacheStore({
    connection,
    clock: options.clock,
    table: typeof store.table === 'string' ? store.table : DEFAULT_CACHE_TABLES.entries,
    lockTable: typeof store.lock_table === 'string' ? store.lock_table : DEFAULT_CACHE_TABLES.locks,
    pruning: pruningOf(store),
  })
}

/** The write-time prune lottery of a file or database store (`readConfig` checked the numbers). */
function pruningOf(store: CacheStoreConfig): CachePruneLottery {
  return {
    ...(typeof store.prune_odds === 'number' ? { odds: store.prune_odds } : {}),
    ...(typeof store.prune_limit === 'number' ? { limit: store.prune_limit } : {}),
  }
}

function folder(basePath: string, path: string): string {
  return isAbsolute(path) ? path : join(basePath, path)
}

/** Check the config tree (it came from app code, typed or not). */
function readConfig(value: unknown, drivers: ReadonlyMap<string, CacheDriverFactory>): CacheConfig {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalidConfig('config/cache.ts must export an object such as { default, stores }.')
  const record = value as Record<string, unknown>
  const name = record['default']
  if (name !== undefined && typeof name !== 'string')
    throw invalidConfig('cache.default must be a store name.')
  const raw = record['stores']
  if (raw === undefined) return name === undefined ? {} : { default: name }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw invalidConfig('cache.stores must map store names to { driver }.')
  const stores: Record<string, CacheStoreConfig> = {}
  for (const [store, entry] of Object.entries(raw)) {
    const options =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {}
    const driver = typeof entry === 'object' && entry !== null ? options['driver'] : entry
    if (typeof driver !== 'string' || (!DRIVERS.includes(driver) && !drivers.has(driver)))
      throw unknownDriver(store, driver, drivers)
    const path = options['path']
    if (driver === 'file' && path !== undefined && (typeof path !== 'string' || path.trim() === ''))
      throw invalidConfig(`cache.stores.${store}.path must be a folder path.`)
    if (driver === 'database')
      for (const key of ['table', 'lock_table'] as const) {
        const table = options[key]
        if (table !== undefined && (typeof table !== 'string' || !TABLE_NAME.test(table)))
          throw invalidConfig(
            `cache.stores.${store}.${key} must be a table name (letters, digits and _, starting with a letter or _).`,
          )
      }
    for (const [key, min, max] of [
      ['prune_odds', 0, 1_000_000],
      ['prune_limit', 1, 10_000],
    ] as const) {
      const setting = options[key]
      if (
        setting !== undefined &&
        (typeof setting !== 'number' ||
          !Number.isSafeInteger(setting) ||
          setting < min ||
          setting > max)
      )
        throw invalidConfig(
          `cache.stores.${store}.${key} must be a whole number from ${min} to ${max}${key === 'prune_odds' ? ' (100 = one write in 100 prunes expired entries, 0 = never)' : ''}.`,
        )
    }
    const limit = valueLimit(store, entry)
    if (driver === 'database' && limit !== undefined && limit > DATABASE_VALUE_CEILING)
      throw invalidConfig(
        `cache.stores.${store}.max_value_bytes can be at most ${DATABASE_VALUE_CEILING} for a database store (MEDIUMTEXT holds 16 MiB on MySQL and MariaDB).`,
      )
    // A package driver gets its whole entry (connection names, prefixes…) as written.
    stores[store] = { ...options, driver }
  }
  return { ...(name === undefined ? {} : { default: name }), stores }
}

/** A store's `max_value_bytes`, checked; `undefined` when it sets none. */
function valueLimit(store: string, entry: unknown): number | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const limit = (entry as Record<string, unknown>)['max_value_bytes']
  if (limit === undefined) return undefined
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_VALUE_BYTES_CEILING
  )
    throw invalidConfig(
      `cache.stores.${store}.max_value_bytes must be a whole number of bytes from 1 to ${MAX_VALUE_BYTES_CEILING}.`,
    )
  return limit
}

function unknownDriver(
  store: string,
  driver: unknown,
  drivers: ReadonlyMap<string, CacheDriverFactory>,
): BootError {
  const known = [...DRIVERS, ...drivers.keys()]
  const suggestion = typeof driver === 'string' ? closestMatch(driver, known) : undefined
  return new BootError(
    'unknown_cache_driver',
    `The "${store}" cache store uses the driver ${JSON.stringify(driver) ?? 'undefined'}, which doesn't exist.`,
    suggestion !== undefined
      ? `Did you mean "${suggestion}"?`
      : `Use one of: ${known.join(', ')}. Other drivers come from packages (node strut install:redis adds "redis").`,
  )
}

function invalidConfig(message: string): BootError {
  return new BootError(
    'invalid_cache_config',
    message,
    "Example: defineConfig((env) => ({ default: env.string('CACHE_STORE', 'file'), stores: { file: { driver: 'file' } } }))",
  )
}

function unknownStore(name: string, names: readonly string[]): BootError {
  const suggestion = closestMatch(name, names)
  return new BootError(
    'unknown_cache_store',
    `There is no "${name}" cache store.`,
    suggestion === undefined
      ? `The stores are: ${names.join(', ')} (config/cache.ts).`
      : `Did you mean "${suggestion}"?`,
  )
}
