/**
 * The two read hooks of the integration map (hub `docs/17-integration-map.md` §4) on the v2
 * `ResourceController`, with the payloads and meaning the v1 resource routes give them:
 *
 * - **`resource.beforeQuery`** (`resource`, `action`, `actor`, `filter`): narrows the rows an
 *   action may touch. `filter` is the policy's list scope (`viewScope`) as a `QueryFilter`
 *   ({@link filterOfConstraints}); a handler returns `{ filter }`, which is translated to list
 *   conditions (`filter-scope.ts`, narrowing whatever it can't say exactly) and **ANDed** with the
 *   policy's scope: a hook can narrow, never widen (one returning `{ op: 'true' }` changes
 *   nothing). The conditions go into the SQL *and* are checked on every loaded row in memory, the
 *   way `viewScope` and `view` both decide a list: a row is shown only when both agree.
 * - **`resource.serialize`** (`resource`, `type`, `actor`, `record`): shapes every record leaving
 *   the API (lists, show, the records store/update/restore return, and each included row, with
 *   the related resource's name). `record` is the JSON form, hidden and unreadable fields already
 *   removed, *without* its included relations: those are serialised on their own and put back.
 *
 * Both are **fail closed**: a handler's error fails the request (a Strutvane error becomes that
 * problem, anything else a 500) and nothing is answered from a half-run chain; a handler result
 * that isn't a filter / a record is a 500 too. Handlers run in registration order (the hook
 * registry's order). With no handler registered nothing runs and nothing changes: no extra query,
 * no extra copy.
 *
 * @module
 */

import type { QueryFilter } from '../../contracts/query-filter.ts'
import { HooksToken } from '../../core/tokens.ts'
import { currentApplication } from '../../foundation/current.ts'
import { lowerCamel } from '../../model/naming.ts'
import type { HttpContext } from './context.ts'
import {
  constraintsOfScope,
  filterOfConstraints,
  matchesConstraints,
  NO_ROWS,
  scopeFromFilter,
  withoutKnown,
} from './filter-scope.ts'
import { describeTable } from './resource-catalog.ts'
import type {
  Constraint,
  IncludeAccess,
  ResourceModel,
  ResourceReadAccess,
  ResourceRecord,
} from './resource-model.ts'
import { actorOf } from './role-map-policy.ts'

/**
 * The `action` a `resource.beforeQuery` payload names: the policy ability being checked (v1's
 * `ACTION_PERMISSIONS`: a list is `viewAny`, one record `view`, …).
 *
 * @example
 * const action: QueryAction = 'viewAny'
 */
export type QueryAction = 'viewAny' | 'view' | 'create' | 'update' | 'delete' | 'restore'

/**
 * What the `resource.beforeQuery` handlers added for one model and action: the conditions to AND
 * into its query, and the same conditions checked on one loaded record. No conditions means the
 * handlers narrowed nothing.
 *
 * @example
 * const hook = await queryHookScope(ctx, Post, 'viewAny', async () => [])
 * if (!hook.matches(post)) throw new NotFoundError('post')
 */
export interface QueryHookScope {
  readonly constraints: readonly Constraint[]
  matches(record: unknown): boolean
}

const UNCHANGED: QueryHookScope = Object.freeze({
  constraints: Object.freeze([]) as readonly Constraint[],
  matches: () => true,
})

/** Matches nothing: a narrowing that can't be applied to this table. */
const NOTHING: QueryHookScope = Object.freeze({
  constraints: Object.freeze([NO_ROWS]),
  matches: () => false,
})

function hookRegistry() {
  return currentApplication('ResourceController').container.make(HooksToken)
}

/** A `QueryFilter`-shaped value: an object with a string `op` (its parts are checked later). */
function isFilter(value: unknown): value is QueryFilter {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'op') === 'string'
}

/** A plain JSON object (not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Run the `resource.beforeQuery` handlers for `model` and `action`, and turn what they returned
 * into list conditions (see the module docs). `policyConstraints` gives the policy's list scope
 * for the payload; it is only called when a handler is registered.
 *
 * Failure scenarios: a handler throws (the error propagates, the request fails); a handler
 * returns something that isn't a filter, or one whose parts can't be read (a 500 naming the
 * resource and action); the table isn't one the resource catalog describes (an internal table, or
 * one sharing its resource name with another), so no column can be compared: nothing matches.
 *
 * @example
 * const hook = await queryHookScope(ctx, Post, 'viewAny', () => controllerScope())
 * const constraints = [...scope, ...hook.constraints]
 */
