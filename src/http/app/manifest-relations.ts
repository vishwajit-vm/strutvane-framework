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
 * {@link pruneManifestRelations} runs last, after anything else that shaped the manifest.
 *
 * @module
 */
import { allows, type Policy } from '../../auth/gate.ts'
import type {
  PivotCapabilities,
  ResourceDescriptor,
  ResourceManifest,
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
 * The casts a pivot key may have. Keys are ids: integers (`foreignId`) or text (`foreignUuid`,
 * `foreignUlid`). Any other cast is not an id a client can send, so the relation is not described
 * (fail closed). The client sends each key in the JSON type of the linked resource's own
 * primary-key field, which the manifest already describes (`id` → integer, `uuid`/`ulid` → text).
 */
const KEY_CASTS: ReadonlySet<FieldMetadata['cast']> = new Set(['integer', 'string'])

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
 * const context: RelationContext = { user, generated, served, described, maxPerPage: 100 }
 */
export interface RelationContext {
  readonly user: AuthUser | null
  /** `resources.json` entries, by table. */
  readonly generated: ReadonlyMap<string, GeneratedResource>
  /** Resources a `ResourceController` serves under the API base path, by table. */
  readonly served: ReadonlyMap<string, ManifestResource>
  /** Resources in THIS actor's manifest, by table. */
  readonly described: ReadonlyMap<string, ResourceDescriptor>
  /** The largest `page[size]` the list APIs accept (`PivotDescriptor.maxPerPage`). */
  readonly maxPerPage: number
}

/**
 * The manifest entry of one many-to-many relation of `owner`, or `undefined` when it is not
 * described for this actor. It is described only when all of these hold:
 * 1. `resources.json` lists it as `belongsToMany` with a pivot: the model's allow-list
 *    (RFC-0009), never anything a request names;
 * 2. the related resource is in this actor's manifest, so a relation never names a resource the
 *    actor may not see;
 * 3. the pivot table is a pure pivot (`"pivot": true`) served under the API base path (its path
 *    comes from the route, not the table name), and its two keys are two different visible id
 *    fields that point at the owner's and the related table's primary keys ({@link pivotKeys});
 * 4. the actor has at least one pivot capability. With none, nothing is said about the pivot.
 *
 * The capabilities mirror the API (RFC-0009 §5):
 * - `list`: the pivot's `index` route, its `viewAny`, the `eq` filter on the owner's key (the
 *   list request filters on it), `viewAny` on BOTH linked resources (the rows name records of
 *   both), and a visible pivot primary key (each link is shown and removed by its row);
 * - `attach`: the `store` route, `create`, both keys fillable, and `update` on some rows of BOTH
 *   linked resources;
 * - `detach`: the `destroy` route, `delete` on some pivot rows, the same `update` on both, and a
 *   visible pivot primary key (`DELETE /api/<pivot>/<id>` needs one).
 *
 * Each side of a pivot is decided on its own: `Tag.products` may be described for an actor who
 * gets no `Product.tags` (for example when `product_id` can't be filtered with `eq`). Each linked
 * resource's policy is the one its own controller uses. The API still decides every request: a
 * parent row the actor may not update answers 403 `forbidden`; a related id they can't see, or a
 * link that already exists, 422 `validation_failed` (a `not_found` issue / one `unique_combination` issue).
 *
 * `resource.beforeWrite` handlers (the last write check, which `auth.fieldWrite` uses; the v2
 * `ResourceController` runs them on every create and update since framework#44) decide on a
 * concrete payload, so they can't be asked here. `attach` therefore rests on the pivot's policy
 * and its field rules (`fillable`); the API refuses anything else, the handlers included.
 *
 * @example
 * await manyToManyOf(productTags, products, context)
 * // { name: 'tags', kind: 'manyToMany', label: 'Tags', target: 'Tag', titleField: 'name',
 * //   pivot: { path: 'product-tag', foreignKey: 'product_id', relatedKey: 'tag_id',
 * //            maxPerPage: 100, capabilities } }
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
  const keys = pivotKeys(relation, link, pivotMeta, owner, related)
  if (keys === undefined) return undefined
  const capabilities = await pivotCapabilities(
    { resource: pivot, meta: pivotMeta, ...keys },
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
      foreignKey: keys.foreignKey.name,
      relatedKey: keys.relatedKey.name,
      maxPerPage: context.maxPerPage,
      capabilities,
    },
  }
}

/**
 * The pivot's two key fields for `relation`, or `undefined` when they are not keys a client can
 * fill with the linked records' ids. Each must be a visible field with a plain name, an id cast
 * ({@link KEY_CASTS}), and point at the right table's primary key: the UI fills `foreignKey` with
 * the owner record's id and `relatedKey` with the picked record's id, so a key that points at
 * another column (`ownerKey` other than the primary key) would link the wrong rows. The two must
 * differ: a self-referential pivot (`user_follower`: `follower_id`, `followed_id`) has two keys
 * to the same table, and one column can't hold both ends of a link. Fail closed.
 */
function pivotKeys(
  relation: RelationMetadata,
  link: NonNullable<RelationMetadata['pivot']>,
  pivotMeta: GeneratedResource,
  owner: ManifestResource,
  related: ManifestResource,
): { readonly foreignKey: FieldMetadata; readonly relatedKey: FieldMetadata } | undefined {
  if (relation.foreignKey === link.relatedKey) return undefined
  const keyOf = (name: string, table: string): FieldMetadata | undefined =>
    pivotMeta.fields.find(
      (field) =>
        field.name === name &&
        !field.hidden &&
        NAME.test(field.name) &&
        field.references === table &&
        KEY_CASTS.has(field.cast),
    )
  const foreignKey = keyOf(relation.foreignKey, owner.metadata.table)
  const relatedKey = keyOf(link.relatedKey, relation.resource)
  if (foreignKey === undefined || relatedKey === undefined) return undefined
  // The column each key points at: the pivot's own belongsTo relation for that key. The owner's
  // side must also agree with the relation itself. `resources.json` is read without a schema, so
  // a hand-edited file without `relations` describes nothing instead of failing the manifest.
  const pivotRelations: readonly RelationMetadata[] = Array.isArray(pivotMeta.relations)
    ? pivotMeta.relations
    : []
  const pointsAt = (key: string): string | undefined =>
    pivotRelations.find(
      (candidate) => candidate.kind === 'belongsTo' && candidate.foreignKey === key,
    )?.ownerKey
  const ownerPrimaryKey = owner.metadata.primaryKey
  if (relation.ownerKey !== ownerPrimaryKey || pointsAt(foreignKey.name) !== ownerPrimaryKey)
    return undefined
  if (pointsAt(relatedKey.name) !== related.metadata.primaryKey) return undefined
  return { foreignKey, relatedKey }
}

/** The pivot as {@link pivotCapabilities} reads it. */
interface PivotParts {
  readonly resource: ManifestResource
  readonly meta: GeneratedResource
  readonly foreignKey: FieldMetadata
  readonly relatedKey: FieldMetadata
}

/** What the actor may do with a pivot's links (the rules are on {@link manyToManyOf}). */
async function pivotCapabilities(
  pivot: PivotParts,
  parents: readonly ManifestResource[],
  user: AuthUser | null,
): Promise<PivotCapabilities> {
  const policy = pivot.resource.policy
  if (policy === undefined) return { list: false, attach: false, detach: false }
  const has = (action: string): boolean => pivot.resource.actions.has(action)
  // A link is shown and removed by its pivot row (`DELETE /api/<pivot>/<id>`): RFC-0009 lets a
  // pure pivot do without `id`, and then there is no row to point at.
  const rowId = pivot.meta.fields.some(
    (field) => field.name === pivot.resource.metadata.primaryKey && !field.hidden,
  )
  let parentsListable = true
  let parentsUpdatable = true
  for (const parent of parents) {
    const parentPolicy = parent.policy
    if (parentPolicy === undefined || !(await allows(parentPolicy, 'viewAny', user))) {
      parentsListable = false
      parentsUpdatable = false
    } else if (!mayOnSomeRows(parentPolicy, 'update', user)) parentsUpdatable = false
  }
  const list =
    has('index') &&
    rowId &&
    parentsListable &&
    pivot.foreignKey.filterOperators.includes('eq') &&
    (await allows(policy, 'viewAny', user))
  const attach =
    has('store') &&
    parentsUpdatable &&
    pivot.foreignKey.fillable &&
    pivot.relatedKey.fillable &&
    (await allows(policy, 'create', user))
  const detach =
    has('destroy') &&
    rowId &&
    parentsUpdatable &&
    (await mayOnSomeListedRows(policy, 'delete', user))
  return { list, attach, detach }
}

/**
 * The manifest with every resource's `relations` checked against the resources as they finally
 * are: run last, after anything that may have changed them (the `manifest.build` hooks, in both
 * runtimes, where `@strutvane/auth` limits fields per actor and spreads the rest of each resource,
 * `relations` included). A relation is dropped when its kind is not one this framework describes,
 * or its target is no longer in the manifest; a target title field that is no longer a described
 * field falls back to `id` (or the relation is dropped when the target has no `id` field either),
 * so a hidden field's name never reaches the client. A resource left with no relation loses the
 * member entirely. Nothing is ever added or widened.
 *
 * @example
 * pruneManifestRelations(hooked.manifest)
 */
export function pruneManifestRelations(manifest: ResourceManifest): ResourceManifest {
  const byName = new Map(manifest.resources.map((resource) => [resource.name, resource]))
  let changed = false
  const resources = manifest.resources.map((resource) => {
    if (resource.relations === undefined) return resource
    const kept: ResourceRelationDescriptor[] = []
    for (const relation of resource.relations) {
      const pruned = prunedRelation(relation, byName.get(relation.target))
      if (pruned !== undefined) kept.push(pruned)
    }
    const same =
      kept.length === resource.relations.length &&
      kept.every((relation, index) => relation === resource.relations?.[index])
    if (same) return resource
    changed = true
    const { relations: _dropped, ...rest } = resource
    return kept.length > 0 ? { ...rest, relations: kept } : rest
  })
  return changed ? { ...manifest, resources } : manifest
}

/** One relation as {@link pruneManifestRelations} keeps it, or `undefined` to drop it. */
function prunedRelation(
  relation: ResourceRelationDescriptor,
  target: ResourceDescriptor | undefined,
): ResourceRelationDescriptor | undefined {
  // A kind someone else added (a hook) is not one whose rules this framework checked.
  if (relation.kind !== 'manyToMany' || target === undefined) return undefined
  const fields = new Set(target.fields.map((field) => field.name))
  if (fields.has(relation.titleField)) return relation
  return fields.has('id') ? { ...relation, titleField: 'id' } : undefined
}
