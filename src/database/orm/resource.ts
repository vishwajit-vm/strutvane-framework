/**
 * The ORM half of the `ResourceController` contract (`http/app/resource-model.ts`): what a model
 * class does when a generated CRUD API asks it for metadata, a page of rows, a bound row or a
 * uniqueness answer. `ModelBase` exposes these as statics (`Customer.metadata()`,
 * `Customer.paginate(query, constraints)`, …); this module holds the logic, so the model file
 * stays about rows (FW-5: the two halves, data layer and app core, were never joined).
 *
 * **Every name in a request is checked against the resource's allow-lists before any SQL**
 * (security review F-02/F-09): existing is not the same as allowed. The allow-lists are the ones
 * in `.strutvane/resources.json`, derived here from the same schema snapshot with the same code
 * (`resourceMetadataForTable`), so the API can never accept what the UI was told is refused:
 * hidden and secret columns are never filtered, sorted, searched, selected or included.
 *
 * Wire format (ADR-0011, the one `@strutvane/ui` sends): `filter[field][op]=v` (repeat the key
 * for `in`), and the documented shorthand `filter[field]=v` for `eq` (acceptance F-16: it was
 * refused as an unknown parameter), `sort=-created_at,name`, `search=text`, `page[number]`, `page[size]`,
 * `page[total]=true`, `include=customer,orders`, `fields=name,email`. Unknown parameters are
 * refused (422 `unknown_parameter`), and every problem is reported at once.
 *
 * Costs are capped: at most 100 rows per page, 10,000 rows deep (`page_too_deep`), 5 sorts,
 * 5 includes, 100 `in` values, 200 search characters, and totals only on request.
 *
 * **Read access** (`ResourceReadAccess`, decided by the controller from the policies): a field
 * the user may not read can't be filtered, sorted, searched or selected either (each would reveal
 * its values one request at a time), and is left out of every row; an include loads only the
 * related rows the related policy's scope and `view` allow, with that policy's readable fields.
 *
 * @module
 */

import { type IssueInput, StrutvaneError, ValidationError } from '../../core/errors/errors.ts'
import { camelCase } from '../../core/inflection.ts'
import type {
  Constraint,
  CountAccess,
  IncludeAccess,
  ResourceModel,
  ResourcePage,
  ResourcePresentation,
  ResourceReadAccess,
  ResourceRecord,
  ResourceReference,
} from '../../http/app/resource-model.ts'
import {
  type FieldMetadata,
  type FilterOperator,
  type ResourceMetadata,
  resourceMetadataForTable,
} from '../../schema/generate/metadata.ts'
import type { ModelOptions } from '../../schema/generate/model-options.ts'
import { registeredSchema, tableState } from '../schema/registry.ts'
import type { SchemaSnapshot } from '../schema/snapshot.ts'
import { Builder } from './builder.ts'
import { ormConfig } from './config.ts'
import { CastError, OrmUsageError } from './errors.ts'
import { capPerParent, type IncludeBudget, includeBudget } from './include-cap.ts'
import type { ModelBase } from './model.ts'
import {
  relationAllowListVersion,
  verifiedRelations,
  warnRefusedInclude,
} from './relation-allow-list.ts'
import { attribute, isModelRuntime, type ModelRuntime, setLoaded } from './runtime.ts'
import type { AnyModelClass } from './types.ts'

/** The model options the metadata reads (mass assignment and visibility). */
export interface ResourceModelOptions {
  readonly fillable?: readonly string[]
  readonly hidden?: readonly string[]
  readonly allowSensitive?: readonly string[]
}

/** A model class as this module uses it: its runtime plus the options given to `Model()`. */
export type ResourceSource = ModelRuntime & { readonly options: ResourceModelOptions }

/**
 * A resource's metadata as the ORM serves it: what `resources.json` says about the table, plus
 * `internal` for framework and identity tables (never served by an auto controller).
 *
 * @example
 * const meta: OrmResourceMetadata = Customer.metadata()
 */
export type OrmResourceMetadata = ResourceMetadata & { readonly internal?: true }

/** Rows deeper than this are refused for numbered pages (blueprint §5: "total capped at 10,000"). */
export const MAX_PAGE_DEPTH = 10_000
const MAX_PARAMETERS = 100
const MAX_SORTS = 5
const MAX_INCLUDES = 5
const MAX_IN_VALUES = 100
const MAX_SEARCH = 200
const MAX_SEARCH_WORDS = 5
/**
 * `filter[status][in]=draft`, and `filter[status][in][]=draft` (the array form PHP and qs write):
 * the trailing `[]` only marks a list, so both keys mean the same filter (A-11).
 */
const FILTER_KEY = /^filter\[([^\][]*)\]\[([^\][]*)\](?:\[\])?$/
/** `filter[status]=draft`: the same as `filter[status][eq]=draft`. */
const FILTER_SHORTHAND = /^filter\[([^\][]*)\]$/
const SINGLE_KEYS: ReadonlySet<string> = new Set([
  'sort',
  'search',
  'include',
  'withCount',
  'fields',
  'page[size]',
  'page[number]',
  'page[total]',
])

const cache = new WeakMap<
  object,
  {
    readonly schema: SchemaSnapshot
    readonly allowList: object | undefined
    readonly meta: OrmResourceMetadata
  }
>()

/**
 * The model's resource metadata, derived once per registered schema from the snapshot and the
 * model's own `fillable` / `hidden` / `allowSensitive`.
 *
 * @example
 * resourceMetadataOf(Customer).fields.find((field) => field.name === 'email')?.unique // true
 */
