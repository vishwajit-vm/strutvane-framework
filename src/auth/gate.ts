/**
 * Policies and the gate: Laravel's authorization, with one deliberate change. **A missing policy
 * method denies** (deny by default, blueprint §5.2). `before()` runs first: `true`/`false` decides,
 * `undefined` falls through. Only a literal `true` from a method allows.
 *
 * This is the framework side of authorization (policies for records); roles, permissions and
 * policies compiled to SQL belong to `@strutvane/auth`, which plugs in through the contracts.
 *
 * @module
 */
import { ForbiddenError } from '../core/errors/errors.ts'
import type { AuthUser } from '../foundation/registry.ts'
import type { Constraint } from '../http/app/resource-model.ts'

/**
 * What a policy method may return: allowed or not, now or later.
 *
 * @example
 * const result: PolicyResult = Promise.resolve(true)
 */
export type PolicyResult = boolean | Promise<boolean>

/**
 * The abilities `ResourceController` checks, Laravel's policy vocabulary. Policies may define
 * more (`publish`, `archive`); `authorize()` takes any method name.
 *
 * @example
 * const ability: Ability = 'update'
 */
export type Ability = 'viewAny' | 'view' | 'create' | 'update' | 'delete' | 'restore'

/**
 * A policy for one model. Every method is optional, and an absent one means "deny".
 *
 * @example
 * export class PostPolicy implements Policy<Post> {
 *   viewAny() { return true }
 *   update(user: AuthUser | null, post: Post) { return user?.id === post.author_id }
 * }
 */
export interface Policy<TModel> {
  before?(user: AuthUser | null, ability: string): boolean | undefined
  viewAny?(user: AuthUser | null): PolicyResult
  view?(user: AuthUser | null, model: TModel): PolicyResult
  create?(user: AuthUser | null): PolicyResult
  update?(user: AuthUser | null, model: TModel): PolicyResult
  delete?(user: AuthUser | null, model: TModel): PolicyResult
  /** Bring a soft-deleted record back (`POST /posts/{post}/restore`). */
  restore?(user: AuthUser | null, model: TModel): PolicyResult
  /**
   * The rows `view` allows, as conditions a list query can run in the database: `true` (every
   * row), `false` (none) or constraints (ANDed; `anyOf` ORs). `ResourceController.index` ANDs it
   * into every page, so a list never shows a row `view` would refuse. Required (checked at boot)
   * whenever `view` looks at the record (`view(user, post)`); it must say exactly what `view` says.
   */
  viewScope?(user: AuthUser | null): ViewScope | Promise<ViewScope>
  /**
   * The fields this user may read (field-level read rules); `undefined` means every field the
   * model returns. Applied to lists, single records and included relations alike.
   */
  readableFields?(
    user: AuthUser | null,
  ): readonly string[] | undefined | Promise<readonly string[] | undefined>
}

/**
 * A policy that allows nothing (no method, so every ability is denied): what a resource without
 * any policy gets, and what the model catalog hands out for a model no policy covers. Frozen.
 *
 * @example
 * const policy: Policy<unknown> = found ?? DENY_ALL_POLICY
 */
export const DENY_ALL_POLICY: Policy<unknown> = Object.freeze({})

/**
 * What {@link Policy.viewScope} answers: every row, no row, or the conditions a row must meet.
 *
 * @example
 * const mine: ViewScope = [{ column: 'owner_id', equals: 7 }]
 */
export type ViewScope = boolean | readonly Constraint[]

/**
 * The list scope a policy grants `user`: `'all'`, `'none'` or the constraints to AND into the
 * query. `before()` decides first; then `viewScope()`; a `view` that ignores the record (`view(user)`)
 * is asked once; no `view` at all means no rows. A `view` that reads the record without a
 * `viewScope` can't be turned into a query, so this throws (and boot refuses such a resource):
 * failing closed is the only answer that never lists a row `view` would refuse.
 *
 * Why a probe record: `view.length` can't see a rest parameter (`view(user, ...rest)`), so the
 * record-less call gets an object that throws on any read. A `view` that touches it reads the
 * record after all, and is refused the same way.
 *
 * @example
 * await listScope(new PostPolicy(), user) // [{ anyOf: [...] }]
 */
