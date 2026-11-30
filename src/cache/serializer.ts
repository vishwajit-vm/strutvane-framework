/**
 * Cache values are JSON, and only JSON: what goes in is checked, what comes out is parsed safely.
 *
 * **Why so strict:** a cache is shared state. Laravel serialises PHP objects, which revives
 * classes (and, with a poisoned cache, runs gadget chains). Strutvane never revives code or
 * classes: a value is `null`, a boolean, a finite number, a string, an array or a plain object
 * (objects with `toJSON`, such as `Date`, are stored as their JSON form). Anything JSON would
 * silently change is refused instead, so what you read is exactly what you wrote:
 *
 * - `NaN`/`Infinity` would become `null`; `undefined`, functions and symbols in an array would
 *   become `null`; a `Map`, `Set` or class instance would become `{}`; a `BigInt` throws deep in
 *   `JSON.stringify`: all refused with `cache_value_not_serializable` and the path of the value;
 * - an own `__proto__` key or a `constructor.prototype` object (prototype-pollution payloads) is
 *   refused on the way in, and refused again on the way out (`parseJsonSafely`), so a poisoned
 *   entry written by something else reads as a miss;
 * - nesting deeper than {@link MAX_VALUE_DEPTH} levels is refused on the way in, so a value that
 *   was written can always be read back;
 * - the encoded size is limited ({@link DEFAULT_MAX_VALUE_BYTES} unless the store says otherwise):
 *   a cache that holds a 200 MB value takes the memory of every process that reads it.
 *
 * @module
 */
import { parseJsonSafely } from '../security/safe-json.ts'
import { CacheError } from './errors.ts'

/** The deepest nesting a cache value may have. */
export const MAX_VALUE_DEPTH = 64

/** The default limit on one encoded value: 1 MiB. */
export const DEFAULT_MAX_VALUE_BYTES: number = 1024 * 1024

/**
 * Encode a value for the cache, refusing anything that wouldn't come back the same.
 *
 * @example
 * encodeCacheValue({ posts: 3 }) // '{"posts":3}'
 * encodeCacheValue(Number.NaN)   // throws cache_value_not_serializable
 */
export function encodeCacheValue(
  value: unknown,
  maxBytes: number = DEFAULT_MAX_VALUE_BYTES,
): string {
  const depths = new WeakMap<object, number>()
  const paths = new WeakMap<object, string>()
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(value, function check(this: unknown, key: string, current: unknown) {
      const holder = typeof this === 'object' && this !== null ? this : undefined
      const parentPath = holder === undefined ? '' : (paths.get(holder) ?? '')
      const path = holder === undefined || key === '' ? '(value)' : `${parentPath}.${key}`
      return checkPart(holder, key, current, path, depths, paths)
    })
  } catch (error) {
    if (error instanceof CacheError) throw error
    throw notSerializable(
      '(value)',
      error instanceof TypeError && /circular/i.test(error.message)
        ? 'refers to itself (a cycle)'
        : 'cannot be turned into JSON',
    )
  }
  if (encoded === undefined)
    throw notSerializable('(value)', 'is undefined, a function or a symbol')
  const bytes = Buffer.byteLength(encoded, 'utf8')
  if (bytes > maxBytes)
    throw new CacheError(
      'cache_value_too_large',
      `The value is ${bytes} bytes as JSON; this store keeps values up to ${maxBytes} bytes.`,
      'Cache a smaller piece (ids instead of whole records), or raise max_value_bytes on the store in config/cache.ts.',
    )
  return encoded
}

function checkPart(
  holder: object | undefined,
  key: string,
  current: unknown,
  path: string,
  depths: WeakMap<object, number>,
  paths: WeakMap<object, string>,
): unknown {
  if (key === '__proto__' && holder !== undefined && !Array.isArray(holder))
    throw notSerializable(path, 'is a "__proto__" key, which is never stored')
  switch (typeof current) {
    case 'string':
    case 'boolean':
      return current
    case 'number':
      if (!Number.isFinite(current))
        throw notSerializable(path, `is ${current}, which JSON can't hold`)
      return current
    case 'bigint':
      throw notSerializable(path, 'is a BigInt; store it as a string')
    case 'function':
    case 'symbol':
      throw notSerializable(path, `is a ${typeof current}`)
    case 'undefined':
      // An object property that is undefined is simply left out (JSON's own rule, and what
      // optional properties need); in an array it would silently turn into null.
      if (holder !== undefined && Array.isArray(holder))
        throw notSerializable(path, 'is undefined inside an array (it would become null)')
      return current
    default:
      break
  }
  if (current === null) return current
  const object = current as object
  if (!Array.isArray(object)) {
    const prototype: unknown = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null)
      throw notSerializable(
        path,
        'is a class instance (a Map, Set, or your own class); store a plain object instead, or give the class a toJSON() method',
      )
    if (
      key === 'constructor' &&
      Object.hasOwn(object, 'prototype') &&
      holder !== undefined &&
      !Array.isArray(holder)
    )
      throw notSerializable(path, 'is a "constructor.prototype" object, which is never stored')
  }
  const depth = (holder === undefined ? 0 : (depths.get(holder) ?? 0)) + 1
  if (depth > MAX_VALUE_DEPTH)
    throw notSerializable(path, `is nested deeper than ${MAX_VALUE_DEPTH} levels`)
  depths.set(object, depth)
  paths.set(object, path)
  return object
}

function notSerializable(path: string, problem: string): CacheError {
  return new CacheError(
    'cache_value_not_serializable',
    `The cache value ${path.slice(0, 120)} ${problem}.`,
    'Cache values are JSON: null, booleans, finite numbers, strings, arrays and plain objects.',
  )
}

/**
 * Decode a stored value. `undefined` (a miss) for anything that isn't safe JSON: corrupt text,
 * a `__proto__` key, a `constructor.prototype` object, or nesting deeper than the limit.
 *
 * @example
 * decodeCacheValue('{"posts":3}')                 // { posts: 3 }
 * decodeCacheValue('{"__proto__":{"admin":true}}') // undefined
 */
export function decodeCacheValue(text: string): unknown {
  try {
    return parseJsonSafely(text, { maxDepth: MAX_VALUE_DEPTH, maxKeys: Number.MAX_SAFE_INTEGER })
  } catch {
    return undefined
  }
}

/**
 * Check a value a store decoded itself (a package store such as Redis parses with `JSON.parse`):
 * `false` when it holds an own `__proto__` key, a `constructor.prototype` object or nesting deeper
 * than the limit. The repository treats such a value as a miss.
 *
 * @example
 * isSafeCacheValue(JSON.parse('{"__proto__":{}}')) // false
 */
export function isSafeCacheValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object')
    return typeof value !== 'function' && typeof value !== 'symbol' && typeof value !== 'bigint'
  if (depth >= MAX_VALUE_DEPTH) return false
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false
    return value.every((item) => isSafeCacheValue(item, depth + 1))
  }
  // Only plain data: a store that revives classes (a reviver, msgpack extensions) is not trusted.
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  for (const key of Object.keys(value)) {
    const child: unknown = (value as Record<string, unknown>)[key]
    if (key === '__proto__') return false
    if (
      key === 'constructor' &&
      typeof child === 'object' &&
      child !== null &&
      Object.hasOwn(child, 'prototype')
    )
      return false
    if (!isSafeCacheValue(child, depth + 1)) return false
  }
  return true
}