export function resourceMetadataOf(model: ResourceSource): OrmResourceMetadata {
  const schema = registeredSchema()
  // Throws the ORM's friendly errors first: no schema registered yet, or the table isn't in it.
  model.info()
  const cached = cache.get(model)
  const allowList = relationAllowListVersion()
  if (cached !== undefined && cached.schema === schema && cached.allowList === allowList)
    return cached.meta
  const snapshot = schema as SchemaSnapshot
  const options: ModelOptions = {
    model: model.name,
    file: '',
    fillable: model.options.fillable,
    hidden: model.options.hidden ?? [],
    allowSensitive: model.options.allowSensitive ?? [],
    // RFC-0009: the allow-list from resources.json, narrowed to what the model still matches.
    relations: verifiedRelations(model),
  }
  const meta = resourceMetadataForTable(
    { tables: Object.values(snapshot.tables) },
    model.table,
    options,
  )
  cache.set(model, { schema: snapshot, allowList, meta })
  return meta
}

/**
 * How {@link listForRequest} reads, besides the request.
 *
 * @example
 * const options: ListOptions = { onlyTrashed: true }
 */
export interface ListOptions {
  /**
   * The query to start from instead of the whole table: a relation query (RFC-0046 §5.3, the rows
   * a to-many relation links to one parent), which every filter and constraint then narrows.
   */
  readonly base?: Builder<AnyModelClass, ModelBase>
  /** Only soft-deleted rows (`GET /posts/trashed`, RFC-0046 §4.5); none on other tables. */
  readonly onlyTrashed?: boolean
}

/**
 * One page of rows for a list request, after every name in it was checked against the
 * resource's allow-lists. Throws one 422 `validation_failed` listing every problem.
 *
 * @example
 * const page = await listForRequest(Customer, new URLSearchParams('filter[active][eq]=true&sort=name'), [])
 */
export async function listForRequest(
  model: ResourceSource,
  query: URLSearchParams,
  constraints: readonly Constraint[],
  access?: ResourceReadAccess,
  options: ListOptions = {},
): Promise<ResourcePage<ModelBase>> {
  const meta = readableMeta(resourceMetadataOf(model), access?.readable)
  const issues: IssueInput[] = []
  const builder = options.base ?? new Builder<AnyModelClass, ModelBase>(model)
  // RFC-0046 §4.5: the trash lists soft-deleted rows only; a table without `deleted_at` has none.
  if (options.onlyTrashed === true) {
    if (meta.softDeletes !== true) builder.filter(meta.primaryKey, 'null', true)
    else builder.onlyTrashed()
  }
  const keys = [...new Set(query.keys())]
  if (keys.length > MAX_PARAMETERS)
    throw new ValidationError([
      { path: ['query'], code: 'too_many_parameters', params: { max: MAX_PARAMETERS } },
    ])
  for (const key of keys) {
    const filter = FILTER_KEY.exec(key)
    if (filter !== null) {
      applyFilter(builder, meta, filter[1] ?? '', filter[2] ?? '', query.getAll(key), issues)
      continue
    }
    const shorthand = FILTER_SHORTHAND.exec(key)
    if (shorthand !== null) {
      applyFilter(builder, meta, shorthand[1] ?? '', 'eq', query.getAll(key), issues)
      continue
    }
    if (!SINGLE_KEYS.has(key))
      issues.push({ path: ['query', key], code: 'unknown_parameter', params: { name: key } })
    else if (query.getAll(key).length > 1)
      issues.push({ path: ['query', key], code: 'duplicate_parameter', params: { name: key } })
  }
  applySearch(builder, meta, query.get('search'), issues)
  applySort(builder, meta, query.get('sort'), issues)
  const plan = parseIncludes(model, query.get('include'), issues, access)
  const counts = parseCounts(model, query.get('withCount'), issues, access)
  const fields = parseFields(meta, query.get('fields'), issues)
  const page = parsePage(meta, query, issues)
  if (issues.length > 0) throw new ValidationError(issues)
  for (const constraint of constraints) applyConstraint(builder, constraint, 'and', meta.primaryKey)

  const total = page.withTotal ? await builder.clone().count() : undefined
  const truncated = new Set<string>()
  if (counts.length > 0) builder.withCount(countConstraints(model, counts, access))
  const rows = await builder
    .limit(page.size + 1)
    .offset((page.number - 1) * page.size)
    .get()
  const hasMore = rows.length > page.size
  const data = hasMore ? rows.slice(0, page.size) : rows
  // After the page is cut: no include is loaded for the look-ahead row.
  await loadIncludes(model, data, plan, access, truncated)
  const shown = fields ?? (access?.readable === undefined ? undefined : readableKeys(meta))
  if (shown !== undefined)
    for (const row of data) row.setVisible([...shown, ...topLevel(plan), ...countKeys(counts)])
  return {
    data,
    meta: {
      page: {
        number: page.number,
        size: page.size,
        hasMore,
        ...(total === undefined ? {} : { total }),
      },
      // RFC-0009 §7: the belongsToMany includes some parent showed only part of.
      ...(truncated.size === 0 ? {} : { truncated: [...truncated].sort() }),
    },
  }
}

