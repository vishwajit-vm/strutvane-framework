/**
 * The spec constructors of a grouped `aggregate()` (RFC-0014 §1): `sum`, `avg`, `min`, `max`,
 * `count` and `bucket`, plus the types that check a spec against the model's table at compile time
 * and describe the rows it returns.
 *
 * The constructors only capture what was asked for (the column as a literal type). Nothing here is
 * trusted: `aggregate()` re-checks every column against the schema snapshot, every unit and time
 * zone against closed lists, and every alias against {@link RESULT_ALIAS}, before any SQL exists.
 *
 * **Columns, group keys and buckets must never come from request input in 0.5.0.** Readable-field
 * checks (RFC-0014 §3: `Model.column(name, { readable })`, `scopedQuery()`) arrive in a later
 * release; today only hidden columns are refused. Write every column name in app code.
 */
import type { ColumnOf, RowOf, TableName } from '../schema/registry.ts'
import type { BucketUnit } from '../sql/ast.ts'
import type { AggregateFunction, MinMaxResult } from './aggregates.ts'
import { OrmUsageError } from './errors.ts'
import type {
  AggregatableColumnOf,
  BucketColumnOf,
  GroupableColumnOf,
  SummableColumnOf,
  SumResultOf,
} from './types.ts'

export type { BucketUnit } from '../sql/ast.ts'

/**
 * One aggregate in `values`: what `sum('amount')` or `count()` returns.
 *
 * @example
 * const total: ValueSpec<'sum', 'amount'> = sum('amount')
 */
export interface ValueSpec<TFn extends AggregateFunction, TColumn extends string | undefined> {
  readonly kind: 'value'
  readonly fn: TFn
  readonly column: TColumn
}

/**
 * A time-bucket group key: the UTC start of the hour, day, ISO week (Monday) or month.
 *
 * @example
 * const day: BucketSpec<'created_at', 'day'> = bucket('created_at', 'day', { timeZone: 'UTC' })
 */
export interface BucketSpec<TColumn extends string, TUnit extends BucketUnit> {
  readonly kind: 'bucket'
  readonly column: TColumn
  readonly unit: TUnit
  readonly timeZone: 'UTC'
}

/** The bucket units, checked again at run time (a closed list). */
export const BUCKET_UNITS: ReadonlySet<string> = new Set(['hour', 'day', 'week', 'month'])

/**
 * What a result alias (a key of `by` or `values`) must look like: lower case, starting with a
 * letter, no double underscore (the ORM uses `__` for its own helper columns), at most 50 chars.
 */
export const RESULT_ALIAS: RegExp = /^[a-z](?:[a-z0-9]|_(?!_)){0,49}$/

/**
 * Sum of a column per group: exact decimal text for integer and decimal columns.
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ values: { total: sum('amount') } })
 */
export function sum<const TColumn extends string>(column: TColumn): ValueSpec<'sum', TColumn> {
  return { kind: 'value', fn: 'sum', column }
}

/**
 * Average of a column per group: exact (`scale + 4` decimals) for integer and decimal columns.
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ values: { mean: avg('amount') } })
 */
export function avg<const TColumn extends string>(column: TColumn): ValueSpec<'avg', TColumn> {
  return { kind: 'value', fn: 'avg', column }
}

/**
 * Smallest value of a number, date or timestamp column per group.
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ values: { first: min('created_at') } })
 */
export function min<const TColumn extends string>(column: TColumn): ValueSpec<'min', TColumn> {
  return { kind: 'value', fn: 'min', column }
}

/**
 * Largest value of a number, date or timestamp column per group.
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ values: { largest: max('amount') } })
 */
export function max<const TColumn extends string>(column: TColumn): ValueSpec<'max', TColumn> {
  return { kind: 'value', fn: 'max', column }
}

/**
 * Rows per group (`count()`), or non-NULL values of one column per group (`count('paid_at')`).
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ by: { status: 'status' }, values: { n: count() } })
 */
export function count(): ValueSpec<'count', undefined>
export function count<const TColumn extends string>(column: TColumn): ValueSpec<'count', TColumn>
export function count(column?: string): ValueSpec<'count', string | undefined> {
  return { kind: 'value', fn: 'count', column }
}

