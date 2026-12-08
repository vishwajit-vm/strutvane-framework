/**
 * The relation **allow-list** the running app takes from `.strutvane/resources.json` (RFC-0009
 * §1, as accepted 2026-12-06), and the check that the model still matches it.
 *
 * `node strut migrate` decides which model methods are relations, from the syntax tree, and writes
 * them per resource into `resources.json`. At boot the app registers that list here. An
 * `?include=` can then only name a relation that is:
 * 1. **allow-listed** for the model's table (a method `migrate` never saw is never includable);
 * 2. **still in the relation shape** (`Model.relationNames()`: identifier-agnostic, so a build that
 *    renames `Tag` to `e` changes nothing);
 * 3. **still the same relation**: after calling the method (safe, the shape is verified) its
 *    `describe()` matches the allow-listed kind, table, keys and pivot.
 *
 * **Drift** (a model edited without running `migrate`) can therefore never widen what is
 * includable. A drifted relation is refused like an unknown name (422 `include_not_allowed`), and
 * one warning per relation names the model, the method and the fix (`node strut migrate`).
 *
 * **No allow-list registered** (an app without `resources.json`, or code that never booted an
 * app): nothing is includable. Fail closed.
 *
 * @module
 */
import { OrmUsageError } from './errors.ts'
import {
  type DeclaredRelation,
  RELATION_KINDS,
  type RelationKind,
  sameRelation,
} from './relation-methods.ts'
import type { ModelRuntime } from './runtime.ts'

/**
 * One resource as `resources.json` lists it, as far as the allow-list reads it (the rest of the
 * document is ignored here).
 *
 * @example
 * const orders: AllowListResource = { table: 'orders', relations: [{ name: 'items', kind: 'hasMany', resource: 'order_items', foreignKey: 'order_id', ownerKey: 'id' }] }
 */
export interface AllowListResource {
  readonly table: string
  readonly relations: readonly {
    readonly name: string
    readonly kind: RelationKind
    /** The related table. */
    readonly resource: string
    readonly foreignKey: string
    readonly ownerKey: string
    readonly pivot?: { readonly table: string; readonly relatedKey: string }
  }[]
}

/** Where drift warnings go (the app's logger; nowhere until an app registers one). */
export type RelationWarn = (message: string) => void

interface Registered {
  readonly byTable: ReadonlyMap<string, readonly DeclaredRelation[]>
  readonly warn: RelationWarn
  /** `Model.relation-name` pairs already warned about, so each drift is logged once. */
  readonly warned: Set<string>
}

let registered: Registered | undefined

/**
 * Register the allow-list from `resources.json` (the app does this at boot). Entries that are
 * not well-formed are ignored: they can only ever make less includable. Passing `undefined`
 * clears it, so nothing is includable.
 *
 * @example
 * registerRelationAllowList(readAppMetadata(basePath)?.resources, { warn: (m) => logger.warn(m) })
 */
export function registerRelationAllowList(
  resources: readonly unknown[] | undefined,
  options: { readonly warn?: RelationWarn } = {},
): void {
  if (resources === undefined) {
    registered = undefined
    return
  }
  const byTable = new Map<string, DeclaredRelation[]>()
  for (const resource of resources) {
    const parsed = allowListResource(resource)
    if (parsed === undefined) continue
    const list = byTable.get(parsed.table) ?? []
    list.push(...parsed.relations)
    byTable.set(parsed.table, list)
  }
  registered = { byTable, warn: options.warn ?? (() => undefined), warned: new Set() }
}

/**
 * The registered allow-list's identity: caches derived from it compare this to know they are
 * stale. `undefined` when none is registered.
 *
 * @example
 * relationAllowListVersion() === cached.version
 */
export function relationAllowListVersion(): object | undefined {
  return registered
}

/**
 * The model's includable relations: allow-listed, still in the relation shape, and still the same
 * relation (see the module comment). Each drifted one is left out and warned about once.
 *
 * @example
 * verifiedRelations(Order).map((relation) => relation.name) // ['customer', 'items']
 */
export function verifiedRelations(model: ModelRuntime): DeclaredRelation[] {
  const current = registered
  if (current === undefined) return []
  const listed = current.byTable.get(model.table) ?? []
  if (listed.length === 0) return []
  const shaped = new Set(model.relationNames())
  const verified: DeclaredRelation[] = []
  for (const relation of listed) {
    const problem = driftOf(model, relation, shaped)
    if (problem === undefined) {
      verified.push(relation)
      continue
    }
    const key = `${model.name}.${relation.name}`
    if (current.warned.has(key)) continue
    current.warned.add(key)
    current.warn(
      `${model.name}.${relation.name}() is listed in .strutvane/resources.json, but ${problem}, so ?include=${relation.name} is refused. Run node strut migrate to update the allow-list.`,
    )
  }
  return verified
}