/**
 * The related model a related list route (RFC-0046 §5.3) lists: `relation` must be an
 * allow-listed `hasMany` or `belongsToMany` of `model` whose class still defines it; anything
 * else throws `unknown_relation` (a route for it can't be registered in the first place).
 *
 * @example
 * relatedListModel(Customer, 'orders').name // 'Order'
 */
export function relatedListModel(model: ResourceSource, relation: string): ResourceSource {
  const related = includableModel(model, relation)
  if (related === undefined || !isToMany(model, relation))
    throw new OrmUsageError(
      'unknown_relation',
      `${model.name} has no allow-listed hasMany or belongsToMany relation "${relation}" to list. Add a one-line relation method and run node strut migrate.`,
    )
  return related
}

/**
 * Apply `?include=` and `?fields=` to one record (show, update, restore). Any other parameter is
 * refused: a single record has nothing to filter, sort or page.
 *
 * @example
 * await presentRecord(Customer, customer, new URLSearchParams('include=orders'))
 */
export async function presentRecord(
  model: ResourceSource,
  record: ModelBase,
  query: URLSearchParams,
  access?: ResourceReadAccess,
): Promise<ResourcePresentation> {
  const meta = readableMeta(resourceMetadataOf(model), access?.readable)
  const issues: IssueInput[] = []
  for (const key of new Set(query.keys())) {
    if (key !== 'include' && key !== 'fields' && key !== 'withCount')
      issues.push({ path: ['query', key], code: 'unknown_parameter', params: { name: key } })
    else if (query.getAll(key).length > 1)
      issues.push({ path: ['query', key], code: 'duplicate_parameter', params: { name: key } })
  }
  const plan = parseIncludes(model, query.get('include'), issues, access)
  const counts = parseCounts(model, query.get('withCount'), issues, access)
  const fields = parseFields(meta, query.get('fields'), issues)
  if (issues.length > 0) throw new ValidationError(issues)
  // Not a lazy load in a loop: one record, its relations loaded in one query each.
  const truncated = new Set<string>()
  await loadIncludes(model, [record], plan, access, truncated)
  if (counts.length > 0) await countOnto(model, record, counts, access)
  const shown = fields ?? (access?.readable === undefined ? undefined : readableKeys(meta))
  if (shown !== undefined) record.setVisible([...shown, ...topLevel(plan), ...countKeys(counts)])
  return { truncated: [...truncated].sort() }
}

/**
 * Where a foreign key column points, through the model's own `belongsTo`: the relation named
 * like the column (`customer_id` → `customer()`), else the one `belongsTo` whose key is that
 * column whatever its name (`buyer() { return this.belongsTo(Customer, 'customer_id') }`, #136).
 * Its model must own the referenced table. `undefined` when the column isn't a foreign key, or
 * no relation uses it.
 *
 * Only a *missing* relation is `undefined`. A relation that exists but can't be used throws, so
 * the boot check reports the real problem instead of "no relation": the related model's own
 * options are invalid (for example a privilege-like column in its `fillable` without
 * `allowSensitive`), the method isn't a relation, or it points at a different table than the
 * column references (`reference_mismatch`).
 *
 * @example
 * referenceOf(Order, 'customer_id') // { model: Customer, key: 'id' }
 */
export function referenceOf(model: ResourceSource, column: string): ResourceReference | undefined {
  const references = tableState(model.table).columns.find(
    (candidate) => candidate.name === column,
  )?.references
  if (references === undefined) return undefined
  const named = camelCase(column.replace(/_id$/, ''))
  const name = model.relationNames().includes(named) ? named : belongsToOn(model, column, named)
  let related: unknown
  try {
    related = model.relation(name ?? named).relatedModel()
  } catch (error) {
    // Swallowing every OrmUsageError here hid a broken related model behind "Order has no
    // relation" (issue #13): only the relation being absent means "the model can't say".
    if (error instanceof OrmUsageError && error.code === 'unknown_relation') return undefined
    throw error
  }
  if (!isModelRuntime(related) || !isResourceModel(related)) return undefined
  if (related.table !== references.table)
    throw new OrmUsageError(
      'reference_mismatch',
      `${model.name}.${name}() points at "${related.table}" (${related.name}), but ${model.table}.${column} references "${references.table}". Point the relation at the model of "${references.table}".`,
    )
  return { model: related, key: references.column }
}

/**
 * The one relation method of `model` that is a `belongsTo` on `column`, for a model that has
 * none named like the column. `undefined` when there is none; two or more are refused, because
 * which one decides the write check would be a guess (`ambiguous_reference`). Describing a
 * relation can throw for a broken related model: that is rethrown, never read as "no relation"
 * (issue #13), so the boot check names the real problem.
 */
function belongsToOn(model: ResourceSource, column: string, named: string): string | undefined {
  const found = model.relationNames().filter((candidate) => {
    const shape = model.relation(candidate).describe()
    return shape.kind === 'belongsTo' && shape.foreignKey === column
  })
  if (found.length > 1)
    throw new OrmUsageError(
      'ambiguous_reference',
      `${found.map((name) => `${name}()`).join(' and ')} both belong to ${column}, so which model a written ${column} must name is ambiguous. Keep one, or add ${named}() for the one to check.`,
    )
  return found[0]
}

/**
 * The related model behind an include name, when it may be included: a relation listed in the
 * metadata (never one to an internal table) that the model class really defines.
 *
 * @example
 * includableModel(Customer, 'orders')?.name // 'Order'
 */
