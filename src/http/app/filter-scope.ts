/**
 * Row filters (`QueryFilter`, the contract a `PermissionProvider` and the `resource.beforeQuery`
 * hook speak) and the v2 list conditions (`Constraint`, what a policy's `viewScope` and the ORM
 * speak), translated in both directions, plus the in-memory check of a record against a list of
 * conditions. One module, so the role-map policy and the v2 `resource.beforeQuery` wiring can
 * never translate a filter in two different ways.
 *
 * **Filter → conditions ({@link scopeFromFilter}) narrows, never widens.** Conditions can say
 * "column equals value", "any of" and "all of" (a list); a filter can say much more. What can't be
 * said exactly is narrowed: an unsupported part of an `and` makes the result match nothing, an
 * unsupported alternative of an `or` is dropped, and an actor value that is missing or null
 * matches nothing. Only the columns of the table's {@link ResourceDescription} may be compared
 * (the ones memory and SQL compare alike), with values converted strictly to the column's type
 * ({@link asType}).
 *
 * **Conditions → filter ({@link filterOfConstraints})** is exact: it is how a policy's list scope
 * is shown to a `resource.beforeQuery` handler as "the policy filter".
 *
 * **Conditions on one record ({@link matchesConstraints})** answer what the SQL answers for the
 * same row, for the columns a description holds; a column outside it, or a value that can't be
 * converted, never matches (fail closed).
 *
 * @module
 */

import type { Actor } from '../../contracts/actor.ts'
import type { FilterOperand, QueryFilter } from '../../contracts/query-filter.ts'
import type { ResourceColumnType, ResourceDescription } from '../../contracts/resource-catalog.ts'
import type { Constraint, ResourceValue } from './resource-model.ts'

/** The aliases the contract reserves (`contracts/resource-catalog.ts`, "Field names"). */
const TENANT_ALIAS = 'tenantId'
const OWNER_ALIAS = 'ownerId'

/**
 * "Any of nothing": a condition no row meets (the ORM writes it as `<primary key> IS NULL`).
 *
 * @example
 * const constraints: readonly Constraint[] = [NO_ROWS] // an empty list
 */
export const NO_ROWS: Constraint = Object.freeze({ anyOf: Object.freeze([]) })

const INTEGER_TEXT = /^-?(?:0|[1-9]\d*)$/
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * `value` exactly as a column of `type` holds it, or `undefined` when it can't be one without
 * guessing. Strict on purpose: `Number('')` is 0 and `Number(' 7 ')` is 7, so a lenient
 * conversion could turn an empty actor id into a match on row 0; an integer past 2^53 can't be
 * compared exactly in JavaScript; and a non-UUID text compared with a PostgreSQL uuid column is a
 * server error. Every `undefined` makes the condition match nothing (fail closed).
 *
 * @example
 * asType('7', 'integer') // 7
 * asType('', 'integer') // undefined
 */
export function asType(
  value: unknown,
  type: ResourceColumnType,
): string | number | boolean | undefined {
  switch (type) {
    case 'integer': {
      const number =
        typeof value === 'bigint'
          ? Number(value)
          : typeof value === 'string' && INTEGER_TEXT.test(value)
            ? Number(value)
            : value
      return typeof number === 'number' && Number.isSafeInteger(number) ? number : undefined
    }
    case 'float': {
      const number = typeof value === 'string' && NUMBER_TEXT.test(value) ? Number(value) : value
      return typeof number === 'number' && Number.isFinite(number) ? number : undefined
    }
    case 'boolean':
      if (value === true || value === 1 || value === 1n) return true
      if (value === false || value === 0 || value === 0n) return false
      return undefined
    case 'uuid':
      return typeof value === 'string' && UUID_TEXT.test(value) ? value : undefined
    default:
      if (typeof value === 'string') return value
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
  }
}

/** What a filter field names in SQL: the alias's column, or a described column. */
function columnFor(description: ResourceDescription, field: string): string | undefined {
  if (field === TENANT_ALIAS) return description.tenantColumn
  if (field === OWNER_ALIAS) return description.ownerColumn
  return description.columns.some((column) => column.name === field) ? field : undefined
}

/** An operand's value for `actor`; `undefined` when it has none (then the condition fails). */
function operandValue(operand: FilterOperand, actor: Actor | null): ResourceValue | undefined {
  if (typeof operand !== 'object') return operand
  if (actor === null) return undefined
  const key = operand.$actor
  if (key === 'id') return actor.id
  if (key === 'tenantId') return actor.tenantId
  const value: unknown = actor.attrs[key.slice('attrs.'.length)]
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined
}

/** The type a description gives `column`, or `undefined` when it doesn't describe it. */
function typeOf(description: ResourceDescription, column: string): ResourceColumnType | undefined {
  return description.columns.find((candidate) => candidate.name === column)?.type
}

/** The value as the column stores it (an integer column compares numbers), or `undefined`. */
function asColumnValue(
  description: ResourceDescription,
  column: string,
  value: ResourceValue,
): ResourceValue | undefined {
  const type = typeOf(description, column)
  return type === undefined ? undefined : asType(value, type)
}

/**
 * A filter as list conditions: `true` (every row), `false` (no row), or conditions to AND.
 *
 * @example
 * const scope: FilterScope = [{ column: 'owner_id', equals: 7 }]
 */
export type FilterScope = boolean | readonly Constraint[]

