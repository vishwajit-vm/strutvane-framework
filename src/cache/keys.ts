/**
 * Cache keys and tenant ids (the active tenant is resolved in `tenant.ts`).
 *
 * - **Keys** are non-empty strings of at most {@link MAX_KEY_BYTES} UTF-8 bytes without NUL.
 *   Stores never turn a key into a path or SQL (they hash it), so these limits are about catching
 *   bugs (a whole payload used as a key) and matching `@strutvane/redis`, whose limit is the same.
 * - **Keys are well-formed UTF-16** (no lone surrogate halves). Stores hash keys as UTF-8, and
 *   UTF-8 encoding turns every lone surrogate into U+FFFD, so `'a\uD800'` and `'a\uDC00'` would
 *   hash the same and one key could read or overwrite another's entry. They are refused instead
 *   (the ORM does the same for text it binds). {@link assertStoreKey} applies this rule inside the
 *   stores too, for code that uses a store directly.
 * - **`__sv:` is reserved** for the framework's own entries (tag versions, `flexible` timestamps).
 *   A user key can't start with it, so no key can forge a tag namespace.
 * - **Tenant ids** are 1 to 128 letters, digits, `_` or `-` (UUIDs, ULIDs, slugs and numbers fit).
 *   They are validated, never escaped: an id like `a:t:b` or `../b` could otherwise reach into
 *   another tenant's namespace, so it is refused (fail closed).
 *
 * @module
 */
import { CacheError } from './errors.ts'

/** The longest key, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 1024

/** The prefix of the framework's own cache entries. */
export const RESERVED_PREFIX = '__sv:'

const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Check a key a caller passed in. Throws `cache_key_invalid` with the fix.
 *
 * @example
 * assertKey('stats')        // fine
 * assertKey('__sv:tag:x')   // throws: reserved
 */
export function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key === '')
    throw invalidKey('A cache key must be a non-empty string.')
  if (key.includes('\u0000')) throw invalidKey('A cache key cannot contain a NUL character.')
  if (!key.isWellFormed()) throw invalidKey(ILL_FORMED)
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES)
    throw invalidKey(`A cache key can be at most ${MAX_KEY_BYTES} bytes.`)
  if (key.startsWith(RESERVED_PREFIX))
    throw invalidKey(
      `Cache keys starting with "${RESERVED_PREFIX}" are reserved for the framework.`,
    )
}

/**
 * Check a key (or lock name) a store is about to hash or keep: a string of well-formed UTF-16.
 * Stores call it on every key, reserved `__sv:` keys included, so two different strings can never
 * become one entry, whoever calls the store. Throws `cache_key_invalid`.
 *
 * @example
 * assertStoreKey('__sv:tag:posts') // fine: stores accept the framework's own keys
 * assertStoreKey('a\uD800')        // throws: a lone surrogate
 */
export function assertStoreKey(key: unknown): asserts key is string {
  if (typeof key !== 'string') throw invalidKey('A cache key must be a string.')
  if (!key.isWellFormed()) throw invalidKey(ILL_FORMED)
}

const ILL_FORMED =
  'A cache key cannot contain a lone UTF-16 surrogate (half of an emoji or other astral character): it would be stored as the same bytes as a different key.'

function invalidKey(message: string): CacheError {
  return new CacheError(
    'cache_key_invalid',
    message,
    'Use a short, descriptive key such as "posts:42:summary"; hash long inputs (a search query) into the key.',
  )
}

/**
 * Whether a tenant id can be used in the cache.
 *
 * @example
 * isValidTenantId('0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b') // true
 * isValidTenantId('a:t:b')                                // false
 */
export function isValidTenantId(id: unknown): id is string {
  return typeof id === 'string' && TENANT_ID.test(id)
}

/**
 * Check a tenant id, throwing `cache_tenant_invalid` with the fix.
 *
 * @example
 * assertTenantId('acme-1')
 */
export function assertTenantId(id: unknown): asserts id is string {
  if (!isValidTenantId(id))
    throw new CacheError(
      'cache_tenant_invalid',
      `${JSON.stringify(typeof id === 'string' ? id.slice(0, 80) : id) ?? 'undefined'} is not a valid tenant id for the cache.`,
      'Tenant ids are 1 to 128 letters, digits, "_" or "-" (the id of a row in your tenants table).',
    )
}