export function includableModel(model: ResourceSource, name: string): ResourceSource | undefined {
  const meta = resourceMetadataOf(model)
  if (!meta.relations.some((relation) => relation.name === name)) return undefined
  try {
    const related = model.relation(name).relatedModel()
    return isResourceSource(related) ? related : undefined
  } catch (error) {
    if (error instanceof OrmUsageError) return undefined
    throw error
  }
}

/**
 * The row a route parameter names, or `null` (never an error) when it doesn't exist, is hidden by
 * the tenant scope, or is malformed (`abc` for an integer id is refused before any SQL).
 *
 * @example
 * await bindRoute(Customer, '7') // the customer, or null
 */
export async function bindRoute(
  model: ResourceSource,
  value: string,
  field: string | undefined,
  withTrashed: boolean,
): Promise<ModelBase | null> {
  const column = field ?? model.info().primaryKey.name
  if (model.settings().hidden.has(column))
    throw new OrmUsageError(
      'hidden_route_key',
      `${model.name} can't be bound by "${column}": the column is hidden, and a URL would reveal it. Bind by a visible column such as {${singularParam(model.table)}:slug}.`,
    )
  const builder = new Builder<AnyModelClass, ModelBase>(model)
  if (withTrashed) builder.withTrashed()
  try {
    builder.filter(column, 'eq', value)
  } catch (error) {
    if (error instanceof CastError) return null
    throw error
  }
  return (await builder.first()) ?? null
}

/**
 * Is `value` already used in `column` by another row? Soft-deleted rows count (the unique index
 * sees them), global scopes don't apply (the index ignores them too), the tenant scope does.
 *
 * @example
 * await isValueTaken(Customer, 'email', 'a@b.test', 7)
 */
export async function isValueTaken(
  model: ResourceSource,
  column: string,
  value: string | number,
  exceptKey: string | number | undefined,
): Promise<boolean> {
  const builder = new Builder<AnyModelClass, ModelBase>(model).withTrashed()
  for (const scope of model.settings().globalScopes.keys()) builder.withoutGlobalScope(scope)
  try {
    builder.filter(column, 'eq', value)
    if (exceptKey !== undefined) builder.filter(model.info().primaryKey.name, 'ne', exceptKey)
  } catch (error) {
    // A value the column can't hold can't be a duplicate; validation reports it on its own.
    if (error instanceof CastError) return false
    throw error
  }
  return builder.exists()
}

/**
 * The value of a record for a URL: the given column, or the primary key.
 *
 * @example
 * routeKeyOf(customer, 'slug') // 'acme-ltd'
 */
export function routeKeyOf(record: ModelBase, field: string | undefined): string | number {
  const column = field ?? record.runtime().info().primaryKey.name
  const value = attribute(record, column)
  if (typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'bigint') return value.toString()
  throw new OrmUsageError(
    'no_route_key',
    `This ${record.runtime().name} has no "${column}" value to put in a URL. Save it first, or bind by another column.`,
  )
}

/**
 * The adapter type check: an ORM model class is a {@link ResourceModel}. Used by tests and by
 * `resourceController()` to fail at boot with a clear message instead of at the first request.
 *
 * @example
 * isResourceModel(Customer) // true
 */
export function isResourceModel(value: unknown): value is ResourceModel<ResourceRecord> {
  return (
    (typeof value === 'function' || (typeof value === 'object' && value !== null)) &&
    typeof Reflect.get(value, 'metadata') === 'function' &&
    typeof Reflect.get(value, 'paginate') === 'function' &&
    typeof Reflect.get(value, 'resolveRouteBinding') === 'function' &&
    typeof Reflect.get(value, 'isTaken') === 'function' &&
    typeof Reflect.get(value, 'createFromValidated') === 'function'
  )
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

/** Wire operators (ADR-0011 and resources.json) → the builder's vocabulary. */
const OPERATORS: Readonly<Record<string, FilterOperator>> = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  in: 'in',
  contains: 'contains',
  startsWith: 'startsWith',
  null: 'null',
  isNull: 'null',
  isNotNull: 'null',
}

function applyFilter(
  builder: Builder<AnyModelClass, ModelBase>,
  meta: OrmResourceMetadata,
  field: string,
  wireOperator: string,
  raw: readonly string[],
  issues: IssueInput[],
): void {
  const path = ['query', 'filter', field, wireOperator]
  if (field.includes('.')) {
    issues.push({ path, code: 'relation_path_unsupported' })
    return
  }
  const definition = visibleField(meta, field)
  if (definition === undefined || definition.filterOperators.length === 0) {
    issues.push({ path, code: 'filter_not_allowed' })
    return
  }
  const operator = Object.hasOwn(OPERATORS, wireOperator) ? OPERATORS[wireOperator] : undefined
  if (operator === undefined || !definition.filterOperators.includes(operator)) {
    issues.push({ path, code: 'operator_not_allowed', params: { operator: wireOperator } })
    return
  }
  const invalid = (): void => {
    issues.push({ path, code: 'invalid_filter_value', params: { operator: wireOperator } })
  }
  const operand = filterOperand(definition, wireOperator, raw)
  if (operand === INVALID) {
    invalid()
    return
  }
  try {
    builder.filter(field, operator, operand)
  } catch (error) {
    if (!(error instanceof CastError || error instanceof OrmUsageError)) throw error
    invalid()
  }
}

const INVALID: unique symbol = Symbol('invalid')