/**
 * Turn a row filter into list conditions, or narrower (see the module docs).
 *
 * @example
 * scopeFromFilter({ op: 'eq', field: 'ownerId', value: { $actor: 'id' } }, projects, actor)
 * // [{ column: 'owner_id', equals: 7 }]
 */
export function scopeFromFilter(
  filter: QueryFilter,
  description: ResourceDescription,
  actor: Actor | null,
): FilterScope {
  switch (filter.op) {
    case 'true':
      return true
    case 'false':
      return false
    case 'and': {
      const all: Constraint[] = []
      for (const part of filter.filters) {
        const scope = scopeFromFilter(part, description, actor)
        if (scope === false) return false
        if (scope !== true) all.push(...scope)
      }
      return all.length === 0 ? true : all
    }
    case 'or': {
      const any: Constraint[] = []
      for (const part of filter.filters) {
        const scope = scopeFromFilter(part, description, actor)
        if (scope === true) return true
        // An alternative of several conditions can't sit in anyOf: dropping it only narrows.
        if (scope !== false && scope.length === 1 && scope[0] !== undefined) any.push(scope[0])
      }
      if (any.length === 0) return false
      return any.length === 1 && any[0] !== undefined ? [any[0]] : [{ anyOf: any }]
    }
    case 'eq': {
      const column = columnFor(description, filter.field)
      const value = operandValue(filter.value, actor)
      if (column === undefined || value === undefined || value === null) return false
      const stored = asColumnValue(description, column, value)
      return stored === undefined ? false : [{ column, equals: stored }]
    }
    default:
      // Any other operator can't be written as list conditions: no rows (fail closed).
      return false
  }
}

/**
 * A {@link FilterScope} as the conditions to AND into a query: none for `true`, {@link NO_ROWS}
 * for `false`.
 *
 * @example
 * constraintsOfScope(false) // [NO_ROWS]
 */
export function constraintsOfScope(scope: FilterScope): readonly Constraint[] {
  if (scope === true) return []
  if (scope === false) return [NO_ROWS]
  return scope
}

/** One condition as a filter: `equals: null` is `isNull` (a filter never compares with null). */
function filterOfConstraint(constraint: Constraint): QueryFilter {
  if ('anyOf' in constraint) return { op: 'or', filters: constraint.anyOf.map(filterOfConstraint) }
  if (constraint.equals === null) return { op: 'isNull', field: constraint.column }
  return { op: 'eq', field: constraint.column, value: constraint.equals }
}

/**
 * Conditions as the exact filter they mean: a list is `and` (an empty list is `true`), `anyOf`
 * is `or` (empty: `false`), `equals: null` is `isNull`. Field names are the column names. Frozen,
 * so a hook handler can't change what other handlers see.
 *
 * @example
 * filterOfConstraints([{ column: 'owner_id', equals: 7 }])
 * // { op: 'and', filters: [{ op: 'eq', field: 'owner_id', value: 7 }] }
 */
export function filterOfConstraints(constraints: readonly Constraint[]): QueryFilter {
  if (constraints.length === 0) return Object.freeze({ op: 'true' })
  return deepFreeze({ op: 'and', filters: constraints.map(filterOfConstraint) })
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * `filter` with every node that *is* `known` (the same object) replaced by `true`. When the
 * result is ANDed with `known` anyway, this is exact for any shape of `filter` (under "`known` is
 * true", a node equal to it is true), and it spares the translation of `known`'s own conditions,
 * which may compare columns {@link scopeFromFilter} can't.
 *
 * @example
 * withoutKnown({ op: 'and', filters: [policy, mine] }, policy) // { op: 'and', filters: [{ op: 'true' }, mine] }
 */
export function withoutKnown(filter: QueryFilter, known: QueryFilter): QueryFilter {
  if (filter === known) return { op: 'true' }
  switch (filter.op) {
    case 'and':
    case 'or':
      return { op: filter.op, filters: filter.filters.map((part) => withoutKnown(part, known)) }
    case 'not':
      return { op: 'not', filter: withoutKnown(filter.filter, known) }
    default:
      return filter
  }
}

/**
 * Does `record` meet every condition? Values are read from the record's own properties and
 * converted to the column's type the way {@link scopeFromFilter} converts the compared values, so
 * the answer is the SQL's for the described columns. A column the description doesn't hold, or a
 * value that can't be converted exactly, never matches; `anyOf` of nothing never matches.
 *
 * @example
 * matchesConstraints(ticket, [{ column: 'owner_id', equals: 7 }], tickets) // true for owner 7
 */
export function matchesConstraints(
  record: unknown,
  constraints: readonly Constraint[],
  description: ResourceDescription,
): boolean {
  return constraints.every((constraint) => matches(record, constraint, description))
}

function matches(
  record: unknown,
  constraint: Constraint,
  description: ResourceDescription,
): boolean {
  if ('anyOf' in constraint)
    return constraint.anyOf.some((member) => matches(record, member, description))
  if (typeof record !== 'object' || record === null) return false
  const type = typeOf(description, constraint.column)
  if (type === undefined) return false
  const raw: unknown = Reflect.get(record, constraint.column)
  if (constraint.equals === null) return raw === null
  const stored = asType(raw, type)
  const wanted = asType(constraint.equals, type)
  return stored !== undefined && wanted !== undefined && stored === wanted
}
