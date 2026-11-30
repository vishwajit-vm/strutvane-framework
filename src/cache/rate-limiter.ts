/**
 * The rate limiter (Laravel's `RateLimiter` facade methods) on top of the cache: counters live in
 * the cache store, so a limit holds across every process that shares it (CONSISTENCY #21).
 *
 * ```ts
 * const limiter = new RateLimiter(Cache.store())
 * const sent = await limiter.attempt(`send-message:${user.id}`, 5, () => send(message), 60)
 * if (sent === false) throw new RateLimitedError(await limiter.availableIn(`send-message:${user.id}`))
 * ```
 *
 * - **Global by default.** A limit is about a caller (an address, a user, an API key), and its key
 *   already says which; it must hold whatever tenant the request runs for. `forTenant(id)` gives a
 *   per-tenant quota (every user of one tenant shares it).
 * - **Fixed windows:** the first hit starts the window (`decaySeconds`), later hits keep it.
 * - The `throttle` middleware has its own fast path on `RateLimitStoreToken`; this class is for
 *   limits in app code (Laravel's `RateLimiter::attempt` / `tooManyAttempts` / `hit`).
 *
 * @module
 */
import type { CacheForTenantOptions, CacheRepository } from './repository.ts'

/**
 * Counters with a window, in a cache.
 *
 * @example
 * const limiter = new RateLimiter(Cache.store())
 * await limiter.hit('login:203.0.113.7', 60) // 1
 */
export class RateLimiter {
  #store: CacheRepository

  /** Counts in `cache`, always in its global scope (see the module docs). */
  constructor(cache: CacheRepository) {
    this.#store = cache.global()
  }

  /**
   * The same limiter with counters of one tenant (a per-tenant quota). The same rule as
   * `Cache.forTenant`: inside a request only the active tenant, unless trusted code passes
   * `{ crossTenant: true }`.
   *
   * @example
   * await limiter.forTenant(tenant.id).hit('exports', 3600)
   */
  forTenant(tenantId: string, options?: CacheForTenantOptions): RateLimiter {
    const limiter = new RateLimiter(this.#store)
    limiter.#store = this.#store.forTenant(tenantId, options)
    return limiter
  }

  /**
   * Run `callback` unless `key` already used `maxAttempts` in the window; counts the attempt.
   * Returns the callback's result, or `false` when limited.
   *
   * @example
   * await limiter.attempt('report:42', 3, () => buildReport(), 3600)
   */
  async attempt<TResult>(
    key: string,
    maxAttempts: number,
    callback: () => TResult | Promise<TResult>,
    decaySeconds = 60,
  ): Promise<TResult | false> {
    // Count first, then compare: checking and counting in two steps would let a burst of parallel
    // requests all see a count under the limit before any of them counted.
    if ((await this.hit(key, decaySeconds)) > maxAttempts) return false
    return callback()
  }

  /**
   * Whether `key` has used `maxAttempts` (or more) in its window.
   *
   * @example
   * if (await limiter.tooManyAttempts('login:ip', 5)) …
   */
  async tooManyAttempts(key: string, maxAttempts: number): Promise<boolean> {
    return (await this.attempts(key)) >= maxAttempts
  }

  /**
   * Count one attempt (or `amount`); returns the count in the window.
   *
   * @example
   * await limiter.hit('login:ip', 60)
   */
  hit(key: string, decaySeconds = 60, amount = 1): Promise<number> {
    if (!(Number.isFinite(decaySeconds) && decaySeconds > 0))
      throw new RangeError('decaySeconds must be a positive number of seconds.')
    return this.#store.increment(counterKey(key), amount, decaySeconds)
  }

  /**
   * The attempts counted in the current window.
   *
   * @example
   * await limiter.attempts('login:ip') // 3
   */
  async attempts(key: string): Promise<number> {
    const count = await this.#store.get(counterKey(key))
    return typeof count === 'number' ? count : 0
  }

  /**
   * How many attempts are left in the window.
   *
   * @example
   * await limiter.remaining('login:ip', 5) // 2
   */
  async remaining(key: string, maxAttempts: number): Promise<number> {
    return Math.max(0, maxAttempts - (await this.attempts(key)))
  }

  /**
   * Seconds until the window ends (0 when no window is open).
   *
   * @example
   * await limiter.availableIn('login:ip') // 42
   */
  async availableIn(key: string): Promise<number> {
    return (await this.#store.ttl(counterKey(key))) ?? 0
  }

  /**
   * Forget the attempts of `key` (after a successful sign-in, say).
   *
   * @example
   * await limiter.clear('login:ip')
   */
  async clear(key: string): Promise<void> {
    await this.#store.forget(counterKey(key))
  }
}

/** Counters live under their own prefix, so a limiter key can't collide with a cached value. */
function counterKey(key: string): string {
  return `rate-limit:${key}`
}