/** The operand for the builder, or {@link INVALID}. Values arrive as text; casts make them typed. */
function filterOperand(
  field: FieldMetadata,
  operator: string,
  raw: readonly string[],
): unknown | typeof INVALID {
  if (raw.some((value) => value.length > MAX_SEARCH || value.includes('\u0000'))) return INVALID
  if (operator === 'isNull' || operator === 'isNotNull')
    return raw.length === 1 && raw[0] === 'true' ? operator === 'isNull' : INVALID
  if (operator === 'null')
    return raw.length === 1 && (raw[0] === 'true' || raw[0] === 'false')
      ? raw[0] === 'true'
      : INVALID
  if (operator === 'in') {
    const list = inValues(field, raw)
    if (list.length < 1 || list.length > MAX_IN_VALUES) return INVALID
    const values = list.map((value) => typedValue(field, value))
    return values.includes(INVALID) ? INVALID : values
  }
  const [value] = raw
  if (raw.length !== 1 || value === undefined || value === '') return INVALID
  return operator === 'contains' || operator === 'startsWith' ? value : typedValue(field, value)
}

/** Column kinds whose values never contain a comma, so `a,b` can only mean two values. */
const COMMA_FREE_KINDS: ReadonlySet<string> = new Set([
  'id',
  'integer',
  'bigInteger',
  'foreignId',
  'double',
  'decimal',
  'uuid',
  'boolean',
])

/**
 * The values of an `in` filter. Repeating the parameter always works
 * (`filter[status][in]=draft&filter[status][in]=sent`, the documented form, safe for values with
 * commas). A single comma-separated value (`filter[status][in]=draft,sent`, what people type and
 * what other frameworks accept) is split too, but only for a field whose values can never hold a
 * comma: numbers, ids, uuids, booleans, and enums none of whose options has one (A-11). On a free
 * text column `a,b` stays one value, so a title with a comma still matches exactly.
 *
 * @example
 * inValues(statusField, ['draft,sent']) // ['draft', 'sent']
 * inValues(titleField, ['Hello, world']) // ['Hello, world']
 */
function inValues(field: FieldMetadata, raw: readonly string[]): readonly string[] {
  const [only] = raw
  if (raw.length !== 1 || only === undefined || !only.includes(',')) return raw
  const commaFree =
    COMMA_FREE_KINDS.has(field.kind) ||
    (field.kind === 'enum' &&
      field.options !== undefined &&
      field.options.every((option) => !option.includes(',')))
  if (!commaFree) return raw
  // An empty item (`draft,,sent`, a trailing comma) is refused, never read as "".
  return only.split(',').map((item) => item.trim())
}

/** Text from a URL → the type the column's cast expects (booleans and doubles need conversion). */
function typedValue(field: FieldMetadata, value: string): unknown | typeof INVALID {
  if (field.cast === 'boolean')
    return value === 'true' || value === '1'
      ? true
      : value === 'false' || value === '0'
        ? false
        : INVALID
  if (field.cast === 'number') {
    const parsed = Number(value)
    return value.trim() !== '' && Number.isFinite(parsed) ? parsed : INVALID
  }
  return value
}

function applySearch(
  builder: Builder<AnyModelClass, ModelBase>,
  meta: OrmResourceMetadata,
  raw: string | null,
  issues: IssueInput[],
): void {
  if (raw === null || raw.trim() === '') return
  if (raw.length > MAX_SEARCH || raw.includes('\u0000') || !raw.isWellFormed()) {
    issues.push({ path: ['query', 'search'], code: 'too_long', params: { max: MAX_SEARCH } })
    return
  }
  const fields = meta.fields.filter((field) => !field.hidden)
  const text = fields.filter((field) => field.searchable === 'text').map((field) => field.name)
  const exact = fields.filter((field) => field.searchable === 'exact').map((field) => field.name)
  // AND between words, OR across columns (blueprint §5); a handful of words at most.
  const words = raw.trim().split(/\s+/).slice(0, MAX_SEARCH_WORDS)
  for (const word of words) builder.search(word, text, exact)
}

function applySort(
  builder: Builder<AnyModelClass, ModelBase>,
  meta: OrmResourceMetadata,
  raw: string | null,
  issues: IssueInput[],
): void {
  const fromDefault = raw === null || raw.trim() === ''
  const spec = fromDefault ? meta.defaultSort : raw
  const parts = spec.split(',').map((part) => part.trim())
  if (parts.length > MAX_SORTS) {
    issues.push({ path: ['query', 'sort'], code: 'too_many_sorts', params: { max: MAX_SORTS } })
    return
  }
  const accepted: string[] = []
  for (const part of parts) {
    const name = part.startsWith('-') ? part.slice(1) : part
    if (visibleField(meta, name)?.sortable !== true) {
      // The default sort on a field this user may not read is dropped, not reported: the order
      // would reveal its values, and the client never asked for it.
      if (!fromDefault)
        issues.push({ path: ['query', 'sort'], code: 'sort_not_allowed', params: { field: name } })
      continue
    }
    accepted.push(part)
  }
  // Deterministic order (blueprint §5): the primary key breaks every tie.
  const key = meta.primaryKey
  if (!accepted.some((part) => part === key || part === `-${key}`))
    accepted.push(accepted.at(-1)?.startsWith('-') === true ? `-${key}` : key)
  if (accepted.length > 0) builder.sort(accepted.join(','))
}

/**
 * The includes of one request, resolved (RFC-0009, RFC-0046 §5.1–5.2): every path to load, each
 * after the paths it goes through (`orders` before `orders.items`), and whether the stricter caps
 * of nested paths and `*` apply.
 */