export async function queryHookScope(
  ctx: HttpContext,
  model: ResourceModel,
  action: QueryAction,
  policyConstraints: () => Promise<readonly Constraint[]>,
): Promise<QueryHookScope> {
  const hooks = hookRegistry()
  if (hooks.order('resource.beforeQuery').length === 0) return UNCHANGED
  const meta = model.metadata()
  const filter = filterOfConstraints(await policyConstraints())
  const result: unknown = await hooks.run('resource.beforeQuery', {
    resource: meta.model,
    action,
    actor: ctx.user,
    filter,
  })
  const extra: unknown = isRecord(result) ? result['filter'] : undefined
  if (extra === undefined || extra === filter) return UNCHANGED
  if (!isFilter(extra))
    throw new Error(
      `A resource.beforeQuery handler returned { filter } that is not a QueryFilter for ${meta.model}.${action}; return the payload unchanged, or a filter such as { op: 'eq', field: 'owner_id', value: { $actor: 'id' } }.`,
    )
  const description = describeTable(meta.table)
  if (description === undefined) return NOTHING
  let constraints: readonly Constraint[]
  try {
    constraints = constraintsOfScope(
      scopeFromFilter(withoutKnown(extra, filter), description, actorOf(ctx.user)),
    )
  } catch (error) {
    // A malformed filter tree is the handler's bug: a 500 (logged), never a 4xx to probe.
    throw new Error(
      `A resource.beforeQuery handler returned a malformed filter for ${meta.model}.${action}.`,
      { cause: error },
    )
  }
  if (constraints.length === 0) return UNCHANGED
  return Object.freeze({
    constraints,
    matches: (record: unknown) => matchesConstraints(record, constraints, description),
  })
}

/**
 * Refuse `record` unless it is inside what the `resource.beforeQuery` handlers allow for every
 * one of `actions` (each run once, in order). `refuse` builds the error: a 404 before a change
 * (a row outside the scope answers like a missing one, as in v1), a 403 after one (inside the
 * write's transaction, so the change is rolled back).
 *
 * @example
 * await assertInQueryScope(ctx, Post, post, ['view'], scope, () => new NotFoundError('post'))
 */
export async function assertInQueryScope(
  ctx: HttpContext,
  model: ResourceModel,
  record: unknown,
  actions: readonly QueryAction[],
  policyConstraints: () => Promise<readonly Constraint[]>,
  refuse: () => Error,
): Promise<void> {
  for (const action of actions) {
    const hook = await queryHookScope(ctx, model, action, policyConstraints)
    if (!hook.matches(record)) throw refuse()
  }
}

/**
 * After a write, inside its transaction: read the row again and refuse it (`refuse`, a 403 that
 * rolls the write back) unless it is still inside the `resource.beforeQuery` scope of every one of
 * `actions`. The re-read happens only when a handler narrowed something.
 *
 * @example
 * await assertStillInQueryScope(ctx, Post, post, ['view', 'update'], scope, forbidden)
 */
export async function assertStillInQueryScope(
  ctx: HttpContext,
  model: ResourceModel,
  record: ResourceRecord,
  actions: readonly QueryAction[],
  policyConstraints: () => Promise<readonly Constraint[]>,
  refuse: () => Error,
): Promise<void> {
  const hooks: QueryHookScope[] = []
  for (const action of actions)
    hooks.push(await queryHookScope(ctx, model, action, policyConstraints))
  if (hooks.every((hook) => hook.constraints.length === 0)) return
  const key = model.metadata().primaryKey
  const fresh = await model.resolveRouteBinding(String(record.routeKey(key)), key)
  if (fresh === null || !hooks.every((hook) => hook.matches(fresh))) throw refuse()
}

/**
 * `access` with each include narrowed by the related resource's `resource.beforeQuery` handlers
 * (action `viewAny`: an include is a list of related rows, which the controller authorizes with
 * the related policy's `viewAny`): their conditions are ANDed into the eager load, and every
 * loaded related row must meet them as well as the related policy's `view`.
 *
 * @example
 * const access = await withIncludeQueryHooks(ctx, Post, await controller.readAccess(ctx, policy))
 */
