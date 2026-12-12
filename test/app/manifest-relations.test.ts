/**
 * Many-to-many relations in the manifest (RFC-0011, acceptance H-02, 2026-12-06).
 *
 * The 0.4 acceptance run found that a product's tags could be neither seen nor changed in the
 * admin: the pure pivot `product_tag` is left out of the manifest (RFC-0009), and nothing told the
 * UI about `Product.tags()`. These tests pin the additive `relations` member: what it says, and
 * that it is per actor and deny by default, mirroring the API's own checks (pivot policy plus
 * `update` on both parents), so the UI never offers a control the API is sure to refuse.
 *
 * The metadata is the acceptance app's own `.strutvane/resources.json` (products, tags and the
 * pivot only), as `node strut migrate` 0.4.0 wrote it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Policy } from '../../src/auth/gate.ts'
import type {
  ResourceDescriptor,
  ResourceManifest,
  ResourceRelationDescriptor,
} from '../../src/contracts/index.ts'
import { createHooks } from '../../src/core/hooks.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import { buildAppManifest, type ManifestResource } from '../../src/http/app/manifest.ts'
import { pruneManifestRelations } from '../../src/http/app/manifest-relations.ts'
import type { ResourceMetadata } from '../../src/http/app/resource-model.ts'
import { allowAllPermissions } from '../../src/http/permissions.ts'
import { buildManifest } from '../../src/openapi/manifest.ts'
import type {
  AppMetadata,
  ResourceMetadata as GeneratedResource,
} from '../../src/schema/generate/metadata.ts'

const SHOP = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures', 'acceptance', 'resources-0.4-shop.json'),
    'utf8',
  ),
) as AppMetadata

/** The controller metadata the manifest needs besides `resources.json` (fields come from there). */
const controllerMeta = (table: string, model: string, singular: string): ResourceMetadata => ({
  table,
  model,
  label: { singular, plural: `${singular}s` },
  primaryKey: 'id',
  fields: [],
})

const PRODUCTS = controllerMeta('products', 'Product', 'Product')
const TAGS = controllerMeta('tags', 'Tag', 'Tag')
const PRODUCT_TAG = controllerMeta('product_tag', 'ProductTag', 'Product tag')
const ALL = ['index', 'store', 'show', 'update', 'destroy']

const allowAll: Policy<unknown> = {
  viewAny: () => true,
  view: () => true,
  create: () => true,
  update: () => true,
  delete: () => true,
}
/** Signed-in users may list and view, nothing more (the generated pivot policy's shape). */
const readOnly: Policy<unknown> = {
  viewAny: (user: AuthUser | null) => user !== null,
  view: (user: AuthUser | null) => user !== null,
}

const MEMBER = { id: '7', type: 'user' as const, roles: [], attrs: {} } as AuthUser

interface Shop {
  readonly products?: Policy<unknown> | undefined
  readonly tags?: Policy<unknown> | undefined
  readonly pivot?: Policy<unknown> | undefined
  readonly pivotActions?: readonly string[]
  /** Leave the pivot's routes out entirely. */
  readonly pivotServed?: boolean
  readonly metadata?: AppMetadata | undefined
  readonly user?: AuthUser | null
  readonly maxPerPage?: number
}

/** The shop app's manifest for one actor. Every policy defaults to allow-all. */
async function shop(options: Shop = {}): Promise<ResourceManifest> {
  const policy = (key: 'products' | 'tags' | 'pivot'): Policy<unknown> | undefined =>
    key in options ? options[key] : allowAll
  const resources: ManifestResource[] = [
    { path: 'products', actions: new Set(ALL), metadata: PRODUCTS, policy: policy('products') },
    { path: 'tags', actions: new Set(ALL), metadata: TAGS, policy: policy('tags') },
  ]
  if (options.pivotServed !== false)
    resources.push({
      path: 'product-tag',
      actions: new Set(options.pivotActions ?? ALL),
      metadata: PRODUCT_TAG,
      policy: policy('pivot'),
    })
  return buildAppManifest({
    app: { name: 'Shop', apiVersion: '' },
    resources,
    metadata: 'metadata' in options ? options.metadata : SHOP,
    user: 'user' in options ? (options.user ?? null) : MEMBER,
    now: () => new Date(Date.UTC(2026, 11, 6)),
    ...(options.maxPerPage === undefined ? {} : { maxPerPage: options.maxPerPage }),
  })
}

