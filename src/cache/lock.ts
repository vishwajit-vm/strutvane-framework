/**
 * Atomic locks (Laravel's `Cache::lock`): "only one process does this at a time", across every
 * process that shares the store (memory: one process; file: one machine; database and Redis: every
 * server).
 *
 * ```ts
 * const lock = Cache.lock('reports:monthly', 120)
 * if (await lock.get()) {
 *   try { await buildReport() } finally { await lock.release() }
 * }
 * // or: await Cache.lock('reports:monthly', 120).get(() => buildReport())
 * ```
 *
 * - **Owners:** each lock gets a random 128-bit owner token. Only the owner can `release()`; the
 *   store checks the owner in the same atomic step as the delete, so a holder whose lock expired
 *   (and was taken by someone else) can't free the new holder's lock. Hand the token to another
 *   process (a queued job) and rebuild the lock there with `Cache.restoreLock(name, owner)`.
 * - **Always a ttl:** a lock without expiry outlives a crashed holder forever, so the ttl must be a
 *   positive number of seconds. Pick it longer than the work.
 * - **`block(seconds)`** retries every 250 ms (`betweenAttempts(ms)` changes it) and then throws
 *   `LockTimeoutError` (`cache_lock_timeout`). Waiting uses real time: it is about other processes.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { CacheLockStore } from './contract.ts'
import { CacheError, LockTimeoutError } from './errors.ts'

const OWNER = /^[A-Za-z0-9_-]{1,64}$/

/**
 * A new random owner token (22 URL-safe characters, 128 bits).
 *
 * @example
 * newLockOwner() // 'pX3m…'
 */
export function newLockOwner(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * Check a lock ttl and owner, throwing `cache_lock_invalid` with the fix.
 *
 * @example
 * assertLockSettings(60, newLockOwner())
 */
export function assertLockSettings(seconds: number, owner: string): void {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
    throw new CacheError(
      'cache_lock_invalid',
      `A lock needs a positive number of seconds to live (got ${String(seconds)}).`,
      'Pass how long the work may take at most, for example Cache.lock("import", 120): a lock without expiry would outlive a crashed holder.',
    )
  if (typeof owner !== 'string' || !OWNER.test(owner))
    throw new CacheError(
      'cache_lock_invalid',
      'A lock owner must be 1 to 64 letters, digits, "_" or "-".',
      'Use the owner a lock gave you (lock.owner), or leave it out to get a random one.',
    )
}

/**
 * One named lock in a store.
 *
 * @example
 * const lock = Cache.lock('import', 60)
 * await lock.block(10, () => runImport()) // waits up to 10 s, runs, releases
 */
export class CacheLock {
  readonly #store: CacheLockStore
  readonly #name: string
  readonly #seconds: number
  readonly #owner: string
  #sleepMs = 250

  /** Use `Cache.lock()` or `Cache.restoreLock()`; this is what they return. */
  constructor(
    store: CacheLockStore,
    name: string,
    seconds: number,
    owner: string = newLockOwner(),
  ) {
    assertLockSettings(seconds, owner)
    this.#store = store
    this.#name = name
    this.#seconds = seconds
    this.#owner = owner
  }

  /** The lock's name. */
  get name(): string {
    return this.#name
  }

  /** This lock's owner token (give it to `restoreLock` elsewhere to release from there). */
  get owner(): string {
    return this.#owner
  }

  /**
   * Wait this long between attempts in {@link CacheLock.block}. Default 250 ms.
   *
   * @example
   * await Cache.lock('import', 60).betweenAttempts(50).block(2)
   */
  betweenAttempts(milliseconds: number): this {
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
      throw new CacheError(
        'cache_lock_invalid',
        'The pause between lock attempts must be zero or more milliseconds.',
        'Pass a number such as 100.',
      )
    this.#sleepMs = milliseconds
    return this
  }

  /**
   * Try once. Without a callback: `true` when taken (release it yourself). With a callback: run it
   * while holding the lock, release afterwards (even when it throws), and return its result, or
   * `false` when the lock was taken by someone else.
   *
   * @example
   * const done = await Cache.lock('import', 60).get(() => runImport()) // false if busy
   */
  get(): Promise<boolean>
  get<TResult>(callback: () => TResult | Promise<TResult>): Promise<TResult | false>
  async get<TResult>(callback?: () => TResult | Promise<TResult>): Promise<TResult | boolean> {
    const acquired = await this.#store.acquireLock(this.#name, this.#owner, this.#seconds)
    if (callback === undefined) return acquired
    if (!acquired) return false
    return this.#holding(callback)
  }

  /**
   * Wait up to `seconds` for the lock, then throw `LockTimeoutError`. With a callback, run it while
   * holding the lock and release afterwards.
   *
   * @example
   * await Cache.lock('import', 60).block(5) // true, or throws after 5 s
   */
  block(seconds: number): Promise<true>
  block<TResult>(seconds: number, callback: () => TResult | Promise<TResult>): Promise<TResult>
  async block<TResult>(
    seconds: number,
    callback?: () => TResult | Promise<TResult>,
  ): Promise<TResult | true> {
    if (!Number.isFinite(seconds) || seconds < 0)
      throw new CacheError(
        'cache_lock_invalid',
        'block() needs how many seconds to wait (zero or more).',
        'For example lock.block(5).',
      )
    const deadline = Date.now() + seconds * 1000
    while (!(await this.#store.acquireLock(this.#name, this.#owner, this.#seconds))) {
      if (Date.now() + this.#sleepMs > deadline) throw new LockTimeoutError(this.#name, seconds)
      await new Promise((resolve) => setTimeout(resolve, this.#sleepMs))
    }
    if (callback === undefined) return true
    return this.#holding(callback)
  }

  /**
   * Free the lock if this owner holds it. `false` when it had expired or someone else holds it.
   *
   * @example
   * await lock.release()
   */
  release(): Promise<boolean> {
    return this.#store.releaseLock(this.#name, this.#owner)
  }

  /**
   * Free the lock whoever holds it (an operator unsticking a lock).
   *
   * @example
   * await Cache.lock('import', 1).forceRelease()
   */
  forceRelease(): Promise<void> {
    return this.#store.forceReleaseLock(this.#name)
  }

  /**
   * Whether this owner holds the lock right now.
   *
   * @example
   * await lock.isOwnedByCurrentProcess() // true after get()
   */
  async isOwnedByCurrentProcess(): Promise<boolean> {
    return (await this.#store.lockOwner(this.#name)) === this.#owner
  }

  /**
   * Who holds the lock now, or `undefined` when it is free.
   *
   * @example
   * await lock.currentOwner()
   */
  currentOwner(): Promise<string | undefined> {
    return this.#store.lockOwner(this.#name)
  }

  async #holding<TResult>(callback: () => TResult | Promise<TResult>): Promise<TResult> {
    try {
      return await callback()
    } finally {
      await this.release()
    }
  }
}
