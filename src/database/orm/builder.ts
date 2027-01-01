/**
 * The query builder: Laravel's fluent Eloquent builder, fully typed.
 *
 * ```ts
 * const page = await Post.query()
 *   .where('status', 'published')
 *   .with('author')
 *   .withCount('tags')
 *   .orderBy('created_at', 'desc')
 *   .paginate(25)
 * ```
 *
 * How it stays safe:
 * - Every column name is checked against the schema snapshot (and quoted), every value is
 *   bound. Strings never become SQL; raw SQL needs a `sql` tagged template.
 * - Global scopes (tenant, soft deletes, the model's own) are applied when the query runs, not
 *   when it is built, and the developer's conditions are wrapped in parentheses first. So
 *   `where(a).orWhere(b)` on a tenant table becomes `(a OR b) AND tenant_id = ?`, never
 *   `a OR b AND tenant_id = ?` (which would leak other tenants' rows).
 * - Relations are loaded with one query per relation level (`WHERE fk IN (…)`), never per row.
 *
 * The builder is mutable, like Laravel's: each method changes it and returns it. Use `clone()`
 * to branch a query.
 *
 * **Safe writes (RFC-0042 W1).** `update(values)` and `lockForUpdate()` are the builder's own
 * statements, compiled from the same AST as `get()`, so the tenant scope, soft deletes, global
 * scopes, policy filters, identifier checks, `withSignal()` / `timeout()` and the four-engine
 * tests apply unchanged; the rules for refused shapes are in `safe-writes.ts`.
 */
import type { Actor, QueryFilter } from '../../contracts/index.ts'
import { bindFilter } from '../../query/bind.ts'
import { fieldKindOf, tableQueryFields } from '../../query/table-fields.ts'
import type { RunOptions } from '../db/connection.ts'
import type { QueryResult, Row } from '../db/driver.ts'
import type { ColumnOf, RowOf } from '../schema/registry.ts'
import { tableState } from '../schema/registry.ts'
import type { ColumnDef } from '../schema/snapshot.ts'
import type {
  AggregateItem,
  AggregateOrderNode,
  BucketUnit,
  ColumnRef,
  CompareOperator,
  Conjunction,
  GroupKeyNode,
  JoinNode,
  OrderNode,
  SelectAst,
  SelectItem,
  WhereNode,
} from '../sql/ast.ts'
import { columnSql, compileSelect, compileUpdate } from '../sql/compile.ts'
import { concat, SqlFragment, text, value } from '../sql/fragment.ts'
import { foldedText, type RenderedSql } from '../sql/grammar.ts'
import {
  type AbortState,
  assertTimeout,
  effectiveAbort,
  QueryAbortedError,
  statementSignal,
  withInheritedAbort,
} from './abort.ts'
import {
  type AggregateOptions,
  type AggregateRow,
  type AggregateSpec,
  assertResultAlias,
  BUCKET_UNITS,
  GROUPABLE_KINDS,
  type GroupSpecOf,
  invalidAggregate,
  isBucketSpec,
  isValueSpec,
  readBucket,
  type ValueSpecOf,
} from './aggregate-spec.ts'
import {
  type AggregateFunction,
  AggregateOutOfRangeError,
  AggregateTooManyGroupsError,
  doubleValue,
  exactAverage,
  exactSum,
  isAggregateOverflow,
  type MinMaxResult,
  planAggregate,
  safeCount,
} from './aggregates.ts'
import { applyCast, fromDatabase, toDatabase } from './casts.ts'
import { MAX_AGGREGATE_GROUPS, ormConfig, ormNow } from './config.ts'
import { translateConstraintError } from './constraint-errors.ts'
import {
  CastError,
  ModelNotFoundError,
  OrmUsageError,
  TenantBypassRelationError,
  TenantRequiredError,
} from './errors.ts'
import type { ModelBase } from './model.ts'
import {
  type CursorPage,
  type CursorValue,
  decodeCursor,
  encodeCursor,
  type Page,
} from './pagination.ts'
import { type ModelRuntime, type StoredCallback, setLoaded } from './runtime.ts'
import {
  assertUpdatableColumn,
  hasCondition,
  lockUnsupportedQuery,
  readsTable,
  updateUnsupported,
  updateWithoutCondition,
  updateWithoutValues,
} from './safe-writes.ts'
import { closest } from './suggest.ts'
import { currentTenant } from './tenancy.ts'
import {
  assertReason,
  assertSelectScoped,
  crossTenantTables,
  markCrossTenant,
  markScoped,
  tenantColumn,
  tenantCondition,
  touchesScopedTable,
} from './tenant-scope.ts'
import type {
  AggregatableColumnOf,
  AnyModelClass,
  ColumnValue,
  InstanceOf,
  KeyOf,
  QueryBuilder,
  RelatedQuery,
  RelationNames,
  RelationPath,
  SummableColumnOf,
  SumResultOf,
  TableOf,
  WithCounts,
  WithRelations,
} from './types.ts'

/** One node of the eager-loading tree: `with('posts.tags')` → posts → tags. */
interface EagerNode {
  constrain: StoredCallback | undefined
  readonly children: Map<string, EagerNode>
}

/** The eager-loading tree, keyed by relation name. */
export type EagerTree = Map<string, EagerNode>

const OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<>', '<', '<=', '>', '>='])
const MAX_SEARCH_LENGTH = 200
/** The most columns one request-style `sort()` may name (each adds an ORDER BY term). */
const MAX_SORT_TERMS = 8

/**
 * The filter operators resources.json advertises (spike 10), as the builder understands them.
 *
 * @example
 * const operator: FilterOperator = 'startsWith'
 */
export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'contains'
  | 'startsWith'
  | 'null'

const FILTER_SYMBOL = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const

/**
 * A query over one model. Get one with `Post.query()` (or `Post.where(…)`, `Post.with(…)`).
 *
 * `TClass` is the model class (it carries the table, options and scopes); `TResult` is what one
 * row turns into, including relations loaded with `with()` and counts from `withCount()`.
 *
 * @example
 * const posts = await Post.query().where('status', 'published').get()
 */
export class Builder<TClass extends AnyModelClass, TResult> {
  readonly #model: ModelRuntime
  readonly #alias: string
  #where: WhereNode[] = []
  /**
   * Conditions the framework adds that the developer's own conditions must never widen: a
   * relation's parent key, its correlation in `whereHas`/`withCount`, eager-load keys and the
   * cursor seek. They are AND-ed outside the developer's parentheses, like the scopes, so
   * `user.posts().where(a).orWhere(b)` stays `author_id = ? AND (a OR b)`.
   */
  #fixed: WhereNode[] = []
  #orderBy: OrderNode[] = []
  #joins: JoinNode[] = []
  #extraSelect: SelectItem[] = []
  #limit: number | undefined
  #offset: number | undefined
  #eager: EagerTree = new Map()
  /** `withSignal()` / `timeout()`: checked before every statement this builder sends. */
  #abort: AbortState = {}
  /** `selectRows()`: the columns of plain rows, or `undefined` for models. */
  #rowColumns: readonly string[] | undefined
  #counts: { readonly name: string; readonly constrain: StoredCallback | undefined }[] = []
  #withoutScopes = new Set<string>()
  #trashed: 'without' | 'with' | 'only' = 'without'
  #tenancy: 'scoped' | 'bypassed' = 'scoped'
  /** `lockForUpdate()`: reads lock their rows until the transaction ends (RFC-0042 W1). */
  #lock = false

  /**
   * Create a builder for a model. App code calls `Post.query()` instead.
   *
   * @example
   * new Builder(Post) // what Post.query() does
   */
  constructor(model: ModelRuntime, alias: string = model.table) {
    this.#model = model
    this.#alias = alias
    this.#installScopes()
  }

  /** The table alias columns are qualified with (used by relations building subqueries). */
  get alias(): string {
    return this.#alias
  }

  // -------------------------------------------------------------------------------------------
  // Conditions
  // -------------------------------------------------------------------------------------------