const relationsOf = (manifest: ResourceManifest, name: string) =>
  manifest.resources.find((resource) => resource.name === name)?.relations

/** `SHOP` with the pivot's resources.json entry changed. */
function withPivot(change: (pivot: GeneratedResource) => GeneratedResource): AppMetadata {
  return {
    ...SHOP,
    resources: SHOP.resources.map((resource) =>
      resource.table === 'product_tag' ? change(resource) : resource,
    ),
  }
}

/** `SHOP` with one pivot field changed. */
const withPivotField = (name: string, change: Record<string, unknown>): AppMetadata =>
  withPivot((pivot) => ({
    ...pivot,
    fields: pivot.fields.map((field) => (field.name === name ? { ...field, ...change } : field)),
  }))

describe('the manifest describes many-to-many relations (RFC-0011, H-02)', () => {
  it('lists Product.tags() and Tag.products() with the pivot path, keys and link capabilities', async () => {
    const manifest = await shop()
    // The pivot itself still has no screen (RFC-0009): only the two resources it links.
    expect(manifest.resources.map((resource) => resource.name)).toEqual(['Product', 'Tag'])
    expect(relationsOf(manifest, 'Product')).toEqual([
      {
        name: 'tags',
        kind: 'manyToMany',
        label: 'Tags',
        target: 'Tag',
        titleField: 'name',
        pivot: {
          path: 'product-tag',
          foreignKey: 'product_id',
          relatedKey: 'tag_id',
          maxPerPage: 100,
          capabilities: { list: true, attach: true, detach: true },
        },
      },
    ])
    expect(relationsOf(manifest, 'Tag')).toEqual([
      {
        name: 'products',
        kind: 'manyToMany',
        label: 'Products',
        target: 'Product',
        titleField: 'name',
        pivot: {
          path: 'product-tag',
          foreignKey: 'tag_id',
          relatedKey: 'product_id',
          maxPerPage: 100,
          capabilities: { list: true, attach: true, detach: true },
        },
      },
    ])
  })

  it('follows the pivot policy and needs update on BOTH parents to attach or detach', async () => {
    // The acceptance member: may list everything, may update nothing.
    const member = await shop({ products: readOnly, tags: readOnly, pivot: readOnly })
    expect(relationsOf(member, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: false,
    })
    // The pivot policy allows every write, but the member may not update tags: no link writes.
    const oneParent = await shop({ tags: readOnly })
    expect(relationsOf(oneParent, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: false,
    })
    // Both parents updatable, the pivot policy allows create but defines no delete.
    const noDelete = await shop({ pivot: { viewAny: () => true, create: () => true } })
    expect(relationsOf(noDelete, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: true,
      detach: false,
    })
  })

  it("lets a policy's before() decide the parents' update, as for any capability", async () => {
    const adminFirst: Policy<unknown> = {
      before: (user: AuthUser | null) =>
        user?.roles.includes('admin') === true ? true : undefined,
      viewAny: () => true,
    }
    const admin = { ...MEMBER, roles: ['admin'] } as AuthUser
    const asAdmin = await shop({ products: adminFirst, tags: adminFirst, user: admin })
    expect(relationsOf(asAdmin, 'Product')?.[0]?.pivot.capabilities.attach).toBe(true)
    const asMember = await shop({ products: adminFirst, tags: adminFirst })
    expect(relationsOf(asMember, 'Product')?.[0]?.pivot.capabilities.attach).toBe(false)
  })

  it('never offers link writes to a guest, even under policies that allow every ability', async () => {
    const guest = await shop({ user: null })
    expect(relationsOf(guest, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: false,
    })
  })

  it('leaves the relation out when the actor may not see the related resource', async () => {
    const noTags = await shop({ tags: undefined })
    expect(noTags.resources.map((resource) => resource.name)).toEqual(['Product'])
    expect(relationsOf(noTags, 'Product')).toBeUndefined()
    const deniedTags = await shop({ tags: { viewAny: () => false } })
    expect(relationsOf(deniedTags, 'Product')).toBeUndefined()
  })

  it('leaves the relation out when the actor can do nothing with the pivot, or it has no API', async () => {
    for (const manifest of [
      await shop({ pivot: undefined }),
      await shop({ pivot: { viewAny: () => false, create: () => false } }),
      await shop({ pivotServed: false }),
      await shop({ pivotActions: ['show'] }),
    ]) {
      expect(relationsOf(manifest, 'Product')).toBeUndefined()
      expect(relationsOf(manifest, 'Tag')).toBeUndefined()
    }
  })

  it('offers only what has a route on the pivot', async () => {
    const indexOnly = await shop({ pivotActions: ['index'] })
    expect(relationsOf(indexOnly, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: false,
    })
    const writeOnly = await shop({ pivotActions: ['store', 'destroy'] })
    expect(relationsOf(writeOnly, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: false,
      attach: true,
      detach: true,
    })
  })

  it('does not offer a list the API would refuse, or an attach it could not accept', async () => {
    const noEq = await shop({ metadata: withPivotField('product_id', { filterOperators: ['in'] }) })
    expect(relationsOf(noEq, 'Product')?.[0]?.pivot.capabilities.list).toBe(false)
    // The other side filters on tag_id, which still accepts eq.
    expect(relationsOf(noEq, 'Tag')?.[0]?.pivot.capabilities.list).toBe(true)
    const notFillable = await shop({ metadata: withPivotField('tag_id', { fillable: false }) })
    expect(relationsOf(notFillable, 'Product')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: true,
    })
  })

  it('describes pure pivots only, with keys that are visible and point at the right tables', async () => {
    const notPure = withPivot(({ pivot: _pivot, ...rest }) => rest)
    const hiddenKey = withPivotField('tag_id', { hidden: true })
    const wrongTable = withPivotField('tag_id', { references: 'products' })
    const missingKey = withPivot((pivot) => ({
      ...pivot,
      fields: pivot.fields.filter((field) => field.name !== 'product_id'),
    }))
    for (const metadata of [notPure, hiddenKey, wrongTable, missingKey]) {
      const manifest = await shop({ metadata })
      expect(relationsOf(manifest, 'Product')).toBeUndefined()
    }
  })

  it('describes keys that are ids (integer or text) and nothing else', async () => {
    // A uuid/ulid key is text: still a key the UI can send (as the target's own id field says).
    const uuid = await shop({ metadata: withPivotField('tag_id', { cast: 'string' }) })
    expect(relationsOf(uuid, 'Product')?.[0]?.pivot).toMatchObject({ relatedKey: 'tag_id' })
    expect(relationsOf(uuid, 'Tag')?.[0]?.pivot).toMatchObject({ foreignKey: 'tag_id' })
    const odd = await shop({ metadata: withPivotField('tag_id', { cast: 'json' }) })
    expect(relationsOf(odd, 'Product')).toBeUndefined()
    expect(relationsOf(odd, 'Tag')).toBeUndefined()
  })

  it("describes only keys that point at the linked tables' primary keys (else the wrong rows link)", async () => {
    // Product.tags() keyed by another products column: the UI would send the record id.
    const ownerKey: AppMetadata = {
      ...SHOP,
      resources: SHOP.resources.map((resource) =>
        resource.table === 'products'
          ? {
              ...resource,
              relations: resource.relations.map((relation) => ({ ...relation, ownerKey: 'sku' })),
            }
          : resource,
      ),
    }
    const byOwnerKey = await shop({ metadata: ownerKey })
    expect(relationsOf(byOwnerKey, 'Product')).toBeUndefined()
    // The other side is unaffected: its keys still point at the primary keys.
    expect(relationsOf(byOwnerKey, 'Tag')?.[0]?.name).toBe('products')
    // The pivot's tag_id points at another tags column: tag_id is the related key of
    // Product.tags() and the foreign key of Tag.products(), so neither side is described.
    const relatedColumn = withPivot((pivot) => ({
      ...pivot,
      relations: pivot.relations.map((relation) =>
        relation.foreignKey === 'tag_id' ? { ...relation, ownerKey: 'name' } : relation,
      ),
    }))
    const byRelatedColumn = await shop({ metadata: relatedColumn })
    expect(relationsOf(byRelatedColumn, 'Product')).toBeUndefined()
    expect(relationsOf(byRelatedColumn, 'Tag')).toBeUndefined()
    // Without the pivot's own belongsTo entries nothing says where the keys point: fail closed.
    const noBelongsTo = withPivot((pivot) => ({ ...pivot, relations: [] }))
    // A hand-edited resources.json without the member at all: nothing described, no 500.
    const noRelations = withPivot(
      ({ relations: _relations, ...pivot }) => pivot as unknown as GeneratedResource,
    )
    // The owner's own `relations` mangled by hand: no relation for it, the manifest still builds.
    const ownerMangled: AppMetadata = {
      ...SHOP,
      resources: SHOP.resources.map((resource) =>
        resource.table === 'products'
          ? ({ ...resource, relations: 'tags' } as unknown as GeneratedResource)
          : resource,
      ),
    }
    expect(relationsOf(await shop({ metadata: ownerMangled }), 'Product')).toBeUndefined()
    for (const metadata of [noBelongsTo, noRelations]) {
      const manifest = await shop({ metadata })
      expect(manifest.resources.map((resource) => resource.name)).toEqual(['Product', 'Tag'])
      expect(relationsOf(manifest, 'Product')).toBeUndefined()
      expect(relationsOf(manifest, 'Tag')).toBeUndefined()
    }
  })

  it('describes only belongsToMany entries of the allow-list, with names the UI accepts', async () => {
    const renamed = (name: string): AppMetadata => ({
      ...SHOP,
      resources: SHOP.resources.map((resource) =>
        resource.table === 'products'
          ? {
              ...resource,
              relations: resource.relations.map((relation) => ({ ...relation, name })),
            }
          : resource,
      ),
    })
    expect(
      relationsOf(await shop({ metadata: renamed('tags<script>') }), 'Product'),
    ).toBeUndefined()
    expect(relationsOf(await shop({ metadata: renamed('../tags') }), 'Product')).toBeUndefined()
    // The pivot's own belongsTo relations are never described, and neither is any relation
    // without resources.json (nothing is derived from a request or a guess).
    expect(relationsOf(await shop({ metadata: undefined }), 'Product')).toBeUndefined()
  })

  it('leaves resources without a many-to-many relation exactly as before (no member at all)', async () => {
    const manifest = await shop({ pivotServed: false })
    for (const resource of manifest.resources) expect('relations' in resource).toBe(false)
  })
})

