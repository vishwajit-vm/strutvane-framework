/**
 * Scalar aggregates (`sum`, `avg`, `min`, `max`, `count(column)`): which columns may be aggregated,
 * how each aggregate is selected so exact values never pass through a JavaScript `number`, and how
 * the text the database returns is turned back into the documented result (RFC-0014 §1.1).
 *
 * Why exact values travel as text:
 * - a `decimal` sum rounded through a `number` silently loses cents (`0.1 + 0.2`), and integer
 *   sums pass `Number.MAX_SAFE_INTEGER` long before the database overflows;
 * - so the exact sum is cast to text in SQL (no driver type parser is involved), the builder
 *   accepts exactly one strict format, and anything else is an internal error (fail closed).
 *
 * SQLite stores decimals with REAL storage (about 15 significant digits). Its exact sum adds the
 * values as scaled integers (`SUM(CAST(ROUND(c * 100) AS INTEGER))` for scale 2), which is exact
 * while `precision <= 15`; above that the stored values are already approximate, so an exact sum
 * is refused rather than faked.
 */
import type { ColumnDef } from '../../schema/columns.ts'
import type { Dialect } from '../sql/grammar.ts'
import { OrmError, OrmUsageError } from './errors.ts'

/**
 * What `sum()`/`avg()` resolve to for a column whose row type is `TValue`. Decimal columns (row
 * type `string`) give exact text. Number columns give exact text for integers and a `number` for
 * `double` columns: the generated row types can't tell those apart yet (RFC-0014 §1.2 `kinds`).
 *
 * @example
 * type Budget = NumericSumResult<string> // string | null
 */
export type NumericSumResult<TValue> = [NonNullable<TValue>] extends [string]
  ? string | null
  : string | number | null

/**
 * What `min()`/`max()` resolve to: the column's row type, or `null` on an empty set.
 *
 * @example
 * type First = MinMaxResult<Date> // Date | null
 */
export type MinMaxResult<TValue> = NonNullable<TValue> | null

/** The aggregate functions the builder offers. */
export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max'

/** The default precision of a `decimal` column without one (schema/columns.ts). */
const DEFAULT_DECIMAL_PRECISION = 12
/** The default scale of a `decimal` column without one. */
const DEFAULT_DECIMAL_SCALE = 2
/** The most significant digits SQLite's REAL storage holds exactly (2^53 > 10^15). */
const SQLITE_EXACT_PRECISION = 15
/** Extra decimals of an exact average beyond the column's scale. */
const AVERAGE_EXTRA_DIGITS = 4

/**
 * An aggregate result past what can be represented: a count above `Number.MAX_SAFE_INTEGER`, or
 * an engine's integer overflow while summing (SQLite past int64).
 *
 * @example
 * throw new AggregateOutOfRangeError('posts', 'view_count', 'SQLite reported an integer overflow.')
 */
export class AggregateOutOfRangeError extends OrmError {
  override readonly name = 'AggregateOutOfRangeError'

  constructor(table: string, column: string, detail: string) {
    super(
      'aggregate_out_of_range',
      `The aggregate of ${table}.${column} is out of range: ${detail} Narrow the query, or use PostgreSQL or MySQL, whose decimal sums do not overflow.`,
    )
  }
}

/**
 * A grouped `aggregate()` found more groups than `maxGroups`: refused, never truncated, so a chart
 * never silently drops its tail. Narrow the period or the grouping, or pass a top-N `limit`.
 *
 * @example
 * throw new AggregateTooManyGroupsError('posts', 10_000)
 */
export class AggregateTooManyGroupsError extends OrmError {
  override readonly name = 'AggregateTooManyGroupsError'
  /** The limit that was exceeded. */
  readonly maxGroups: number

  constructor(table: string, maxGroups: number) {
    super(
      'aggregate_too_many_groups',
      `The aggregate over ${table} has more than ${String(maxGroups)} groups. Narrow the filters or the grouping, pass a top-N limit, or raise maxGroups.`,
    )
    this.maxGroups = maxGroups
  }
}