  /**
   * Add a condition. Two arguments mean `=`; three take an operator. A function groups
   * conditions in parentheses. `null` means `IS NULL`; `!=` is NULL-safe (NULL rows match).
   *
   * @example
   * Post.query().where('status', 'published').where('created_at', '>', lastWeek)
   * Post.query().where((q) => q.where('status', 'draft').orWhere('author_id', me.id))
   */
  where<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    value: ColumnValue<TableOf<TClass>, TColumn>,
  ): this
  where<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    operator: CompareOperator,
    value: ColumnValue<TableOf<TClass>, TColumn>,
  ): this
  where(group: (query: this) => void): this
  where(...args: readonly unknown[]): this {
    this.#where.push(this.#conditionFrom('and', args))
    return this
  }

  /**
   * Like {@link where}, joined with OR.
   *
   * @example
   * Post.query().where('status', 'published').orWhere('author_id', me.id)
   */
  orWhere<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    value: ColumnValue<TableOf<TClass>, TColumn>,
  ): this
  orWhere<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    operator: CompareOperator,
    value: ColumnValue<TableOf<TClass>, TColumn>,
  ): this
  orWhere(group: (query: this) => void): this
  orWhere(...args: readonly unknown[]): this {
    this.#where.push(this.#conditionFrom('or', args))
    return this
  }

  /**
   * The column's value is one of `values`. An empty list matches nothing.
   *
   * @example
   * Post.query().whereIn('status', ['draft', 'published'])
   */
  whereIn<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    values: readonly NonNullable<ColumnValue<TableOf<TClass>, TColumn>>[],
  ): this {
    assertInSize(column, values.length)
    const ref = this.#column(column)
    this.#where.push({
      kind: 'in',
      conjunction: 'and',
      column: ref,
      values: values.map((item) => this.#bind(ref, item)),
      negated: false,
    })
    return this
  }

  /**
   * The column's value is not one of `values`. NULL rows match (they are "not in the list").
   *
   * @example
   * Post.query().whereNotIn('status', ['draft'])
   */
  whereNotIn<TColumn extends ColumnOf<TableOf<TClass>>>(
    column: TColumn,
    values: readonly NonNullable<ColumnValue<TableOf<TClass>, TColumn>>[],
  ): this {
    assertInSize(column, values.length)
    const ref = this.#column(column)
    this.#where.push({
      kind: 'in',
      conjunction: 'and',
      column: ref,
      values: values.map((item) => this.#bind(ref, item)),
      negated: true,
    })
    return this
  }

  /**
   * The column is NULL.
   *
   * @example
   * Post.query().whereNull('published_on')
   */
  whereNull(column: ColumnOf<TableOf<TClass>>): this {
    this.#where.push({
      kind: 'null',
      conjunction: 'and',
      column: this.#column(column),
      negated: false,
    })
    return this
  }

  /**
   * The column is not NULL.
   *
   * @example
   * Post.query().whereNotNull('published_on')
   */
  whereNotNull(column: ColumnOf<TableOf<TClass>>): this {
    this.#where.push({
      kind: 'null',
      conjunction: 'and',
      column: this.#column(column),
      negated: true,
    })
    return this
  }

  /**
   * A raw condition, written with the `sql` tag so values are bound. Plain strings are refused.
   *
   * @example
   * Post.query().whereRaw(sql`length(${sql.id('title')}) > ${10}`)
   */
  whereRaw(fragment: SqlFragment): this {
    if (!SqlFragment.is(fragment)) {
      throw new OrmUsageError(
        'raw_sql_not_fragment',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the message shows the sql tag syntax
        'whereRaw() needs a sql`…` fragment, not a string. Strings would let user input become SQL; put values in ${…} inside the sql tag.',
      )
    }
    this.#where.push({ kind: 'raw', conjunction: 'and', fragment })
    return this
  }

  /**
   * Keep only rows a policy filter allows (ADR-0008/0017): the same portable `QueryFilter` the
   * in-memory check uses, bound against this table's columns (`$actor` references resolved from
   * `actor`), then compiled with two-valued, NULL-safe semantics for this engine. A `null` actor
   * value never matches, and a missing actor attribute throws before any SQL runs.
   *
   * @example
   * Invoice.query().wherePolicy({ field: 'owner_id', op: 'eq', value: { $actor: 'id' } }, { actor })
   */
  wherePolicy(filter: QueryFilter, options: { readonly actor: Actor | null }): this {
    const bound = bindFilter(filter, {
      fields: tableQueryFields(tableState(this.#model.table), { includeHidden: true }),
      operators: 'any',
      actor: options.actor,
    })
    this.#where.push({ kind: 'filter', conjunction: 'and', alias: this.#alias, filter: bound })
    return this
  }

  /**
   * Keep rows that have at least one related row (optionally matching extra conditions).
   * Compiles to `EXISTS (…)`, so it never loads the related rows.
   *
   * @example
   * User.query().whereHas('posts', (q) => q.where('status', 'published'))
   */
  whereHas<TName extends RelationNames<InstanceOf<TClass>>>(
    name: TName,
    constrain?: (query: RelatedQuery<InstanceOf<TClass>, TName>) => void,
  ): this {
    const relation = this.#model.relation(name)
    const query = this.#underBypass(`whereHas('${name}')`, () =>
      relation.subquery(this.#alias, `${this.#alias}__${name}`, constrain, 'exists'),
    )
    this.#where.push({ kind: 'exists', conjunction: 'and', query, negated: false })
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Request-driven queries (what a ResourceController calls with ?search=, ?filter=, ?sort=)
  //
  // These take column names as plain strings because they come from the request. Every name is
  // checked against the schema snapshot (unknown → OrmUsageError 'unknown_column', a 400), and
  // the controller must also check them against the resource's allow-lists (searchable,
  // sortable, filterable in resources.json): existing is not the same as allowed.
  // -------------------------------------------------------------------------------------------

  /**
   * Case-insensitive, literal "contains": `%` and `_` in the text are not wildcards.
   *
   * @example
   * Post.query().whereContains('title', '100%')
   */
  whereContains(column: string, needle: string): this {
    assertSearchText(needle)
    assertWellFormed(this.#model.table, column, needle)
    this.#where.push({
      kind: 'raw',
      conjunction: 'and',
      fragment: this.#containsFragment(this.#requestColumn(column), needle),
    })
    return this
  }

  /**
   * Case-insensitive, literal "starts with".
   *
   * @example
   * Post.query().whereStartsWith('slug', 'how-to')
   */
  whereStartsWith(column: string, prefix: string): this {
    assertSearchText(prefix)
    const grammar = this.#model.connection().grammar
    const ref = this.#requestColumn(column)
    assertWellFormed(this.#model.table, column, prefix)
    const folded = prefix.toLowerCase()
    // substr counts characters on every engine, so compare against the character count.
    // Built by the ORM from a checked column of this query: marked so the raw-condition guard
    // (which refuses raw SQL naming tenant tables) doesn't mistake the alias for a raw reference.
    const fragment = markScoped(
      concat(
        text('substr('),
        // Cast first on PostgreSQL, like contains and search (A-03): lower() takes text only.
        foldedText(grammar, columnSql(ref)),
        text(', 1, '),
        value([...folded].length),
        text(') = '),
        grammar.textParameter(folded),
      ),
    )
    this.#where.push({ kind: 'raw', conjunction: 'and', fragment })
    return this
  }

  /**
   * Free-text search: rows where any of `columns` contains `term`, or any of `exactColumns`
   * (ids, numbers) equals it. An exact column is only compared when the term is a valid value for
   * it (`12` for an id, never `abc`), so a text search never becomes a cast error. Blank terms
   * are ignored.
   *
   * @example
   * Post.query().search(request.query.search, ['title', 'body'], ['id'])
   */
  search(term: string, columns: readonly string[], exactColumns: readonly string[] = []): this {
    const trimmed = term.trim()
    if (trimmed === '' || columns.length + exactColumns.length === 0) return this
    assertSearchText(trimmed)
    assertWellFormed(this.#model.table, 'search', trimmed)
    const nodes: WhereNode[] = columns.map((column) => ({
      kind: 'raw',
      conjunction: 'or',
      fragment: this.#containsFragment(this.#requestColumn(column), trimmed),
    }))
    for (const column of exactColumns) {
      const ref = this.#requestColumn(column)
      const bound = this.#bindIfValid(ref, trimmed)
      if (bound !== undefined)
        nodes.push({ kind: 'compare', conjunction: 'or', column: ref, operator: '=', value: bound })
    }
    // Only numeric columns, and the term is a word: nothing can match.
    if (nodes.length === 0) nodes.push({ kind: 'boolean', conjunction: 'and', value: false })
    this.#where.push({ kind: 'group', conjunction: 'and', nodes })
    return this
  }

  /**
   * One filter from the resource vocabulary (the `filterOperators` in resources.json).
   *
   * @example
   * query.filter('status', 'in', ['draft', 'published']).filter('published_on', 'null', false)
   */
  filter(column: string, operator: FilterOperator, operand: unknown): this {
    const ref = this.#requestColumn(column)
    switch (operator) {
      case 'eq':
      case 'ne':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        this.#where.push({
          kind: 'compare',
          conjunction: 'and',
          column: ref,
          operator: FILTER_SYMBOL[operator],
          value: operand === null ? null : this.#bind(ref, operand),
        })
        return this
      case 'in':
        if (!Array.isArray(operand))
          throw new OrmUsageError(
            'invalid_filter',
            `The "in" filter on "${column}" needs a list of values.`,
          )
        assertInSize(column, operand.length)
        this.#where.push({
          kind: 'in',
          conjunction: 'and',
          column: ref,
          values: operand.map((item: unknown) => this.#bind(ref, item)),
          negated: false,
        })
        return this
      case 'contains':
        return this.whereContains(column, String(operand))
      case 'startsWith':
        return this.whereStartsWith(column, String(operand))
      case 'null':
        this.#where.push({
          kind: 'null',
          conjunction: 'and',
          column: ref,
          negated: operand === false,
        })
        return this
      default:
        throw new OrmUsageError(
          'invalid_filter',
          `"${String(operator)}" is not a filter operator. Use one of: ${Object.keys(FILTER_SYMBOL).join(', ')}, in, contains, startsWith, null.`,
        )
    }
  }

  /**
   * Sort from a request-style spec: comma-separated columns, `-` for descending.
   *
   * @example
   * Post.query().sort('-created_at,title')
   */
  sort(spec: string): this {
    const parts = spec.split(',')
    if (parts.length > MAX_SORT_TERMS)
      throw new OrmUsageError('sort_too_long', `A sort may name at most ${MAX_SORT_TERMS} columns.`)
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed === '') continue
      const descending = trimmed.startsWith('-')
      const ref = this.#requestColumn(descending ? trimmed.slice(1) : trimmed)
      this.#orderBy.push({ column: ref, direction: descending ? 'desc' : 'asc' })
    }
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Ordering and limits
  // -------------------------------------------------------------------------------------------

  /**
   * Sort by a column. The direction is checked at runtime too, because it often comes from a
   * query string.
   *
   * @example
   * Post.query().orderBy('created_at', 'desc')
   */
  orderBy(column: ColumnOf<TableOf<TClass>>, direction: 'asc' | 'desc' = 'asc'): this {
    if (direction !== 'asc' && direction !== 'desc') {
      throw new OrmUsageError(
        'invalid_direction',
        `Sort direction must be "asc" or "desc", not ${JSON.stringify(direction)}.`,
      )
    }
    this.#orderBy.push({ column: this.#column(column), direction })
    return this
  }

  /**
   * Newest first (by `created_at` unless another column is given).
   *
   * @example
   * Post.query().latest().first()
   */
  latest(column: ColumnOf<TableOf<TClass>> = this.#defaultTimestamp()): this {
    return this.orderBy(column, 'desc')
  }

  /**
   * At most `count` rows.
   *
   * @example
   * Post.query().limit(10)
   */
  limit(count: number): this {
    this.#limit = assertCount('limit', count)
    return this
  }

  /**
   * Skip the first `count` rows.
   *
   * @example
   * Post.query().offset(20).limit(10)
   */
  offset(count: number): this {
    this.#offset = assertCount('offset', count)
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Relations
  // -------------------------------------------------------------------------------------------

  /**
   * Eager-load relations: one extra query per relation level, whatever the number of rows.
   * Paths nest with dots. Pass an object to constrain what is loaded.
   *
   * @example
   * Post.query().with('author', 'tags')
   * User.query().with('posts.tags')
   * User.query().with({ posts: (q) => q.where('status', 'published') })
   */
  with<TPath extends RelationPath<TResult>>(
    ...paths: TPath[]
  ): QueryBuilder<TClass, WithRelations<TResult, TPath>>
  with<TName extends RelationNames<TResult>>(
    constraints: { readonly [TKey in TName]: (query: RelatedQuery<TResult, TKey>) => void },
  ): QueryBuilder<TClass, WithRelations<TResult, TName>>
  with(...args: readonly unknown[]): unknown {
    this.#refuseWithRows('with()')
    const [first] = args
    if (typeof first === 'object' && first !== null) {
      for (const [name, constrain] of Object.entries(first)) {
        if (typeof constrain !== 'function')
          throw new OrmUsageError(
            'invalid_constraint',
            `The constraint for "${name}" must be a function (query) => …`,
          )
        this.#addEagerPath(name, (query: never) => Reflect.apply(constrain, undefined, [query]))
      }
    } else {
      for (const path of args) {
        if (typeof path !== 'string')
          throw new OrmUsageError(
            'invalid_relation_path',
            'with() takes relation names such as "author" or "posts.tags".',
          )
        this.#addEagerPath(path, undefined)
      }
    }
    return this
  }

  /**
   * Add `<relation>_count` to every row, computed in the same query with a subquery.
   *
   * @example
   * const users = await User.query().withCount('posts').get() // users[0].posts_count
   */
  withCount<TName extends RelationNames<InstanceOf<TClass>>>(
    ...names: TName[]
  ): QueryBuilder<TClass, WithCounts<TResult, TName>>
  /**
   * Count only the related rows a constraint keeps (RFC-0046 §5.4: a generated API counts only
   * what the related policy would list). The constraint runs on the count's subquery.
   *
   * @example
   * User.query().withCount({ posts: (query) => query.where('status', 'published') })
   */
  withCount<TName extends RelationNames<InstanceOf<TClass>>>(
    constraints: {
      readonly [TKey in TName]: (query: RelatedQuery<InstanceOf<TClass>, TKey>) => void
    },
  ): QueryBuilder<TClass, WithCounts<TResult, TName>>
  withCount(...args: readonly unknown[]): unknown {
    this.#refuseWithRows('withCount()')
    const [first] = args
    if (typeof first === 'object' && first !== null) {
      for (const [name, constrain] of Object.entries(first)) {
        if (typeof constrain !== 'function')
          throw new OrmUsageError(
            'invalid_constraint',
            `The count constraint for "${name}" must be a function (query) => …`,
          )
        this.#model.relation(name)
        this.#counts.push({
          name,
          constrain: (query: never) => Reflect.apply(constrain, undefined, [query]),
        })
      }
      return this
    }
    for (const name of args) {
      if (typeof name !== 'string')
        throw new OrmUsageError(
          'invalid_relation_path',
          'withCount() takes relation names, or { relation: (query) => … }.',
        )
      // Resolve now so a typo fails here, with a suggestion, rather than at execution.
      this.#model.relation(name)
      this.#counts.push({ name, constrain: undefined })
    }
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Scopes
  // -------------------------------------------------------------------------------------------

  /**
   * Include soft-deleted rows.
   *
   * @example
   * Post.query().withTrashed().find(id)
   */
  withTrashed(): this {
    this.#trashed = 'with'
    return this
  }

  /**
   * Only soft-deleted rows (the "trash").
   *
   * @example
   * Post.query().onlyTrashed().get()
   */
  onlyTrashed(): this {
    this.#trashed = 'only'
    return this
  }

  /**
   * Skip one of the model's own global scopes for this query.
   *
   * @example
   * Post.query().withoutGlobalScope('visible')
   */
  withoutGlobalScope(name: string): this {
    if (!this.#model.settings().globalScopes.has(name)) {
      throw new OrmUsageError(
        'unknown_scope',
        `${this.#model.name} has no global scope "${name}". Global scopes are listed in its static globalScopes.`,
      )
    }
    this.#withoutScopes.add(name)
    return this
  }

  /**
   * Drop the tenant filter for deliberate cross-tenant work (reports, maintenance jobs). The
   * name says what it is: on MySQL, MariaDB and SQLite nothing else protects the data, so it needs
   * a reason, and every use is reported to `onUnsafeTenancy` (wire it to the audit log).
   *
   * On PostgreSQL, row-level security still binds the runtime role (ADR-0007 rule 4): inside
   * `runWithTenant` the query sees only that tenant's rows, and with no tenant set it is refused
   * with `TenantBypassBlockedError` (`tenant_bypass_blocked_by_rls`) instead of silently returning
   * no rows (framework#188). Work over every tenant there runs once per tenant:
   * `runWithTenant(id, () => Project.query().count())`, summed in the app.
   *
   * The bypass covers this query's own table. Relations it reaches (`whereHas`, `withCount`,
   * `with`) are queries of their own and still need a tenant (`TenantBypassRelationError`).
   *
   * @example
   * await Project.query().unsafeWithoutTenancy('nightly usage report').count()
   */
  unsafeWithoutTenancy(reason: string): this {
    assertReason(reason)
    ormConfig().onUnsafeTenancy({ kind: 'query', tables: [this.#model.table], reason })
    this.#tenancy = 'bypassed'
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Running the query
  // -------------------------------------------------------------------------------------------

  /**
   * Cancel this query when `signal` fires (RFC-0014 §4), for example the request's signal, so a
   * client that went away stops holding a pooled connection. Covers every statement the query
   * sends, including the eager loads of `with()`:
   * - fired before a statement → `QueryAbortedError` (`query_aborted`, `cause` = the signal's
   *   reason) before any connection is borrowed; while waiting for one → rejected at once;
   * - fired mid-statement → rejected at once; the connection is destroyed once the statement has
   *   ended on the server (its server-side time limit ends it; with `DB_QUERY_CANCEL=true` it is
   *   also cancelled there: PostgreSQL CancelRequest, MySQL/MariaDB `KILL QUERY`; not possible on
   *   SQLite and PGlite);
   * - inside `transaction()` the whole transaction is cancelled: it can't commit;
   * - a statement that finished first is returned. Never retried.
   *
   * @example
   * const rows = await Post.query().withSignal(request.signal).get()
   */
  withSignal(signal: AbortSignal): this {
    if (!(signal instanceof AbortSignal))
      throw new TypeError(
        'withSignal() takes an AbortSignal, e.g. request.signal or controller.signal.',
      )
    this.#abort = { ...this.#abort, signal }
    return this
  }

  /**
   * Give this query `ms` milliseconds from now (1 ms to one day; RFC-0014 §3, §4). The deadline
   * cancels it exactly like {@link withSignal} (both can be combined), with `QueryAbortedError`
   * `query_timed_out` (`timedOut: true`). The time left also becomes a server-side limit on each
   * statement: a transaction-local `statement_timeout` for a PostgreSQL tenant read,
   * `MAX_EXECUTION_TIME` on a MySQL `SELECT` and `max_statement_time` on MariaDB (rounded down to
   * a few fixed steps, so a statement may end up to a fifth early, also as `query_timed_out`), plus a
   * client-side bound on MySQL/MariaDB for statements the hint can't reach. None of these ever
   * raises a lower limit already in force (the pool's, the session's or the server's default).
   *
   * @example
   * const total = await Invoice.query().timeout(5_000).sum('amount')
   */
  timeout(ms: number): this {
    this.#abort = { ...this.#abort, deadline: Date.now() + assertTimeout(ms) }
    return this
  }

  /**
   * Lock the rows this query reads until the transaction ends (`SELECT … FOR UPDATE`; RFC-0042
   * W1), so another transaction that locks or writes them waits for this one. Use it to read a
   * row you are about to change based on what you read, and for "count, then insert" caps: lock
   * the **parent** row (`Form.query().where('id', id).lockForUpdate().first()`), then count and
   * insert. Locking the existing child rows would not stop a concurrent insert; keep a unique
   * index as the backstop where one exists.
   *
   * - **Only inside `transaction(…)`:** outside one the read throws `lock_outside_transaction` (a
   *   lock that ends with its own statement protects nothing).
   * - Reads with `get()`, `first()`, `find()`, `exists()` and `selectRows()`; `count()`, the
   *   other aggregates, `paginate()`, `cursorPaginate()`, joined (`belongsToMany`) queries and a
   *   lock inside a `whereHas()` callback throw `lock_unsupported_query`. Relations loaded with
   *   `with()` are separate queries and are **not** locked.
   * - The tenant scope applies as on every read: only the tenant's own rows can be returned.
   * - **Lock by key on MySQL and MariaDB:** InnoDB locks every index record the read scans (and
   *   the gaps between them). Lock by primary key, or by an index that starts with the tenant
   *   column (`(tenant_id, …)`); a condition no such index covers can lock other tenants' rows
   *   until commit (contention only: no data crosses tenants).
   * - **SQLite** has no row locks: the transaction holds the whole database's write lock from its
   *   start (`BEGIN IMMEDIATE`, waiting up to 5 s, or the query's `timeout()`, for another
   *   process, without blocking the event loop), so the locking query must be the transaction's
   *   first and must not start together with other queries; otherwise it throws
   *   `lock_unsupported`. PGlite has a single connection, so the lock is trivially held.
   *
   * @example
   * await db.transaction(async () => {
   *   const form = await Form.query().where('id', formId).lockForUpdate().firstOrFail()
   *   const versions = await FormVersion.query().where('form_id', form.id).count()
   *   if (versions >= 50) throw new Error('version cap reached')
   *   await FormVersion.create({ form_id: form.id, version: versions + 1 })
   * })
   */
  lockForUpdate(): this {
    this.#lock = true
    return this
  }

  /**
   * `UPDATE` the rows this query selects, scoped exactly like `get()` (tenant, soft deletes,
   * global scopes, `wherePolicy()` filters), and return how many rows **matched** (RFC-0042 W1).
   * Because it counts matches, not changes, it is a compare-and-set: on
   * `where('state', 'pending')`, `update({ state: 'sent' })` returns 0 when another worker won,
   * and setting a column to the value it already has still returns 1.
   *
   * - Values are written through the model's casts and column serialisation, exactly like
   *   `save()` (an encrypting cast encrypts, JSON columns serialise). `fillable` does not apply:
   *   this is server-side code choosing its own columns, never request input.
   * - `updated_at` is set from the app clock when the table has timestamps.
   * - It fires **no** model events: a query-level write, like Laravel's query-builder update.
   * - Refused (`OrmUsageError`): no `where` of its own (`update_without_condition`; the tenant
   *   scope doesn't count); the tenant column, the primary key or a time column in `values`
   *   (`update_forbidden_column`); `orderBy`, `limit`, `offset`, `with()`, `withCount()`,
   *   `selectRows()`, `lockForUpdate()`, a join, a `whereHas` that reads the same table, or empty
   *   `values` (`update_unsupported`); an unknown column (`unknown_column`). Without a tenant in a
   *   tenancy app it throws `TenantRequiredError`, like a read.
   * - A 0 is an answer, not an error: re-read and decide, so retries stay idempotent.
   *
   * @example
   * const won = await Delivery.query()
   *   .where('id', id)
   *   .where('state', 'pending')
   *   .update({ state: 'sending' })
   * if (won === 0) return // another worker claimed it
   */
  async update(values: Readonly<Partial<RowOf<TableOf<TClass>>>>): Promise<number> {
    const table = this.#model.table
    const shape = this.#unsupportedUpdateShape()
    if (shape !== undefined) throw updateUnsupported(table, shape)
    if (!hasCondition(this.#where) && !hasCondition(this.#fixed))
      throw updateWithoutCondition(table)
    const record = this.#updateRecord(values)
    const ast = this.#ast([])
    // MySQL refuses an UPDATE whose condition reads the same table (error 1093): one rule for all.
    if (readsTable(ast.where, table))
      throw updateUnsupported(table, 'a whereHas() that reads the same table')
    // The same scope check as a read: the tenant pinned as a top-level AND (unless bypassed with
    // a reason), every subquery scoped, and raw conditions on tenant tables refused.
    assertSelectScoped(ast, this.#tenancy === 'bypassed' ? new Set([this.#alias]) : new Set())
    const connection = this.#model.connection()
    const fragment = markScoped(compileUpdate(table, record, ast.where, connection.grammar, false))
    try {
      return (await this.#send(fragment, touchesScopedTable(ast))).rowsAffected
    } catch (error) {
      throw translateConstraintError(error, table, 'write') ?? error
    }
  }

  /**
   * Read only these columns, as plain, frozen rows instead of models (RFC-0014 §1): no instances,
   * no relations, the same casts as a model's attributes. For lists and charts that need a few
   * columns of many rows. Hidden columns are refused (a plain object would serialise them), and so
   * are `with()` and `withCount()`. Named `selectRows` because Eloquent's `select()` returns
   * partial *models*; that name stays free for the Laravel behaviour.
   *
   * **Never from request input (0.5.0):** the columns must be written in app code, never taken from
   * a request (`?fields=`): readable-field checks (RFC-0014 §3) arrive later, and only hidden
   * columns are refused today.
   *
   * @example
   * const slim = await Post.query().selectRows('id', 'title', 'created_at').latest().limit(50).get()
   * // readonly { id: number; title: string; created_at: Date | null }[]
   */
  selectRows<const TColumns extends readonly ColumnOf<TableOf<TClass>>[]>(
    ...columns: TColumns
  ): QueryBuilder<TClass, Readonly<Pick<RowOf<TableOf<TClass>>, TColumns[number]>>> {
    if (this.#eager.size > 0 || this.#counts.length > 0)
      throw new OrmUsageError(
        'invalid_select',
        "selectRows() can't follow with() or withCount(): plain rows carry no relations.",
      )
    if (columns.length === 0)
      throw new OrmUsageError('invalid_select', 'selectRows() needs at least one column.')
    const names: string[] = []
    for (const column of columns) {
      // Hidden columns answer like missing ones, whoever calls (no oracle).
      this.#requestColumn(column)
      if (!names.includes(column)) names.push(column)
    }
    this.#rowColumns = names
    return this.#retype<Readonly<Pick<RowOf<TableOf<TClass>>, TColumns[number]>>>()
  }

  /**
   * Run the query and return every row as a model.
   *
   * @example
   * const posts = await Post.query().where('status', 'published').get()
   */
  async get(): Promise<TResult[]> {
    if (this.#rowColumns !== undefined)
      return (await this.#plainRows(this.#rowColumns)) as TResult[]
    const fetched = await this.fetchWithRows()
    return this.#asResults(fetched.map((item) => item.model))
  }

  /**
   * The first row, or `undefined`.
   *
   * @example
   * const newest = await Post.query().latest().first()
   */
  async first(): Promise<TResult | undefined> {
    const [row] = await this.clone().limit(1).get()
    return row
  }

  /**
   * The first row, or a {@link ModelNotFoundError} (a 404 in the HTTP layer).
   *
   * @example
   * const post = await Post.query().where('slug', slug).firstOrFail()
   */
  async firstOrFail(): Promise<TResult> {
    const row = await this.first()
    if (row === undefined) throw new ModelNotFoundError(this.#model.table)
    return row
  }

  /**
   * The row with this primary key (within the query's scopes), or `undefined`.
   *
   * @example
   * const post = await Post.query().with('author').find(7)
   */
  async find(key: KeyOf<TClass>): Promise<TResult | undefined> {
    const primaryKey = this.#model.info().primaryKey.name
    const ref = this.#column(primaryKey)
    return this.clone()
      .#push({
        kind: 'compare',
        conjunction: 'and',
        column: ref,
        operator: '=',
        value: this.#bind(ref, key),
      })
      .first()
  }

  /**
   * The row with this primary key, or a {@link ModelNotFoundError}.
   *
   * @example
   * const post = await Post.query().findOrFail(7)
   */
  async findOrFail(key: KeyOf<TClass>): Promise<TResult> {
    const row = await this.find(key)
    if (row === undefined) throw new ModelNotFoundError(this.#model.table, key)
    return row
  }

  /**
   * How many rows match (ignores order, limit and offset).
   *
   * @example
   * const drafts = await Post.query().where('status', 'draft').count()
   */
  async count(column?: ColumnOf<TableOf<TClass>>): Promise<number> {
    this.#refuseLock('count()')
    // count('col') counts non-NULL values of one column (RFC-0014), through the scalar path.
    if (column !== undefined)
      return safeCount(await this.#scalar('count', column), this.#model.table, column)
    const ast: SelectAst = { ...this.#ast([{ kind: 'count', as: 'aggregate' }]), orderBy: [] }
    const { rows } = await this.#run(withoutPaging(ast))
    return Number(rows[0]?.['aggregate'] ?? 0)
  }

  /**
   * The sum of a number column over the matching rows (ignores order, limit and offset, like
   * {@link count}). Integer and decimal sums are **exact decimal text** at the column's scale
   * (`"1250.50"`), so money never rounds through a JavaScript `number`; a `double` column's sum
   * is a `number`. `null` when no row has a value (SQL semantics; write `?? '0'` for Laravel's 0).
   * Scoping is identical to `get()`: tenant, soft deletes and global scopes apply.
   *
   * **Never from request input (0.5.0)**, like every aggregate column: readable-field checks
   * (RFC-0014 §3) arrive later, and only hidden columns are refused today.
   *
   * @example
   * const total = await Project.query().where('name', 'Apollo').sum('budget') // '1250.50' | null
   */
  async sum<TColumn extends SummableColumnOf<TableOf<TClass>>>(
    column: TColumn,
  ): Promise<SumResultOf<TableOf<TClass>, TColumn>> {
    return (await this.#scalar('sum', column)) as SumResultOf<TableOf<TClass>, TColumn>
  }

  /**
   * The average of a number column. For integer and decimal columns it is computed exactly from
   * the database's exact sum and count, with `scale + 4` decimals rounded half away from zero, so
   * every engine returns the identical text (`"312.625000"`); a `double` column gives SQL's `AVG`.
   * `null` when no row has a value. Never from request input (see {@link sum}).
   *
   * @example
   * const average = await Project.query().avg('budget') // '312.625000' | null
   */
  async avg<TColumn extends SummableColumnOf<TableOf<TClass>>>(
    column: TColumn,
  ): Promise<SumResultOf<TableOf<TClass>, TColumn>> {
    return (await this.#scalar('avg', column)) as SumResultOf<TableOf<TClass>, TColumn>
  }

  /**
   * The smallest value of a number, date or timestamp column, read back with the same casts as a
   * row (a `Date` for timestamps, decimal text for decimals). `null` when no row has a value. Text
   * and boolean columns are refused (`not_aggregatable`): text order differs by engine and collation.
   * Never from request input (see {@link sum}).
   *
   * @example
   * const first = await Post.query().min('created_at') // Date | null
   */
  async min<TColumn extends AggregatableColumnOf<TableOf<TClass>>>(
    column: TColumn,
  ): Promise<MinMaxResult<ColumnValue<TableOf<TClass>, TColumn>>> {
    return (await this.#scalar('min', column)) as MinMaxResult<
      ColumnValue<TableOf<TClass>, TColumn>
    >
  }

  /**
   * The largest value of a number, date or timestamp column (see `min()`).
   *
   * @example
   * const latest = await Post.query().max('created_at') // Date | null
   */
  async max<TColumn extends AggregatableColumnOf<TableOf<TClass>>>(
    column: TColumn,
  ): Promise<MinMaxResult<ColumnValue<TableOf<TClass>, TColumn>>> {
    return (await this.#scalar('max', column)) as MinMaxResult<
      ColumnValue<TableOf<TClass>, TColumn>
    >
  }

  /**
   * Grouped aggregates in one statement (RFC-0014): group by columns and UTC time buckets, compute
   * `sum`/`avg`/`min`/`max`/`count` per group, optionally ordered and cut to a top N. Scoped exactly
   * like `get()` (same WHERE and JOIN tree: tenant, soft deletes, global scopes, relation joins).
   * More than `maxGroups` groups are refused with `aggregate_too_many_groups`, never truncated.
   * Without `by` it returns exactly one row, also on an empty set.
   *
   * Refused with `invalid_aggregate`: a builder with `limit`, `offset`, `with()` or `withCount()`
   * ("limit 10" would be ambiguous between rows and groups; use the spec's `limit`), ordering by an
   * exact `avg`, and a `limit` above `maxGroups`. The builder's own `orderBy` is ignored.
   *
   * **Never from request input (0.5.0):** columns, group keys and buckets must be written in app
   * code, never taken from a request (`?groupBy=`, `?bucket=`): readable-field checks (RFC-0014
   * §3) arrive later, and only hidden columns are refused today.
   *
   * @example
   * const rows = await Post.query().aggregate({
   *   by: { day: bucket('created_at', 'day'), status: 'status' },
   *   values: { views: sum('view_count'), posts: count() },
   *   orderBy: [['views', 'desc']],
   *   limit: 10,
   * })
   * // readonly { day: Date; status: 'draft' | 'published'; views: string | number | null; posts: number }[]
   */
  async aggregate<
    TBy extends Readonly<Record<string, GroupSpecOf<TableOf<TClass>>>> = Record<never, never>,
    TValues extends Readonly<Record<string, ValueSpecOf<TableOf<TClass>>>> = Record<never, never>,
  >(
    spec: AggregateSpec<TableOf<TClass>, TBy, TValues>,
    options: AggregateOptions = {},
  ): Promise<readonly AggregateRow<TableOf<TClass>, TBy, TValues>[]> {
    const rows = await this.#aggregate(spec, options)
    return rows as readonly AggregateRow<TableOf<TClass>, TBy, TValues>[]
  }

  /**
   * Does any row match?
   *
   * @example
   * if (await Post.query().where('slug', slug).exists()) { … }
   */
  async exists(): Promise<boolean> {
    return (await this.clone().limit(1).get()).length > 0
  }

  /**
   * One page plus the total row count (for numbered pages).
   *
   * @example
   * const page = await Post.query().latest().paginate(25, 2)
   */
  async paginate(
    perPage: number = this.#model.settings().perPage,
    page = 1,
  ): Promise<Page<TResult>> {
    this.#refuseLock('paginate()')
    assertPageSize(perPage)
    if (!Number.isSafeInteger(page) || page < 1)
      throw new OrmUsageError('invalid_page', `Page numbers start at 1; got ${String(page)}.`)
    const total = await this.count()
    const data = await this.clone()
      .limit(perPage)
      .offset((page - 1) * perPage)
      .get()
    return {
      data,
      total,
      perPage,
      currentPage: page,
      lastPage: Math.max(1, Math.ceil(total / perPage)),
    }
  }

  /**
   * One page by cursor: fast and stable at any depth. Sort columns must be NOT NULL (a NULL
   * would make "rows after this one" ambiguous); the primary key is added as a tie-breaker.
   *
   * @example
   * const first = await Post.query().orderBy('created_at', 'desc').cursorPaginate(20)
   * const second = await Post.query().orderBy('created_at', 'desc').cursorPaginate(20, first.nextCursor ?? undefined)
   */
  async cursorPaginate(
    perPage: number = this.#model.settings().perPage,
    cursor?: string,
  ): Promise<CursorPage<TResult>> {
    this.#refuseLock('cursorPaginate()')
    assertPageSize(perPage)
    if (this.#rowColumns !== undefined)
      throw new OrmUsageError(
        'invalid_select',
        'cursorPaginate() is not available after selectRows() yet: use paginate(), or read models.',
      )
    const orders = this.#cursorOrders()
    const fingerprint = `${this.#model.table}:${orders.map((order) => `${order.column.column}:${order.direction}`).join(',')}`
    const query = this.clone()
    query.#orderBy = orders
    if (cursor !== undefined) {
      const values = decodeCursor(cursor, fingerprint, orders.length)
      query.#fixed.push(this.#seekCondition(orders, values))
    }
    const rows = await query.limit(perPage + 1).get()
    const hasMore = rows.length > perPage
    const data = hasMore ? rows.slice(0, perPage) : rows
    const last = data.at(-1)
    const nextCursor =
      hasMore && last !== undefined
        ? encodeCursor(
            fingerprint,
            orders.map((order) => cursorValue(last, order.column.column)),
          )
        : null
    return { data, perPage, nextCursor }
  }

  /**
   * The SQL this query would run, for debugging. Values stay separate (never inlined).
   *
   * @example
   * Post.query().where('status', 'draft').toSql() // { sql: 'SELECT … WHERE "posts"."status" = $1 …', params: ['draft'] }
   */
  toSql(): RenderedSql {
    const connection = this.#model.connection()
    return connection.grammar.render(this.#compile(this.#ast()))
  }

  /**
   * An independent copy of this query (scopes, relations and all).
   *
   * @example
   * const published = base.clone().where('status', 'published')
   */
  clone(): Builder<TClass, TResult> {
    const copy = new Builder<TClass, TResult>(this.#model, this.#alias)
    copy.#where = [...this.#where]
    copy.#fixed = [...this.#fixed]
    copy.#orderBy = [...this.#orderBy]
    copy.#joins = [...this.#joins]
    copy.#extraSelect = [...this.#extraSelect]
    copy.#limit = this.#limit
    copy.#offset = this.#offset
    copy.#eager = this.#eager
    copy.#counts = [...this.#counts]
    copy.#rowColumns = this.#rowColumns
    copy.#abort = this.#abort
    copy.#withoutScopes = new Set(this.#withoutScopes)
    copy.#trashed = this.#trashed
    copy.#tenancy = this.#tenancy
    copy.#lock = this.#lock
    return copy
  }

  // -------------------------------------------------------------------------------------------
  // For relations (internal API: not part of what app code is meant to call)
  // -------------------------------------------------------------------------------------------

  /**
   * @internal `column = value` compared the way policies compare (ADR-0008): text byte for byte
   * on every engine, so a list constraint (`viewScope`, `indexConstraints`) admits exactly the
   * rows the in-memory `view` check does, also under MySQL's and MariaDB's case- and
   * accent-folding collations. The value is converted like {@link Builder.filter}'s (casts, stored
   * form); a hidden column is refused like there. `null` is not a value here: use `filter(…,
   * 'null', true)`.
   */
  whereExactly(column: string, operand: string | number | boolean): this {
    const ref = this.#requestColumn(column)
    this.#where.push({
      kind: 'compare',
      conjunction: 'and',
      column: ref,
      operator: '=',
      value: this.#bind(ref, operand),
      exactKind: fieldKindOf(this.#definition(ref.column)),
    })
    return this
  }

  /** @internal Add a prepared condition node that the query's own conditions can't OR away. */
  addCondition(node: WhereNode): void {
    this.#fixed.push(node)
  }

  /** @internal Add an inner join (belongsToMany's pivot table). */
  addJoin(join: JoinNode): void {
    this.#joins.push(join)
  }

  /** @internal Order by a prepared column (the pivot key, for a capped include). */
  addOrder(order: OrderNode): void {
    this.#orderBy.push(order)
  }

  /** @internal Select an extra column alongside the model's own (the pivot key). */
  addSelect(item: SelectItem): void {
    this.#extraSelect.push(item)
  }

  /** @internal Run a stored constraint callback against this builder. */
  applyConstraint(constrain: StoredCallback | undefined): void {
    if (constrain !== undefined) Reflect.apply(constrain, undefined, [this])
  }

  /**
   * @internal This query as a correlated subquery (scopes applied, no paging or ordering). A
   * subquery (whereHas() and its kin) never locks on its own, so `lockForUpdate()` inside the
   * callback is refused rather than silently ignored.
   */
  subqueryAst(select: readonly SelectItem[]): SelectAst {
    this.#refuseLock('a relation subquery (inside a whereHas() callback)')
    return withoutPaging({ ...this.#ast(select), orderBy: [] })
  }

  /** @internal Run the query and keep each raw row next to its model (for pivot keys). */
  async fetchWithRows(): Promise<{ readonly model: ModelBase; readonly row: Row }[]> {
    const { rows } = await this.#run(this.#readAst(), this.#lock)
    // Models that arrive together are remembered as "from a list", for lazy-loading detection.
    const fromList = rows.length > 1
    const fetched = rows.map((row) => ({ model: this.#hydrate(row, fromList), row }))
    // Eager loads run on their own relation builders; they inherit this query's signal and
    // deadline (RFC-0014 §4), so one withSignal() covers the whole read.
    await this.#underBypass('with()', () =>
      withInheritedAbort(effectiveAbort(this.#abort), () =>
        loadRelations(
          fetched.map((item) => item.model),
          this.#eager,
        ),
      ),
    )
    return fetched
  }

  // -------------------------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------------------------

  /**
   * The AST of a row read (`get()` and friends): {@link #ast}, plus `FOR UPDATE` when
   * `lockForUpdate()` was called. Checks the lock's rules first (RFC-0042 W1): no joins, and only
   * inside a transaction.
   */
  #readAst(): SelectAst {
    const ast = this.#ast()
    if (!this.#lock) return ast
    if (this.#joins.length > 0) throw lockUnsupportedQuery(this.#model.table, 'a join')
    if (!this.#model.connection().inTransaction())
      throw new OrmUsageError(
        'lock_outside_transaction',
        `lockForUpdate() on "${this.#model.table}" only works inside transaction(…): a lock that ends with its own statement protects nothing. Wrap the read and the writes that depend on it in db.transaction(async () => { … }).`,
      )
    return { ...ast, lock: 'update' }
  }

  /** Throw `lock_unsupported_query` when `lockForUpdate()` meets a query that can't lock. */
  #refuseLock(what: string): void {
    if (this.#lock) throw lockUnsupportedQuery(this.#model.table, what)
  }

  /** The first builder shape an UPDATE can't take, named for the error; `undefined` when fine. */
  #unsupportedUpdateShape(): string | undefined {
    if (this.#alias !== this.#model.table) return 'a table alias (a relation subquery)'
    if (this.#orderBy.length > 0) return 'orderBy() / latest()'
    if (this.#limit !== undefined) return 'limit()'
    if (this.#offset !== undefined) return 'offset()'
    if (this.#eager.size > 0) return 'with()'
    if (this.#counts.length > 0) return 'withCount()'
    if (this.#joins.length > 0 || this.#extraSelect.length > 0) return 'a join'
    if (this.#rowColumns !== undefined) return 'selectRows()'
    if (this.#lock) return 'lockForUpdate() (an UPDATE locks the rows it changes by itself)'
    return undefined
  }

  /**
   * `update()` values → database values, exactly as `save()` writes them (model cast, then the
   * column's serialisation), plus `updated_at` from the app clock. Refuses empty values, unknown
   * columns and the columns the ORM owns.
   */
  #updateRecord(values: unknown): Record<string, unknown> {
    const table = this.#model.table
    if (typeof values !== 'object' || values === null || Array.isArray(values))
      throw updateWithoutValues(table)
    const info = this.#model.info()
    const dialect = this.#model.connection().grammar.dialect
    const casts = this.#model.settings().casts
    const owned = { primaryKey: info.primaryKey.name, tenantColumn: tenantColumn() }
    const record: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(values)) {
      // `undefined` means "not given", as in save(); null is a value (and NOT NULL is checked).
      if (value === undefined) continue
      const column = this.#definition(name)
      assertUpdatableColumn(table, name, owned)
      const cast = casts.get(name)
      const modelValue =
        cast === undefined || value === null ? value : applyCast(table, name, cast, value)
      record[name] = toDatabase(table, column, modelValue, dialect)
    }
    if (Object.keys(record).length === 0) throw updateWithoutValues(table)
    const updatedAt = info.columns.get('updated_at')
    if (info.timestamps && updatedAt !== undefined)
      record['updated_at'] = toDatabase(table, updatedAt, ormNow(), dialect)
    return record
  }

  #hydrate(row: Row, fromList: boolean): ModelBase {
    const model = this.#model.hydrate(row, fromList)
    for (const { name } of this.#counts) {
      // COUNT(*) comes back as number, bigint or numeric string depending on the engine.
      setLoaded(model, `${name}_count`, Number(row[`${name}_count`] ?? 0))
    }
    return model
  }

  /**
   * Run one scalar aggregate through the single AST path (`#ast` → `#compile`), so it is scoped
   * exactly like `get()`. Hidden columns answer like missing ones (no oracle, RFC-0014 §3).
   */
  async #scalar(fn: AggregateFunction, name: string): Promise<unknown> {
    this.#refuseLock(`${fn}()`)
    const ref = this.#requestColumn(name)
    const column = this.#definition(name)
    const connection = this.#model.connection()
    const dialect = connection.grammar.dialect
    const plan = planAggregate(this.#model.table, column, fn, dialect)
    const items: SelectItem[] = []
    if (plan.mode === 'exact') {
      items.push({
        kind: 'aggregate',
        fn: 'sum',
        column: ref,
        asText: true,
        ...(plan.scaleFactor === undefined ? {} : { scaleFactor: plan.scaleFactor }),
        as: 'aggregate',
      })
      // The exact average divides in JS, so it needs the non-NULL count too.
      if (fn === 'avg')
        items.push({
          kind: 'aggregate',
          fn: 'count',
          column: ref,
          asText: false,
          as: 'aggregate_count',
        })
    } else {
      items.push({ kind: 'aggregate', fn, column: ref, asText: false, as: 'aggregate' })
    }
    const ast: SelectAst = withoutPaging({ ...this.#ast(items), orderBy: [] })
    let rows: readonly Row[]
    try {
      rows = (await this.#run(ast)).rows
    } catch (error) {
      if (isAggregateOverflow(error, dialect))
        throw new AggregateOutOfRangeError(
          this.#model.table,
          name,
          'the database reported an overflow.',
        )
      throw error
    }
    const raw = rows[0]?.['aggregate']
    switch (plan.mode) {
      case 'count':
        return raw
      case 'double':
        return doubleValue(raw)
      case 'value':
        return this.#readColumn(column, raw)
      case 'exact': {
        const sum = exactSum(raw, plan.scale, plan.scaleFactor !== undefined)
        if (fn !== 'avg') return sum
        const count = safeCount(rows[0]?.['aggregate_count'], this.#model.table, name)
        return exactAverage(sum, count, plan.scale)
      }
    }
  }

  async #aggregate(
    spec: {
      readonly by?: Readonly<Record<string, unknown>>
      readonly values: Readonly<Record<string, unknown>>
      readonly orderBy?: readonly (readonly [string, string])[]
      readonly limit?: number
    },
    options: AggregateOptions,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    this.#refuseLock('aggregate()')
    const table = this.#model.table
    if (this.#limit !== undefined || this.#offset !== undefined)
      throw invalidAggregate(
        'aggregate() can\'t follow limit() or offset(): pass the spec\'s own "limit" for a top N.',
      )
    if (this.#rowColumns !== undefined)
      throw invalidAggregate("aggregate() can't follow selectRows(): it returns groups, not rows.")
    if (this.#eager.size > 0 || this.#counts.length > 0)
      throw invalidAggregate(
        "aggregate() can't follow with() or withCount(): it returns groups, not models.",
      )
    if (
      typeof spec !== 'object' ||
      spec === null ||
      typeof spec.values !== 'object' ||
      spec.values === null
    )
      throw invalidAggregate(
        'aggregate() needs a spec with "values", e.g. { values: { n: count() } }.',
      )
    const dialect = this.#model.connection().grammar.dialect
    const maxGroups = options.maxGroups ?? ormConfig().maxAggregateGroups
    if (!Number.isSafeInteger(maxGroups) || maxGroups < 1 || maxGroups > MAX_AGGREGATE_GROUPS)
      throw invalidAggregate(
        `maxGroups must be a whole number from 1 to 1,000,000; got ${String(maxGroups)}.`,
      )
    const seen = new Set<string>()
    const select: SelectItem[] = []
    const groupBy: GroupKeyNode[] = []
    const readers: ((row: Row) => unknown)[] = []
    const aliases: string[] = []
    /** Each alias → its ORDER BY expression, or a reason it can't be ordered by. */
    const orderable = new Map<string, AggregateOrderNode['expression'] | string>()

    for (const [alias, key] of Object.entries(spec.by ?? {})) {
      assertResultAlias(alias, seen)
      const { node, read } = this.#groupKey(key)
      select.push({ kind: 'groupKey', key: node, as: alias })
      groupBy.push(node)
      orderable.set(alias, node)
      aliases.push(alias)
      readers.push((row) => read(row[alias]))
    }
    const keyAliases = [...aliases]
    const entries = Object.entries(spec.values)
    if (entries.length === 0)
      throw invalidAggregate('aggregate() needs at least one entry in "values".')
    for (const [alias, value] of entries) {
      assertResultAlias(alias, seen)
      aliases.push(alias)
      if (!isValueSpec(value))
        throw invalidAggregate(`"${alias}" must be an aggregate such as sum('amount') or count().`)
      if (value.fn === 'count' && value.column === undefined) {
        select.push({ kind: 'count', as: alias })
        orderable.set(alias, { kind: 'countAll' })
        readers.push((row) => safeCount(row[alias], table, '*'))
        continue
      }
      if (typeof value.column !== 'string')
        throw invalidAggregate(`"${alias}" needs a column name.`)
      const name = value.column
      const ref = this.#requestColumn(name)
      const column = this.#definition(name)
      const plan = planAggregate(table, column, value.fn, dialect)
      if (plan.mode === 'exact') {
        const item: AggregateItem = {
          kind: 'aggregate',
          fn: 'sum',
          column: ref,
          asText: true,
          ...(plan.scaleFactor === undefined ? {} : { scaleFactor: plan.scaleFactor }),
          as: alias,
        }
        select.push(item)
        const scaled = plan.scaleFactor !== undefined
        if (value.fn === 'avg') {
          // Helper alias with "__": user aliases can't contain a double underscore.
          const countAlias = `${alias}__count`
          select.push({
            kind: 'aggregate',
            fn: 'count',
            column: ref,
            asText: false,
            as: countAlias,
          })
          orderable.set(
            alias,
            `ordering by an exact avg ("${alias}") isn't supported; fetch the groups without limit and sort them in JS.`,
          )
          readers.push((row) =>
            exactAverage(
              exactSum(row[alias], plan.scale, scaled),
              safeCount(row[countAlias], table, name),
              plan.scale,
            ),
          )
        } else {
          orderable.set(alias, item)
          readers.push((row) => exactSum(row[alias], plan.scale, scaled))
        }
        continue
      }
      const item: AggregateItem = {
        kind: 'aggregate',
        fn: value.fn,
        column: ref,
        asText: false,
        as: alias,
      }
      select.push(item)
      orderable.set(alias, item)
      readers.push(
        plan.mode === 'count'
          ? (row) => safeCount(row[alias], table, name)
          : plan.mode === 'double'
            ? (row) => doubleValue(row[alias])
            : (row) => this.#readColumn(column, row[alias]),
      )
    }

    const grouped = groupBy.length > 0
    let limit: number | undefined
    if (spec.limit !== undefined) {
      if (!grouped)
        throw invalidAggregate('A "limit" needs "by": an aggregate without groups is one row.')
      limit = assertCount('limit', spec.limit)
      if (limit > maxGroups)
        throw invalidAggregate(
          `"limit" (${String(limit)}) can't exceed maxGroups (${String(maxGroups)}).`,
        )
    }
    const aggregateOrder: AggregateOrderNode[] = []
    const ordered = new Set<string>()
    if (!grouped && (spec.orderBy?.length ?? 0) > 0)
      throw invalidAggregate('An "orderBy" needs "by": an aggregate without groups is one row.')
    for (const term of spec.orderBy ?? []) {
      const [alias, direction] = Array.isArray(term) ? term : []
      const expression = typeof alias === 'string' ? orderable.get(alias) : undefined
      if (expression === undefined || typeof alias !== 'string')
        throw invalidAggregate(`orderBy names "${String(alias)}", which is not a by or values key.`)
      if (typeof expression === 'string') throw invalidAggregate(expression)
      if (direction !== 'asc' && direction !== 'desc')
        throw invalidAggregate(
          `An orderBy direction is "asc" or "desc"; got "${String(direction)}".`,
        )
      if (ordered.has(alias)) continue
      ordered.add(alias)
      aggregateOrder.push({
        expression,
        direction,
        ...(keyAliases.includes(alias) ? { alias } : {}),
      })
    }
    // Default order and tie-breaks: every by key ascending, NULLs last.
    for (const alias of keyAliases) {
      const expression = orderable.get(alias)
      if (ordered.has(alias) || expression === undefined || typeof expression === 'string') continue
      aggregateOrder.push({ expression, direction: 'asc', alias })
    }
    const base = withoutPaging({ ...this.#ast(select), orderBy: [] })
    const ast: SelectAst = grouped
      ? { ...base, groupBy, aggregateOrder, limit: limit ?? maxGroups + 1 }
      : base
    let rows: readonly Row[]
    try {
      rows = (await this.#run(ast)).rows
    } catch (error) {
      if (isAggregateOverflow(error, dialect))
        throw new AggregateOutOfRangeError(
          table,
          aliases.join(', '),
          'the database reported an overflow.',
        )
      throw error
    }
    if (grouped && limit === undefined && rows.length > maxGroups)
      throw new AggregateTooManyGroupsError(table, maxGroups)
    return rows.map((row) =>
      Object.freeze(
        Object.fromEntries(aliases.map((alias, index) => [alias, readers[index]?.(row)])),
      ),
    )
  }

  /** `selectRows()`: run the query and return frozen plain rows, read with the model's casts. */
  async #plainRows(columns: readonly string[]): Promise<Readonly<Record<string, unknown>>[]> {
    const { rows } = await this.#run(this.#readAst(), this.#lock)
    const definitions = columns.map((name) => [name, this.#definition(name)] as const)
    return rows.map((row) =>
      Object.freeze(
        Object.fromEntries(
          definitions.map(([name, column]) => [name, this.#readColumn(column, row[name])]),
        ),
      ),
    )
  }

  /** A stored value as the model would expose it: the row cast, then the model's own cast. */
  #readColumn(column: ColumnDef, raw: unknown): unknown {
    const stored = fromDatabase(column, raw, this.#model.connection().grammar.dialect)
    const cast = this.#model.settings().casts.get(column.name)
    return cast === undefined || stored === null ? stored : cast.get(stored)
  }

  #refuseWithRows(what: string): void {
    if (this.#rowColumns !== undefined)
      throw new OrmUsageError(
        'invalid_select',
        `${what} can't follow selectRows(): plain rows carry no relations.`,
      )
  }

  /** One `by` entry: a plain column of a groupable kind, or a validated bucket. */
  #groupKey(key: unknown): { node: GroupKeyNode; read: (raw: unknown) => unknown } {
    const table = this.#model.table
    if (typeof key === 'string') {
      const ref = this.#requestColumn(key)
      const column = this.#definition(key)
      if (!GROUPABLE_KINDS.has(column.kind))
        throw new OrmUsageError(
          'not_aggregatable',
          `${table}.${key} is a ${column.kind} column and can't be a group key. Group by enum, boolean, string, id, number or date columns; use bucket() for timestamps.`,
        )
      return {
        node: { kind: 'column', column: ref },
        read: (raw) => this.#readColumn(column, raw),
      }
    }
    if (!isBucketSpec(key))
      throw invalidAggregate('A "by" entry is a column name or bucket(column, unit).')
    if (!BUCKET_UNITS.has(key.unit))
      throw new OrmUsageError(
        'invalid_bucket',
        `"${String(key.unit).slice(0, 20)}" is not a bucket unit. Use "hour", "day", "week" or "month".`,
      )
    if (key.timeZone !== 'UTC')
      throw new OrmUsageError(
        'invalid_bucket',
        'Buckets are computed in UTC only for now; pass { timeZone: "UTC" } (named time zones are planned).',
      )
    const ref = this.#requestColumn(key.column)
    const column = this.#definition(key.column)
    const unit = key.unit as BucketUnit
    if (column.kind !== 'timestamp' && column.kind !== 'date')
      throw new OrmUsageError(
        'invalid_bucket',
        `bucket() needs a timestamp or date column; ${table}.${key.column} is a ${column.kind} column.`,
      )
    if (column.kind === 'date' && unit === 'hour')
      throw new OrmUsageError(
        'invalid_bucket',
        `${table}.${key.column} is a date column, which has no hours. Use "day", "week" or "month".`,
      )
    const source = column.kind
    return {
      node: { kind: 'bucket', column: ref, unit, source },
      read: (raw) => readBucket(raw, unit, source),
    }
  }

  #push(node: WhereNode): this {
    this.#where.push(node)
    return this
  }

  /** The one place runtime models meet the static result type (the types describe these objects). */
  #asResults(models: readonly ModelBase[]): TResult[] {
    return models as unknown as TResult[]
  }

  /** Change the result type after `with`/`withCount` (same object, richer rows). */
  #retype<TNext>(): QueryBuilder<TClass, TNext> {
    return this as unknown as QueryBuilder<TClass, TNext>
  }

  #conditionFrom(conjunction: Conjunction, args: readonly unknown[]): WhereNode {
    const [first, second, third] = args
    if (typeof first === 'function') {
      const group = new Builder<TClass, TResult>(this.#model, this.#alias)
      Reflect.apply(first, undefined, [group])
      // A group keeps only its conditions: a lock set inside it would be silently dropped.
      group.#refuseLock('a where() group callback (call lockForUpdate() on the query itself)')
      return { kind: 'group', conjunction, nodes: group.#where }
    }
    if (typeof first !== 'string')
      throw new OrmUsageError(
        'invalid_where',
        'where() takes a column name, or a function that groups conditions.',
      )
    const ref = this.#column(first)
    const operator = args.length >= 3 ? parseOperator(second) : '='
    const raw = args.length >= 3 ? third : second
    return {
      kind: 'compare',
      conjunction,
      column: ref,
      operator,
      value: raw === null ? null : this.#bind(ref, raw),
    }
  }

  /** Check a column name against the snapshot and qualify it with this query's alias. */
  #column(name: string): ColumnRef {
    if (!this.#model.info().columns.has(name))
      throw unknownColumn(this.#model.table, name, this.#visibleColumns())
    return { alias: this.#alias, column: name }
  }

  /**
   * A column named by a request (`search`, `filter`, `sort`): a hidden column answers exactly like
   * one that doesn't exist. Filtering, sorting or searching on it is an oracle even when it is never
   * returned (`filter[password][startsWith]=a`, one character at a time; security review F-03/F-13).
   */
  #requestColumn(name: string): ColumnRef {
    if (this.#model.settings().hidden.has(name))
      throw unknownColumn(this.#model.table, name, this.#visibleColumns())
    return this.#column(name)
  }

  /** Column names that may appear in hints: never a hidden one. */
  #visibleColumns(): string[] {
    const hidden = this.#model.settings().hidden
    return [...this.#model.info().columns.keys()].filter((column) => !hidden.has(column))
  }

  /** Convert a value to its stored form (booleans, dates, decimals…), so comparisons match. */
  #bind(ref: ColumnRef, value: unknown): unknown {
    const column = this.#definition(ref.column)
    // Compare in the stored form: a model cast (e.g. email normalisation) applies to the value
    // too, so 'ADMIN@x' finds the row stored as 'admin@x' and never a look-alike.
    const cast = this.#model.settings().casts.get(ref.column)
    const stored =
      cast === undefined ? value : applyCast(this.#model.table, ref.column, cast, value)
    // `nullable: true` here: a NULL comparison was handled before binding; never fail on it.
    return toDatabase(
      this.#model.table,
      { ...column, nullable: true },
      stored,
      this.#model.connection().grammar.dialect,
    )
  }

  /** {@link #bind}, or `undefined` when the value doesn't fit the column (a word for an id). */
  #bindIfValid(ref: ColumnRef, value: unknown): unknown {
    try {
      return this.#bind(ref, value)
    } catch (error) {
      if (error instanceof CastError) return undefined
      throw error
    }
  }

  #definition(name: string): ColumnDef {
    const column = this.#model.info().columns.get(name)
    if (column === undefined) throw unknownColumn(this.#model.table, name, this.#visibleColumns())
    return column
  }

  #containsFragment(ref: ColumnRef, needle: string): SqlFragment {
    const grammar = this.#model.connection().grammar
    // Fold both sides to lower case so matching is case-insensitive on every engine and collation.
    // foldedText casts first on PostgreSQL, where lower() takes text only (uuid columns, A-03).
    const haystack = foldedText(grammar, columnSql(ref))
    return markScoped(
      concat(grammar.position(haystack, grammar.textParameter(needle.toLowerCase())), text(' > 0')),
    )
  }

  #defaultTimestamp(): ColumnOf<TableOf<TClass>> {
    const info = this.#model.info()
    if (!info.columns.has('created_at')) {
      throw new OrmUsageError(
        'no_timestamps',
        `"${this.#model.table}" has no created_at column; pass the column to sort by, e.g. latest('id').`,
      )
    }
    return toColumnName<TClass>('created_at')
  }

  #addEagerPath(path: string, constrain: StoredCallback | undefined): void {
    const names = path.split('.')
    // Resolve the first level now, so a typo fails at with() with a suggestion.
    const [head] = names
    if (head === undefined || head === '')
      throw new OrmUsageError('invalid_relation_path', `"${path}" is not a relation path.`)
    this.#model.relation(head)
    let level = this.#eager
    names.forEach((name, index) => {
      let node = level.get(name)
      if (node === undefined) {
        node = { constrain: undefined, children: new Map() }
        level.set(name, node)
      }
      // A constraint applies to the last relation in the path.
      if (index === names.length - 1 && constrain !== undefined) node.constrain = constrain
      level = node.children
    })
  }

  #installScopes(): void {
    for (const [name, scope] of this.#model.settings().scopes) {
      Object.defineProperty(this, name, {
        enumerable: false,
        value: (...args: readonly unknown[]) => {
          Reflect.apply(scope, undefined, [this, ...args])
          return this
        },
      })
    }
  }

  /** Conditions the model always adds: tenant, soft deletes, its own global scopes. */
  #scopeConditions(): WhereNode[] {
    const info = this.#model.info()
    const conditions: WhereNode[] = []
    if (this.#tenancy === 'scoped') {
      // Throws for "no active tenant" and for tables tenancy cannot protect (fail closed).
      const tenant = tenantCondition(this.#model.table, this.#alias)
      if (tenant !== undefined) conditions.push(tenant)
    }
    if (info.softDeletes && this.#trashed !== 'with') {
      conditions.push({
        kind: 'null',
        conjunction: 'and',
        column: { alias: this.#alias, column: 'deleted_at' },
        negated: this.#trashed === 'only',
      })
    }
    for (const [name, scope] of this.#model.settings().globalScopes) {
      if (this.#withoutScopes.has(name)) continue
      const group = new Builder<TClass, TResult>(this.#model, this.#alias)
      Reflect.apply(scope, undefined, [group])
      group.#refuseLock(`the global scope "${name}" (a scope adds conditions only)`)
      conditions.push({ kind: 'group', conjunction: 'and', nodes: group.#where })
    }
    return conditions
  }

  #ast(select?: readonly SelectItem[]): SelectAst {
    const scopes = this.#scopeConditions()
    // The developer's conditions go in parentheses before the framework's own conditions and the
    // scopes are AND-ed on (see the header).
    const own: WhereNode[] =
      this.#where.length > 0 && scopes.length + this.#fixed.length > 0
        ? [{ kind: 'group', conjunction: 'and', nodes: this.#where }]
        : this.#where
    const counts: SelectItem[] = this.#counts.map(({ name, constrain }) => ({
      kind: 'subquery',
      query: this.#underBypass(`withCount('${name}')`, () =>
        this.#model
          .relation(name)
          .subquery(this.#alias, `${this.#alias}__${name}_count`, constrain, 'count'),
      ),
      as: `${name}_count`,
    }))
    return {
      table: this.#model.table,
      alias: this.#alias,
      select:
        select ??
        (this.#rowColumns === undefined
          ? [{ kind: 'all', alias: this.#alias }, ...this.#extraSelect, ...counts]
          : this.#rowColumns.map((column) => ({
              kind: 'column' as const,
              column: { alias: this.#alias, column },
              as: column,
            }))),
      joins: this.#joins,
      where: [...this.#fixed, ...own, ...scopes],
      orderBy: this.#orderBy,
      ...(this.#limit === undefined ? {} : { limit: this.#limit }),
      ...(this.#offset === undefined ? {} : { offset: this.#offset }),
    }
  }

  /**
   * Send one compiled statement: the single place every statement of this builder goes through.
   * Tenant statements tell the connection their tenant, so Postgres can set it for RLS; the
   * cancellation state becomes the statement's signal (RFC-0014 §4), checked here first (rule 1),
   * and an abort reported by the connection is re-thrown naming this query's table.
   */
  async #send(
    fragment: SqlFragment,
    touchesTenantTable: boolean,
    lock = false,
  ): Promise<QueryResult> {
    const table = this.#model.table
    const { signal, timeoutMs } = statementSignal(effectiveAbort(this.#abort), table)
    const tenant = currentTenant()
    const options: RunOptions = {
      ...(touchesTenantTable && tenant !== undefined ? { tenantId: tenant } : {}),
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(lock ? { lock: true } : {}),
    }
    try {
      return await this.#model.connection().run(fragment, options)
    } catch (error) {
      if (error instanceof QueryAbortedError)
        throw new QueryAbortedError(table, error.timedOut, error.cause)
      throw error
    }
  }

  /**
   * Check, compile and send one SELECT tree. The tenant goes with it when ANY table in the tree is
   * tenant-scoped, not only this builder's own: a global model's query that joins a tenant pivot
   * or counts tenant rows needs it for PostgreSQL's RLS (framework#130, `touchesScopedTable`).
   */
  #run(ast: SelectAst, lock = false): Promise<QueryResult> {
    return this.#send(this.#compile(ast), touchesScopedTable(ast), lock)
  }

  /**
   * The single exit to SQL: check every tenant reference in the tree, then compile. What the tree
   * crosses on purpose (`unsafeWithoutTenancy`, `unsafeRaw` conditions) is marked, so the
   * connection refuses it where row-level security would silently hide the rows (framework#188).
   */
  #compile(ast: SelectAst): SqlFragment {
    const bypass: ReadonlySet<string> =
      this.#tenancy === 'bypassed' ? new Set([this.#alias]) : new Set()
    assertSelectScoped(ast, bypass)
    const fragment = markScoped(compileSelect(ast, this.#model.connection().grammar))
    return markCrossTenant(fragment, crossTenantTables(ast, bypass))
  }

  /**
   * Build or run relation work (`via`) of a bypassed query: a tenant table it reaches still needs
   * a tenant, and the error says the bypass stops at this query's own table instead of suggesting
   * the bypass again. Returns whatever `work` returns (a subquery, or the eager-load promise).
   */
  #underBypass<T>(via: string, work: () => T): T {
    if (this.#tenancy !== 'bypassed') return work()
    const explain = (error: unknown): never => {
      if (error instanceof TenantRequiredError)
        throw new TenantBypassRelationError(this.#model.table, via, error.table)
      throw error
    }
    try {
      const result = work()
      return result instanceof Promise ? (result.catch(explain) as T) : result
    } catch (error) {
      return explain(error)
    }
  }

  #cursorOrders(): OrderNode[] {
    const primaryKey = this.#model.info().primaryKey.name
    const orders: OrderNode[] =
      this.#orderBy.length > 0
        ? [...this.#orderBy]
        : [{ column: this.#column(primaryKey), direction: 'asc' }]
    const last = orders.at(-1)
    if (!orders.some((order) => order.column.column === primaryKey)) {
      // The primary key breaks ties, so rows with equal sort values are never skipped or repeated.
      orders.push({ column: this.#column(primaryKey), direction: last?.direction ?? 'asc' })
    }
    const hidden = this.#model.settings().hidden
    for (const order of orders) {
      // The cursor carries the last row's sort values to the client: a hidden column there would
      // hand out its value (a password hash, a token) in every nextCursor.
      if (hidden.has(order.column.column)) {
        throw new OrmUsageError(
          'cursor_hidden_column',
          `cursorPaginate() can't sort by "${order.column.column}": it is hidden, and the page cursor would reveal its values. Sort by a visible column, or use paginate().`,
        )
      }
      if (this.#definition(order.column.column).nullable) {
        throw new OrmUsageError(
          'cursor_nullable_column',
          `cursorPaginate() can't sort by "${order.column.column}" because it can be NULL. Sort by a NOT NULL column, or use paginate().`,
        )
      }
    }
    return orders
  }

  /** `(a > x) OR (a = x AND b > y) OR …`: the rows after the cursor, for any mix of directions. */
  #seekCondition(orders: readonly OrderNode[], values: readonly CursorValue[]): WhereNode {
    const branches: WhereNode[] = orders.map((order, index) => {
      const equalities: WhereNode[] = orders.slice(0, index).map((previous, previousIndex) => ({
        kind: 'compare',
        conjunction: 'and',
        column: previous.column,
        operator: '=',
        value: this.#bind(previous.column, values[previousIndex]),
      }))
      const step: WhereNode = {
        kind: 'compare',
        conjunction: 'and',
        column: order.column,
        operator: order.direction === 'desc' ? '<' : '>',
        value: this.#bind(order.column, values[index]),
      }
      return { kind: 'group', conjunction: 'or', nodes: [...equalities, step] }
    })
    return { kind: 'group', conjunction: 'and', nodes: branches }
  }
}

/**
 * Load relation trees for models that are already in memory: one query per relation level.
 *
 * @example
 * await loadRelations(posts, parseRelationPaths(['author', 'tags']))
 */
export async function loadRelations(models: readonly ModelBase[], tree: EagerTree): Promise<void> {
  const [first] = models
  if (first === undefined) return
  const runtime = first.runtime()
  for (const [name, node] of tree) {
    const loaded = await runtime.relation(name).eagerLoad(models, name, node.constrain)
    if (node.children.size > 0) await loadRelations(loaded, node.children)
  }
}

/**
 * Turn `['author', 'posts.tags']` into an eager-loading tree.
 *
 * @example
 * parseRelationPaths(['posts.tags']).get('posts')?.children.has('tags') // true
 */
export function parseRelationPaths(paths: readonly string[]): EagerTree {
  const tree: EagerTree = new Map()
  for (const path of paths) {
    let level = tree
    for (const name of path.split('.')) {
      let node = level.get(name)
      if (node === undefined) {
        node = { constrain: undefined, children: new Map() }
        level.set(name, node)
      }
      level = node.children
    }
  }
  return tree
}

function parseOperator(raw: unknown): CompareOperator {
  if (typeof raw === 'string' && OPERATORS.has(raw)) return toOperator(raw)
  throw new OrmUsageError(
    'invalid_operator',
    `${JSON.stringify(raw)} is not a supported operator. Use one of: ${[...OPERATORS].join(' ')}. For text search use whereRaw with the sql tag.`,
  )
}

/** Narrow a string already checked against {@link OPERATORS}. */
function toOperator(raw: string): CompareOperator {
  switch (raw) {
    case '!=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return raw
    default:
      return '='
  }
}

/** A column name the code has checked exists, retyped for the builder's column parameter. */
function toColumnName<TClass extends AnyModelClass>(name: string): ColumnOf<TableOf<TClass>> {
  return name as ColumnOf<TableOf<TClass>>
}

function withoutPaging(ast: SelectAst): SelectAst {
  const { limit: _limit, offset: _offset, ...rest } = ast
  return rest
}

/** One statement per list: refuse lists longer than `maxInValues` before any SQL is built. */
function assertInSize(column: string, size: number): void {
  const max = ormConfig().maxInValues
  if (size > max) {
    throw new OrmUsageError(
      'too_many_values',
      `An "in" list on "${column}" may hold at most ${max} values; got ${size}. Split the work into smaller lists, or raise the limit with configureOrm({ maxInValues }).`,
    )
  }
}

/** Search and text filters bind the text as-is (not through a column cast): refuse a lone surrogate there too. */
/** Request text matched with contains / starts-with / search: bounded, like every request input. */
function assertSearchText(text: string): void {
  if (text.length > MAX_SEARCH_LENGTH)
    throw new OrmUsageError(
      'search_too_long',
      `Search text is limited to ${MAX_SEARCH_LENGTH} characters.`,
    )
}

function assertWellFormed(table: string, column: string, text: string): void {
  if (!text.isWellFormed())
    throw new CastError(table, column, 'the text contains malformed Unicode (a lone surrogate)')
}

function assertCount(what: string, count: number): number {
  if (!Number.isSafeInteger(count) || count < 0)
    throw new OrmUsageError(
      'invalid_count',
      `${what}() needs a whole number of 0 or more; got ${String(count)}.`,
    )
  return count
}

function assertPageSize(perPage: number): void {
  const max = ormConfig().maxPerPage
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > max) {
    throw new OrmUsageError(
      'invalid_page_size',
      `Page size must be between 1 and ${max}; got ${String(perPage)}. Raise the limit with configureOrm({ maxPerPage }).`,
    )
  }
}

function unknownColumn(table: string, name: string, columns: Iterable<string>): OrmUsageError {
  const suggestion = closest(name, columns)
  const hint = suggestion === undefined ? '' : ` Did you mean "${suggestion}"?`
  return new OrmUsageError(
    'unknown_column',
    `"${table}" has no column "${name}".${hint} Columns come from your migrations.`,
  )
}

/** A row's sort value in cursor form (dates as ISO strings). */
function cursorValue(model: unknown, column: string): CursorValue {
  const value: unknown =
    typeof model === 'object' && model !== null ? Reflect.get(model, column) : undefined
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value
  throw new CastError(
    'cursor',
    column,
    'only text, numbers, booleans and dates can be cursor columns',
  )
}
