/**
 * Many-to-many relations in the manifest, end to end (RFC-0011, acceptance H-02, 2026-12-06).
 *
 * The 0.4 acceptance run found that a product's tags could be neither seen nor changed in the
 * admin: the pure pivot `product_tag` has no screen (RFC-0009), and the manifest said nothing
 * about `Product.tags()`. Proven here over HTTP on a real migrated app (SQLite, and MySQL, MariaDB
 * and PostgreSQL when Docker runs them):
 * 1. `node strut migrate` → the manifest describes `Product.tags()` and `Tag.products()` with the
 *    pivot's path and keys, and the pivot still has no screen;
 * 2. the link capabilities agree with the API for each actor: what the manifest says a member may
 *    not do answers 403, and what it offers an editor works;
 * 3. the requests the admin UI makes work as described: list links by the owner's key, read the
 *    related titles, attach with both keys, detach by the pivot row's id;
 * 4. a relation whose target the actor may not see (categories, admins only) is not described;
 * 5. a duplicate link is refused alike (422, one `unique_combination` issue naming both keys, the
 *    H-04 shape) with or without a unique index.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import type { ResourceManifest } from '../../../src/contracts/index.ts'
import { MANIFEST_PATH } from '../../../src/contracts/index.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import { ResourceController } from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Category } from './fixtures/shop/models/category.ts'
import { CategoryProduct } from './fixtures/shop/models/category-product.ts'
import { Product } from './fixtures/shop/models/product.ts'
import { ProductTag } from './fixtures/shop/models/product-tag.ts'
import { Tag } from './fixtures/shop/models/tag.ts'

const table = (
  name: string,
  body: string,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('${name}', (t) => {
${body}
    })
  },
  down(schema) { schema.dropIfExists('${name}') },
})
`

const MIGRATIONS: readonly (readonly [string, string])[] = [
  [
    '2026_01_01_000000_create_products_table.ts',
    table('products', `      t.id()\n      t.string('name', 100)`),
  ],
  [
    '2026_01_02_000000_create_categories_table.ts',
    table('categories', `      t.id()\n      t.string('name', 100)`),
  ],
  [
    '2026_01_03_000000_create_category_product_table.ts',
    table(
      'category_product',
      // No unique index on purpose: pure-pivot detection doesn't need one, and the controller
      // must still refuse a duplicate link (RFC-0011).
      `      t.id()
      t.foreignId('category_id').constrained().cascadeOnDelete()
      t.foreignId('product_id').constrained().cascadeOnDelete()`,
    ),
  ],
  [
    '2026_01_04_000000_create_tags_table.ts',
    table('tags', `      t.id()\n      t.string('name', 50)`),
  ],
  [
    '2026_01_05_000000_create_product_tag_table.ts',
    table(
      'product_tag',
      `      t.id()
      t.foreignId('product_id').constrained().cascadeOnDelete()
      t.foreignId('tag_id').constrained().cascadeOnDelete()
      t.unique(['product_id', 'tag_id'])`,
    ),
  ],
]

const ADMIN_FIRST = `before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }`
const EDITOR = `(user) => user !== null && Array.isArray(user.roles) && user.roles.includes('editor')`
/**
 * Signed-in users may list products and tags; editors may update products, and tags except the one
 * named "locked"; the pivot's own policy lets editors write links. Categories are admins only.
 * `create` needs no row, so the manifest decides it exactly. `update` and `delete` need one, so
 * the manifest offers them when the policy defines them (as for every resource capability), and
 * the API decides per row.
 */
const POLICIES: Readonly<Record<string, string>> = {
  product: `const editor = ${EDITOR}\nexport default class ProductPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  update(user) { return editor(user) } }\n`,
  tag: `const editor = ${EDITOR}\nexport default class TagPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  update(user, tag) { return editor(user) && tag.name !== 'locked' } }\n`,
  'product-tag': `const editor = ${EDITOR}\nexport default class ProductTagPolicy { ${ADMIN_FIRST}\n  viewAny(user) { return user !== null }\n  view(user) { return user !== null }\n  create(user) { return editor(user) }\n  delete(user) { return editor(user) } }\n`,
  category: `export default class CategoryPolicy { ${ADMIN_FIRST} }\n`,
  'category-product': `export default class CategoryProductPolicy { ${ADMIN_FIRST} }\n`,
}

const MODEL_FILES = ['product', 'category', 'category-product', 'tag', 'product-tag'] as const
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'shop', 'models')

const ADMIN = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser
const EDITOR_USER = { id: '3', type: 'user', roles: ['editor'], attrs: {} } as AuthUser