/**
 * Log, once per model table per registered allow-list, how to make a refused `?include=` work
 * (acceptance H-01). Clients get only the short catalog message `Including "x" is not allowed.`.
 *
 * Why a one-time log rather than a debug-only response hint: a refused include is an expected
 * 422 (`ValidationError`), and the exception handler renders expected errors the same in every
 * environment; its `debug` member (APP_DEBUG plus `local`/`testing`, `DEBUG_ENVIRONMENTS`) is only
 * for unexpected errors, and the older `strutvane.config.ts` pipeline doesn't go through the
 * handler at all. The log reaches the developer wherever `node strut dev` prints, never reaches a
 * client, and "once per model" keeps it bounded: a client sending many names can't flood it. The
 * hint names every condition and the requested name is left out, so the log is the same whatever
 * a client sends.
 *
 * @example
 * warnRefusedInclude(Order) // logs the hint the first time an include on orders is refused
 */
export function warnRefusedInclude(model: { readonly name: string; readonly table: string }): void {
  const current = registered
  if (current === undefined) return
  // Drift keys are `Model.relation`; a colon can't appear in those, so the two never collide.
  const key = `include:${model.table}`
  if (current.warned.has(key)) return
  current.warned.add(key)
  current.warn(
    `An ?include= on ${model.name} (${model.table}) was refused. An include works only when the model has a one-line relation method whose body is return this.hasMany(…), this.belongsTo(…) or this.belongsToMany(…), node strut migrate has run since it was added, and the caller may view the related records. Clients only see "Including … is not allowed."; this hint is logged once per model.`,
  )
}

/** Why an allow-listed relation no longer matches the model, or `undefined` when it does. */
function driftOf(
  model: ModelRuntime,
  relation: DeclaredRelation,
  shaped: ReadonlySet<string>,
): string | undefined {
  if (!shaped.has(relation.name))
    return 'the method is missing or no longer one `return this.belongsTo/hasMany/belongsToMany(…)`'
  let shape: Omit<DeclaredRelation, 'name'>
  try {
    shape = model.relation(relation.name).describe()
  } catch (error) {
    if (error instanceof OrmUsageError) return `the relation can't be used: ${error.message}`
    throw error
  }
  if (sameRelation(relation, shape)) return undefined
  return `it now says ${summary(shape)} while the allow-list says ${summary(relation)}`
}

/** `hasMany order_items (order_id → id)`, for drift messages. */
function summary(relation: Omit<DeclaredRelation, 'name'>): string {
  const pivot =
    relation.pivot === undefined ? '' : ` via ${relation.pivot.table}.${relation.pivot.relatedKey}`
  return `${relation.kind} ${relation.table} (${relation.foreignKey} → ${relation.ownerKey}${pivot})`
}

/** One resource of the allow-list, or `undefined` when it is not well-formed. */
function allowListResource(
  value: unknown,
): { readonly table: string; readonly relations: DeclaredRelation[] } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const table = Reflect.get(value, 'table')
  const relations = Reflect.get(value, 'relations')
  if (typeof table !== 'string' || !Array.isArray(relations)) return undefined
  const parsed: DeclaredRelation[] = []
  for (const relation of relations) {
    const entry = allowListRelation(relation)
    if (entry !== undefined) parsed.push(entry)
  }
  return { table, relations: parsed }
}

function allowListRelation(value: unknown): DeclaredRelation | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const text = (key: string): string | undefined => {
    const field = Reflect.get(value, key)
    return typeof field === 'string' && field !== '' ? field : undefined
  }
  const name = text('name')
  const kind = text('kind')
  const table = text('resource')
  const foreignKey = text('foreignKey')
  const ownerKey = text('ownerKey')
  if (
    name === undefined ||
    kind === undefined ||
    !RELATION_KINDS.has(kind) ||
    table === undefined ||
    foreignKey === undefined ||
    ownerKey === undefined
  )
    return undefined
  const base = { name, kind: kind as RelationKind, table, foreignKey, ownerKey }
  const pivot: unknown = Reflect.get(value, 'pivot')
  if (kind !== 'belongsToMany') return pivot === undefined ? base : undefined
  if (typeof pivot !== 'object' || pivot === null) return undefined
  const pivotTable = Reflect.get(pivot, 'table')
  const relatedKey = Reflect.get(pivot, 'relatedKey')
  if (typeof pivotTable !== 'string' || typeof relatedKey !== 'string') return undefined
  return { ...base, pivot: { table: pivotTable, relatedKey } }
}