describe('review fixes: page size, row ids, parents, self-reference (RFC-0011)', () => {
  it("tells the client the list APIs' largest page size", async () => {
    const manifest = await shop({ maxPerPage: 40 })
    expect(relationsOf(manifest, 'Product')?.[0]?.pivot.maxPerPage).toBe(40)
  })

  it('offers no list or detach on a pivot without a visible row id (nothing to point at)', async () => {
    const withoutId = withPivot((pivot) => ({
      ...pivot,
      fields: pivot.fields.filter((field) => field.name !== 'id'),
    }))
    const hiddenId = withPivotField('id', { hidden: true })
    for (const metadata of [withoutId, hiddenId]) {
      const manifest = await shop({ metadata })
      expect(relationsOf(manifest, 'Product')?.[0]?.pivot.capabilities).toEqual({
        list: false,
        attach: true,
        detach: false,
      })
    }
  })

  it('says nothing about links when a linked resource may not be listed by the actor', async () => {
    // Products are in the manifest (the actor may create them) but not listable: the pivot rows
    // name products, so neither side lists or changes links, and nothing is described.
    const createOnly: Policy<unknown> = { create: () => true, update: () => true }
    const manifest = await shop({ products: createOnly })
    expect(manifest.resources.map((resource) => resource.name)).toEqual(['Product', 'Tag'])
    expect(relationsOf(manifest, 'Product')).toBeUndefined()
    expect(relationsOf(manifest, 'Tag')).toBeUndefined()
  })

  it('describes each side on its own', async () => {
    // A read-only actor, and product_id can't be filtered with eq: listing a product's tags would
    // be refused, so Product.tags offers nothing and is left out, while Tag.products (filtered on
    // tag_id) is still described with list.
    const manifest = await shop({
      products: readOnly,
      tags: readOnly,
      pivot: readOnly,
      metadata: withPivotField('product_id', { filterOperators: ['in'] }),
    })
    expect(relationsOf(manifest, 'Product')).toBeUndefined()
    expect(relationsOf(manifest, 'Tag')?.[0]?.pivot.capabilities).toEqual({
      list: true,
      attach: false,
      detach: false,
    })
  })

  it('refuses a relation whose two keys are the same column (self-referential pivots)', async () => {
    const sameKey: AppMetadata = {
      ...SHOP,
      resources: SHOP.resources.map((resource) =>
        resource.table === 'products'
          ? {
              ...resource,
              relations: resource.relations.map((relation) =>
                relation.pivot === undefined
                  ? relation
                  : { ...relation, foreignKey: 'tag_id', pivot: { ...relation.pivot } },
              ),
            }
          : resource,
      ),
    }
    // Product.tags with foreignKey === relatedKey: never described, whatever the tables say.
    expect(relationsOf(await shop({ metadata: sameKey }), 'Product')).toBeUndefined()
  })
})

