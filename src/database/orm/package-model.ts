/**
 * Model classes for tables a package owns, without the app's generated types (RFC-0029 §10).
 *
 * **Why:** `Model(table)` is typed against the app's `TableRegistry`, which a package can't see and
 * must not augment (the app's generated types declare the package's tables too, and two
 * declarations would clash). So comments, tags, privacy and activity-log each cast
 * `Model as unknown as UntypedModel` and described the members they call: a cast per package,
 * against an engineering standard that forbids casts. `packageModel(table)` is the one audited
 * cast, in the framework, with the whole surface described once.
 *
 * **What stays the same:** the class is the real ORM's (`Model(table, options)` at runtime), so
 * everything the ORM enforces still applies: the tenant guard, unknown-option checks, identifier
 * checks, events, soft deletes, transactions and aggregates. The only thing lost is compile-time
 * column checking, which the package's own tests cover. Rows are `Readonly<Record<string,
 * unknown>>`: validate what you read.
 *
 * **{@link AnyModelClass}** is this untyped view of a model class. `packageModel()` returns one,
 * and the model catalog (`ModelCatalogToken`, root entry) hands out the app's own classes through
 * it, so an add-on can use an app model whose columns it can't know.
 *
 * @module
 */
import type { Connection } from '../db/connection.ts'
import type { TableInfo } from '../schema/registry.ts'
import type { CompareOperator } from '../sql/ast.ts'
import type { SqlFragment } from '../sql/fragment.ts'
import type { RenderedSql } from '../sql/grammar.ts'
import type { AggregateOptions, BucketSpec, BucketUnit, ValueSpec } from './aggregate-spec.ts'
import type { AggregateFunction } from './aggregates.ts'
import { Model } from './model.ts'
import type { CursorPage, Page } from './pagination.ts'

/**
 * A row read through an untyped model: column name → value, as the ORM returns it (after the
 * built-in casts; JSON may be text on some engines).
 *
 * @example
 * const row: PackageRow = (await Comments.query().first())?.toJSON() ?? {}
 */
export type PackageRow = Readonly<Record<string, unknown>>

/**
 * A model instance of an untyped model: its columns as read-only properties, plus the instance
 * methods. Change values with `fill()` / `forceFill()`, then `save()`.
 *
 * @example
 * const comment = await Comments.query().findOrFail(id)
 * await comment.forceFill({ body: 'Edited' }).save()
 */
export interface PackageModelInstance {
  /** A column's value (validate it: the type is unknown on purpose). */
  readonly [column: string]: unknown
  /** Whether the row exists in the database. */
  isPersisted(): boolean
  /** Assign columns listed in the model's `fillable` (anything else is refused). */
  fill(input: PackageRow): this
  /** Assign any columns, `fillable` or not (your own code, never request input). */
  forceFill(input: PackageRow): this
  /** Whether a column (or any column) changed since the row was read. */
  isDirty(column?: string): boolean
  /** Whether a soft-deleted row is in the trash. */
  trashed(): boolean
  /** Insert or update the row (events, timestamps, the tenant column). */
  save(): Promise<this>
  /** Delete the row (soft when the table has `deleted_at`). */
  delete(): Promise<void>
  /** Delete the row for good, even with soft deletes. */
  forceDelete(): Promise<void>
  /** Bring a soft-deleted row back. */
  restore(): Promise<this>
  /** Read the row again from the database. */
  refresh(): Promise<this>
  /** The visible columns as a plain object. */
  toJSON(): Record<string, unknown>
}

/**
 * The aggregate spec of an untyped model (RFC-0014): group keys are column names or
 * `bucket(column, unit)`, values are `count()`, `sum()`, `avg()`, `min()`, `max()`.
 *
 * @example
 * const spec: PackageAggregateSpec = { by: { emoji: 'emoji' }, values: { total: count() } }
 */
export interface PackageAggregateSpec {
  readonly by?: Readonly<Record<string, string | BucketSpec<string, BucketUnit>>>
  readonly values: Readonly<Record<string, ValueSpec<AggregateFunction, string | undefined>>>
  readonly orderBy?: readonly (readonly [string, 'asc' | 'desc'])[]
  readonly limit?: number
}

/**
 * The query builder of an untyped model: the ORM's `Builder`, with column names as strings. Every
 * call returns the same builder, so calls chain as usual.
 *
 * @example
 * const rows = await Comments.query().where('subject_type', 'invoices').orderBy('id', 'desc').limit(50).get()
 */