/**
 * Group by the UTC start of a time bucket. Timestamps take every unit; date columns take `day`,
 * `week` and `month`. Weeks start on Monday (ISO 8601). Only `'UTC'` is accepted for now (named
 * time zones are RFC-0014 open question 1).
 *
 * **Never from request input (0.5.0):** the column must be written in app code, never taken from
 * a request (`?sum=`, `?groupBy=`): readable-field checks (RFC-0014 §3) arrive later, and only
 * hidden columns are refused today.
 *
 * @example
 * Invoice.query().aggregate({ by: { day: bucket('created_at', 'day') }, values: { n: count() } })
 */
export function bucket<const TColumn extends string, const TUnit extends BucketUnit>(
  column: TColumn,
  unit: TUnit,
  options: { readonly timeZone: 'UTC' } = { timeZone: 'UTC' },
): BucketSpec<TColumn, TUnit> {
  return { kind: 'bucket', column, unit, timeZone: options.timeZone }
}

// ---------------------------------------------------------------------------------------------
// Types that check a spec against a table
// ---------------------------------------------------------------------------------------------

/**
 * A group key the table accepts: a column name, or a bucket (any unit on a timestamp, no `hour`
 * on a date column).
 *
 * @example
 * const key: GroupSpecOf<'posts'> = 'status'
 */
export type GroupSpecOf<TTable extends TableName> =
  | GroupableColumnOf<TTable>
  | BucketSpec<BucketColumnOf<TTable, 'timestamp'>, BucketUnit>
  | BucketSpec<BucketColumnOf<TTable, 'date'>, 'day' | 'week' | 'month'>

/**
 * An aggregate the table accepts in `values`.
 *
 * @example
 * const total: ValueSpecOf<'posts'> = sum('view_count')
 */
export type ValueSpecOf<TTable extends TableName> =
  | ValueSpec<'sum' | 'avg', SummableColumnOf<TTable>>
  | ValueSpec<'min' | 'max', AggregatableColumnOf<TTable>>
  | ValueSpec<'count', ColumnOf<TTable> | undefined>

/**
 * The argument of `aggregate()`.
 *
 * @example
 * const spec: AggregateSpec<'posts', { status: 'status' }, { n: ValueSpec<'count', undefined> }> = { by: { status: 'status' }, values: { n: count() } }
 */
export interface AggregateSpec<
  TTable extends TableName,
  TBy extends Readonly<Record<string, GroupSpecOf<TTable>>>,
  TValues extends Readonly<Record<string, ValueSpecOf<TTable>>>,
> {
  readonly by?: TBy
  readonly values: TValues
  /** Order of the groups (default: every `by` key ascending, NULLs last; ties by the keys). */
  readonly orderBy?: readonly (readonly [
    Extract<keyof TBy | keyof TValues, string>,
    'asc' | 'desc',
  ])[]
  /** Top N groups (at most `maxGroups`). */
  readonly limit?: number
}

/**
 * Options of one `aggregate()` call.
 *
 * @example
 * const options: AggregateOptions = { maxGroups: 5_000 }
 */
export interface AggregateOptions {
  /** Refuse (never truncate) more groups than this. Default: `configureOrm({ maxAggregateGroups })`. */
  readonly maxGroups?: number
}

type NullableIf<TValue, TResult> = null extends TValue ? TResult | null : TResult

type GroupKeyValue<TTable extends TableName, TSpec> =
  TSpec extends ColumnOf<TTable>
    ? RowOf<TTable>[TSpec]
    : TSpec extends BucketSpec<infer TColumn, BucketUnit>
      ? TColumn extends ColumnOf<TTable>
        ? NullableIf<
            RowOf<TTable>[TColumn],
            [NonNullable<RowOf<TTable>[TColumn]>] extends [Date] ? Date : string
          >
        : never
      : never

type ValueResult<TTable extends TableName, TSpec> =
  TSpec extends ValueSpec<'count', string | undefined>
    ? number
    : TSpec extends ValueSpec<'sum' | 'avg', infer TColumn>
      ? TColumn extends ColumnOf<TTable>
        ? SumResultOf<TTable, TColumn>
        : never
      : TSpec extends ValueSpec<'min' | 'max', infer TColumn>
        ? TColumn extends ColumnOf<TTable>
          ? MinMaxResult<RowOf<TTable>[TColumn]>
          : never
        : never

