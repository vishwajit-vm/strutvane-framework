/**
 * Expired entries can't pile up in the stores that keep them (file, database): callers choose keys
 * (rate-limit keys carry the client address), so a flood of distinct keys must not grow the cache
 * folder or table without bound between two `cache:prune-stale` runs.
 *
 * - the write-time lottery (`prune-lottery.ts`): odds, limits, defaults and checks;
 * - every file and database store: a winning write deletes at most `limit` expired entries, never a
 *   live one, and a long stream of distinct short-lived keys stays bounded;
 * - the database store never prunes inside the caller's transaction;
 * - the file store deletes an expired file it finds on read.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileCacheStore } from '../../src/cache/file-store.ts'
import {
  DEFAULT_PRUNE_LOTTERY,
  resolvePruneLottery,
  wonPruneLottery,
} from '../../src/cache/prune-lottery.ts'
import { createTestClock, type TestClock } from '../../src/core/clock.ts'
import { kindTitle, type OpenStore, STORE_KINDS, tempFolder } from './support.ts'

const NOW = Date.UTC(2026, 10, 30, 9, 0, 0)

/** A small deterministic PRNG (mulberry32), so the "random" lottery is the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('the prune lottery', () => {
  it('fills in the defaults and checks odds and limit', () => {
    expect(resolvePruneLottery(undefined)).toMatchObject(DEFAULT_PRUNE_LOTTERY)
    expect(DEFAULT_PRUNE_LOTTERY).toEqual({ odds: 100, limit: 100 })
    expect(resolvePruneLottery({ odds: 0, limit: 1 })).toMatchObject({ odds: 0, limit: 1 })
    for (const bad of [{ odds: -1 }, { odds: 1.5 }, { odds: Number.NaN }])
      expect(() => resolvePruneLottery(bad), JSON.stringify(bad)).toThrow(/odds/)
    for (const bad of [{ limit: 0 }, { limit: 10_001 }, { limit: 2.5 }])
      expect(() => resolvePruneLottery(bad), JSON.stringify(bad)).toThrow(/limit/)
    expect(
      () => new FileCacheStore({ directory: '.', clock: createTestClock(), pruning: { odds: -2 } }),
    ).toThrow(/odds/)
  })

  it('wins about one write in `odds`, never with odds 0', () => {
    const at = (value: number, odds: number) =>
      wonPruneLottery(resolvePruneLottery({ odds, random: () => value }))
    expect(at(0, 100)).toBe(true)
    expect(at(0.0099, 100)).toBe(true)
    expect(at(0.01, 100)).toBe(false)
    expect(at(0.9999, 100)).toBe(false)
    expect(at(0, 1)).toBe(true)
    expect(at(0.9999, 1)).toBe(true)
    expect(at(0, 0)).toBe(false)
    const lottery = resolvePruneLottery({ odds: 100, random: seeded(7) })
    const wins = Array.from({ length: 100_000 }, () => wonPruneLottery(lottery)).filter(Boolean)
    expect(wins.length).toBeGreaterThan(800)
    expect(wins.length).toBeLessThan(1_200)
  })
})

const PRUNING_KINDS = STORE_KINDS.filter((kind) => kind.name !== 'memory')

for (const kind of PRUNING_KINDS) {
  describe.skipIf(kind.skipped !== undefined)(`write-time pruning: ${kindTitle(kind)}`, () => {
    let clock: TestClock
    let opened: OpenStore | undefined
    afterEach(async () => {
      await opened?.close()
      opened = undefined
    })

    it('a winning write deletes at most `limit` expired entries and never a live one', async () => {
      clock = createTestClock(NOW)
      // Odds 1: every write wins (the writes before the clock moves find nothing expired).
      opened = await kind.open(clock, { pruning: { odds: 1, limit: 2, random: () => 0 } })
      const { store } = opened
      for (const key of ['a', 'b', 'c', 'd', 'e']) await store.put(key, key, 1)
      await store.put('live', 'live', 60)
      await store.put('forever', 'forever')
      clock.advance(2_000)
      await store.put('trigger', 1)
      // Two of the five expired entries are gone; three are left for the next win or prune-stale.
      expect(await store.pruneStale()).toBe(3)
      expect(await store.get('live')).toBe('live')
      expect(await store.get('forever')).toBe('forever')
      expect(await store.get('trigger')).toBe(1)
    })

    it('add() and increment() take part in the lottery too; odds 0 turns it off', async () => {
      clock = createTestClock(NOW)
      opened = await kind.open(clock, { pruning: { odds: 1, limit: 1, random: () => 0 } })
      const { store } = opened
      for (const key of ['a', 'b', 'c']) await store.put(key, 1, 1)
      clock.advance(2_000)
      expect(await store.add('added', 1)).toBe(true)
      expect(await store.increment('counted')).toBe(1)
      expect(await store.pruneStale()).toBe(1)
      await opened.close()
      opened = await kind.open(clock, { pruning: { odds: 0 } })
      for (const key of ['a', 'b', 'c']) await opened.store.put(key, 1, 1)
      clock.advance(2_000)
      await opened.store.put('trigger', 1)
      await opened.store.increment('counted')
      expect(await opened.store.pruneStale()).toBe(3)
    })

    it('keeps a stream of distinct short-lived keys bounded (no growth until prune-stale)', async () => {
      clock = createTestClock(NOW)
      // Odds 4 and limit 4 so the test is quick (file locks are slow on a busy Windows disk); the
      // default 100/100 behaves the same, scaled up.
      opened = await kind.open(clock, { pruning: { odds: 4, limit: 4, random: seeded(42) } })
      const { store } = opened
      const writes = 240
      for (let index = 0; index < writes; index++) {
        // A rate-limit key per "client address", living 1 s; 50 ms between requests.
        await store.increment(`throttle:login:198.51.100.${index}`, 1, 1)
        clock.advance(50)
      }
      // About 20 keys are live at any moment; without pruning 220 expired ones would be left.
      const leftover = await store.pruneStale()
      expect(leftover).toBeLessThan(80)
    })

    if (kind.name.startsWith('database'))
      it('prunes expired locks after entries, and never inside the caller transaction', async () => {
        clock = createTestClock(NOW)
        opened = await kind.open(clock, { pruning: { odds: 1, limit: 2, random: () => 0 } })
        const { store, connection } = opened
        await store.put('entry', 1, 1)
        expect(await store.acquireLock('one', 'owner', 1)).toBe(true)
        expect(await store.acquireLock('two', 'owner', 1)).toBe(true)
        clock.advance(2_000)
        await connection?.transaction(async () => {
          await store.put('inside', 1)
        })
        // Nothing was pruned inside the transaction.
        expect(await opened.again?.().pruneStale()).toBe(3)
        await store.put('entry', 1, 1)
        expect(await store.acquireLock('one', 'owner', 1)).toBe(true)
        expect(await store.acquireLock('two', 'owner', 1)).toBe(true)
        clock.advance(2_000)
        await store.put('outside', 1)
        // The entry and one lock went (limit 2); one expired lock is left.
        expect(await store.pruneStale()).toBe(1)
      })

    if (kind.name.startsWith('database'))
      it('a write from an after-commit callback prunes: the transaction is over by then', async () => {
        // release/0.3: Connection.afterCommit runs callbacks outside the finished transaction (in
        // the context they were queued in), so a model-event listener that writes the cache after
        // the commit takes part in the lottery like any other write.
        clock = createTestClock(NOW)
        opened = await kind.open(clock, { pruning: { odds: 1, limit: 5, random: () => 0 } })
        const { store, connection } = opened
        if (connection === undefined) throw new Error('a database store kind has a connection')
        await store.put('old', 1, 1)
        clock.advance(2_000)
        const seen: boolean[] = []
        await connection.transaction(async () => {
          await store.put('inside', 1)
          await connection.afterCommit(async () => {
            seen.push(connection.inTransaction())
            await store.put('after', 1)
          })
        })
        expect(seen).toEqual([false])
        // The after-commit write pruned the expired entry; nothing is left for prune-stale.
        expect(await store.pruneStale()).toBe(0)
        expect(await store.get('after')).toBe(1)
      })
  })
}

describe('the file store on read', () => {
  it('deletes an expired file it finds, and keeps one rewritten in the meantime', async () => {
    const folder = tempFolder('strut-cache-read-prune-')
    try {
      const clock = createTestClock(NOW)
      const store = new FileCacheStore({ directory: folder.path, clock, pruning: { odds: 0 } })
      const files = () => readdirSync(folder.path).filter((name) => name.endsWith('.json'))
      await store.put('gone', 1, 1)
      await store.put('ttl', 1, 1)
      await store.put('has', 1, 1)
      await store.put('again', 1, 1)
      expect(files()).toHaveLength(4)
      clock.advance(1_000)
      expect(await store.get('gone')).toBeUndefined()
      expect(await store.ttl('ttl')).toBeUndefined()
      expect(await store.has('has')).toBe(false)
      expect(files()).toHaveLength(1)
      // Another process wrote a fresh value after expiry: a read keeps it.
      await new FileCacheStore({ directory: folder.path, clock }).put('again', 2, 60)
      expect(await store.get('again')).toBe(2)
      expect(files()).toHaveLength(1)
      expect(existsSync(join(folder.path, 'locks'))).toBe(false)
    } finally {
      folder.cleanup()
    }
  })
})