export async function listScope<TModel>(
  policy: Policy<TModel>,
  user: AuthUser | null,
): Promise<'all' | 'none' | readonly Constraint[]> {
  const early = policy.before?.(user, 'view')
  if (early !== undefined) return early === true ? 'all' : 'none'
  if (typeof policy.viewScope === 'function') {
    const scope: unknown = await policy.viewScope(user)
    if (scope === true) return 'all'
    if (scope === false) return 'none'
    if (Array.isArray(scope) && scope.every(isConstraint)) return scope
    throw new TypeError(
      `${policy.constructor.name}.viewScope() must return true, false or a list of constraints ({ column, equals } or { anyOf: [...] }).`,
    )
  }
  if (typeof policy.view !== 'function') return 'none'
  if (viewReadsRecord(policy)) throw new TypeError(unscopedViewMessage(policy.constructor.name))
  let allowed: boolean
  try {
    allowed = await allows(policy, 'view', user, recordProbe<TModel>())
  } catch (error) {
    if (error instanceof RecordRead)
      throw new TypeError(unscopedViewMessage(policy.constructor.name), { cause: error })
    throw error
  }
  return allowed ? 'all' : 'none'
}

/**
 * The fields `user` may read under `policy` (field-level read rules): `undefined` means every
 * field. `before()` returning `true` (an admin) reads everything; otherwise `readableFields()`
 * decides, and a policy without it restricts nothing.
 *
 * @example
 * await readableFieldsFor(new CustomerPolicy(), member) // ['id', 'name', 'status']
 */
export async function readableFieldsFor<TModel>(
  policy: Policy<TModel>,
  user: AuthUser | null,
): Promise<readonly string[] | undefined> {
  if (policy.before?.(user, 'view') === true) return undefined
  if (typeof policy.readableFields !== 'function') return undefined
  const fields: unknown = await policy.readableFields(user)
  if (fields === undefined) return undefined
  if (Array.isArray(fields) && fields.every((field) => typeof field === 'string')) return fields
  throw new TypeError(
    `${policy.constructor.name}.readableFields() must return a list of field names, or undefined for every field.`,
  )
}

/**
 * `true` when the policy's `view` takes the record (`view(user, post)`) but has no `viewScope`:
 * a list can't be filtered by it, so a resource controller must not serve it.
 *
 * @example
 * needsViewScope(new PostPolicy()) // false once PostPolicy defines viewScope()
 */
export function needsViewScope(policy: Policy<unknown>): boolean {
  return (
    typeof policy.view === 'function' &&
    viewReadsRecord(policy) &&
    typeof policy.viewScope !== 'function'
  )
}

/**
 * The message (and boot hint) for a `view` that reads the record without a `viewScope`.
 *
 * @example
 * unscopedViewMessage('PostPolicy') // 'PostPolicy.view() looks at the record, …'
 */
export function unscopedViewMessage(name: string): string {
  return `${name}.view() looks at the record, but the policy has no viewScope(), so a list can't be limited to the rows view() allows. Add viewScope(user) returning the same rule as constraints (for example [{ column: 'owner_id', equals: Number(user.id) }]), or true / false.`
}

function viewReadsRecord(policy: Policy<unknown>): boolean {
  return typeof policy.view === 'function' && policy.view.length >= 2
}

/** Thrown by {@link recordProbe} when a record-less `view` reads the record anyway. */
class RecordRead extends Error {
  constructor(key: string | symbol) {
    super(`view() read ${String(key)} from the record`)
    this.name = 'RecordRead'
  }
}

/** A stand-in record that refuses every read, so a record-less `view` can't depend on a row. */
function recordProbe<TModel>(): TModel {
  const refuse = (_target: object, key: string | symbol): never => {
    throw new RecordRead(key)
  }
  return new Proxy(Object.create(null) as object, {
    get: refuse,
    has: refuse,
    ownKeys: () => {
      throw new RecordRead('ownKeys')
    },
    getOwnPropertyDescriptor: refuse,
  }) as TModel
}

/** A well-formed constraint: `{ column, equals }` or `{ anyOf: [...] }` (nested the same way). */
function isConstraint(value: unknown): value is Constraint {
  if (typeof value !== 'object' || value === null) return false
  if ('anyOf' in value) return Array.isArray(value.anyOf) && value.anyOf.every(isConstraint)
  if (!('column' in value) || !('equals' in value) || typeof value.column !== 'string') return false
  const equals = value.equals
  return (
    equals === null ||
    typeof equals === 'string' ||
    typeof equals === 'number' ||
    typeof equals === 'boolean'
  )
}

/** Abilities that act on one record (the others act on the collection). */
const RECORD_ABILITIES: ReadonlySet<string> = new Set([
  'view',
  'update',
  'delete',
  'restore',
  'forceDelete',
])

