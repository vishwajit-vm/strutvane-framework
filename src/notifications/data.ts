/**
 * Plain JSON data: what a notification carries (`notification.data`, which the queue stores) and
 * what the `database` and `broadcast` channels store or publish.
 *
 * **Why so strict?** Notification data outlives the request: it sits in the `notifications` table
 * (and every backup of it), in queue rows and in the bell's JSON. So it must be:
 *
 * - **plain JSON:** strings, finite numbers, booleans, `null`, arrays and plain objects. A `Date`,
 *   a class instance, a function or a `bigint` is refused with a hint instead of silently turning
 *   into `{}` or a string when encoded;
 * - **free of secrets:** keys that look like secrets (`password`, `token`, `apiKey`, `secret`… the
 *   logger's redaction list, plus keys the app registered as sensitive) are refused. Store an id
 *   and load the secret where it is needed;
 * - **bounded:** a byte limit on the encoded JSON and a depth limit, so one notification can't
 *   bloat the table or the bell;
 * - **safe to parse back:** `__proto__`, `constructor` and `prototype` keys are refused.
 *
 * @module
 */
import { sensitiveKeyMatcher } from '../core/logger/serialize.ts'
import { invalidNotification } from './errors.ts'

/**
 * A JSON value as notification data accepts it.
 *
 * @example
 * const value: NotificationValue = { invoice: { id: 'inv_1', total: 12.5 }, tags: ['paid'] }
 */
export type NotificationValue =
  | string
  | number
  | boolean
  | null
  | readonly NotificationValue[]
  | { readonly [key: string]: NotificationValue }

/**
 * A plain JSON object: notification data and what `toDatabase()` returns.
 *
 * @example
 * const data: NotificationData = { invoiceId: 'inv_1', amount: '12.00' }
 */
export interface NotificationData {
  readonly [key: string]: NotificationValue
}

/**
 * The limits {@link checkNotificationData} applies.
 *
 * @example
 * const limits: DataLimits = { maxBytes: 16_384, maxDepth: 8 }
 */
export interface DataLimits {
  /** The largest encoded JSON in UTF-8 bytes. */
  readonly maxBytes: number
  /** The deepest nesting (the object itself is depth 0). */
  readonly maxDepth: number
}

/** The default limits: 16 KiB, 8 levels. */
export const DEFAULT_DATA_LIMITS: DataLimits = Object.freeze({ maxBytes: 16_384, maxDepth: 8 })

/** Keys refused anywhere: the prototype-pollution vectors. */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

let matcher: ((key: string) => boolean) | undefined
function looksSensitive(key: string): boolean {
  matcher ??= sensitiveKeyMatcher()
  return matcher(key)
}

/**
 * Check that `value` is a plain JSON object within `limits`, with no secret-looking keys, and
 * return it with its JSON encoding. `path` names the value in errors (`data`, `toDatabase()`).
 *
 * @example
 * const { json } = checkNotificationData({ invoiceId: 'inv_1' }, 'toDatabase()')
 */
export function checkNotificationData(
  value: unknown,
  path: string,
  limits: DataLimits = DEFAULT_DATA_LIMITS,
): { readonly data: NotificationData; readonly json: string } {
  if (!isPlainObject(value))
    throw notPlain(
      path,
      describe(value),
      'Return a plain object such as { invoiceId: invoice.id }.',
    )
  check(value, path, 0, limits.maxDepth, new Set())
  const json = JSON.stringify(value)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > limits.maxBytes)
    throw invalidNotification(
      'data_too_large',
      `Notification data must stay under ${limits.maxBytes} bytes of JSON: store ids and short text, and load the rest when the notification is shown.`,
      { path, bytes, max: limits.maxBytes },
    )
  return { data: value as NotificationData, json }
}

/**
 * Parse stored notification data back (the `notifications.data` column), dropping nothing: the
 * text was written by {@link checkNotificationData}. A row that is not a JSON object (edited by
 * hand) reads as `{}` instead of breaking the whole list.
 *
 * @example
 * parseNotificationData('{"invoiceId":"inv_1"}') // { invoiceId: 'inv_1' }
 */
export function parseNotificationData(text: string): NotificationData {
  let parsed: unknown
  try {
    parsed = JSON.parse(text, (key, item: unknown) => (DANGEROUS_KEYS.has(key) ? undefined : item))
  } catch {
    return {}
  }
  return isPlainObject(parsed) ? (parsed as NotificationData) : {}
}

function check(
  value: unknown,
  path: string,
  depth: number,
  maxDepth: number,
  seen: Set<object>,
): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (Number.isFinite(value) && !Object.is(value, -0)) return
    throw notPlain(path, String(value), 'Use a finite number, or null.')
  }
  if (typeof value === 'bigint') throw notPlain(path, 'a bigint', 'Pass it as a string.')
  if (typeof value === 'undefined') throw notPlain(path, 'undefined', 'Leave it out, or use null.')
  if (typeof value !== 'object')
    throw notPlain(path, `a ${typeof value}`, 'Notification data is data, never code.')
  if (depth > maxDepth)
    throw notPlain(path, `nested deeper than ${maxDepth} levels`, 'Flatten the data.')
  if (seen.has(value)) throw notPlain(path, 'a circular reference', 'Remove the cycle.')
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item: unknown, index) => {
      check(item, `${path}[${index}]`, depth + 1, maxDepth, seen)
    })
  } else {
    if (!isPlainObject(value))
      throw notPlain(
        path,
        describe(value),
        value instanceof Date
          ? 'Pass an ISO string (date.toISOString()).'
          : 'Pass the record id or plain fields, never a model or class instance.',
      )
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key))
        throw notPlain(`${path}.${key}`, 'a reserved key', 'Rename the key.')
      if (looksSensitive(key))
        throw invalidNotification(
          'data_sensitive',
          'Notification data must not carry secrets (it is stored, queued and shown in the bell): pass an id and load the secret where it is used.',
          { path: `${path}.${key}` },
        )
      check((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1, maxDepth, seen)
    }
  }
  seen.delete(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'object') return `a ${value.constructor?.name ?? 'object'}`
  return `a ${typeof value}`
}

function notPlain(path: string, what: string, hint: string) {
  return invalidNotification('data_not_plain', `${path} is ${what}, not plain JSON data. ${hint}`, {
    path,
  })
}
