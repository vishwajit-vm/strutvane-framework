/**
 * The cache repository (what `Cache` returns): Laravel's API on top of any store, key and value
 * checks, `remember`, `flexible`, tags, locks, ttls and scopes. Stores are the built-in memory
 * store unless a test needs a store without optional capabilities (a package store).
 */
import { describe, expect, it, vi } from 'vitest'
import type { CacheStore } from '../../src/cache/contract.ts'
import { CacheError, LockTimeoutError } from '../../src/cache/errors.ts'
import { CacheLock } from '../../src/cache/lock.ts'
import { RateLimiter } from '../../src/cache/rate-limiter.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { createTestClock, type TestClock } from '../../src/core/clock.ts'
import { runWithContext } from '../../src/core/context.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { TENANT_A, TENANT_B } from './support.ts'

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0)

function setup(options: { maxValueBytes?: number } = {}): {
  readonly cache: CacheRepository
  readonly store: MemoryCacheStore
  readonly clock: TestClock
  readonly warnings: unknown[]
} {
  const clock = createTestClock(NOW)
  const store = new MemoryCacheStore({ clock })
  const warnings: unknown[] = []
  const cache = new CacheRepository({
    store,
    clock,
    name: 'memory',
    logger: { warn: (message, fields) => warnings.push({ message, fields }) },
    ...options,
  })
  return { cache, store, clock, warnings }
}

/** A store with only the required methods (like a package store), backed by a plain map. */
function plainStore(): CacheStore & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    has: async (key) => data.has(key),
    put: async (key, value) => {
      data.set(key, JSON.parse(JSON.stringify(value)) as unknown)
    },
    add: async (key, value) => {
      if (data.has(key)) return false
      data.set(key, value)
      return true
    },
    increment: async (key, by = 1) => {
      const current = data.get(key)
      const next = (typeof current === 'number' ? current : 0) + by
      data.set(key, next)
      return next
    },
    ttl: async () => undefined,
    forget: async (key) => data.delete(key),
    flush: async () => data.clear(),
  }
}

async function codeOf(work: () => unknown): Promise<string | undefined> {
  try {
    await work()
  } catch (error) {
    return error instanceof CacheError ? error.code : `not a CacheError: ${String(error)}`
  }
  return undefined
}

describe('the basics (Laravel parity)', () => {
  it('get with a fallback, many, has/missing, pull, forever, putMany', async () => {
    const { cache } = setup()
    expect(await cache.get('k', 'default')).toBe('default')
    expect(await cache.get('k', () => 'computed')).toBe('computed')
    expect(await cache.get('k', async () => 'async')).toBe('async')
    await cache.putMany({ a: 1, b: { x: true } }, 60)
    const many = await cache.many(['a', 'b', 'c', '__proto__x'])
    expect(many).toEqual({ a: 1, b: { x: true }, c: undefined, __proto__x: undefined })
    expect(Object.getPrototypeOf(many)).toBeNull()
    expect(await cache.has('a')).toBe(true)
    expect(await cache.missing('c')).toBe(true)
    await cache.forever('f', 'v')
    expect(await cache.ttl('f')).toBeUndefined()
    expect(await cache.pull('f')).toBe('v')
    expect(await cache.has('f')).toBe(false)
    expect(await cache.pull('f', 'fallback')).toBe('fallback')
    expect(await cache.pull('f', () => 'lazy')).toBe('lazy')
    expect(cache.storeName).toBe('memory')
  })

  it('ttls: seconds, a Date, 0 or less forgets, add refuses, invalid ones throw', async () => {
    const { cache, clock } = setup()
    await cache.put('s', 1, 30)
    expect(await cache.ttl('s')).toBe(30)
    await cache.put('d', 1, new Date(NOW + 90_000))
    expect(await cache.ttl('d')).toBe(90)
    await cache.put('s', 2, 0)
    expect(await cache.has('s')).toBe(false)
    await cache.put('d', 2, new Date(NOW - 1))
    expect(await cache.has('d')).toBe(false)
    expect(await cache.add('a', 1, -5)).toBe(false)
    expect(await cache.has('a')).toBe(false)
    expect(await codeOf(() => cache.put('x', 1, Number.NaN))).toBe('cache_ttl_invalid')
    expect(await codeOf(() => cache.put('x', 1, new Date('nope')))).toBe('cache_ttl_invalid')
    expect(await codeOf(() => cache.increment('x', 1, 0))).toBe('cache_ttl_invalid')
    expect(await codeOf(() => cache.increment('x', Number.POSITIVE_INFINITY))).toBe(
      'cache_value_not_serializable',
    )
    clock.advance(1)
  })

  it('increment and decrement', async () => {
    const { cache } = setup()
    expect(await cache.increment('n')).toBe(1)
    expect(await cache.increment('n', 5, 60)).toBe(6)
    expect(await cache.decrement('n', 2)).toBe(4)
    expect(await cache.decrement('n')).toBe(3)
  })

  it('remember computes once, does not cache undefined, and keeps types', async () => {
    const { cache } = setup()
    const compute = vi.fn(async () => ({ posts: 3 }))
    expect(await cache.remember('stats', 60, compute)).toEqual({ posts: 3 })
    expect(await cache.remember('stats', 60, compute)).toEqual({ posts: 3 })
    expect(compute).toHaveBeenCalledTimes(1)
    expect(await cache.rememberForever('none', () => undefined)).toBeUndefined()
    expect(await cache.has('none')).toBe(false)
    await cache.remember('zero', 0, () => 1)
    expect(await cache.has('zero')).toBe(false)
    expect(await cache.rememberForever('null', () => null)).toBeNull()
    expect(await cache.rememberForever('null', () => 'other')).toBeNull()
  })
})