/**
 * One row of `aggregate()`: the `by` keys and the `values`, read-only.
 *
 * @example
 * type Row = AggregateRow<'posts', { status: 'status' }, { n: ValueSpec<'count', undefined> }>
 * // Readonly<{ status: 'draft' | 'published'; n: number }>
 */
export type AggregateRow<TTable extends TableName, TBy, TValues> = Readonly<
  { [TKey in keyof TBy]: GroupKeyValue<TTable, TBy[TKey]> } & {
    [TKey in keyof TValues]: ValueResult<TTable, TValues[TKey]>
  }
>

/**
 * Check a result alias (RFC-0014 §3): lower snake case, unique, never an ORM helper name.
 *
 * @example
 * assertResultAlias('total', new Set()) // ok
 */
export function assertResultAlias(alias: string, seen: Set<string>): void {
  if (!RESULT_ALIAS.test(alias))
    throw new OrmUsageError(
      'invalid_aggregate',
      `"${alias.slice(0, 60)}" is not a valid aggregate result name. Use lower case letters, digits and single underscores, starting with a letter (max 50).`,
    )
  if (seen.has(alias))
    throw new OrmUsageError(
      'invalid_aggregate',
      `"${alias}" is used twice in one aggregate; every by and values key must be unique.`,
    )
  seen.add(alias)
}

/**
 * Column kinds that may be a plain group key (RFC-0014 §1.1). Text and JSON are refused (unbounded
 * values), and so are doubles and raw timestamps (near-unique values; use `bucket()`).
 */
export const GROUPABLE_KINDS: ReadonlySet<string> = new Set([
  'id',
  'enum',
  'boolean',
  'string',
  'slug',
  'uuid',
  'integer',
  'bigInteger',
  'foreignId',
  'decimal',
  'date',
])

/**
 * An `invalid_aggregate` usage error (a developer mistake, answered with 500).
 *
 * @example
 * throw invalidAggregate('aggregate() needs "values".')
 */
export function invalidAggregate(message: string): OrmUsageError {
  return new OrmUsageError('invalid_aggregate', message)
}

/**
 * Is this a spec made by `sum()`/`avg()`/`min()`/`max()`/`count()`? (Checked at run time: the
 * spec may come from plain JS.)
 *
 * @example
 * isValueSpec(sum('amount')) // true
 */
export function isValueSpec(
  value: unknown,
): value is ValueSpec<AggregateFunction, string | undefined> {
  if (typeof value !== 'object' || value === null) return false
  const fn: unknown = Reflect.get(value, 'fn')
  return (
    Reflect.get(value, 'kind') === 'value' &&
    (fn === 'sum' || fn === 'avg' || fn === 'min' || fn === 'max' || fn === 'count')
  )
}

/**
 * Is this a spec made by `bucket()`? Its unit and time zone are checked separately.
 *
 * @example
 * isBucketSpec(bucket('created_at', 'day')) // true
 */
export function isBucketSpec(value: unknown): value is BucketSpec<string, BucketUnit> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'kind') === 'bucket' &&
    typeof Reflect.get(value, 'column') === 'string'
  )
}

const BUCKET_DAY = /^\d{4}-\d{2}-\d{2}$/
const BUCKET_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/

/**
 * Read a bucket key the database returned as text: a `Date` at the UTC start of the bucket for
 * timestamps, the `YYYY-MM-DD` text for date columns. Anything else is an internal error.
 *
 * @example
 * readBucket('2026-12-07', 'week', 'timestamp') // Date 2026-12-07T00:00:00.000Z
 */
export function readBucket(raw: unknown, unit: BucketUnit, source: 'timestamp' | 'date'): unknown {
  if (raw === null || raw === undefined) return null
  const text = raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw)
  const valid = unit === 'hour' ? BUCKET_HOUR.test(text) : BUCKET_DAY.test(text)
  if (!valid)
    throw new OrmUsageError(
      'aggregate_format',
      'The database returned a bucket key in an unexpected format.',
    )
  if (source === 'date') return text
  return new Date(unit === 'hour' ? text : `${text}T00:00:00.000Z`)
}