export async function withIncludeQueryHooks(
  ctx: HttpContext,
  model: ResourceModel,
  access: ResourceReadAccess,
): Promise<ResourceReadAccess> {
  if (access.includes.size === 0 || hookRegistry().order('resource.beforeQuery').length === 0)
    return access
  const includes = new Map<string, IncludeAccess>()
  for (const [name, rule] of access.includes) {
    const related = model.includable?.(name)
    // The model refuses a name it can't include (422); an unknown related model shows nothing.
    const hook =
      related === undefined
        ? NOTHING
        : await queryHookScope(ctx, related, 'viewAny', async () => rule.constraints)
    includes.set(
      name,
      hook === UNCHANGED
        ? rule
        : {
            constraints: [...rule.constraints, ...hook.constraints],
            readable: rule.readable,
            visible: async (record) => hook.matches(record) && (await rule.visible(record)),
          },
    )
  }
  return { readable: access.readable, includes }
}

/**
 * One record as the response body shows it, after the `resource.serialize` handlers: the
 * record's JSON form with its own fields passed to the handlers of `model`, and each included
 * relation (a key the model can include, holding a row, a list of rows or `null`) passed row by
 * row to the handlers of the related model, then put back under its key. Without handlers the
 * record itself is returned (serialised by `JSON.stringify` as before).
 *
 * @example
 * return ctx.json({ data: await serializeForResponse(ctx, Post, post) })
 */
export async function serializeForResponse(
  ctx: HttpContext,
  model: ResourceModel,
  record: ResourceRecord,
): Promise<unknown> {
  const hooks = hookRegistry()
  if (hooks.order('resource.serialize').length === 0) return record
  return serializeJson(hooks, ctx, model, record.toJSON(), true)
}

/**
 * {@link serializeForResponse} for a page of records, one by one in order.
 *
 * @example
 * return ctx.json({ data: await serializeAllForResponse(ctx, Post, rows), meta })
 */
export async function serializeAllForResponse(
  ctx: HttpContext,
  model: ResourceModel,
  records: readonly ResourceRecord[],
): Promise<readonly unknown[]> {
  const hooks = hookRegistry()
  if (hooks.order('resource.serialize').length === 0) return records
  const out: unknown[] = []
  for (const record of records)
    out.push(await serializeJson(hooks, ctx, model, record.toJSON(), true))
  return out
}

async function serializeJson(
  hooks: ReturnType<typeof hookRegistry>,
  ctx: HttpContext,
  model: ResourceModel,
  json: unknown,
  withRelations: boolean,
): Promise<Record<string, unknown>> {
  const name = model.metadata().model
  if (!isRecord(json))
    throw new Error(`A ${name} record's JSON form is not an object, so it can't be serialised.`)
  const own: Record<string, unknown> = {}
  const relations: [string, ResourceModel, unknown][] = []
  for (const [key, value] of Object.entries(json)) {
    // A relation is a key the model can include holding a row, rows or null (nothing loaded or
    // nothing visible); a JSON column holds a value of its own and is a field.
    const related =
      withRelations && (value === null || typeof value === 'object')
        ? model.includable?.(key)
        : undefined
    if (related === undefined) own[key] = value
    else relations.push([key, related, value])
  }
  const hooked: unknown = await hooks.run('resource.serialize', {
    resource: name,
    type: lowerCamel(name),
    actor: ctx.user,
    record: own,
  })
  const out: unknown = isRecord(hooked) ? hooked['record'] : undefined
  if (!isRecord(out))
    throw new Error(
      `A resource.serialize handler returned no record for ${name}; return the payload with a changed record, or nothing to keep it.`,
    )
  const result: Record<string, unknown> = { ...out }
  for (const [key, related, value] of relations) {
    if (value === null) result[key] = null
    else if (Array.isArray(value)) {
      const rows: Record<string, unknown>[] = []
      for (const row of value) rows.push(await serializeJson(hooks, ctx, related, row, false))
      result[key] = rows
    } else result[key] = await serializeJson(hooks, ctx, related, value, false)
  }
  return result
}