describe('keys and values', () => {
  it('refuses empty, oversized, NUL and reserved keys', async () => {
    const { cache } = setup()
    for (const key of ['', 'k'.repeat(1025), 'a\u0000b', '__sv:tag:x', '__sv:'])
      expect(await codeOf(() => cache.put(key, 1))).toBe('cache_key_invalid')
    expect(await codeOf(() => cache.get(42 as unknown as string))).toBe('cache_key_invalid')
    // A multi-byte key is measured in bytes.
    expect(await codeOf(() => cache.put('é'.repeat(513), 1))).toBe('cache_key_invalid')
    await cache.put('k'.repeat(1024), 1)
  })

  it('refuses lone UTF-16 surrogates in keys, tags and lock names, through every entry point', async () => {
    // UTF-8 encodes every lone surrogate as U+FFFD, so the stores that hash keys would see one key.
    const ill = ['a\uD800', 'a\uDC00', '\uDBFF', 'x\uDFFFy', '\uDE00\uD83D']
    const plain = new CacheRepository({ store: plainStore(), clock: createTestClock(NOW) })
    const { cache } = setup()
    for (const repository of [cache, plain, cache.global(), cache.forTenant(TENANT_A)]) {
      const viaKey: ReadonlyArray<(key: string) => unknown> = [
        (key) => repository.get(key),
        (key) => repository.many(['ok', key]),
        (key) => repository.has(key),
        (key) => repository.missing(key),
        (key) => repository.put(key, 1),
        (key) => repository.putMany({ [key]: 1 }),
        (key) => repository.add(key, 1),
        (key) => repository.forever(key, 1),
        (key) => repository.increment(key),
        (key) => repository.decrement(key),
        (key) => repository.pull(key),
        (key) => repository.forget(key),
        (key) => repository.ttl(key),
        (key) => repository.remember(key, 60, () => 1),
        (key) => repository.rememberForever(key, () => 1),
        (key) => repository.flexible(key, [1, 2], () => 1),
        (key) => repository.lock(key, 5),
        (key) => repository.restoreLock(key, 'owner'),
        (key) => repository.tags('posts').get(key),
        (key) => repository.tags(key),
        (key) => repository.tags(['posts', key]).flush(),
      ]
      for (const key of ill)
        for (const [index, call] of viaKey.entries())
          expect(await codeOf(() => call(key)), `${index} ${JSON.stringify(key)}`).toMatch(
            /^cache_(key|tag)_invalid$/,
          )
    }
    // Well-formed astral characters are fine and stay distinct from U+FFFD.
    await cache.put('a😀', 'emoji')
    await cache.tags('😀').put('k', 'tagged')
    expect(await cache.get('a�')).toBeUndefined()
    expect(await cache.tags('�').get('k')).toBeUndefined()
    expect(await cache.tags('😀').get('k')).toBe('tagged')
  })

  it('stores JSON only and refuses what JSON would silently change', async () => {
    const { cache } = setup()
    class Point {
      readonly x = 1
      readonly y = 2
    }
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const deep: unknown[] = []
    let cursor = deep
    for (let index = 0; index < 70; index++) {
      const next: unknown[] = []
      cursor.push(next)
      cursor = next
    }
    const refused: unknown[] = [
      undefined,
      () => 1,
      Symbol('s'),
      10n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      { nested: { n: Number.NEGATIVE_INFINITY } },
      [1, undefined],
      [() => 1],
      new Map([['a', 1]]),
      new Set([1]),
      new Point(),
      cyclic,
      deep,
      JSON.parse('{"__proto__":{"admin":true}}'),
      { constructor: { prototype: { admin: true } } },
    ]
    for (const value of refused)
      expect(await codeOf(() => cache.put('v', value)), String(value)).toBe(
        'cache_value_not_serializable',
      )
    expect(await cache.has('v')).toBe(false)
    // What JSON keeps is fine: optional props drop out, a Date becomes its ISO string.
    await cache.put('ok', { a: 1, b: undefined, at: new Date(NOW), nil: null, neg: -0 })
    expect(await cache.get('ok')).toEqual({
      a: 1,
      at: new Date(NOW).toISOString(),
      nil: null,
      neg: 0,
    })
    await cache.put('proto-null', Object.assign(Object.create(null) as object, { a: 1 }))
    expect(await cache.get('proto-null')).toEqual({ a: 1 })
  })

  it('limits the encoded size', async () => {
    const { cache } = setup({ maxValueBytes: 100 })
    await cache.put('small', 'x'.repeat(50))
    expect(await codeOf(() => cache.put('big', 'x'.repeat(200)))).toBe('cache_value_too_large')
    expect(await codeOf(() => cache.putMany({ a: 1, big: 'é'.repeat(60) }))).toBe(
      'cache_value_too_large',
    )
    expect(await cache.has('a')).toBe(false)
    expect(await codeOf(() => cache.remember('r', 60, () => 'x'.repeat(200)))).toBe(
      'cache_value_too_large',
    )
  })

  it('treats a poisoned value from a package store as a miss', async () => {
    const clock = createTestClock(NOW)
    const store = plainStore()
    const cache = new CacheRepository({ store, clock })
    store.data.set('evil', JSON.parse('{"__proto__":{"isAdmin":true}}'))
    store.data.set('deep', JSON.parse(`${'['.repeat(80)}${']'.repeat(80)}`))
    store.data.set('ctor', JSON.parse('{"constructor":{"prototype":{"isAdmin":true}}}'))
    expect(await cache.get('evil')).toBeUndefined()
    expect(await cache.get('deep')).toBeUndefined()
    expect(await cache.get('ctor')).toBeUndefined()
    expect(({} as { isAdmin?: boolean }).isAdmin).toBeUndefined()
  })
})