interface IncludePlan {
  readonly paths: readonly string[]
  /** A nested path or `*`: per-parent caps on every to-many hop, and the row budget. */
  readonly extended: boolean
}

const NO_INCLUDES: IncludePlan = { paths: [], extended: false }

function parseIncludes(
  model: ResourceSource,
  raw: string | null,
  issues: IssueInput[],
  access: ResourceReadAccess | undefined,
): IncludePlan {
  if (raw === null || raw === '') return NO_INCLUDES
  const parts = [...new Set(raw.split(',').map((name) => name.trim()))]
  const wildcard = parts.includes('*')
  // `*` doesn't count against the five names: it has its own cap below.
  const explicit = parts.filter((part) => part !== '*')
  if (explicit.length > MAX_INCLUDES) {
    issues.push({
      path: ['query', 'include'],
      code: 'too_many_includes',
      params: { max: MAX_INCLUDES },
    })
    return NO_INCLUDES
  }
  const paths: string[] = []
  const add = (path: string): void => {
    if (!paths.includes(path)) paths.push(path)
  }
  const maxDepth = ormConfig().maxIncludeDepth
  for (const path of explicit) {
    const hops = path.split('.')
    if (hops.length > maxDepth) {
      issues.push({
        path: ['query', 'include'],
        code: 'include_too_deep',
        params: { max: maxDepth },
      })
      continue
    }
    // A nested path needs access decided by a controller (RFC-0046 §5.2): without one, only
    // the one-level includes of RFC-0009 are open, as before.
    const walked =
      hops.length > 1 && access === undefined ? undefined : walkPath(model, hops, access)
    if (walked === undefined) {
      // Unknown, not allow-listed and refused hops answer alike (RFC-0009 §1c).
      issues.push({
        path: ['query', 'include'],
        code: 'include_not_allowed',
        params: { relation: path },
      })
      warnRefusedInclude(model)
    } else walked.forEach(add)
  }
  if (wildcard) {
    const names = resourceMetadataOf(model).relations.map((relation) => relation.name)
    const max = ormConfig().maxWildcardIncludes
    // Checked against the allow-list, before any policy: the answer never depends on what the
    // caller may see.
    if (names.length > max)
      issues.push({ path: ['query', 'include'], code: 'too_many_includes', params: { max } })
    else if (access?.wildcard === undefined)
      // No controller decided what `*` may reach (plain `Model.paginate(query)` in app code, or a
      // controller with `relatedQueries = false`): refused, never every relation unchecked.
      issues.push({
        path: ['query', 'include'],
        code: 'include_not_allowed',
        params: { relation: '*' },
      })
    else
      for (const name of access.wildcard)
        if (includableModel(model, name) !== undefined && access.includes.has(name)) add(name)
  }
  return { paths, extended: wildcard || explicit.some((path) => path.includes('.')) }
}

/**
 * The paths one include path goes through (`orders`, `orders.items`), when every hop is an
 * allow-listed relation of the model before it and, with access decided, cleared by the
 * controller; `undefined` otherwise.
 */
function walkPath(
  model: ResourceSource,
  hops: readonly string[],
  access: ResourceReadAccess | undefined,
): string[] | undefined {
  const walked: string[] = []
  let current = model
  for (const hop of hops) {
    const path = walked.length === 0 ? hop : `${walked.at(-1)}.${hop}`
    const related = includableModel(current, hop)
    if (related === undefined || (access !== undefined && !access.includes.has(path)))
      return undefined
    walked.push(path)
    current = related
  }
  return walked
}

/** The top-level include names of a plan (what a row shows next to its fields). */
function topLevel(plan: IncludePlan): string[] {
  return plan.paths.filter((path) => !path.includes('.'))
}

/** The direct children of `prefix` in a plan (`''` for the top level). */
function childrenOf(plan: IncludePlan, prefix: string): string[] {
  const start = prefix === '' ? '' : `${prefix}.`
  return plan.paths
    .filter((path) => path.startsWith(start) && !path.slice(start.length).includes('.'))
    .map((path) => path.slice(start.length))
}

/**
 * `?withCount=orders,tags` (RFC-0046 §5.4): allow-listed `hasMany` / `belongsToMany` relations,
 * cleared by the controller when access was decided, at most `maxRelationCounts`.
 */
function parseCounts(
  model: ResourceSource,
  raw: string | null,
  issues: IssueInput[],
  access: ResourceReadAccess | undefined,
): string[] {
  if (raw === null || raw === '') return []
  const names = [...new Set(raw.split(',').map((name) => name.trim()))]
  const max = ormConfig().maxRelationCounts
  if (names.length > max) {
    issues.push({ path: ['query', 'withCount'], code: 'too_many_counts', params: { max } })
    return []
  }
  const accepted: string[] = []
  for (const name of names) {
    if (
      !isToMany(model, name) ||
      includableModel(model, name) === undefined ||
      // Counts need access decided by a controller: each counts under the related list scope.
      access?.counts?.has(name) !== true
    )
      issues.push({
        path: ['query', 'withCount'],
        code: 'count_not_allowed',
        params: { relation: name },
      })
    else accepted.push(name)
  }
  return accepted
}

/** The allow-listed kind of `name` on `model`. */
function relationKind(
  model: ResourceSource,
  name: string,
): 'belongsTo' | 'hasMany' | 'belongsToMany' | undefined {
  return resourceMetadataOf(model).relations.find((relation) => relation.name === name)?.kind
}