/** A described resource for the prune tests. */
const resource = (
  name: string,
  fields: readonly string[],
  relations?: readonly ResourceRelationDescriptor[],
): ResourceDescriptor => ({
  name,
  path: name.toLowerCase(),
  label: name,
  pluralLabel: `${name}s`,
  titleField: fields[0] ?? 'id',
  fields: fields.map((field) => ({
    name: field,
    type: 'string',
    label: field,
    required: false,
    nullable: false,
    unique: false,
    readOnly: false,
    writeOnce: false,
    filterOperators: [],
    sortable: false,
    searchable: false,
  })),
  actions: [],
  capabilities: {
    list: true,
    view: true,
    create: false,
    update: false,
    delete: false,
    restore: false,
    export: false,
  },
  softDeletes: false,
  tenantScoped: false,
  audited: false,
  ...(relations === undefined ? {} : { relations }),
})

const TAGS_RELATION: ResourceRelationDescriptor = {
  name: 'tags',
  kind: 'manyToMany',
  label: 'Tags',
  target: 'Tag',
  titleField: 'name',
  pivot: {
    path: 'product-tag',
    foreignKey: 'product_id',
    relatedKey: 'tag_id',
    maxPerPage: 100,
    capabilities: { list: true, attach: true, detach: true },
  },
}