describe('flexible (stale-while-revalidate)', () => {
  it('serves fresh, serves stale while refreshing once in the background, recomputes when old', async () => {
    const { cache, clock } = setup()
    let version = 0
    const compute = vi.fn(async () => ++version)
    expect(await cache.flexible('stats', [5, 60], compute)).toBe(1)
    clock.advance(4_000)
    expect(await cache.flexible('stats', [5, 60], compute)).toBe(1)
    expect(compute).toHaveBeenCalledTimes(1)
    clock.advance(2_000)
    // Stale: served at once, refreshed in the background (only one refresher).
    const [first, second] = await Promise.all([
      cache.flexible('stats', [5, 60], compute),
      cache.flexible('stats', [5, 60], compute),
    ])
    expect([first, second]).toEqual([1, 1])
    await cache.settle()
    expect(compute).toHaveBeenCalledTimes(2)
    expect(await cache.flexible('stats', [5, 60], compute)).toBe(2)
    // Older than `stale`: computed now.
    clock.advance(61_000)
    expect(await cache.flexible('stats', [5, 60], compute)).toBe(3)
    // The value itself is a plain entry.
    expect(await cache.get('stats')).toBe(3)
  })

  it('logs a failed background refresh by key digest and keeps serving the stale value', async () => {
    const { cache, clock, warnings } = setup()
    await cache.flexible('secret:alice@example.com', [1, 60], () => 'v1')
    clock.advance(2_000)
    const value = await cache.flexible('secret:alice@example.com', [1, 60], () => {
      throw new Error('database down')
    })
    expect(value).toBe('v1')
    await cache.settle()
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(warnings)).not.toContain('alice')
    expect(warnings[0]).toMatchObject({ message: 'cache.flexible.refresh_failed' })
    // The guard was released: the next stale read refreshes again.
    expect(await cache.flexible('secret:alice@example.com', [1, 60], () => 'v2')).toBe('v1')
    await cache.settle()
    expect(await cache.get('secret:alice@example.com')).toBe('v2')
  })

  it('checks its window', async () => {
    const { cache } = setup()
    for (const window of [
      [0, 5],
      [5, 5],
      [10, 5],
      [Number.NaN, 5],
    ] as const)
      expect(await codeOf(() => cache.flexible('k', window, () => 1))).toBe('cache_ttl_invalid')
  })
})