function isToMany(model: ResourceSource, name: string): boolean {
  const kind = relationKind(model, name)
  return kind === 'hasMany' || kind === 'belongsToMany'
}

function countKeys(counts: readonly string[]): string[] {
  return counts.map((name) => `${name}_count`)
}

function parseFields(
  meta: OrmResourceMetadata,
  raw: string | null,
  issues: IssueInput[],
): string[] | undefined {
  if (raw === null) return undefined
  const names = [...new Set(raw.split(',').map((name) => name.trim()))].filter(
    (name) => name !== '',
  )
  const accepted: string[] = [meta.primaryKey]
  for (const name of names) {
    if (visibleField(meta, name) === undefined)
      issues.push({ path: ['query', 'fields'], code: 'unknown_field', params: { field: name } })
    else if (!accepted.includes(name)) accepted.push(name)
  }
  return accepted
}

/**
 * The largest `page[size]` a resource list accepts: `configureOrm({ maxPerPage })`, capped at
 * 100 so one request never reads an unbounded page. The same for every resource, which is why
 * the manifest can tell a client once (`PivotDescriptor.maxPerPage`, RFC-0011) instead of letting
 * it guess and meet a 422 `invalid_page_size`.
 *
 * @example
 * maxListPageSize() // 100 (the default)
 */
export function maxListPageSize(): number {
  return Math.min(ormConfig().maxPerPage, 100)
}

interface PageRequest {
  readonly number: number
  readonly size: number
  readonly withTotal: boolean
}

function parsePage(
  meta: OrmResourceMetadata,
  query: URLSearchParams,
  issues: IssueInput[],
): PageRequest {
  const max = maxListPageSize()
  let size = Math.min(meta.perPage, max)
  const sizeRaw = query.get('page[size]')
  if (sizeRaw !== null) {
    const parsed = Number(sizeRaw)
    if (!/^\d{1,4}$/.test(sizeRaw) || parsed < 1 || parsed > max)
      issues.push({ path: ['query', 'page', 'size'], code: 'invalid_page_size', params: { max } })
    else size = parsed
  }
  let number = 1
  const numberRaw = query.get('page[number]')
  if (numberRaw !== null) {
    const parsed = Number(numberRaw)
    if (!/^\d{1,6}$/.test(numberRaw) || parsed < 1)
      issues.push({ path: ['query', 'page', 'number'], code: 'invalid_page_number' })
    else number = parsed
  }
  if (number * size > MAX_PAGE_DEPTH)
    issues.push({
      path: ['query', 'page', 'number'],
      code: 'page_too_deep',
      params: { max: MAX_PAGE_DEPTH },
    })
  const total = query.get('page[total]')
  if (total !== null && total !== 'true' && total !== 'false')
    issues.push({ path: ['query', 'page', 'total'], code: 'invalid_type' })
  return { number, size, withTotal: total === 'true' }
}

/** A field the API may name: in the metadata and not hidden. */
function visibleField(meta: OrmResourceMetadata, name: string): FieldMetadata | undefined {
  const field = meta.fields.find((candidate) => candidate.name === name)
  return field === undefined || field.hidden ? undefined : field
}

/** Server-side list conditions (`indexConstraints`): ANDed, `anyOf` ORed. */
function applyConstraint(
  builder: Builder<AnyModelClass, ModelBase>,
  constraint: Constraint,
  conjunction: 'and' | 'or',
  primaryKey: string,
): void {
  const add = (target: Builder<AnyModelClass, ModelBase>): void => {
    if ('anyOf' in constraint) {
      if (constraint.anyOf.length === 0) {
        // "Any of nothing" matches nothing: fail closed, never "no condition".
        target.filter(primaryKey, 'null', true)
        return
      }
      target.where((group) => {
        for (const member of constraint.anyOf) applyConstraint(group, member, 'or', primaryKey)
      })
      return
    }
    if (constraint.equals === null) target.filter(constraint.column, 'null', true)
    // Exact, like the policy's own `view`: MySQL's default collations would fold case and accents.
    else target.whereExactly(constraint.column, constraint.equals)
  }
  if (conjunction === 'and') add(builder)
  else builder.orWhere((group) => add(group))
}

/** A model class with its `Model()` options: what the metadata is derived from. */
function isResourceSource(value: unknown): value is ResourceSource {
  return isModelRuntime(value) && typeof Reflect.get(value, 'options') === 'object'
}

/** The metadata as one user may use it: unreadable fields count as hidden (never named). */
function readableMeta(
  meta: OrmResourceMetadata,
  readable: readonly string[] | undefined,
): OrmResourceMetadata {
  if (readable === undefined) return meta
  const allowed = new Set([...readable, meta.primaryKey])
  return {
    ...meta,
    fields: meta.fields.map((field) =>
      allowed.has(field.name) ? field : { ...field, hidden: true },
    ),
  }
}

/** The fields of (readable) metadata a row may show. */
function readableKeys(meta: OrmResourceMetadata): string[] {
  return meta.fields.filter((field) => !field.hidden).map((field) => field.name)
}

/**
 * Load a plan's includes onto `rows`, one query per relation and level (RFC-0009, RFC-0046 §5.2).
 * Every hop is limited by the related policy's list scope, its `view` per row (a refused row is
 * dropped before anything under it is loaded) and its readable fields. A `belongsToMany` hop is
 * capped per parent as before; in an extended plan (a nested path or `*`) every to-many hop is,
 * and all hops together share the `maxIncludedRows` budget.
 */
