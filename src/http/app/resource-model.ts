/**
 * The contract between `ResourceController` and the ORM (spike 12's README, "The ResourceController
 * contract"). The controller never touches SQL: it asks a model class for metadata, a page, a
 * new record, a bound record and a uniqueness answer, and asks a record to update or delete
 * itself. The ORM implements these; the tests use an in-memory model.
 *
 * | ResourceController needs | What the ORM does |
 * |---|---|
 * | `metadata()` | labels, fields, primary key, `internal` flag (from `resources.json`) |
 * | `paginate(query, constraints)` | validate every name against the allow-lists (422 `validation_failed` listing every bad one), then search/filter/sort/paginate, tenant-scoped, with the constraints ANDed in |
 * | `createFromValidated(values)` | insert (only `fillable` keys reach it) |
 * | `record.updateFromValidated(values)` | `fill(values).save()` |
 * | `record.delete()` | soft delete when the table has `deleted_at` |
 * | `resolveRouteBinding(value, field?)` | `where(field ?? routeKey, value).first()`, tenant-scoped; `null` when missing (and for malformed ids, refused before SQL) |
 * | `isTaken(column, value, exceptKey?)` | an `exists()` including trashed rows, tenant-scoped |
 * | `transaction(work)` | run `work` in one database transaction (rolled back when it throws) |
 * | `reference(column)` | the model and key a foreign key column points at (its `belongsTo`) |
 * | `fillable` | the mass-assignment allow-list |
 *
 * Read access ({@link ResourceReadAccess}) is decided by the controller from the policies and
 * applied by the model: the fields this user may read, and for each `?include=` the related
 * policy's list scope, readable fields and per-row `view` check.
 *
 * @module
 */
import type { UrlRoutable } from '../../routing/types.ts'
import { isInternalTable } from '../../schema/internal-tables.ts'

/**
 * A plain value a constraint compares with.
 *
 * @example
 * const value: ResourceValue = 'published'
 */
export type ResourceValue = string | number | boolean | null

/**
 * An extra list condition (`indexConstraints`): rows this user may see. Constraints in a list are
 * ANDed; `anyOf` ORs its members.
 *
 * @example
 * const visible: Constraint = { anyOf: [{ column: 'status', equals: 'published' }, { column: 'author_id', equals: 7 }] }
 */
export type Constraint =
  | { readonly column: string; readonly equals: ResourceValue }
  | { readonly anyOf: readonly Constraint[] }

/**
 * How a field converts between the database, JSON and forms.
 *
 * @example
 * const cast: FieldCast = 'datetime'
 */
export type FieldCast =
  | 'integer'
  | 'number'
  | 'decimal'
  | 'string'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'json'

/**
 * One field of a resource, as the default validation and the unique checks read it.
 *
 * @example
 * const title: ResourceField = { name: 'title', label: 'Title', kind: 'string', cast: 'string', nullable: false, required: true, fillable: true, unique: false, hidden: false }
 */
export interface ResourceField {
  readonly name: string
  readonly label: string
  /** The column kind (`id`, `string`, `text`, `foreign_id`…); `id` is never writable. */
  readonly kind: string
  readonly cast: FieldCast
  readonly nullable: boolean
  readonly required: boolean
  /** Writable by default (when the model lists no `fillable`). */
  readonly fillable: boolean
  readonly unique: boolean
  /** Never serialised, never writable. */
  readonly hidden: boolean
  /** The list API may sort by it (`GET /posts/options` sorts by the title field only then). */
  readonly sortable?: boolean
  readonly maxLength?: number
  /** A decimal's total digits (`decimal(12, 2)` → 12); `t.decimal`'s default 8 when absent. */
  readonly precision?: number
  /** A decimal's digits after the point (`decimal(12, 2)` → 2); default 2 when absent. */
  readonly scale?: number
  /** The allowed values of an enum-like column. */
  readonly options?: readonly string[]
  /** The table a foreign key points at. */
  readonly references?: string
}

/**
 * One resource (one table), as `ResourceController` reads it.
 *
 * @example
 * Post.metadata().label.singular // 'Post'
 */