describe('tags', () => {
  it('invalidates every item under a flushed tag, in any tag order, and nothing else', async () => {
    const { cache } = setup()
    await cache.tags(['people', 'artists']).put('john', 'John', 60)
    await cache.tags(['people', 'authors']).put('anne', 'Anne', 60)
    await cache.tags('people').put('solo', 'Solo')
    await cache.put('john', 'untagged')
    expect(await cache.tags(['artists', 'people']).get('john')).toBe('John')
    expect(await cache.tags(['people', 'artists', 'people']).get('john')).toBe('John')
    // Items are read with the tags they were stored with.
    expect(await cache.tags(['people']).get('john')).toBeUndefined()
    expect(await cache.get('john')).toBe('untagged')
    await cache.tags('authors').flush()
    expect(await cache.tags(['people', 'authors']).get('anne')).toBeUndefined()
    expect(await cache.tags(['people', 'artists']).get('john')).toBe('John')
    await cache.tags(['people']).flush()
    expect(await cache.tags(['people', 'artists']).get('john')).toBeUndefined()
    expect(await cache.tags('people').get('solo')).toBeUndefined()
    expect(await cache.get('john')).toBe('untagged')
  })

  it('offers the whole value API', async () => {
    const { cache } = setup()
    const posts = cache.tags(['posts'])
    expect(posts.names).toEqual(['posts'])
    expect(await posts.remember('latest', 60, () => [1, 2])).toEqual([1, 2])
    expect(await posts.increment('views')).toBe(1)
    expect(await posts.add('once', 1)).toBe(true)
    expect(await posts.add('once', 2)).toBe(false)
    await posts.putMany({ a: 1, b: 2 })
    expect(await posts.many(['a', 'b'])).toEqual({ a: 1, b: 2 })
    expect(await posts.pull('a')).toBe(1)
    expect(await posts.forget('b')).toBe(true)
    expect(await posts.flexible('f', [5, 10], () => 'x')).toBe('x')
    await posts.flush()
    expect(await posts.get('latest')).toBeUndefined()
    expect(await posts.get('views')).toBeUndefined()
  })

  it('refuses empty tag lists and bad names', async () => {
    const { cache } = setup()
    expect(await codeOf(() => cache.tags([]))).toBe('cache_tag_invalid')
    expect(await codeOf(() => cache.tags(['']))).toBe('cache_tag_invalid')
    expect(await codeOf(() => cache.tags(['x'.repeat(257)]))).toBe('cache_tag_invalid')
  })

  it('survives a lost tag version (evicted or corrupt): items only ever become misses', async () => {
    const clock = createTestClock(NOW)
    const store = plainStore()
    const cache = new CacheRepository({ store, clock })
    await cache.tags('t').put('k', 1)
    for (const key of store.data.keys()) if (key.startsWith('__sv:tag:')) store.data.set(key, 42)
    expect(await cache.tags('t').get('k')).toBeUndefined()
    await cache.tags('t').put('k', 2)
    expect(await cache.tags('t').get('k')).toBe(2)
  })
})