async function loadIncludes(
  model: ResourceSource,
  rows: readonly ModelBase[],
  plan: IncludePlan,
  access: ResourceReadAccess | undefined,
  truncated: Set<string>,
): Promise<void> {
  if (plan.paths.length === 0 || rows.length === 0) return
  const max = ormConfig().maxIncludedRows
  const budget = plan.extended
    ? includeBudget(max, () => new StrutvaneError('include_too_large', { params: { max } }))
    : undefined
  await loadLevel({ model, parents: rows, prefix: '', plan, access, truncated, budget })
}

interface IncludeLevel {
  readonly model: ResourceSource
  readonly parents: readonly ModelBase[]
  /** The path of `parents` (`''` at the top). */
  readonly prefix: string
  readonly plan: IncludePlan
  readonly access: ResourceReadAccess | undefined
  readonly truncated: Set<string>
  readonly budget: IncludeBudget | undefined
}

async function loadLevel(level: IncludeLevel): Promise<void> {
  const { model, parents, prefix, plan, access, truncated, budget } = level
  for (const name of childrenOf(plan, prefix)) {
    const path = prefix === '' ? name : `${prefix}.${name}`
    const related = includableModel(model, name)
    if (related === undefined) continue
    const rule = access?.includes.get(path)
    const kind = relationKind(model, name)
    const capped = kind === 'belongsToMany' || (plan.extended && kind === 'hasMany')
    const key = related.info().primaryKey.name
    const max = ormConfig().maxIncludedPerParent
    const constrain = (query: Builder<AnyModelClass, ModelBase>): void => {
      for (const constraint of rule?.constraints ?? [])
        applyConstraint(query, constraint, 'and', key)
      if (capped)
        capPerParent(query, {
          max,
          onCut: () => truncated.add(path),
          ...(budget === undefined ? {} : { budget }),
        })
    }
    const loaded = await model
      .relation(name)
      .eagerLoad(parents, name, (query: never) => Reflect.apply(constrain, undefined, [query]))
    // Capped hops count their rows as they read them; a belongsTo hop reads one row per parent.
    if (!capped) budget?.spend(loaded.length)
    const children = childrenOf(plan, path)
    const keys =
      rule?.readable === undefined
        ? undefined
        : readableKeys(readableMeta(resourceMetadataOf(related), rule.readable))
    const kept = new Set<ModelBase>()
    for (const parent of parents) {
      const value = attribute(parent, name)
      if (Array.isArray(value)) {
        const shown = await visibleOnly(value, rule, keys, children)
        setLoaded(parent, name, shown)
        for (const row of shown) if (isModel(row)) kept.add(row)
      } else if (value instanceof Object) {
        const [shown] = await visibleOnly([value], rule, keys, children)
        setLoaded(parent, name, shown ?? null)
        if (isModel(shown)) kept.add(shown)
      }
    }
    if (children.length > 0 && kept.size > 0)
      await loadLevel({ ...level, model: related, parents: [...kept], prefix: path })
  }
}

/** `?withCount=` on a list: each count limited to the related policy's list scope. */
function countConstraints(
  model: ResourceSource,
  counts: readonly string[],
  access: ResourceReadAccess | undefined,
): Record<string, (query: Builder<AnyModelClass, ModelBase>) => void> {
  const constrained: Record<string, (query: Builder<AnyModelClass, ModelBase>) => void> = {}
  for (const name of counts) {
    const related = includableModel(model, name)
    const rule: CountAccess | undefined = access?.counts?.get(name)
    const key = related?.info().primaryKey.name ?? 'id'
    constrained[name] = (query) => {
      for (const constraint of rule?.constraints ?? [])
        applyConstraint(query, constraint, 'and', key)
    }
  }
  return constrained
}

/** `?withCount=` on one record: the same counts, read with one query for that row. */
async function countOnto(
  model: ResourceSource,
  record: ModelBase,
  counts: readonly string[],
  access: ResourceReadAccess | undefined,
): Promise<void> {
  const primaryKey = resourceMetadataOf(model).primaryKey
  const counter = new Builder<AnyModelClass, ModelBase>(model)
  const id = attribute(record, primaryKey)
  const value = typeof id === 'bigint' ? id.toString() : id
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new OrmUsageError(
      'parent_not_saved',
      `${model.name} has no ${primaryKey} to count relations for. Save it first.`,
    )
  // The record is already in hand (possibly soft-deleted, after a restore): count for it as it is.
  counter.withTrashed().whereExactly(primaryKey, value)
  const [row] = await counter
    .withCount(countConstraints(model, counts, access))
    .limit(1)
    .get()
  for (const key of countKeys(counts))
    setLoaded(record, key, row === undefined ? 0 : attribute(row, key))
}

async function visibleOnly(
  records: readonly unknown[],
  rule: IncludeAccess | undefined,
  keys: readonly string[] | undefined,
  children: readonly string[],
): Promise<unknown[]> {
  const kept: unknown[] = []
  for (const record of records) {
    if (rule !== undefined && !(await rule.visible(record))) continue
    if (keys !== undefined && isModel(record)) record.setVisible([...keys, ...children])
    kept.push(record)
  }
  return kept
}

function isModel(value: unknown): value is ModelBase {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'setVisible') === 'function'
  )
}

function singularParam(table: string): string {
  return table.endsWith('s') ? table.slice(0, -1) : table
}
