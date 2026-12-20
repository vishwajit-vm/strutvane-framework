/**
 * The database store inside a multi-tenant app: the ORM's statement guard refuses hand-written SQL
 * on tables without a tenant column while a tenant is active, unless the table is global. The
 * `cache:table` migration marks both tables `{ internal: true, global: true }` (the cache keeps
 * tenants apart itself), so the cache works inside tenant requests, and a table created without
 * the flag fails loudly instead of leaking.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseCacheStore } from '../../src/cache/database-store.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { cacheTablesMigration } from '../../src/cache/tables.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import '../../src/database/orm/tenant-scope.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { registerSchema } from '../../src/database/schema/registry.ts'
import { migrate } from '../../src/migrations/runner.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { schemaSnapshot } from '../../src/schema/snapshot.ts'
import { TENANT_A, TENANT_B } from './support.ts'

const ROOT = join(import.meta.dirname, '..', '..')

async function replayed(source: string) {
  const folder = mkdtempSync(join(tmpdir(), 'strut-cache-tenancy-'))
  try {
    writeFileSync(
      join(folder, '2026_11_29_000000_create_cache_tables.ts'),
      source.replace(
        "'@strutvane/framework/schema'",
        `'${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'`,
      ),
    )
    return replayMigrations(await loadMigrations(discoverMigrations(folder)))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

describe('the database store in a multi-tenant app', () => {
  let connection: Connection
  beforeAll(() => {
    configureOrm({ tenancy: { column: 'tenant_id' } })
  })
  afterAll(async () => {
    configureOrm({ tenancy: false })
    await connection.close()
  })

  it('works inside tenant requests and keeps tenants apart', async () => {
    connection = new Connection(sqliteDriver(':memory:'))
    const replay = await replayed(cacheTablesMigration())
    await migrate(connection, replay)
    registerSchema(schemaSnapshot(replay.state))
    const clock = createTestClock()
    const cache = new CacheRepository({
      store: new DatabaseCacheStore({ connection, clock }),
      clock,
    })
    await runWithTenant(TENANT_A, async () => {
      await cache.put('dashboard', 'A')
      expect(await cache.lock('import', 60).get()).toBe(true)
      await cache.tags('t').put('k', 1)
    })
    await runWithTenant(TENANT_B, async () => {
      expect(await cache.get('dashboard')).toBeUndefined()
      expect(await cache.lock('import', 60).get()).toBe(true)
      await cache.flush()
    })
    expect(await runWithTenant(TENANT_A, () => cache.get('dashboard'))).toBe('A')
  })

  it('a cache table created without { global: true } is refused, not silently shared', async () => {
    const replay = await replayed(
      cacheTablesMigration().split('{ internal: true, global: true }').join('{ internal: true }'),
    )
    registerSchema(schemaSnapshot(replay.state))
    const clock = createTestClock()
    const cache = new CacheRepository({
      store: new DatabaseCacheStore({ connection, clock }),
      clock,
    })
    await expect(runWithTenant(TENANT_A, () => cache.get('dashboard'))).rejects.toMatchObject({
      code: 'tenant_scope_missing',
    })
  })
})
