/**
 * Many-to-many relations in the manifest (RFC-0011, acceptance H-02).
 *
 * A pure pivot table (`product_tag`) has an API but no screen (RFC-0009 §5), so the manifest leaves
 * it out. Instead, each resource it links lists the relation under `relations`: the relation's
 * name, the related resource and its title field, and the pivot's API path, its two keys and what
 * this actor may do with links (`list`, `attach`, `detach`). With that, `@strutvane/ui` shows a
 * product's tags on its detail and edit screens and adds or removes links through the pivot's own
 * API, which already enforces every rule.
 *
 * Nothing here grants anything: these are hints that mirror the API's checks, per actor and
 * deny by default, so the UI never offers a button the API is sure to refuse.
 *
 * @module
 */
import { allows, type Policy } from '../../auth/gate.ts'
import type {
  PivotCapabilities,
  ResourceDescriptor,
  ResourceRelationDescriptor,
} from '../../contracts/index.ts'
import type { AuthUser } from '../../foundation/registry.ts'
import type {
  FieldMetadata,
  ResourceMetadata as GeneratedResource,
  RelationMetadata,
} from '../../schema/generate/metadata.ts'
import type { ManifestResource } from './manifest.ts'

/** A name the UI accepts (it ends up in URLs, DOM ids and query keys). */
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/

/**
 * Key casts → the JSON type a link's key is sent as. Keys are ids: integers (`foreignId`) or text
 * (`foreignUuid`, `foreignUlid`). Any other cast is not a key a client can send, so the relation
 * is not described.
 */
const KEY_TYPES: Readonly<Partial<Record<FieldMetadata['cast'], 'integer' | 'string'>>> =
  Object.freeze({ integer: 'integer', string: 'string' })

/**
 * Whether the policy may allow a record ability on some row. A record ability can't be decided
 * without the record, so the button shows when the policy's `before()` allows it outright, or a
 * signed-in user meets a policy that defines the method. The API decides per row (and answers 403
 * or 404) either way. The caller checks `viewAny` first.
 *
 * @example
 * mayOnSomeRows(postPolicy, 'update', alice) // true: PostPolicy defines update()
 */
export function mayOnSomeRows(
  policy: Policy<unknown>,
  ability: string,
  user: AuthUser | null,
): boolean {
  const early = policy.before?.(user, ability)
  if (early !== undefined) return early === true
  return (
    user !== null && typeof (policy as Readonly<Record<string, unknown>>)[ability] === 'function'
  )
}

/** {@link mayOnSomeRows} for a policy that may be missing (none = deny), after `viewAny`. */
async function mayOnSomeListedRows(
  policy: Policy<unknown> | undefined,
  ability: string,
  user: AuthUser | null,
): Promise<boolean> {
  if (policy === undefined || !(await allows(policy, 'viewAny', user))) return false
  return mayOnSomeRows(policy, ability, user)
}

/**
 * What {@link manyToManyOf} needs to know about the whole manifest.
 *
 * @example
 * const context: RelationContext = { user, generated, served, described }
 */
export interface RelationContext {
  readonly user: AuthUser | null
  /** `resources.json` entries, by table. */
  readonly generated: ReadonlyMap<string, GeneratedResource>
  /** Resources a `ResourceController` serves under the API base path, by table. */
  readonly served: ReadonlyMap<string, ManifestResource>
  /** Resources in THIS actor's manifest, by table. */
  readonly described: ReadonlyMap<string, ResourceDescriptor>
}

