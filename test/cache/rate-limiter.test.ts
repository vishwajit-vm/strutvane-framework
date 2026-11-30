/**
 * The rate limiter on the cache: Laravel's attempt / tooManyAttempts / hit / remaining /
 * availableIn / clear, fixed windows by the app clock, global by default (a request's tenant never
 * splits a caller's limit), per-tenant quotas on request.
 */
import { describe, expect, it, vi } from 'vitest'
import { RateLimiter } from '../../src/cache/rate-limiter.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { TENANT_A, TENANT_B } from './support.ts'

function limiter(): { readonly limiter: RateLimiter; readonly advance: (ms: number) => void } {
  const clock = createTestClock()
  const cache = new CacheRepository({ store: new MemoryCacheStore({ clock }), clock })
  return { limiter: new RateLimiter(cache), advance: (ms) => clock.advance(ms) }
}

describe('RateLimiter', () => {
  it('counts attempts in a fixed window and opens again when it ends', async () => {
    const { limiter: limits, advance } = limiter()
    const send = vi.fn(async () => 'sent')
    for (let index = 0; index < 3; index++)
      expect(await limits.attempt('send:7', 3, send, 60)).toBe('sent')
    expect(await limits.attempt('send:7', 3, send, 60)).toBe(false)
    expect(send).toHaveBeenCalledTimes(3)
    expect(await limits.tooManyAttempts('send:7', 3)).toBe(true)
    // The refused attempt counted too (count first, then compare).
    expect(await limits.attempts('send:7')).toBe(4)
    expect(await limits.remaining('send:7', 5)).toBe(1)
    expect(await limits.availableIn('send:7')).toBe(60)
    advance(45_000)
    expect(await limits.availableIn('send:7')).toBe(15)
    advance(15_000)
    expect(await limits.attempts('send:7')).toBe(0)
    expect(await limits.availableIn('send:7')).toBe(0)
    expect(await limits.attempt('send:7', 3, send, 60)).toBe('sent')
  })

  it('holds under a burst of parallel attempts', async () => {
    const { limiter: limits } = limiter()
    const results = await Promise.all(
      Array.from({ length: 50 }, () => limits.attempt('login:ip', 5, () => true, 60)),
    )
    expect(results.filter((result) => result === true)).toHaveLength(5)
  })

  it('hits by an amount and clears', async () => {
    const { limiter: limits } = limiter()
    expect(await limits.hit('login:ip', 60)).toBe(1)
    expect(await limits.hit('login:ip', 60, 4)).toBe(5)
    await limits.clear('login:ip')
    expect(await limits.attempts('login:ip')).toBe(0)
    expect(() => limits.hit('x', 0)).toThrow(RangeError)
  })

  it('is global by default and per tenant only when asked', async () => {
    const { limiter: limits } = limiter()
    await runWithTenant(TENANT_A, () => limits.hit('api:key-1'))
    await runWithTenant(TENANT_B, () => limits.hit('api:key-1'))
    expect(await limits.attempts('api:key-1')).toBe(2)
    await limits.forTenant(TENANT_A).hit('exports', 3600)
    expect(await limits.forTenant(TENANT_A).attempts('exports')).toBe(1)
    expect(await limits.forTenant(TENANT_B).attempts('exports')).toBe(0)
    expect(await limits.attempts('exports')).toBe(0)
  })
})