export interface ResourceMetadata {
  readonly table: string
  /** The model class name (`Post`). */
  readonly model: string
  readonly label: { readonly singular: string; readonly plural: string }
  readonly primaryKey: string
  /**
   * The field that names a row (`name`, `title`…), as `resources.json` says; `GET /posts/options`
   * shows it when the caller may read it (RFC-0046 §4.1). Optional: a custom model may not know.
   */
  readonly titleField?: string
  readonly fields: readonly ResourceField[]
  /** Set by the schema's `{ internal: true }`: never served by an auto resource controller. */
  readonly internal?: boolean
  /** The table has `deleted_at`: deletes are soft, and `restore` brings a row back. */
  readonly softDeletes?: boolean
  /**
   * A pure pivot table (RFC-0009 §5): writes also need `update` on both rows a link names.
   */
  readonly pivot?: boolean
  /**
   * The allow-listed relations (RFC-0009, `resources.json`): what `?include=*`, `?withCount=` and
   * the related list routes (RFC-0046 §5) may name. Absent: none of them.
   */
  readonly relations?: readonly ResourceRelation[]
}

/**
 * One allow-listed relation of a resource, as the controller needs it.
 *
 * @example
 * const orders: ResourceRelation = { name: 'orders', kind: 'hasMany' }
 */
export interface ResourceRelation {
  readonly name: string
  readonly kind: 'belongsTo' | 'hasMany' | 'belongsToMany'
}

/**
 * How a route parameter is bound: `withTrashed` also finds soft-deleted rows (Laravel's
 * `->withTrashed()` on a route), which only the `restore` route asks for.
 *
 * @example
 * await Post.resolveRouteBinding('7', undefined, { withTrashed: true })
 */
export interface RouteBindingOptions {
  readonly withTrashed?: boolean
}

/**
 * One page of records.
 *
 * @example
 * const page: ResourcePage<Post> = { data: [post], meta: { page: 1, perPage: 15, total: 1 } }
 */
export interface ResourcePage<TRecord> {
  readonly data: readonly TRecord[]
  readonly meta: Readonly<Record<string, unknown>>
}

/**
 * What presenting one record reported: the includes cut at their per-parent cap (RFC-0009 §7),
 * which the controller names in the `Strutvane-Truncated-Includes` header.
 *
 * @example
 * const shown: ResourcePresentation = { truncated: ['tags'] }
 */
export interface ResourcePresentation {
  readonly truncated: readonly string[]
}

/**
 * What an `?include=` path may show of a related model (keyed by the path: `orders`,
 * `orders.items`), from that model's own policy: its list scope
 * (`constraints`, ANDed into the eager load), its readable fields, and its `view` per row (a row
 * `view` refuses is dropped even if the scope let it through).
 *
 * @example
 * const orders: IncludeAccess = { constraints: [{ column: 'owner_id', equals: 7 }], readable: undefined, visible: async () => true }
 */
export interface IncludeAccess {
  readonly constraints: readonly Constraint[]
  /** The related fields this user may read; `undefined` means all. */
  readonly readable: readonly string[] | undefined
  /** The related policy's `view` for one loaded row. */
  readonly visible: (record: unknown) => Promise<boolean>
}

/**
 * What the current user may read, as the controller decided it from the policies: the fields of
 * this resource (field-level read rules) and, per allowed `?include=` name, what the related
 * model's policy allows. A name missing from `includes` may not be included.
 *
 * @example
 * const access: ResourceReadAccess = { readable: ['id', 'name'], includes: new Map() }
 */
export interface ResourceReadAccess {
  /** The fields this user may read; `undefined` means all (hidden ones never). */
  readonly readable: readonly string[] | undefined
  readonly includes: ReadonlyMap<string, IncludeAccess>
  /**
   * RFC-0046 §5.1: the relations `?include=*` stands for, for this user (the ones whose related
   * policy lets them list). Absent: `*` stands for none.
   */
  readonly wildcard?: readonly string[]
  /**
   * RFC-0046 §5.4: per `?withCount=` name, the related policy's list scope the count is limited
   * to. A name missing here may not be counted.
   */
  readonly counts?: ReadonlyMap<string, CountAccess>
}

/**
 * What a `?withCount=` may count of a related model: only the rows its policy's list scope keeps.
 *
 * @example
 * const orders: CountAccess = { constraints: [{ column: 'owner_id', equals: 7 }] }
 */
export interface CountAccess {
  readonly constraints: readonly Constraint[]
}

/**
 * Where a foreign key column points: the related model and the column it matches there.
 *
 * @example
 * Order.reference('customer_id') // { model: Customer, key: 'id' }
 */
export interface ResourceReference {
  readonly model: ResourceModel
  readonly key: string
}

/**
 * What `ResourceController` needs from a record.
 *
 * @example
 * const record: ResourceRecord = await Post.resolveRouteBinding('hello-world')
 */
