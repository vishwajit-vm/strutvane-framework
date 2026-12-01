/**
 * Developer-facing cache errors: a stable lowercase `code`, a message that says what happened and
 * a `hint` that says how to fix it (CONSISTENCY #68). They are programming or configuration
 * mistakes, so they surface as a 500 if they reach a request; the one client-facing cache problem
 * (`cache_unavailable`, 503) is in `catalog.ts`.
 *
 * Codes:
 * - `cache_key_invalid`: an empty key, a key over 1024 bytes, a NUL, or a reserved `__sv:` key;
 * - `cache_value_not_serializable`: a value that isn't plain JSON (functions, `BigInt`, `NaN`,
 *   cycles, `__proto__` keys…);
 * - `cache_value_too_large`: an encoded value above the store's `max_value_bytes`;
 * - `cache_ttl_invalid`: a ttl that isn't a finite number of seconds;
 * - `cache_tenant_invalid`: a tenant id outside `[A-Za-z0-9_-]{1,128}`;
 * - `cache_tenant_conflict`: the ORM tenant and the request tenant disagree;
 * - `cache_tenant_flush_unsupported`: `flush()` inside a tenant on a store that can't flush one
 *   tenant (it would wipe every tenant);
 * - `cache_locks_unsupported`: `lock()` on a store without atomic locks;
 * - `cache_lock_invalid`: a bad lock name, owner or ttl;
 * - `cache_lock_timeout`: `block()` waited its whole time without getting the lock;
 * - `cache_tag_invalid`: an empty tag list or a bad tag name.
 *
 * @module
 */

/**
 * Every cache error code.
 *
 * @example
 * const code: CacheErrorCode = 'cache_lock_timeout'
 */
export type CacheErrorCode =
  | 'cache_key_invalid'
  | 'cache_value_not_serializable'
  | 'cache_value_too_large'
  | 'cache_ttl_invalid'
  | 'cache_tenant_invalid'
  | 'cache_tenant_conflict'
  | 'cache_tenant_flush_unsupported'
  | 'cache_locks_unsupported'
  | 'cache_lock_invalid'
  | 'cache_lock_timeout'
  | 'cache_tag_invalid'

/**
 * A cache usage error with its fix.
 *
 * @example
 * try { await Cache.put('', 1) } catch (error) {
 *   if (error instanceof CacheError) error.code // 'cache_key_invalid'
 * }
 */
export class CacheError extends Error {
  override readonly name: string = 'CacheError'
  /** Stable identifier, safe to switch on. */
  readonly code: CacheErrorCode
  /** How to fix it. */
  readonly hint: string

  constructor(code: CacheErrorCode, message: string, hint: string) {
    super(`${message} ${hint}`)
    this.code = code
    this.hint = hint
  }
}

/**
 * Thrown by `lock.block(seconds)` when the lock stayed taken for the whole wait (Laravel's
 * `LockTimeoutException`).
 *
 * @example
 * try { await Cache.lock('report', 60).block(5) } catch (error) {
 *   if (error instanceof LockTimeoutError) retryLater()
 * }
 */
export class LockTimeoutError extends CacheError {
  override readonly name: string = 'LockTimeoutError'

  constructor(name: string, waitedSeconds: number) {
    super(
      'cache_lock_timeout',
      `The lock "${name.slice(0, 80)}" was still taken after waiting ${waitedSeconds} s.`,
      'Wait longer, retry later (a queued job can release itself), or check that holders release the lock in a finally block.',
    )
  }
}