class ProductController extends ResourceController<typeof Product> {
  protected readonly model = Product
}
class CategoryController extends ResourceController<typeof Category> {
  protected readonly model = Category
}
class CategoryProductController extends ResourceController<typeof CategoryProduct> {
  protected readonly model = CategoryProduct
}
class TagController extends ResourceController<typeof Tag> {
  protected readonly model = Tag
}
class ProductTagController extends ResourceController<typeof ProductTag> {
  protected readonly model = ProductTag
}

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-m2m-manifest-'))
  folders.push(root)
  for (const [file, content] of MIGRATIONS) write(root, `database/migrations/${file}`, content)
  for (const [name, content] of Object.entries(POLICIES))
    write(root, `app/policies/${name}.policy.ts`, content)
  for (const name of MODEL_FILES)
    write(root, `app/models/${name}.ts`, readFileSync(join(FIXTURES, `${name}.ts`), 'utf8'))
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

function application(root: string, env: Readonly<Record<string, string>>): Application {
  const routes = defineRoutes([
    Route.apiResource('products', ProductController),
    Route.apiResource('categories', CategoryController),
    Route.apiResource('category-product', CategoryProductController, {
      parameter: 'category_product',
    }),
    Route.apiResource('tags', TagController),
    Route.apiResource('product-tag', ProductTagController, { parameter: 'product_tag' }),
  ])
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withRouting({ api: routes })
    .create()
  apps.push(app)
  return app
}

interface EngineCase {
  readonly name: 'sqlite' | 'postgres' | 'mysql' | 'mariadb'
  readonly skipped: string | undefined
  database(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }>
}

const server =
  (engine: 'postgres' | 'mysql' | 'mariadb'): EngineCase['database'] =>
  async () => {
    const db = await serverDatabase(engine)
    const connection = engine === 'postgres' ? 'pgsql' : engine
    return { env: { DB_CONNECTION: connection, DB_URL: db.url }, drop: () => db.drop() }
  }

const ENGINES: readonly EngineCase[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    database: async () => ({
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' },
      drop: async () => undefined,
    }),
  },
  { name: 'postgres', skipped: skipReason('postgres'), database: server('postgres') },
  { name: 'mysql', skipped: skipReason('mysql'), database: server('mysql') },
  { name: 'mariadb', skipped: skipReason('mariadb'), database: server('mariadb') },
]

const idOf = (response: { json: unknown }): string =>
  String((response.json as { data: { id: unknown } }).data.id)
const rowsOf = (response: { json: unknown }): Record<string, unknown>[] =>
  (response.json as { data: Record<string, unknown>[] }).data
const relationsOf = (manifest: ResourceManifest, name: string) =>
  manifest.resources.find((resource) => resource.name === name)?.relations ?? []

