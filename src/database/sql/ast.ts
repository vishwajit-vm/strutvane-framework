/**
 * The query AST: what the query builder records before anything becomes SQL.
 *
 * Keeping queries as data until the last moment is what lets the ORM do Eloquent's tricks
 * safely: clone a query to count its rows for pagination, drop a global scope by name, wrap a
 * related query into `EXISTS (…)` for `whereHas`, or into `(SELECT COUNT(*) …)` for `withCount`.
 * Every node holds column *references* (alias + column), never SQL text.
 */
import type { BoundField, BoundFilter } from '../../query/bind.ts'
import type { SqlFragment } from './fragment.ts'

/**
 * A column of a table in the current query, qualified by that table's alias.
 *
 * @example
 * const ref: ColumnRef = { alias: 'posts', column: 'title' }
 */
export interface ColumnRef {
  readonly alias: string
  readonly column: string
}

/** Comparison operators the builder accepts. `!=` and `<>` are NULL-safe (ADR-0008). */
export type CompareOperator = '=' | '!=' | '<>' | '<' | '<=' | '>' | '>='

/** How a condition joins the one before it. */
export type Conjunction = 'and' | 'or'

/**
 * One condition in a `WHERE` clause.
 *
 * @example
 * const node: WhereNode = { kind: 'compare', conjunction: 'and', column: ref, operator: '=', value: 'published' }
 */
export type WhereNode =
  | {
      readonly kind: 'compare'
      readonly conjunction: Conjunction
      readonly column: ColumnRef
      readonly operator: CompareOperator
      readonly value: unknown
      /**
       * Compare `=` the way policies do (ADR-0008): set to the column's field kind, text is
       * compared byte for byte on every engine (a binary collation on MySQL and MariaDB, whose
       * default collations fold case and accents). Unset: the column's own collation decides.
       */
      readonly exactKind?: BoundField['kind']
    }
  | {
      readonly kind: 'null'
      readonly conjunction: Conjunction
      readonly column: ColumnRef
      readonly negated: boolean
    }
  | {
      readonly kind: 'in'
      readonly conjunction: Conjunction
      readonly column: ColumnRef
      readonly values: readonly unknown[]
      readonly negated: boolean
    }
  | {
      readonly kind: 'group'
      readonly conjunction: Conjunction
      readonly nodes: readonly WhereNode[]
    }
  | { readonly kind: 'raw'; readonly conjunction: Conjunction; readonly fragment: SqlFragment }
  | {
      readonly kind: 'columns'
      readonly conjunction: Conjunction
      readonly left: ColumnRef
      readonly right: ColumnRef
    }
  | {
      readonly kind: 'exists'
      readonly conjunction: Conjunction
      readonly query: SelectAst
      readonly negated: boolean
    }
  | { readonly kind: 'boolean'; readonly conjunction: Conjunction; readonly value: boolean }
  /** A bound policy filter (ADR-0008), compiled for the query's engine at render time. */
  | {
      readonly kind: 'filter'
      readonly conjunction: Conjunction
      readonly alias: string
      readonly filter: BoundFilter
    }

/**
 * One item in the `SELECT` list.
 *
 * @example
 * const all: SelectItem = { kind: 'all', alias: 'posts' }
 */
export type SelectItem =
  | { readonly kind: 'all'; readonly alias: string }
  | { readonly kind: 'column'; readonly column: ColumnRef; readonly as: string }
  | { readonly kind: 'count'; readonly as: string }
  | { readonly kind: 'subquery'; readonly query: SelectAst; readonly as: string }
  | AggregateItem
  | { readonly kind: 'groupKey'; readonly key: GroupKeyNode; readonly as: string }

/** A time bucket width (RFC-0014 §5). Weeks start on Monday (ISO 8601). */
export type BucketUnit = 'hour' | 'day' | 'week' | 'month'

/**
 * One `GROUP BY` key: a plain column, or the UTC start of a time bucket of a timestamp or date
 * column, emitted as text from a fixed per-dialect table (never input).
 *
 * @example
 * const day: GroupKeyNode = { kind: 'bucket', column: ref, unit: 'day', source: 'timestamp' }
 */
export type GroupKeyNode =
  | { readonly kind: 'column'; readonly column: ColumnRef }
  | {
      readonly kind: 'bucket'
      readonly column: ColumnRef
      readonly unit: BucketUnit
      readonly source: 'timestamp' | 'date'
    }

/**
 * One `ORDER BY` term of a grouped aggregate: a group key, an aggregate (its numeric expression,
 * never the text cast) or `COUNT(*)`. NULLs always sort last.
 *
 * @example
 * const byTotal: AggregateOrderNode = { expression: { kind: 'countAll' }, direction: 'desc' }
 */
export interface AggregateOrderNode {
  readonly expression: GroupKeyNode | AggregateItem | { readonly kind: 'countAll' }
  readonly direction: 'asc' | 'desc'
  /**
   * The select alias of a group key. MySQL 8 (ONLY_FULL_GROUP_BY) matches GROUP BY expressions only
   * whole, so inside `(x IS NULL), x` a group key is referenced by its alias there.
   */
  readonly alias?: string
}

/**
 * An aggregate over one column (RFC-0014). `asText` selects the result cast to text (exact sums),
 * and `scaleFactor` (SQLite decimals only) sums `ROUND(column × factor)` as integers. The factor is
 * a power of ten computed by the ORM, never input; the compiler re-checks its shape.
 *
 * @example
 * const total: SelectItem = { kind: 'aggregate', fn: 'sum', column: ref, asText: true, as: 'aggregate' }
 */
export interface AggregateItem {
  readonly kind: 'aggregate'
  readonly fn: 'count' | 'sum' | 'avg' | 'min' | 'max'
  readonly column: ColumnRef
  readonly asText: boolean
  readonly scaleFactor?: string
  readonly as: string
}

/**
 * An inner join on one equality (all the ORM's relations need).
 *
 * @example
 * const join: JoinNode = { table: 'post_tag', alias: 'post_tag', left: tagId, right: pivotTagId }
 */
export interface JoinNode {
  readonly table: string
  readonly alias: string
  readonly left: ColumnRef
  readonly right: ColumnRef
}

/**
 * One `ORDER BY` term.
 *
 * @example
 * const order: OrderNode = { column: ref, direction: 'desc' }
 */
export interface OrderNode {
  readonly column: ColumnRef
  readonly direction: 'asc' | 'desc'
}

/**
 * A complete `SELECT`.
 *
 * @example
 * const ast: SelectAst = { table: 'posts', alias: 'posts', select: [{ kind: 'all', alias: 'posts' }], joins: [], where: [], orderBy: [] }
 */
export interface SelectAst {
  readonly table: string
  readonly alias: string
  readonly select: readonly SelectItem[]
  readonly joins: readonly JoinNode[]
  readonly where: readonly WhereNode[]
  readonly orderBy: readonly OrderNode[]
  /** Grouped aggregates only (RFC-0014): the GROUP BY keys. */
  readonly groupBy?: readonly GroupKeyNode[]
  /** Grouped aggregates only: replaces `orderBy` with expression terms, NULLs last. */
  readonly aggregateOrder?: readonly AggregateOrderNode[]
  readonly limit?: number
  readonly offset?: number
  /**
   * `update`: lock the selected rows until the transaction ends (`Builder.lockForUpdate()`,
   * RFC-0042 W1). Compiled to `FOR UPDATE` on PostgreSQL, MySQL and MariaDB; SQLite has no row
   * locks and gets nothing here (its transaction begins `BEGIN IMMEDIATE` instead).
   */
  readonly lock?: 'update'
}