export interface ResourceRecord extends UrlRoutable {
  /** The JSON form (hidden fields left out). */
  toJSON(): unknown
  /** Save validated (already `fillable`-filtered) values. */
  updateFromValidated(values: Readonly<Record<string, unknown>>): Promise<void>
  /** Delete (softly, when the table has `deleted_at`). */
  delete(): Promise<void>
  /** Bring a soft-deleted record back (only on tables with `deleted_at`). */
  restore?(): Promise<unknown>
  /** Delete for good, even on a soft-deleting table (`DELETE /posts/{post}/force`, RFC-0046). */
  forceDelete?(): Promise<void>
}

/**
 * What `ResourceController` needs from a model class: the static half of the ORM contract.
 *
 * @example
 * const model: ResourceModel<Post> = Post
 */
export interface ResourceModel<TRecord extends ResourceRecord = ResourceRecord> {
  /** The class name, for messages and policy discovery. */
  readonly name: string
  /** The mass-assignment allow-list. Without it, the metadata's rules apply. */
  readonly fillable?: readonly string[] | undefined
  metadata(): ResourceMetadata
  /**
   * One page for a list request: `constraints` ANDed in, and `access` (when given) limiting the
   * fields that may be read, filtered, sorted, searched or selected, and what each include shows.
   */
  paginate(
    query: URLSearchParams,
    constraints: readonly Constraint[],
    access?: ResourceReadAccess,
  ): Promise<ResourcePage<TRecord>>
  /**
   * Like {@link paginate}, over soft-deleted rows only (`GET /posts/trashed`, RFC-0046 §4.5).
   * Optional: without it the trash route answers 404, never the live rows.
   */
  paginateTrashed?(
    query: URLSearchParams,
    constraints: readonly Constraint[],
    access?: ResourceReadAccess,
  ): Promise<ResourcePage<TRecord>>
  createFromValidated(values: Readonly<Record<string, unknown>>): Promise<TRecord>
  resolveRouteBinding(
    value: string,
    field?: string,
    options?: RouteBindingOptions,
  ): Promise<TRecord | null>
  /** `true` if any row (soft-deleted ones too) has `column = value`, ignoring the row `exceptKey`. */
  isTaken(column: string, value: string | number, exceptKey?: string | number): Promise<boolean>
  /**
   * Run `work` in one transaction (nested calls join it). The controller writes and then re-reads
   * the row through the policy inside it, so a write that moves a row out of the caller's reach
   * is rolled back, never committed.
   */
  transaction<TResult>(work: () => Promise<TResult>): Promise<TResult>
  /**
   * The model a foreign key column points at, so the controller can check that the caller may
   * `view` the row a written id names; `undefined` when the model can't say (boot then refuses
   * a writable foreign key, and a write naming one is refused).
   */
  reference?(column: string): ResourceReference | undefined
  /**
   * The model behind an `?include=` name, so the controller can check the related model's
   * policy (`viewAny`) before its rows are loaded; `undefined` when the name may not be included.
   */
  includable?(name: string): ResourceModel | undefined
  /**
   * RFC-0046 §5.3: one page of the rows a to-many relation links to `parent`, as the related
   * model's index would list them (`query`, `constraints` and `access` are the related model's).
   * Throws for a relation that is not an allow-listed `hasMany` / `belongsToMany`.
   */
  paginateRelated?(
    parent: TRecord,
    relation: string,
    query: URLSearchParams,
    constraints: readonly Constraint[],
    access?: ResourceReadAccess,
  ): Promise<ResourcePage<ResourceRecord>>
  /**
   * Apply `?include=`, `?fields=` and the read `access` to one record (show, store, update,
   * restore). May say which includes were cut at their per-parent cap (RFC-0009 §7).
   */
  present?(
    record: TRecord,
    query: URLSearchParams,
    access?: ResourceReadAccess,
    // `void` on purpose: an existing `present()` that returns `Promise<void>` stays valid.
    // biome-ignore lint/suspicious/noConfusingVoidType: see the line above
  ): Promise<ResourcePresentation | undefined | void>
}

/**
 * Framework and identity tables an auto resource controller must never serve (security review
 * F-01), even when the schema flag is missing. Shared with the metadata generator, so the same
 * tables never get a sidebar entry either.
 *
 * @example
 * INTERNAL_TABLES.has('sessions') // true
 */
export { INTERNAL_TABLES } from '../../schema/internal-tables.ts'

/**
 * `true` when a table must never get an auto resource controller: flagged internal, on the list,
 * or a `team_*` membership table.
 *
 * @example
 * isInternalResource(Session.metadata()) // true
 */
export function isInternalResource(resource: ResourceMetadata): boolean {
  return resource.internal === true || isInternalTable(resource.table)
}