describe.each(ENGINES)('many-to-many relations in the manifest on $name (H-02)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('described per actor, in agreement with the API, and usable as the admin uses it'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env)
        await app.boot()
        const anonymous = testClient(app).withoutCsrf()
        const admin = anonymous.actingAs(ADMIN)
        const member = anonymous.actingAs(MEMBER)
        const editor = anonymous.actingAs(EDITOR_USER)
        const manifestOf = async (client: typeof admin): Promise<ResourceManifest> => {
          const response = await client.getJson(MANIFEST_PATH)
          response.assertStatus(200)
          return response.json as ResourceManifest
        }

        // 1. The admin: both sides described, the pivot still has no screen.
        const asAdmin = await manifestOf(admin)
        expect(asAdmin.resources.map((resource) => resource.path)).not.toContain('product-tag')
        expect(relationsOf(asAdmin, 'Product').map((relation) => relation.name)).toEqual([
          'categories',
          'tags',
        ])
        expect(relationsOf(asAdmin, 'Product').find((r) => r.name === 'tags')).toEqual({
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
        })
        expect(relationsOf(asAdmin, 'Tag')).toEqual([
          expect.objectContaining({
            name: 'products',
            target: 'Product',
            pivot: expect.objectContaining({
              path: 'product-tag',
              foreignKey: 'tag_id',
              relatedKey: 'product_id',
            }),
          }),
        ])
        // The JSON on the wire carries nothing a 0.4.0 UI can't skip: `relations` is the only
        // new member, and only on resources that have one.
        const categories = asAdmin.resources.find((resource) => resource.name === 'Category')
        expect(categories?.relations?.map((relation) => relation.name)).toEqual(['products'])

        const widget = await admin.postJson('/api/products', { name: 'Widget' })
        widget.assertStatus(201)
        const red = await admin.postJson('/api/tags', { name: 'red' })
        const blue = await admin.postJson('/api/tags', { name: 'blue' })
        const locked = await admin.postJson('/api/tags', { name: 'locked' })
        // Ids travel as text in the UI. It sends each key in the JSON type of the linked
        // resource's own primary-key field, which the manifest already describes (`id`, an
        // integer schema), so RFC-0011 adds no key type of its own.
        for (const name of ['Product', 'Tag']) {
          const id = asAdmin.resources
            .find((resource) => resource.name === name)
            ?.fields.find((field) => field.name === 'id')
          expect(id).toMatchObject({ type: 'id', schema: { type: 'integer' } })
        }
        const link = (tag: typeof red) => ({
          product_id: Number(idOf(widget)),
          tag_id: Number(idOf(tag)),
        })
        // Sent as text, an integer key is refused: the UI must convert it.
        ;(
          await admin.postJson('/api/product-tag', { product_id: idOf(widget), tag_id: idOf(red) })
        ).assertProblem(422, 'validation_failed')

        // 2. The member may list links but not add them (the pivot's create refuses them), and
        // the API agrees. Detach is offered because the pivot and both parents define the
        // record abilities, which only a row can decide: the API refuses it below (403).
        // Categories are admins only: that relation is not described for them.
        const asMember = await manifestOf(member)
        expect(relationsOf(asMember, 'Product').map((relation) => relation.name)).toEqual(['tags'])
        expect(relationsOf(asMember, 'Product')[0]?.pivot.capabilities).toEqual({
          list: true,
          attach: false,
          detach: true,
        })
        ;(await member.postJson('/api/product-tag', link(red))).assertStatus(403)

        // The editor is offered attach and detach (update on some products and some tags)...
        const asEditor = await manifestOf(editor)
        expect(relationsOf(asEditor, 'Product')[0]?.pivot.capabilities).toEqual({
          list: true,
          attach: true,
          detach: true,
        })
        // 3. ...and the UI's requests work: attach with both keys...
        const redLink = await editor.postJson('/api/product-tag', link(red))
        redLink.assertStatus(201)
        ;(await editor.postJson('/api/product-tag', link(blue))).assertStatus(201)
        // ...while the API still decides per row: the "locked" tag can't be linked by them.
        ;(await editor.postJson('/api/product-tag', link(locked))).assertStatus(403)

        // List links by the owner's key (what the detail screen reads), then the titles.
        const links = await member.getJson(
          `/api/product-tag?filter[product_id][eq]=${idOf(widget)}&sort=id`,
        )
        links.assertStatus(200)
        const tagIds = rowsOf(links).map((row) => String(row['tag_id']))
        expect(tagIds).toEqual([idOf(red), idOf(blue)])
        const titles = await member.getJson(
          `/api/tags?${tagIds.map((id) => `filter[id][in]=${id}`).join('&')}&sort=name`,
        )
        titles.assertStatus(200)
        expect(rowsOf(titles).map((row) => row['name'])).toEqual(['blue', 'red'])

        // Detach by the pivot row's id: the member may not, the editor may.
        ;(await member.deleteJson(`/api/product-tag/${idOf(redLink)}`)).assertStatus(403)
        ;(await editor.deleteJson(`/api/product-tag/${idOf(redLink)}`)).assertStatus(204)
        const after = await member.getJson(
          `/api/product-tag?filter[product_id][eq]=${idOf(widget)}`,
        )
        expect(rowsOf(after).map((row) => String(row['tag_id']))).toEqual([idOf(blue)])

        // 5. Each link is stored once: product_tag has a unique index on both keys and
        // category_product has none, and both answer a duplicate alike: 422 with one
        // `unique_combination` issue naming both keys (the H-04 shape of the index's answer).
        const indexed = await editor.postJson('/api/product-tag', link(blue))
        indexed.assertProblem(422, 'validation_failed')
        expect((indexed.json as { issues: unknown[] }).issues).toEqual([
          expect.objectContaining({
            path: [],
            code: 'unique_combination',
            params: { fields: 'product_id, tag_id', attributes: 'Product and Tag' },
          }),
        ])
        const shoes = await admin.postJson('/api/categories', { name: 'Shoes' })
        shoes.assertStatus(201)
        const inShoes = { category_id: Number(idOf(shoes)), product_id: Number(idOf(widget)) }
        const first = await admin.postJson('/api/category-product', inShoes)
        first.assertStatus(201)
        const duplicate = await admin.postJson('/api/category-product', inShoes)
        duplicate.assertProblem(422, 'validation_failed')
        expect((duplicate.json as { issues: unknown[] }).issues).toEqual([
          expect.objectContaining({
            path: [],
            code: 'unique_combination',
            params: { fields: 'category_id, product_id', attributes: 'Category and Product' },
          }),
        ])
        expect(duplicate.text).not.toMatch(/UNIQUE constraint|duplicate key|Duplicate entry/i)
        // Moving another link onto it is a duplicate too; saving a link unchanged is not.
        const gadget = await admin.postJson('/api/products', { name: 'Gadget' })
        const second = await admin.postJson('/api/category-product', {
          ...inShoes,
          product_id: Number(idOf(gadget)),
        })
        second.assertStatus(201)
        ;(
          await admin.patchJson(`/api/category-product/${idOf(second)}`, {
            product_id: Number(idOf(widget)),
          })
        ).assertProblem(422, 'validation_failed')
        ;(await admin.patchJson(`/api/category-product/${idOf(first)}`, inShoes)).assertStatus(200)
        const inShoesNow = await admin.getJson(
          `/api/category-product?filter[product_id][eq]=${idOf(widget)}`,
        )
        expect(rowsOf(inShoesNow)).toHaveLength(1)

        // 6. A guest can't see products at all: nothing is described.
        const asGuest = await manifestOf(anonymous)
        expect(asGuest.resources).toEqual([])
      } finally {
        await drop()
      }
    },
  )
})