describe('locks', () => {
  it('get, get with a callback, release by owner only, restoreLock', async () => {
    const { cache } = setup()
    const lock = cache.lock('import', 60)
    expect(lock).toBeInstanceOf(CacheLock)
    expect(lock.owner).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await lock.get()).toBe(true)
    expect(await lock.isOwnedByCurrentProcess()).toBe(true)
    expect(await cache.lock('import', 60).get()).toBe(false)
    expect(await cache.lock('import', 60).get(() => 'ran')).toBe(false)
    expect(await cache.lock('import', 60).release()).toBe(false)
    const restored = cache.restoreLock('import', lock.owner)
    expect(await restored.currentOwner()).toBe(lock.owner)
    expect(await restored.release()).toBe(true)
    expect(await cache.lock('other', 60).get(() => 'ran')).toBe('ran')
    expect(await cache.lock('other', 60).get()).toBe(true)
  })

  it('releases after a callback that throws', async () => {
    const { cache } = setup()
    await expect(
      cache.lock('job', 60).get(() => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await cache.lock('job', 60).get()).toBe(true)
  })

  it('block waits for a release, or times out with cache_lock_timeout', async () => {
    const { cache } = setup()
    const held = cache.lock('report', 60)
    await held.get()
    setTimeout(() => void held.release(), 40)
    expect(
      await cache
        .lock('report', 60)
        .betweenAttempts(5)
        .block(2, () => 'done'),
    ).toBe('done')
    await cache.lock('report', 60).get()
    const error = await cache
      .lock('report', 60)
      .betweenAttempts(5)
      .block(0.05)
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(LockTimeoutError)
    expect((error as LockTimeoutError).code).toBe('cache_lock_timeout')
  })

  it('force-releases, and checks ttl, owner and waits', async () => {
    const { cache } = setup()
    await cache.lock('stuck', 60).get()
    await cache.lock('stuck', 1).forceRelease()
    expect(await cache.lock('stuck', 60).get()).toBe(true)
    expect(await codeOf(() => cache.lock('x', 0))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.lock('x', Number.NaN))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.lock('x', 5, 'bad owner!'))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.restoreLock('x', 'o'.repeat(65)))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.lock('x', 5).block(-1))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.lock('x', 5).betweenAttempts(-1))).toBe('cache_lock_invalid')
    expect(await codeOf(() => cache.lock('__sv:x', 5))).toBe('cache_key_invalid')
  })

  it('refuses locks on a store without atomic locks instead of emulating them', async () => {
    const cache = new CacheRepository({
      store: plainStore(),
      clock: createTestClock(NOW),
      name: 'redis',
    })
    expect(await codeOf(() => cache.lock('x', 5))).toBe('cache_locks_unsupported')
  })
})

