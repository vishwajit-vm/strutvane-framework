/**
 * Edge cases of the stores and the cache service: corrupt files on disk, a rebound manager,
 * values with paths in their error messages, and the bounded memory store.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CacheManager } from '../../src/cache/contract.ts'
import { CacheError } from '../../src/cache/errors.ts'
import { FileCacheStore } from '../../src/cache/file-store.ts'
import { CacheLock, newLockOwner } from '../../src/cache/lock.ts'
import { encodeCacheValue } from '../../src/cache/serializer.ts'
import { ManagedCacheService } from '../../src/cache/service.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { TENANT_A, tempFolder } from './support.ts'

describe('the file store on a messy disk', () => {
  it('treats corrupt lock and entry files as free/missing, prunes them, and leaves other files', async () => {
    const folder = tempFolder('strut-cache-edges-')
    try {
      const clock = createTestClock()
      const store = new FileCacheStore({ directory: folder.path, clock })
      expect(await store.acquireLock('job', 'a', 60)).toBe(true)
      const locks = join(folder.path, 'locks')
      for (const name of readdirSync(locks)) writeFileSync(join(locks, name), '{not json')
      expect(await store.lockOwner('job')).toBeUndefined()
      expect(await store.acquireLock('job', 'b', 60)).toBe(true)
      await store.put('k', 1)
      for (const name of readdirSync(folder.path))
        if (name.endsWith('.json')) writeFileSync(join(folder.path, name), '[]')
      expect(await store.get('k')).toBeUndefined()
      writeFileSync(join(folder.path, 'README.txt'), 'not ours')
      mkdirSync(join(folder.path, 'unrelated'))
      for (const name of readdirSync(locks)) writeFileSync(join(locks, name), '7')
      expect(await store.pruneStale()).toBe(2)
      await store.flush()
      expect(readdirSync(folder.path).sort()).toEqual(['README.txt', 'locks', 'unrelated'])
      // A tenant view prunes and flushes only its own folder.
      const tenant = store.forTenant(TENANT_A)
      await tenant.put('t', 1, 1)
      await store.put('g', 1, 1)
      clock.advance(1_000)
      expect(await tenant.pruneStale()).toBe(1)
      expect(await store.pruneStale()).toBe(1)
      expect(tenant.directory).toMatch(/t-[a-f0-9]{32}$/)
    } finally {
      folder.cleanup()
    }
  })
})

describe('the memory store bounds', () => {
  it('drops expired entries first, then the oldest, and bounds locks the same way', async () => {
    const clock = createTestClock()
    const store = new MemoryCacheStore({ clock, maxEntries: 3 })
    await store.put('old', 1, 1)
    await store.put('a', 1)
    await store.put('b', 1)
    clock.advance(1_000)
    await store.put('c', 1)
    expect(await store.has('a')).toBe(true)
    await store.put('d', 1)
    expect(await store.has('a')).toBe(false)
    expect(await store.has('d')).toBe(true)
    for (const name of ['l1', 'l2', 'l3']) expect(await store.acquireLock(name, 'o', 60)).toBe(true)
    // Full of live locks: a new one is refused, a held one is never evicted.
    expect(await store.acquireLock('l4', 'o', 60)).toBe(false)
    expect(await store.lockOwner('l1')).toBe('o')
    clock.advance(60_000)
    expect(await store.acquireLock('l4', 'o', 60)).toBe(true)
    await expect(store.put('u', undefined)).rejects.toThrow(TypeError)
  })
})

describe('the cache service', () => {
  it('keeps one repository per store, and drops them when the manager is rebound', () => {
    const clock = createTestClock()
    const make = (): CacheManager => {
      const store = new MemoryCacheStore({ clock })
      return { defaultStore: 'memory', storeNames: ['memory'], store: () => store }
    }
    let manager = make()
    const service = new ManagedCacheService({ manager: () => manager, clock })
    const first = service.store()
    expect(service.store('memory')).toBe(first)
    expect(service.defaultStore).toBe('memory')
    expect(service.storeNames).toEqual(['memory'])
    manager = make()
    expect(service.store()).not.toBe(first)
  })
})

describe('error messages', () => {
  it('name the path of a refused part of a value, and carry a hint', () => {
    try {
      encodeCacheValue({ user: { tags: [1, 2, Number.NaN] } })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(CacheError)
      expect((error as CacheError).message).toContain('.user.tags.2')
      expect((error as CacheError).hint).toContain('JSON')
    }
  })

  it('lock owners are random and well-formed, and a lock reports its name', () => {
    expect(newLockOwner()).not.toBe(newLockOwner())
    const lock = new CacheLock(new MemoryCacheStore({ clock: createTestClock() }), 'n', 5)
    expect(lock.name).toBe('n')
  })
})