/**
 * Decide an ability. Returns `true` only when `before()` says so, or a policy method exists and
 * returns exactly `true`.
 *
 * @example
 * await allows(new PostPolicy(), 'update', user, post) // false for someone else's post
 */
export async function allows<TModel>(
  policy: Policy<TModel>,
  ability: Ability | (string & {}),
  user: AuthUser | null,
  model?: TModel,
): Promise<boolean> {
  const early = policy.before?.(user, ability)
  if (early !== undefined) return early === true
  const method = (policy as Readonly<Record<string, unknown>>)[ability]
  // Own and inherited methods only: never Object.prototype members like `constructor`.
  if (typeof method !== 'function' || ability === 'constructor' || ability in Object.prototype)
    return false
  // A record ability without a record is a programming error, never a reason to allow.
  if (RECORD_ABILITIES.has(ability) && model === undefined) return false
  const result: unknown = await (method as (user: AuthUser | null, model?: TModel) => unknown).call(
    policy,
    user,
    model,
  )
  return result === true
}

/**
 * Why an authorization was denied, kept as the 403's `cause` (logged and shown on the developer
 * error page, never sent to the client).
 *
 * @example
 * error.cause instanceof PolicyDenial
 */
export class PolicyDenial extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PolicyDenial'
  }
}

/**
 * Like {@link allows}, but throws a 403 `forbidden`. Laravel's `$this->authorize()`.
 *
 * @example
 * await authorize(new PostPolicy(), 'delete', ctx.user, post)
 */
export async function authorize<TModel>(
  policy: Policy<TModel>,
  ability: Ability | (string & {}),
  user: AuthUser | null,
  model?: TModel,
): Promise<void> {
  if (await allows(policy, ability, user, model)) return
  const name = policy.constructor.name
  const reason =
    typeof (policy as Readonly<Record<string, unknown>>)[ability] !== 'function'
      ? `${name} has no ${ability}() method, so this is denied (Strutvane denies by default). Add ${ability}(user${RECORD_ABILITIES.has(ability) ? ', model' : ''}) to the policy to allow it.`
      : `${name}.${ability}() did not return true for this user.`
  throw new ForbiddenError({ cause: new PolicyDenial(reason) })
}

/**
 * `true` when the user is an admin: an `is_admin` flag set to true, or `'admin'` in a `roles`
 * list (the contracts' `Actor.roles`). Generated policies use it in `before()`; apps with a real
 * role system replace it.
 *
 * @example
 * hasAdminRole({ id: '1', type: 'user', roles: ['admin'], attrs: {} }) // true
 */
export function hasAdminRole(user: AuthUser | null): boolean {
  if (user === null || typeof user !== 'object') return false
  if ('is_admin' in user && user.is_admin === true) return true
  return 'roles' in user && Array.isArray(user.roles) && user.roles.includes('admin')
}

/**
 * The team (tenant) the user is acting in, or `undefined` outside every team. It is the
 * `tenantId` the identity layer sets on the actor (the contracts' `Actor.tenantId`): with
 * `@strutvane/auth` teams, the team picked with the switcher. Team policies use it, because a
 * signed-in user outside a team never reaches team rows (tenancy answers `tenant_required`).
 *
 * @example
 * currentTeam({ id: '7', type: 'user', roles: ['owner'], tenantId: 'a1…', attrs: {} }) // 'a1…'
 */
export function currentTeam(user: AuthUser | null): string | undefined {
  if (user === null || typeof user !== 'object' || !('tenantId' in user)) return undefined
  const team: unknown = user.tenantId
  return typeof team === 'string' && team !== '' ? team : undefined
}

/**
 * `true` when the user acts inside a team and holds one of `roles` (`owner`, or a team role of
 * `config/auth.ts`). Outside a team it is always `false`.
 *
 * **What it relies on:** it reads the actor's `roles` list, and only checks that the actor has a
 * `tenantId`. It is a *team* role only because the identity layer swaps the roles: inside a team,
 * `@strutvane/auth` sets `roles` to the user's roles in that team (platform roles such as `admin`
 * are not carried in). An identity layer that keeps platform roles on an actor with a `tenantId`
 * would make a platform role pass here; with such a layer, check team membership yourself.
 *
 * @example
 * hasTeamRole(user, 'owner') // true for the team's owners, inside that team
 */
export function hasTeamRole(user: AuthUser | null, ...roles: readonly string[]): boolean {
  if (currentTeam(user) === undefined || user === null || !('roles' in user)) return false
  const held: unknown = user.roles
  return Array.isArray(held) && roles.some((role) => held.includes(role))
}