export interface PackageQuery {
  where(column: string, value: unknown): this
  where(column: string, operator: CompareOperator, value: unknown): this
  where(group: (query: this) => void): this
  orWhere(column: string, value: unknown): this
  orWhere(column: string, operator: CompareOperator, value: unknown): this
  orWhere(group: (query: this) => void): this
  whereIn(column: string, values: readonly unknown[]): this
  whereNotIn(column: string, values: readonly unknown[]): this
  whereNull(column: string): this
  whereNotNull(column: string): this
  /** A condition written with the `sql` tag (values stay parameters). */
  whereRaw(fragment: SqlFragment): this
  whereContains(column: string, needle: string): this
  whereStartsWith(column: string, prefix: string): this
  orderBy(column: string, direction?: 'asc' | 'desc'): this
  latest(column?: string): this
  limit(count: number): this
  offset(count: number): this
  withTrashed(): this
  onlyTrashed(): this
  withoutGlobalScope(name: string): this
  /**
   * A deliberate cross-tenant query (audited through `onUnsafeTenancy`). On PostgreSQL with no
   * tenant set it is refused with `tenant_bypass_blocked_by_rls` (row-level security would hide
   * every row); see `Builder.unsafeWithoutTenancy`.
   */
  unsafeWithoutTenancy(reason: string): this
  timeout(ms: number): this
  withSignal(signal: AbortSignal): this
  get(): Promise<PackageModelInstance[]>
  first(): Promise<PackageModelInstance | undefined>
  firstOrFail(): Promise<PackageModelInstance>
  find(key: unknown): Promise<PackageModelInstance | undefined>
  findOrFail(key: unknown): Promise<PackageModelInstance>
  count(column?: string): Promise<number>
  exists(): Promise<boolean>
  paginate(perPage?: number, page?: number): Promise<Page<PackageModelInstance>>
  cursorPaginate(perPage?: number, cursor?: string): Promise<CursorPage<PackageModelInstance>>
  /** Grouped counts and sums, scoped exactly like `get()` (tenant, soft deletes, global scopes). */
  aggregate(spec: PackageAggregateSpec, options?: AggregateOptions): Promise<readonly PackageRow[]>
  clone(): PackageQuery
  toSql(): RenderedSql
}

/**
 * Any model class, seen without its column types: what {@link packageModel} returns and what the
 * model catalog hands out for an app's model. The runtime object is the real class (its global
 * scopes, accessors, events and connection apply); only the static types are loose.
 *
 * @example
 * const Comments: AnyModelClass = packageModel('comments')
 * await Comments.query().where('subject_id', 7).count()
 */
export interface AnyModelClass {
  /** A new, unsaved row (`class Reaction extends packageModel('reactions') {}` works too). */
  new (): PackageModelInstance
  readonly table: string
  readonly options: object
  query(): PackageQuery
  all(): Promise<PackageModelInstance[]>
  find(key: unknown): Promise<PackageModelInstance | undefined>
  findOrFail(key: unknown): Promise<PackageModelInstance>
  /** Create a row from `fillable` columns only. */
  create(input: PackageRow): Promise<PackageModelInstance>
  /** Create a row from any columns (your own code, never request input). */
  forceCreate(input: PackageRow): Promise<PackageModelInstance>
  withTrashed(): PackageQuery
  onlyTrashed(): PackageQuery
  /** Run `work` in one transaction on this model's connection. */
  transaction<TResult>(work: () => Promise<TResult>): Promise<TResult>
  /** The connection this model uses (its `connection` option, or the default one). */
  connection(): Connection
  /** The table's facts from the app's schema snapshot (columns, primary key, soft deletes). */
  info(): TableInfo
  /** This model on the connection `name` (declared in `config/database.ts`). */
  on(name: string): AnyModelClass
}

/**
 * `Model`'s options for a package table: the same keys, with column names as plain strings.
 *
 * @example
 * const options: PackageModelOptions = { fillable: ['body'], hidden: ['ip_address'], perPage: 50 }
 */
export interface PackageModelOptions {
  /** Columns that `create()` / `fill()` accept. Everything else is refused. */
  readonly fillable?: readonly string[]
  /** Sensitive-looking columns you deliberately let `fill()` set (see `Model`'s option). */
  readonly allowSensitive?: readonly string[]
  /** Columns left out of `toJSON()`. */
  readonly hidden?: readonly string[]
  /** Default page size for `paginate()`. Default 15. */
  readonly perPage?: number
  /** The connection name (declared under `connections` in `config/database.ts`). */
  readonly connection?: string
}

/** `Model` with the table's type parameter erased: the one audited cast of this module. */
type ErasedModel = (table: string, options?: PackageModelOptions) => AnyModelClass

/**
 * A model class for a table your package owns. Rows are `Readonly<Record<string, unknown>>`
 * (validate what you read); everything else is the ORM: tenant scope, events, soft deletes,
 * transactions, aggregates.
 *
 * @example
 * import { count, packageModel } from '@strutvane/framework/database'
 * const Reactions = packageModel('comment_reactions', { fillable: ['emoji'] })
 * const totals = await Reactions.query().where('comment_id', id).aggregate({ by: { emoji: 'emoji' }, values: { n: count() } })
 */
export function packageModel(table: string, options?: PackageModelOptions): AnyModelClass {
  // `Model` validates the name and the options at runtime exactly as for an app model; only the
  // compile-time column types are erased (an app's TableRegistry can't name a package's tables).
  return (Model as unknown as ErasedModel)(table, options)
}