/**
 * How one aggregate is selected and read back.
 * - `exact`: an exact sum (integer or decimal column), selected as text at `scale` decimals;
 *   `scaleFactor` is set on SQLite decimals (the scaled-integer sum).
 * - `double`: a `double` sum or average, read as a `number`.
 * - `value`: `min`/`max`, read back through the column's row cast.
 * - `count`: a non-NULL count.
 */
export type AggregatePlan =
  | { readonly mode: 'exact'; readonly scale: number; readonly scaleFactor?: string }
  | { readonly mode: 'double' }
  | { readonly mode: 'value' }
  | { readonly mode: 'count' }

const EXACT_KINDS: ReadonlySet<string> = new Set(['integer', 'bigInteger', 'decimal'])
const MIN_MAX_KINDS: ReadonlySet<string> = new Set([
  'id',
  'foreignId',
  'integer',
  'bigInteger',
  'decimal',
  'double',
  'date',
  'timestamp',
])

/**
 * Decide how `fn(column)` is selected, or refuse it with `not_aggregatable`.
 *
 * The caller has already checked that the column exists and is not hidden; this only checks the
 * column's kind against the aggregate (RFC-0014 §1.1).
 *
 * @example
 * planAggregate('projects', { name: 'budget', kind: 'decimal', nullable: false, scale: 2 }, 'sum', 'sqlite')
 * // { mode: 'exact', scale: 2, scaleFactor: '100' }
 */
export function planAggregate(
  table: string,
  column: ColumnDef,
  fn: AggregateFunction,
  dialect: Dialect,
): AggregatePlan {
  if (fn === 'count') return { mode: 'count' }
  if (fn === 'min' || fn === 'max') {
    if (!MIN_MAX_KINDS.has(column.kind)) throw notAggregatable(table, column, fn)
    return { mode: 'value' }
  }
  if (column.kind === 'double') return { mode: 'double' }
  if (!EXACT_KINDS.has(column.kind)) throw notAggregatable(table, column, fn)
  if (column.kind !== 'decimal') return { mode: 'exact', scale: 0 }
  const scale = column.scale ?? DEFAULT_DECIMAL_SCALE
  if (dialect !== 'sqlite') return { mode: 'exact', scale }
  const precision = column.precision ?? DEFAULT_DECIMAL_PRECISION
  if (precision > SQLITE_EXACT_PRECISION) {
    throw new OrmUsageError(
      'not_aggregatable',
      `${fn}("${column.name}") can't be exact on SQLite: ${table}.${column.name} has ${String(precision)} digits, and SQLite stores decimals as floating point (about 15 digits). Use PostgreSQL or MySQL for this column, or a double column if an approximate result is enough.`,
    )
  }
  // An integer literal computed here (never input): 10^scale.
  return { mode: 'exact', scale, scaleFactor: (10n ** BigInt(scale)).toString() }
}

function notAggregatable(table: string, column: ColumnDef, fn: AggregateFunction): OrmUsageError {
  const hint =
    fn === 'min' || fn === 'max'
      ? 'min() and max() take number, date and timestamp columns (text order differs by engine and collation).'
      : 'sum() and avg() take integer, decimal and double columns.'
  return new OrmUsageError(
    'not_aggregatable',
    `${fn}("${column.name}") is not possible: ${table}.${column.name} is a ${column.kind} column. ${hint}`,
  )
}

/** The one format exact aggregates come back in (no exponent, no thousands separator). */
const EXACT_TEXT = /^(-?)(\d+)(?:\.(\d+))?$/

/**
 * Turn the text of an exact sum into canonical decimal text at exactly `scale` decimals.
 * With `scaled`, the text is an integer holding `value × 10^scale` (the SQLite sum).
 *
 * @example
 * exactSum('125050', 2, true)    // '1250.50'
 * exactSum('1250.5000', 2, false) // '1250.50'
 */
