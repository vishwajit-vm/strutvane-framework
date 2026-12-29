/**
 * The canonical text form of a primary key: one spelling per row, whatever the driver returned.
 *
 * Add-ons that attach data to app records keep the record's key in a text column (media,
 * comments, tags, activity entries) and match it against model events (framework#91). Drivers
 * disagree on the type of the same key: an auto-increment id can be a `number`, a `bigint` or a
 * numeric `string` (PostgreSQL `int8`), and a UUID can come back in either case. Without one
 * shared spelling, `"01"`, `1` and `1n` would be three galleries for one product, and a delete
 * event would miss the rows stored under another spelling. This is the one place that decides.
 *
 * @module
 */
import type { ColumnKind } from '../../schema/columns.ts'

/** Column kinds whose values are integers. */
const INTEGER_KINDS: ReadonlySet<ColumnKind> = new Set(['id', 'integer', 'bigInteger', 'foreignId'])

/**
 * A numeric string short enough to canonicalise: at most 40 digits, which holds every integer key
 * a database column can store (a 64-bit integer has 20 digits; PostgreSQL `numeric` keys are
 * rare and still fit). Longer digit strings are not integer keys any engine returns, and parsing
 * them would cost time that grows with their length after every committed write, so they stay
 * text, unchanged.
 */
const DECIMAL_INTEGER = /^[+-]?\d{1,40}$/

/**
 * The canonical text of a primary-key value, given its column kind:
 *
 * - **integer columns** (`id`, `integer`, `bigInteger`, `foreignId`): base 10 without leading
 *   zeros or a `+` sign, from a `number`, a `bigint` or a numeric string of up to 40 digits alike
 *   (a longer string is returned unchanged);
 * - **`uuid` columns**: lower case;
 * - **any other column**: the value as text, unchanged (a `string` key is case- and
 *   zero-sensitive, so `"007"` and `"7"` stay two keys).
 *
 * A missing key (`null` / `undefined`) is `''`, which no stored key equals. Never throws: it runs
 * after a committed write, where an exception could only lose the event.
 *
 * @example
 * canonicalKeyText(1n, 'id')          // '1'
 * canonicalKeyText('0042', 'id')      // '42'
 * canonicalKeyText('0193A0B2-…', 'uuid') // '0193a0b2-…'
 * canonicalKeyText(post.id, Post.info().primaryKey.kind)
 */
export function canonicalKeyText(value: unknown, kind: ColumnKind): string {
  if (value === null || value === undefined) return ''
  if (INTEGER_KINDS.has(kind)) {
    if (typeof value === 'bigint') return value.toString()
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value).toString()
    if (typeof value === 'string' && DECIMAL_INTEGER.test(value)) return BigInt(value).toString()
  }
  if (kind === 'uuid' && typeof value === 'string') return value.toLowerCase()
  return String(value)
}