describe('scopes: tenant by default, global on request', () => {
  it('follows the ORM tenant and the request tenant, and global() escapes both', async () => {
    const { cache } = setup()
    await runWithTenant(TENANT_A, () => cache.put('dashboard', 'A'))
    await runWithContext({ tenant: { id: TENANT_B, strategy: 'shared' } }, () =>
      cache.put('dashboard', 'B'),
    )
    await cache.put('dashboard', 'global')
    expect(await runWithTenant(TENANT_A, () => cache.get('dashboard'))).toBe('A')
    expect(await runWithTenant(TENANT_B, () => cache.get('dashboard'))).toBe('B')
    expect(await cache.get('dashboard')).toBe('global')
    expect(await runWithTenant(TENANT_A, () => cache.global().get('dashboard'))).toBe('global')
    expect(await cache.forTenant(TENANT_A).get('dashboard')).toBe('A')
    // Inside a tenant's request, another tenant can't be named (input-driven cross-tenant reads).
    expect(await runWithTenant(TENANT_B, () => codeOf(() => cache.forTenant(TENANT_A)))).toBe(
      'cache_tenant_conflict',
    )
    expect(
      await runWithTenant(TENANT_A, () => cache.forTenant(TENANT_A.toUpperCase()).get('dashboard')),
    ).toBe('A')
  })

  it('forTenant(): inside any request only the active tenant, unless trusted code opts in', async () => {
    const { cache } = setup()
    await cache.forTenant(TENANT_A).put('dashboard', 'A') // outside requests: any tenant (jobs)
    const request = <T>(tenant: string | undefined, work: () => T): T =>
      runWithContext(
        {
          requestId: 'r1',
          ...(tenant === undefined ? {} : { tenant: { id: tenant, strategy: 'shared' as const } }),
        },
        () => (tenant === undefined ? work() : runWithTenant(tenant, work)),
      )
    // A central request (no tenant) can't name a tenant an id could have come from user input.
    expect(await request(undefined, () => codeOf(() => cache.forTenant(TENANT_A)))).toBe(
      'cache_tenant_conflict',
    )
    // A tenant's request can't name another tenant, read or write, through any entry point.
    for (const attempt of [
      () => cache.forTenant(TENANT_A).get('dashboard'),
      () => cache.forTenant(TENANT_A).put('dashboard', 'forged'),
      () => cache.forTenant(TENANT_A).flush(),
      () => cache.global().forTenant(TENANT_A),
      () => new RateLimiter(cache).forTenant(TENANT_A),
    ])
      expect(await request(TENANT_B, () => codeOf(attempt))).toBe('cache_tenant_conflict')
    // The active tenant is fine, in any letter case of a UUID.
    expect(
      await request(TENANT_A, () => cache.forTenant(TENANT_A.toUpperCase()).get('dashboard')),
    ).toBe('A')
    // Trusted cross-tenant code says so explicitly.
    expect(
      await request(undefined, () =>
        cache.forTenant(TENANT_A, { crossTenant: true }).get('dashboard'),
      ),
    ).toBe('A')
    expect(
      await request(TENANT_B, () =>
        new RateLimiter(cache).forTenant(TENANT_A, { crossTenant: true }).attempts('x'),
      ),
    ).toBe(0)
    // The opt-in never relaxes the id check.
    expect(
      await request(undefined, () => codeOf(() => cache.forTenant('../x', { crossTenant: true }))),
    ).toBe('cache_tenant_invalid')
    expect(await cache.forTenant(TENANT_A).get('dashboard')).toBe('A')
  })

  it('refuses to guess when the ORM and request tenants disagree', async () => {
    const { cache } = setup()
    const code = await runWithContext({ tenant: { id: TENANT_B, strategy: 'shared' } }, () =>
      runWithTenant(TENANT_A, () => codeOf(() => cache.get('k'))),
    )
    expect(code).toBe('cache_tenant_conflict')
    // The same tenant (any letter case from the resolver) is fine.
    const value = await runWithContext(
      { tenant: { id: TENANT_A.toUpperCase(), strategy: 'shared' } },
      () => runWithTenant(TENANT_A, () => cache.get('k', 'ok')),
    )
    expect(value).toBe('ok')
  })

  it('refuses an invalid request tenant id instead of falling back to global', async () => {
    const { cache } = setup()
    const code = await runWithContext({ tenant: { id: 'a:t:b', strategy: 'shared' } }, () =>
      codeOf(() => cache.put('k', 1)),
    )
    expect(code).toBe('cache_tenant_invalid')
    expect(await codeOf(() => cache.forTenant('../x'))).toBe('cache_tenant_invalid')
    expect(
      await codeOf(
        () =>
          new CacheRepository({
            store: plainStore(),
            clock: createTestClock(),
            scope: { tenant: '' },
          }),
      ),
    ).toBe('cache_tenant_invalid')
  })

  it('on a store without forTenant: prefixes tenant keys, guards global keys, refuses a tenant flush', async () => {
    const store = plainStore()
    const cache = new CacheRepository({ store, clock: createTestClock(NOW), name: 'custom' })
    await cache.forTenant('acme').put('k', 'A')
    await cache.put('k', 'global')
    expect([...store.data.keys()].sort()).toEqual(['k', 't:acme:k'])
    expect(await cache.forTenant('acme').get('k')).toBe('A')
    // A global key can't spell a tenant key.
    expect(await codeOf(() => cache.put('t:acme:k', 'forged'))).toBe('cache_key_invalid')
    expect(await codeOf(() => cache.forTenant('acme').flush())).toBe(
      'cache_tenant_flush_unsupported',
    )
    // Tags still work per tenant (versions live under the tenant prefix).
    await cache.forTenant('acme').tags('x').put('k', 1)
    await cache.forTenant('other').tags('x').flush()
    expect(await cache.forTenant('acme').tags('x').get('k')).toBe(1)
    await cache.flush()
    expect(store.data.size).toBe(0)
  })
})