export function exactSum(raw: unknown, scale: number, scaled: boolean): string | null {
  if (raw === null || raw === undefined) return null
  const match = EXACT_TEXT.exec(String(raw))
  if (match === null)
    throw new OrmError(
      'aggregate_format',
      'The database returned an exact aggregate in an unexpected format.',
    )
  const [, sign = '', integer = '0', fraction = ''] = match
  let units: bigint
  if (scaled) {
    if (fraction.replace(/0+$/, '') !== '')
      throw new OrmError('aggregate_format', 'The database returned a fractional scaled sum.')
    units = BigInt(integer)
  } else {
    // Exact engines return the sum at the column's scale (or more digits of zeros).
    if (fraction.length > scale && /[1-9]/.test(fraction.slice(scale)))
      throw new OrmError(
        'aggregate_format',
        'The database returned more decimals than the column holds.',
      )
    units = BigInt(`${integer}${fraction.slice(0, scale).padEnd(scale, '0')}`)
  }
  return formatUnits(sign === '-' ? -units : units, scale)
}

/**
 * An exact average: `sum / count` with bigint division, at `scale + 4` decimals, rounded half away
 * from zero. Computed in JavaScript so every engine gives the identical text (RFC-0014 §1.1).
 *
 * @example
 * exactAverage('10.00', 3, 2) // '3.333333'
 */
export function exactAverage(sum: string | null, count: number, scale: number): string | null {
  if (sum === null || count === 0) return null
  const digits = scale + AVERAGE_EXTRA_DIGITS
  const units = toUnits(sum, scale)
  // value = units / 10^scale / count; wanted = value × 10^digits.
  const numerator = units * 10n ** BigInt(AVERAGE_EXTRA_DIGITS)
  const divisor = BigInt(count)
  const negative = numerator < 0n
  const magnitude = negative ? -numerator : numerator
  let quotient = magnitude / divisor
  // Half away from zero: round up when the remainder is at least half the divisor.
  if ((magnitude % divisor) * 2n >= divisor) quotient += 1n
  return formatUnits(negative ? -quotient : quotient, digits)
}

/**
 * A count as a safe `number`, or `aggregate_out_of_range` (never a silently rounded count).
 *
 * @example
 * safeCount('42', 'posts', 'id') // 42
 */
export function safeCount(raw: unknown, table: string, column: string): number {
  if (raw === null || raw === undefined) return 0
  const text = typeof raw === 'bigint' ? raw.toString() : String(raw)
  if (!/^\d+$/.test(text))
    throw new OrmError('aggregate_format', 'The database returned a count in an unexpected format.')
  const count = BigInt(text)
  if (count > BigInt(Number.MAX_SAFE_INTEGER))
    throw new AggregateOutOfRangeError(table, column, 'the count is above 2^53 - 1.')
  return Number(count)
}

/**
 * A `double` aggregate as a `number` (drivers return a number or numeric text).
 *
 * @example
 * doubleValue('2.5') // 2.5
 */
export function doubleValue(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const number = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(number))
    throw new OrmError('aggregate_format', 'The database returned a non-numeric double aggregate.')
  return number
}

function toUnits(decimal: string, scale: number): bigint {
  const match = EXACT_TEXT.exec(decimal)
  if (match === null) throw new OrmError('aggregate_format', 'Not an exact decimal.')
  const [, sign = '', integer = '0', fraction = ''] = match
  const units = BigInt(`${integer}${fraction.padEnd(scale, '0').slice(0, scale)}`)
  return sign === '-' ? -units : units
}

function formatUnits(units: bigint, scale: number): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0')
  const integer = digits.slice(0, digits.length - scale)
  const fraction = digits.slice(digits.length - scale)
  const sign = negative ? '-' : ''
  return scale === 0 ? `${sign}${integer}` : `${sign}${integer}.${fraction}`
}

/**
 * Is this driver error an engine's "the sum overflowed" (SQLite past int64, MySQL errno 1690)?
 *
 * @example
 * isAggregateOverflow(new Error('integer overflow'), 'sqlite') // true
 */
export function isAggregateOverflow(error: unknown, dialect: Dialect): boolean {
  if (!(error instanceof Error)) return false
  if (dialect === 'sqlite') return /integer overflow/i.test(error.message)
  if (dialect === 'mysql' || dialect === 'mariadb')
    return Reflect.get(error, 'errno') === 1690 || /out of range/i.test(error.message)
  return false
}