/**
 * The manifest entry of one many-to-many relation of `owner`, or `undefined` when it is not
 * described for this actor. It is described only when all of these hold:
 * 1. `resources.json` lists it as `belongsToMany` with a pivot: the model's allow-list
 *    (RFC-0009), never anything a request names;
 * 2. the related resource is in this actor's manifest, so a relation never names a resource the
 *    actor may not see;
 * 3. the pivot table is a pure pivot (`"pivot": true`) served under the API base path, and its two
 *    keys are visible fields that point at the owner's table and the related table;
 * 4. the actor has at least one pivot capability. With none, nothing is said about the pivot.
 *
 * The capabilities mirror the API (RFC-0009 §5):
 * - `list`: the pivot's `index` route, `viewAny`, and the `eq` filter on the owner's key (the list
 *   request filters on it);
 * - `attach`: the `store` route, `create`, both keys fillable, and `update` on some rows of BOTH
 *   linked resources;
 * - `detach`: the `destroy` route, `delete` on some pivot rows, and the same `update` on both.
 *
 * Each linked resource's policy is the one its own controller uses. The API still decides every
 * request: a parent row the actor may not update answers 403, a related id they can't see 422.
 *
 * @example
 * await manyToManyOf(productTags, products, context)
 * // { name: 'tags', kind: 'manyToMany', label: 'Tags', target: 'Tag', titleField: 'name',
 * //   pivot: { path: 'product-tag', foreignKey: 'product_id', relatedKey: 'tag_id', capabilities } }
 */
export async function manyToManyOf(
  relation: RelationMetadata,
  owner: ManifestResource,
  context: RelationContext,
): Promise<ResourceRelationDescriptor | undefined> {
  const link = relation.pivot
  if (relation.kind !== 'belongsToMany' || link === undefined || !NAME.test(relation.name))
    return undefined
  const target = context.described.get(relation.resource)
  const related = context.served.get(relation.resource)
  const pivot = context.served.get(link.table)
  const pivotMeta = context.generated.get(link.table)
  if (target === undefined || related === undefined || pivot === undefined) return undefined
  if (pivotMeta?.pivot !== true) return undefined
  const keyOf = (name: string, table: string): FieldMetadata | undefined =>
    pivotMeta.fields.find(
      (field) =>
        field.name === name && !field.hidden && NAME.test(field.name) && field.references === table,
    )
  const foreignKey = keyOf(relation.foreignKey, owner.metadata.table)
  const relatedKey = keyOf(link.relatedKey, relation.resource)
  if (foreignKey === undefined || relatedKey === undefined) return undefined
  const foreignKeyType = KEY_TYPES[foreignKey.cast]
  const relatedKeyType = KEY_TYPES[relatedKey.cast]
  if (foreignKeyType === undefined || relatedKeyType === undefined) return undefined
  const capabilities = await pivotCapabilities(
    pivot,
    foreignKey,
    relatedKey,
    [owner, related],
    context.user,
  )
  if (!Object.values(capabilities).some(Boolean)) return undefined
  return {
    name: relation.name,
    kind: 'manyToMany',
    label: target.pluralLabel,
    target: target.name,
    titleField: target.titleField,
    pivot: {
      path: pivot.path,
      foreignKey: foreignKey.name,
      relatedKey: relatedKey.name,
      foreignKeyType,
      relatedKeyType,
      capabilities,
    },
  }
}

/** What the actor may do with a pivot's links (the rules are on {@link manyToManyOf}). */
async function pivotCapabilities(
  pivot: ManifestResource,
  foreignKey: FieldMetadata,
  relatedKey: FieldMetadata,
  parents: readonly ManifestResource[],
  user: AuthUser | null,
): Promise<PivotCapabilities> {
  const policy = pivot.policy
  if (policy === undefined) return { list: false, attach: false, detach: false }
  const has = (action: string): boolean => pivot.actions.has(action)
  let parentsUpdatable = true
  for (const parent of parents)
    if (!(await mayOnSomeListedRows(parent.policy, 'update', user))) parentsUpdatable = false
  const list =
    has('index') &&
    foreignKey.filterOperators.includes('eq') &&
    (await allows(policy, 'viewAny', user))
  const attach =
    has('store') &&
    parentsUpdatable &&
    foreignKey.fillable &&
    relatedKey.fillable &&
    (await allows(policy, 'create', user))
  const detach =
    has('destroy') && parentsUpdatable && (await mayOnSomeListedRows(policy, 'delete', user))
  return { list, attach, detach }
}