const manifestOf = (resources: readonly ResourceDescriptor[]): ResourceManifest => ({
  manifestVersion: 1,
  app: { name: 'Shop', apiVersion: '' },
  generatedAt: '2026-12-07T00:00:00.000Z',
  resources,
})

describe('pruneManifestRelations: the final pass after every manifest.build handler', () => {
  it('returns the very same manifest when nothing needs pruning', () => {
    const manifest = manifestOf([
      resource('Product', ['id', 'name'], [TAGS_RELATION]),
      resource('Tag', ['id', 'name']),
    ])
    expect(pruneManifestRelations(manifest)).toBe(manifest)
  })

  it('drops a relation whose target a hook removed, and the member with it', () => {
    const pruned = pruneManifestRelations(
      manifestOf([resource('Product', ['id', 'name'], [TAGS_RELATION])]),
    )
    expect(pruned.resources[0]).not.toHaveProperty('relations')
  })

  it("falls back to id when the target's title field is no longer described (never leaks it)", () => {
    const pruned = pruneManifestRelations(
      manifestOf([
        resource('Product', ['id', 'name'], [TAGS_RELATION]),
        resource('Tag', ['id', 'colour']),
      ]),
    )
    expect(pruned.resources[0]?.relations?.[0]?.titleField).toBe('id')
    // Without an id field either, the relation can't name its records: dropped.
    const noId = pruneManifestRelations(
      manifestOf([
        resource('Product', ['id', 'name'], [TAGS_RELATION]),
        resource('Tag', ['colour']),
      ]),
    )
    expect(noId.resources[0]).not.toHaveProperty('relations')
  })

  it('drops a kind this framework does not describe, keeping the rest', () => {
    const other = {
      ...TAGS_RELATION,
      name: 'others',
      kind: 'hasMany',
    } as unknown as ResourceRelationDescriptor
    const pruned = pruneManifestRelations(
      manifestOf([
        resource('Product', ['id', 'name'], [other, TAGS_RELATION]),
        resource('Tag', ['id', 'name']),
      ]),
    )
    expect(pruned.resources[0]?.relations?.map((relation) => relation.name)).toEqual(['tags'])
  })

  it("runs after the v1 runtime's manifest.build hooks (auth spreads relations through)", async () => {
    const hooks = createHooks<Record<string, unknown>>()
    // A hook in auth's shape: it limits the target's fields and spreads the rest of each resource.
    hooks.on(
      'manifest.build',
      (payload) => {
        const { manifest } = payload as { manifest: ResourceManifest }
        return {
          ...(payload as object),
          manifest: manifestOf([
            ...manifest.resources,
            resource('Product', ['id', 'name'], [TAGS_RELATION]),
            resource('Tag', ['id']),
          ]),
        }
      },
      { name: 'test.fieldRules' },
    )
    const manifest = await buildManifest(null, {
      app: { name: 'Shop', apiVersion: '' },
      resources: [],
      permissions: allowAllPermissions(),
      hooks,
    })
    expect(manifest.resources[0]?.relations?.[0]?.titleField).toBe('id')
  })
})
