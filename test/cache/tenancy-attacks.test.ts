/**
 * Attack-style tests for tenant isolation (the private finding: `Cache.remember('dashboard', …)`
 * in a multi-tenant app used to be one global key). On every store, through the repository as an
 * app uses it, tenant A can never read, overwrite, count into, lock, tag-flush or flush tenant B's
 * entries, whatever key, tag or tenant id it crafts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CacheError } from '../../src/cache/errors.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { runWithContext } from '../../src/core/context.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { kindTitle, type OpenStore, STORE_KINDS, TENANT_A, TENANT_B } from './support.ts'

const asA = <T>(work: () => Promise<T>): Promise<T> => runWithTenant(TENANT_A, work)
const asB = <T>(work: () => Promise<T>): Promise<T> => runWithTenant(TENANT_B, work)

async function refused(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (error instanceof CacheError) return error.code
    throw error
  }
  return 'allowed'
}

for (const kind of STORE_KINDS) {
  describe.skipIf(kind.skipped !== undefined)(`tenant isolation on ${kindTitle(kind)}`, () => {
    let opened: OpenStore
    let cache: CacheRepository
    beforeEach(async () => {
      const clock = createTestClock()
      opened = await kind.open(clock)
      cache = new CacheRepository({ store: opened.store, clock, name: kind.name })
    })
    afterEach(async () => {
      await opened.close()
    })

    it('the same key is a different entry per tenant (the dashboard finding)', async () => {
      await asA(() => cache.remember('dashboard', 60, () => ({ owner: 'A', revenue: 1_000_000 })))
      const seenByB = await asB(() => cache.remember('dashboard', 60, () => ({ owner: 'B' })))
      expect(seenByB).toEqual({ owner: 'B' })
      expect(await cache.get('dashboard')).toBeUndefined()
      expect(await asA(() => cache.get('dashboard'))).toEqual({ owner: 'A', revenue: 1_000_000 })
    })

    it("B can't overwrite, forget, pull, count into or add over A's entries", async () => {
      await asA(async () => {
        await cache.put('plan', 'enterprise')
        await cache.increment('seats', 5)
        await cache.add('welcome', true)
      })
      await asB(async () => {
        await cache.put('plan', 'free')
        expect(await cache.forget('seats')).toBe(false)
        expect(await cache.pull('plan')).toBe('free')
        expect(await cache.increment('seats')).toBe(1)
        expect(await cache.add('welcome', 'B')).toBe(true)
      })
      expect(await asA(() => cache.many(['plan', 'seats', 'welcome']))).toEqual({
        plan: 'enterprise',
        seats: 5,
        welcome: true,
      })
    })

    it("crafted keys can't reach another tenant's or the framework's entries", async () => {
      await asA(() => cache.put('secret', 'A-only'))
      await asB(async () => {
        for (const key of [
          `t:${TENANT_A}:secret`,
          `${TENANT_A}:secret`,
          `../t-${TENANT_A}/secret`,
          `${TENANT_A}\nsecret`,
          `global\nsecret`,
          `tenant\n${TENANT_A}\nsecret`,
        ])
          expect(await cache.get(key)).toBeUndefined()
        expect(await refused(() => cache.get('__sv:tag:anything'))).toBe('cache_key_invalid')
      })
      expect(await cache.global().get(`t:${TENANT_A}:secret`)).toBeUndefined()
    })

    it("B's flush, tag flush and global-looking calls never touch A", async () => {
      await asA(async () => {
        await cache.put('a', 1)
        await cache.tags('reports').put('q1', 'A-report')
      })
      await asB(async () => {
        await cache.put('a', 2)
        await cache.tags('reports').put('q1', 'B-report')
        await cache.tags('reports').flush()
        await cache.flush()
      })
      expect(await asA(() => cache.get('a'))).toBe(1)
      expect(await asA(() => cache.tags('reports').get('q1'))).toBe('A-report')
      expect(await asB(() => cache.get('a'))).toBeUndefined()
    })

    it("B can't take, see or release A's lock of the same name", async () => {
      const lockA = await asA(async () => {
        const lock = cache.lock('import', 60)
        expect(await lock.get()).toBe(true)
        return lock
      })
      await asB(async () => {
        const lockB = cache.lock('import', 60)
        expect(await lockB.get()).toBe(true)
        expect(await cache.restoreLock('import', lockA.owner).release()).toBe(false)
        await cache.lock('import', 1).forceRelease()
      })
      expect(await lockA.isOwnedByCurrentProcess()).toBe(true)
      // A lock keeps the scope it was made in, wherever it is released.
      await asB(async () => {
        expect(await lockA.release()).toBe(true)
      })
    })

    it('tenant ids that differ only in letter case are different tenants', async () => {
      await cache.forTenant('Acme').put('k', 'upper')
      await cache.forTenant('acme').put('k', 'lower')
      expect(await cache.forTenant('Acme').get('k')).toBe('upper')
      expect(await cache.forTenant('acme').get('k')).toBe('lower')
      await cache.forTenant('acme').flush()
      expect(await cache.forTenant('Acme').get('k')).toBe('upper')
    })

    it('malformed tenant ids fail closed instead of falling back to the global scope', async () => {
      for (const id of ['', 'a:t:b', '../b', 'a b', 'x'.repeat(129)]) {
        expect(await refused(() => cache.forTenant(id).get('k'))).toBe('cache_tenant_invalid')
        expect(
          await runWithContext({ tenant: { id, strategy: 'shared' } }, () =>
            refused(() => cache.put('k', 'leak')),
          ),
        ).toBe('cache_tenant_invalid')
      }
      expect(await cache.get('k')).toBeUndefined()
    })
  })
}
