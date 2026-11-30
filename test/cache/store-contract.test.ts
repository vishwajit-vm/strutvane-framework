/**
 * The store contract, run against every built-in store (memory, file, and the database store on
 * SQLite, PGlite, PostgreSQL, MySQL and MariaDB): values, expiry by the app clock, atomic `add`
 * and `increment`, `ttl`, `forget`, `flush`, tenant views, locks and pruning. A package store
 * (`@strutvane/redis`) must pass the same checks for the parts it implements.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isLockStore, isPrunableStore, isTenantScopableStore } from '../../src/cache/contract.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { createTestClock, type TestClock } from '../../src/core/clock.ts'
import { kindTitle, type OpenStore, STORE_KINDS, TENANT_A, TENANT_B } from './support.ts'

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0)

for (const kind of STORE_KINDS) {
  describe.skipIf(kind.skipped !== undefined)(`the ${kindTitle(kind)} store`, () => {
    let clock: TestClock
    let opened: OpenStore
    beforeEach(async () => {
      clock = createTestClock(NOW)
      opened = await kind.open(clock)
    })
    afterEach(async () => {
      await opened.close()
    })

    it('stores JSON values, misses unknown keys and reports capabilities', async () => {
      const { store } = opened
      expect(isTenantScopableStore(store)).toBe(true)
      expect(isLockStore(store)).toBe(true)
      expect(isPrunableStore(store)).toBe(true)
      expect(await store.get('missing')).toBeUndefined()
      expect(await store.has('missing')).toBe(false)
      const value = { posts: 3, title: 'Hé "quoted"  ', nested: [1, null, { ok: true }] }
      await store.put('stats', value)
      expect(await store.get('stats')).toEqual(value)
      expect(await store.has('stats')).toBe(true)
      await store.put('null', null)
      expect(await store.get('null')).toBeNull()
      expect(await store.has('null')).toBe(true)
      await store.put('stats', 'replaced')
      expect(await store.get('stats')).toBe('replaced')
    })

    it('hands out copies: mutating a read or written object never changes the cache', async () => {
      const { store } = opened
      const written = { list: [1, 2] }
      await store.put('obj', written)
      written.list.push(3)
      const read = (await store.get('obj')) as { list: number[] }
      read.list.push(4)
      expect(await store.get('obj')).toEqual({ list: [1, 2] })
    })

    it('expires by the app clock and reports the ttl', async () => {
      const { store } = opened
      await store.put('short', 1, 10)
      await store.put('forever', 2)
      expect(await store.ttl('short')).toBe(10)
      expect(await store.ttl('forever')).toBeUndefined()
      expect(await store.ttl('missing')).toBeUndefined()
      clock.advance(9_000)
      expect(await store.get('short')).toBe(1)
      expect(await store.ttl('short')).toBe(1)
      clock.advance(1_000)
      expect(await store.get('short')).toBeUndefined()
      expect(await store.has('short')).toBe(false)
      expect(await store.get('forever')).toBe(2)
    })

    it('adds only when absent or expired', async () => {
      const { store } = opened
      expect(await store.add('k', 'first', 5)).toBe(true)
      expect(await store.add('k', 'second', 5)).toBe(false)
      expect(await store.get('k')).toBe('first')
      clock.advance(5_000)
      expect(await store.add('k', 'third', 5)).toBe(true)
      expect(await store.get('k')).toBe('third')
    })

    it('counts in fixed windows: a new counter gets the ttl, an existing one keeps it', async () => {
      const { store } = opened
      expect(await store.increment('hits', 1, 60)).toBe(1)
      clock.advance(30_000)
      expect(await store.increment('hits', 2, 60)).toBe(3)
      expect(await store.ttl('hits')).toBe(30)
      expect(await store.increment('hits', -1)).toBe(2)
      clock.advance(30_000)
      expect(await store.increment('hits', 1, 60)).toBe(1)
      await store.put('text', 'not a number')
      expect(await store.increment('text', 5)).toBe(5)
      expect(await store.increment('fraction', 0.5)).toBe(0.5)
      expect(await store.increment('fraction', 0.25)).toBe(0.75)
    })

    it('counts exactly when many callers increment at once', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, index) =>
          (index % 2 === 0 ? store : other).increment('race', 1, 60),
        ),
      )
      expect(new Set(results).size).toBe(24)
      expect(Math.max(...results)).toBe(24)
      expect(await store.get('race')).toBe(24)
    })

    it('lets exactly one of many concurrent add() calls win', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          (index % 2 === 0 ? store : other).add('once', index, 60),
        ),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
    })

    it('forgets one key and says whether it was there', async () => {
      const { store } = opened
      await store.put('a', 1)
      await store.put('gone', 1, 1)
      clock.advance(1_000)
      expect(await store.forget('a')).toBe(true)
      expect(await store.forget('a')).toBe(false)
      expect(await store.forget('gone')).toBe(false)
      expect(await store.get('a')).toBeUndefined()
    })

    it('forgets atomically: exactly one of many concurrent forgets reports the delete', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      await store.put('once', 'token')
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, index) => (index % 2 === 0 ? store : other).forget('once')),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
    })

    it('pull(): exactly one of 50 parallel callers gets a one-time value', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      // Two repositories (two processes, for the shared stores) over the same data.
      const caches = [store, other].map(
        (each) => new CacheRepository({ store: each, clock, scope: 'global' }),
      )
      for (let round = 0; round < 3; round++) {
        await store.put('invite:abc', { round })
        const results = await Promise.all(
          Array.from({ length: 50 }, (_, index) => caches[index % 2]?.pull('invite:abc', 'missed')),
        )
        expect(results.filter((value) => value !== 'missed')).toEqual([{ round }])
        expect(await store.get('invite:abc')).toBeUndefined()
      }
    })

    it('refuses keys and lock names with lone UTF-16 surrogates in every method', async () => {
      // UTF-8 turns any lone surrogate into U+FFFD, so these three would hash to one entry.
      const { store } = opened
      const calls: ReadonlyArray<(key: string) => Promise<unknown>> = [
        (key) => store.get(key),
        (key) => store.has(key),
        (key) => store.put(key, 1),
        (key) => store.add(key, 1),
        (key) => store.increment(key),
        (key) => store.ttl(key),
        (key) => store.forget(key),
        (key) => store.forTenant(TENANT_A).put(key, 1),
        (key) => store.acquireLock(key, 'owner', 10),
        (key) => store.releaseLock(key, 'owner'),
        (key) => store.forceReleaseLock(key),
        (key) => store.lockOwner(key),
      ]
      for (const key of ['a\uD800', 'a\uDC00', 'a\uDBFF\uDBFF', '\uDFFFz'])
        for (const call of calls)
          await expect(call(key)).rejects.toMatchObject({ code: 'cache_key_invalid' })
      // A well-formed astral character is fine, and differs from its replacement character.
      await store.put('a😀', 'emoji')
      await store.put('a�', 'replacement')
      expect(await store.get('a😀')).toBe('emoji')
    })

    it('stores lock expiry in whole milliseconds, rounded up (fractional ttls)', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      // 10.5 ms: a BIGINT column can't hold the fraction; rounding up never shortens the lock.
      expect(await store.acquireLock('fraction', 'owner-1', 0.0105)).toBe(true)
      clock.advance(10)
      expect(await other.acquireLock('fraction', 'owner-2', 0.0105)).toBe(false)
      expect(await other.lockOwner('fraction')).toBe('owner-1')
      clock.advance(1)
      expect(await other.acquireLock('fraction', 'owner-2', 1.25)).toBe(true)
      clock.advance(1_249)
      expect(await store.lockOwner('fraction')).toBe('owner-2')
      clock.advance(1)
      expect(await store.lockOwner('fraction')).toBeUndefined()
      // Entries too: 1.0005 s lives at least that long.
      await store.put('entry', 1, 1.0005)
      clock.advance(1_000)
      expect(await store.get('entry')).toBe(1)
      clock.advance(1)
      expect(await store.get('entry')).toBeUndefined()
    })

    it('accepts any string as a key (paths, SQL, unicode, very long)', async () => {
      const { store } = opened
      const keys = [
        '../../.env',
        "x'; DROP TABLE cache; --",
        'Stats',
        'stats',
        'ﬀ',
        'ff',
        'café',
        'café',
        'k'.repeat(1024),
        'with\nnewline',
      ]
      for (const [index, key] of keys.entries()) await store.put(key, index)
      for (const [index, key] of keys.entries()) expect(await store.get(key)).toBe(index)
    })

    it('stores a value near the 1 MiB default limit (MEDIUMTEXT on MySQL/MariaDB)', async () => {
      const { store } = opened
      const big = 'x'.repeat(1024 * 1024 - 64)
      await store.put('big', big)
      expect(await store.get('big')).toBe(big)
    })

    it('flushes everything, every tenant included, but keeps locks', async () => {
      const { store } = opened
      await store.put('a', 1)
      await store.forTenant(TENANT_A).put('a', 2)
      expect(await store.acquireLock('job', 'owner-1', 60)).toBe(true)
      await store.flush()
      expect(await store.get('a')).toBeUndefined()
      expect(await store.forTenant(TENANT_A).get('a')).toBeUndefined()
      expect(await store.lockOwner('job')).toBe('owner-1')
    })

    it('keeps tenants apart: reads, writes, counters, locks and flushes', async () => {
      const { store } = opened
      const a = store.forTenant(TENANT_A)
      const b = store.forTenant(TENANT_B)
      await store.put('dashboard', 'global')
      await a.put('dashboard', 'A')
      await b.put('dashboard', 'B')
      expect(await store.get('dashboard')).toBe('global')
      expect(await a.get('dashboard')).toBe('A')
      expect(await b.get('dashboard')).toBe('B')
      expect(await a.increment('n')).toBe(1)
      expect(await b.increment('n')).toBe(1)
      expect(await a.add('only', 1)).toBe(true)
      expect(await b.add('only', 1)).toBe(true)
      expect(await a.acquireLock('import', 'owner-a', 60)).toBe(true)
      expect(await b.acquireLock('import', 'owner-b', 60)).toBe(true)
      expect(await b.releaseLock('import', 'owner-a')).toBe(false)
      expect(await b.forget('dashboard')).toBe(true)
      expect(await a.get('dashboard')).toBe('A')
      await a.flush()
      expect(await a.get('dashboard')).toBeUndefined()
      expect(await b.get('n')).toBe(1)
      expect(await store.get('dashboard')).toBe('global')
      // A view of a view is a view of the store: no nesting, no escaping.
      expect(await a.forTenant(TENANT_B).get('n')).toBe(1)
    })

    it('refuses tenant ids that could smuggle a separator or a path', () => {
      const { store } = opened
      for (const id of ['', 'a:b', '../b', 'a/b', 'a b', 'x'.repeat(129), 'a\u0000'])
        expect(() => store.forTenant(id)).toThrow(/not a valid tenant id/)
    })

    it('locks: one owner at a time, released only by its owner, expiring by the clock', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      expect(await store.acquireLock('import', 'owner-1', 10)).toBe(true)
      expect(await other.acquireLock('import', 'owner-2', 10)).toBe(false)
      expect(await other.lockOwner('import')).toBe('owner-1')
      expect(await other.releaseLock('import', 'owner-2')).toBe(false)
      // Owner tokens are compared byte for byte (MySQL's default collation would fold case).
      expect(await other.releaseLock('import', 'OWNER-1')).toBe(false)
      expect(await store.releaseLock('import', 'owner-1')).toBe(true)
      expect(await store.lockOwner('import')).toBeUndefined()
      expect(await other.acquireLock('import', 'owner-2', 10)).toBe(true)
      clock.advance(10_000)
      expect(await store.lockOwner('import')).toBeUndefined()
      // Expired: the next caller takes it over, and the old owner can't free the new holder.
      expect(await store.acquireLock('import', 'owner-3', 10)).toBe(true)
      expect(await other.releaseLock('import', 'owner-2')).toBe(false)
      expect(await store.lockOwner('import')).toBe('owner-3')
      await other.forceReleaseLock('import')
      expect(await store.lockOwner('import')).toBeUndefined()
    })

    it('lets exactly one of many concurrent lock attempts win', async () => {
      const { store } = opened
      const other = opened.again?.() ?? store
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          (index % 2 === 0 ? store : other).acquireLock('race', `owner-${index}`, 60),
        ),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
    })

    it('prunes expired entries and locks, keeping live ones', async () => {
      const { store } = opened
      await store.put('old', 1, 5)
      await store.forTenant(TENANT_A).put('old', 1, 5)
      await store.put('live', 1, 60)
      await store.put('forever', 1)
      expect(await store.acquireLock('stale', 'o', 5)).toBe(true)
      expect(await store.acquireLock('held', 'o', 60)).toBe(true)
      clock.advance(10_000)
      expect(await store.pruneStale()).toBe(3)
      expect(await store.get('live')).toBe(1)
      expect(await store.get('forever')).toBe(1)
      expect(await store.lockOwner('held')).toBe('o')
      expect(await store.pruneStale()).toBe(0)
    })
  })
}
