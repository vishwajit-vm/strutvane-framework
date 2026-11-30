/**
 * The 0.3 cache commands and config: `cache:clear --tags/--tenant`, `cache:forget --tenant`,
 * `cache:table`, `cache:prune-stale`, the `database` driver's config checks and `max_value_bytes`,
 * and the app's `CacheToken` repositories (tenant scoping through the facade).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CacheManagerToken } from '../../src/cache/contract.ts'
import { DatabaseCacheStore } from '../../src/cache/database-store.ts'
import { FILE_CACHE_FOLDER, FileCacheStore } from '../../src/cache/file-store.ts'
import { CacheToken } from '../../src/cache/service.ts'
import { cacheValueLimits, createCacheManager } from '../../src/cache/store.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { Cache } from '../../src/facades/cache.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { appFolder, buildApp, cleanupFolders, NOW, strut, testConfig } from './helpers.ts'

afterEach(cleanupFolders)

const TENANT = '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b'

const fileCache = {
  ...testConfig,
  // No write-time pruning: the prune-stale test counts the expired entries it left behind.
  cache: defineConfig(() => ({
    default: 'file',
    stores: { file: { driver: 'file', prune_odds: 0 } },
  })),
}

async function seeded(base: string) {
  const make = () => buildApp(base, { config: fileCache }).app
  const app = make()
  await app.boot()
  return { app, make, cache: app.make(CacheToken).store() }
}

describe('cache:clear with --tags and --tenant', () => {
  it('flushes only the tagged items', async () => {
    const base = appFolder()
    const { make, cache } = await seeded(base)
    await cache.tags(['posts']).put('feed', [1])
    await cache.tags(['users']).put('list', [2])
    await cache.put('plain', 3)
    const result = await strut(['cache:clear', '--tags=posts, ', '--json'], {
      cwd: base,
      app: make,
    })
    expect(result.json().data).toEqual({ store: 'file', cleared: true, tags: ['posts'] })
    expect(await cache.tags(['posts']).get('feed')).toBeUndefined()
    expect(await cache.tags(['users']).get('list')).toEqual([2])
    expect(await cache.get('plain')).toBe(3)
    const empty = await strut(['cache:clear', '--tags=,', '--json'], { cwd: base, app: make })
    expect(empty.json().error?.code).toBe('cache_tag_invalid')
  })

  it("flushes or forgets only one tenant's entries", async () => {
    const base = appFolder()
    const { make, cache } = await seeded(base)
    await cache.forTenant(TENANT).put('dashboard', 'A')
    await cache.forTenant('other').put('dashboard', 'B')
    await cache.put('dashboard', 'global')
    const forgot = await strut(['cache:forget', 'dashboard', `--tenant=${TENANT}`, '--json'], {
      cwd: base,
      app: make,
    })
    expect(forgot.json().data).toEqual({ store: 'file', key: 'dashboard', removed: true })
    await cache.forTenant(TENANT).put('dashboard', 'A2')
    const cleared = await strut(['cache:clear', `--tenant=${TENANT}`, '--json'], {
      cwd: base,
      app: make,
    })
    expect(cleared.json().data).toEqual({ store: 'file', cleared: true, tenant: TENANT })
    expect(await cache.forTenant(TENANT).get('dashboard')).toBeUndefined()
    expect(await cache.forTenant('other').get('dashboard')).toBe('B')
    expect(await cache.get('dashboard')).toBe('global')
  })

  it('refuses a malformed tenant id with the fix', async () => {
    const base = appFolder()
    const { make } = await seeded(base)
    const result = await strut(['cache:clear', '--tenant=../x', '--json'], { cwd: base, app: make })
    expect(result.code).toBe(2)
    expect(result.json().error?.code).toBe('cache_tenant_invalid')
  })
})

describe('cache:table', () => {
  it('writes the migration once, refuses a second one, and writes another with --force', async () => {
    const base = appFolder()
    const first = await strut(['cache:table', '--json'], { cwd: base })
    expect(first.code).toBe(0)
    const file = String((first.json().data as { readonly file?: unknown } | undefined)?.file)
    expect(file).toMatch(/^database\/migrations\/\d{4}_\d{2}_\d{2}_\d{6}_create_cache_tables\.ts$/)
    const source = readFileSync(join(base, file), 'utf8')
    expect(source).toContain("schema.create('cache'")
    expect(source).toContain("t.mediumText('value')")
    expect(source).toContain("t.string('owner_token', 64)")
    const again = await strut(['cache:table', '--json'], { cwd: base })
    expect(again.code).toBe(4)
    expect(again.json().error?.code).toBe('migration_exists')
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const forced = await strut(['cache:table', '--force'], { cwd: base })
    expect(forced.code).toBe(0)
    expect(readdirSync(join(base, 'database', 'migrations'))).toHaveLength(2)
  })
})

describe('cache:prune-stale', () => {
  it('prunes expired file entries, keeping live ones', async () => {
    const base = appFolder()
    const { make, cache } = await seeded(base)
    // Written an hour "earlier" (the apps run on the test clock at NOW): expired by then.
    const earlier = new FileCacheStore({
      directory: join(base, FILE_CACHE_FOLDER),
      clock: createTestClock(NOW - 3_600_000),
      pruning: { odds: 0 },
    })
    await earlier.put('old', 1, 60)
    await cache.put('live', 1, 3600)
    const result = await strut(['cache:prune-stale', '--json'], { cwd: base, app: make })
    expect(result.json().data).toEqual({ store: 'file', pruned: 1, supported: true })
    expect(await cache.get('live')).toBe(1)
  })

  it('says when a store expires entries by itself', async () => {
    const base = appFolder()
    const make = () => {
      const app = buildApp(base, { config: fileCache }).app
      app.container.value(CacheManagerToken, {
        defaultStore: 'plain',
        storeNames: ['plain'],
        store: () => ({
          get: async () => undefined,
          has: async () => false,
          put: async () => undefined,
          add: async () => true,
          increment: async () => 1,
          ttl: async () => undefined,
          forget: async () => false,
          flush: async () => undefined,
        }),
      })
      return app
    }
    const result = await strut(['cache:prune-stale', '--json'], { cwd: base, app: make })
    expect(result.json().data).toEqual({ store: 'plain', pruned: 0, supported: false })
  })
})

describe('the database driver in config/cache.ts', () => {
  const clock = createTestClock(NOW)

  it('builds a database store on the app connection, with its table names', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      const manager = createCacheManager({
        basePath: appFolder(),
        clock,
        config: {
          stores: {
            database: {
              driver: 'database',
              table: 'my_cache',
              lock_table: 'my_locks',
              prune_odds: 50,
              prune_limit: 500,
            },
          },
        },
        connection: () => connection,
      })
      expect(manager.storeNames).toEqual(['database', 'file', 'memory'])
      expect(manager.store('database')).toBeInstanceOf(DatabaseCacheStore)
    } finally {
      await connection.close()
    }
  })

  it('stops with a friendly error for bad tables, limits or a missing connection', () => {
    const manager = (config: unknown) =>
      createCacheManager({ basePath: appFolder(), clock, config })
    for (const config of [
      { stores: { database: { driver: 'database', table: 'x; drop' } } },
      { stores: { database: { driver: 'database', lock_table: 7 } } },
      { stores: { file: { driver: 'file', max_value_bytes: 0 } } },
      { stores: { file: { driver: 'file', max_value_bytes: 1.5 } } },
      { stores: { file: { driver: 'file', max_value_bytes: 65 * 1024 * 1024 } } },
      { stores: { file: { driver: 'file', prune_odds: -1 } } },
      { stores: { file: { driver: 'file', prune_odds: 0.5 } } },
      { stores: { file: { driver: 'file', prune_odds: '100' } } },
      { stores: { database: { driver: 'database', prune_limit: 0 } } },
      { stores: { database: { driver: 'database', prune_limit: 10_001 } } },
    ])
      expect(() => manager(config), JSON.stringify(config)).toThrow(
        expect.objectContaining({ code: 'invalid_cache_config' }),
      )
    expect(() =>
      manager({ stores: { database: { driver: 'database' } } }).store('database'),
    ).toThrow(expect.objectContaining({ code: 'cache_database_unavailable' }))
    expect(
      cacheValueLimits({ stores: { file: { driver: 'file', max_value_bytes: 2048 } } }).get('file'),
    ).toBe(2048)
    expect(cacheValueLimits(undefined).size).toBe(0)
  })
})

describe("the app's cache repositories", () => {
  it('apply max_value_bytes and tenant scoping through the facade', async () => {
    const base = appFolder()
    const app = buildApp(base, {
      config: {
        ...testConfig,
        cache: defineConfig(() => ({
          default: 'memory',
          stores: { memory: { driver: 'memory', max_value_bytes: 64 } },
        })),
      },
    }).app
    await app.boot()
    await app.run(async () => {
      await expect(Cache.put('big', 'x'.repeat(100))).rejects.toMatchObject({
        code: 'cache_value_too_large',
      })
      await runWithTenant(TENANT, () => Cache.put('dashboard', 'A'))
      expect(await Cache.get('dashboard')).toBeUndefined()
      expect(await runWithTenant(TENANT, () => Cache.get('dashboard'))).toBe('A')
      expect(await Cache.forTenant(TENANT).get('dashboard')).toBe('A')
      expect(Cache.store().storeName).toBe('memory')
      expect(Cache.store()).toBe(Cache.store('memory'))
      await Cache.settle()
    })
    // A manager bound later (a package's) is picked up by the repositories.
    const store = app.make(CacheManagerToken).store()
    expect(app.make(CacheToken).store().unscopedStore).toBe(store)
    expect(existsSync(join(base, 'storage', 'framework', 'cache'))).toBe(false)
  })
})
