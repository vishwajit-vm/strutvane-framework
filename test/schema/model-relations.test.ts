/**
 * Relations come from the model (RFC-0009, acceptance F-11): the pieces under the HTTP suite
 * (`test/database/orm/relations-include.test.ts`).
 *
 * 1. `relationShapeOf`: the runtime's identifier-agnostic shape check (RFC-0009 §1b). Accepts
 *    what source files, Node's type stripping, Vite's SSR runner, esbuild and minifiers produce
 *    (renamed classes included); refuses everything else (fail closed), never throws (fuzzed).
 * 2. `readAppModels`: relation methods decided from the syntax tree (§1a), keys resolved with the
 *    ORM's own defaults; relation-like methods in other shapes are skipped with the reason.
 * 3. `generateMetadata`: a resource with a model lists exactly its declared, schema-backed
 *    relations (never one to an internal table); without a model, names still come from foreign
 *    keys. Pure pivot tables are flagged and hidden from the sidebar.
 * 4. The manifest leaves pure pivots out (only those); `migrate` announces a pivot as API-only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import fc from 'fast-check'
import { parseSync } from 'oxc-parser'
import { afterAll, describe, expect, test } from 'vitest'
import {
  type DeclaredRelation,
  defaultBelongsToKey,
  defaultHasManyKey,
  defaultPivot,
  relationShapeOf,
  relationSingular,
} from '../../src/database/orm/relation-methods.ts'
import { buildAppManifest, type ManifestResource } from '../../src/http/app/manifest.ts'
import type { ResourceMetadata } from '../../src/http/app/resource-model.ts'
import { registeredLine } from '../../src/runtime/resource-generation.ts'
import { applyOperations } from '../../src/schema/apply.ts'
import { EMPTY_SCHEMA } from '../../src/schema/columns.ts'
import {
  generateMetadata,
  isPurePivot,
  pivotUniqueLinkHint,
} from '../../src/schema/generate/metadata.ts'
import { type ModelOptions, readAppModels } from '../../src/schema/generate/model-options.ts'
import {
  type AstNode,
  isAstNode,
  modelCallOfSuperClass,
} from '../../src/schema/generate/relation-ast.ts'
import { recordOperations } from '../../src/schema/migration.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true })
})

function project(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-relations-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

describe('relationShapeOf: the runtime shape check, identifier-agnostic (RFC-0009 §1b)', () => {
  test.each([
    ["items() { return this.hasMany(OrderItem, 'order_id') }", 'items', 'hasMany'],
    ['tags() {\n    return this.belongsToMany(Tag, "post_tag");\n  }', 'tags', 'belongsToMany'],
    ['owner() { return this.belongsTo(User, `owner_id`,) }', 'owner', 'belongsTo'],
    // Node's type stripping: the return type and modifiers become spaces.
    [
      "author()                     { return this.belongsTo(User, 'author_id') }",
      'author',
      'belongsTo',
    ],
    // Minifiers and bundlers rename the class; only the shape is checked.
    ['tags(){return this.belongsToMany(e,"product_tag")}', 'tags', 'belongsToMany'],
    ['tags(){return this.belongsToMany(Tag$1,"product_tag")}', 'tags', 'belongsToMany'],
    ['items(){return this.hasMany(t)}', 'items', 'hasMany'],
    [
      'items() {\n\t\treturn this.hasMany((0,__vite_ssr_import_2__.OrderItem), "order_id");\n\t}',
      'items',
      'hasMany',
    ],
    [
      'items() { return this.hasMany(import_order_item.OrderItem, "order_id"); }',
      'items',
      'hasMany',
    ],
    ['customer(){return this.belongsTo(c,void 0,"uuid")}', 'customer', 'belongsTo'],
    // Comments are tokens to skip, not a reason to refuse.
    ['items() { /* lines */ return this.hasMany(OrderItem) // why\n }', 'items', 'hasMany'],
    // A string method key (some compilers quote it).
    ['"items"() { return this.hasMany(OrderItem) }', 'items', 'hasMany'],
  ])('accepts %j', (source, name, kind) => {
    expect(relationShapeOf(source, name)).toBe(kind)
  })

  test.each([
    ['async', 'async items() { return this.hasMany(OrderItem) }'],
    ['a generator', '*items() { return this.hasMany(OrderItem) }'],
    ['a getter', 'get items() { return this.hasMany(OrderItem) }'],
    ['static', 'static items() { return this.hasMany(OrderItem) }'],
    ['parameters', 'items(key) { return this.hasMany(OrderItem, key) }'],
    ['an extra statement', 'items() { log(); return this.hasMany(OrderItem) }'],
    ['a chained call', 'items() { return this.hasMany(OrderItem).orderBy("id") }'],
    ['a call in the arguments', 'items() { return this.hasMany(pick(), "order_id") }'],
    ['an expression in the arguments', "items() { return this.hasMany(OrderItem, 'a' + 'b') }"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: model source text, on purpose
    ['a template with ${}', 'items() { return this.hasMany(OrderItem, `${this.key}`) }'],
    ['a name read from this', 'items() { return this.hasMany(this.related, "order_id") }'],
    ['new', 'items() { return this.hasMany(new X()) }'],
    ['typeof', 'items() { return this.hasMany(typeof X) }'],
    ['void other than 0', 'items() { return this.hasMany(X, void f) }'],
    ['an object literal', 'items() { return this.hasMany(X, {}) }'],
    ['not this', 'items() { return other.hasMany(OrderItem) }'],
    ['another method', 'items() { return this.query(OrderItem) }'],
    ['a plain function', 'function items() { return this.hasMany(OrderItem) }'],
    ['an arrow field', 'items = () => this.hasMany(OrderItem)'],
    ['a side effect', 'sendInvoice() { mail.send(this); return undefined }'],
    ['an unterminated comment', 'items() { /* return this.hasMany(X) }'],
    ['an unterminated string', 'items() { return this.hasMany(X, "a) }'],
    ['very long source', `items() { return this.hasMany(OrderItem, '${'x'.repeat(2_000)}') }`],
  ])('refuses %s', (_label, source) => {
    expect(relationShapeOf(source, 'items')).toBeUndefined()
  })

  test('the method name must match the property it is read from', () => {
    expect(relationShapeOf('items() { return this.hasMany(X) }', 'lines')).toBeUndefined()
  })

  test('never throws, and only accepts the shape (fuzzed)', () => {
    const relationish = fc
      .array(
        fc.constantFrom(
          'items',
          '(',
          ')',
          '{',
          '}',
          ' ',
          'return',
          'this',
          '.',
          'hasMany',
          'belongsTo',
          ',',
          "'k'",
          'X',
          ';',
          '(0,',
          '/*',
          '*/',
          '\n',
          'void',
          '0',
          '+',
          '`',
          '${',
        ),
        { maxLength: 30 },
      )
      .map((parts) => parts.join(''))
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 300 }), relationish), (source) => {
        const kind = relationShapeOf(source, 'items')
        if (kind === undefined) return
        // Whatever it accepts has no operator and no template substitution, and names a kind.
        expect(source).not.toMatch(/[+]|\$\{/)
        expect(source).toContain(kind)
        expect(source).toContain('this')
      }),
      { numRuns: 3_000 },
    )
  })
})

describe('migrate decides relations from the syntax tree (RFC-0009 §1a)', () => {
  test('comments, types, generics and line breaks do not matter; arguments are read from the tree', () => {
    const root = project({
      'app/models/tag.ts': `${IMPORT}export class Tag extends Model('tags', {}) {}\n`,
      'app/models/post.ts': `${IMPORT}import * as models from './tag.ts'
import { Tag } from './tag.ts'
export class Post extends Model('posts', {}) {
  /** Tags. */
  tags(): BelongsToMany<typeof Tag> {
    // the pivot is spelled out
    return this.belongsToMany<typeof Tag>(
      Tag, 'post_tag', /* parent */ 'post_id', \`tag_id\`,
    )
  }
  aliased() { return this.belongsToMany(models.Tag, 'post_tag') }
  cast() { return this.belongsToMany(Tag as never, 'post_tag') }
}
`,
    })
    const { tables, problems } = readAppModels(root)
    expect(problems).toEqual([])
    expect(tables.get('posts')?.relations?.map((relation) => relation.name)).toEqual([
      'tags',
      'aliased',
      'cast',
    ])
    expect(tables.get('posts')?.relations?.[0]).toEqual({
      name: 'tags',
      kind: 'belongsToMany',
      table: 'tags',
      foreignKey: 'post_id',
      ownerKey: 'id',
      pivot: { table: 'post_tag', relatedKey: 'tag_id' },
    })
  })

  test('relation-like methods in another shape are skipped, with the reason, and reported', () => {
    const root = project({
      'app/models/comment.ts': `${IMPORT}export class Comment extends Model('comments', {}) {}\n`,
      'app/models/post.ts': `${IMPORT}import { Comment } from './comment.ts'
const KEY = 'post_id'
export class Post extends Model('posts', {}) {
  comments() { return this.hasMany(Comment, 'post_id') }
  latestComments() { return this.hasMany(Comment, 'post_id').orderBy('created_at', 'desc') }
  viaQuery() { return this.hasMany(Comment).query }
  audited() { log('x'); return this.hasMany(Comment) }
  forKey(key: string) { return this.hasMany(Comment, key) }
  async later() { return this.hasMany(Comment) }
  get asGetter() { return this.hasMany(Comment) }
  wrapped() { return wrap(this.hasMany(Comment)) }
  byConstant() { return this.hasMany(Comment, KEY) }
  templated() { return this.hasMany(Comment, \`\${KEY}\`) }
  unknownClass() { return this.hasMany(Missing) }
  static helper() { return this.hasMany(Comment) }
  sendInvoice() { return undefined }
}
`,
    })
    const { tables, problems } = readAppModels(root)
    const posts = tables.get('posts')
    expect(posts?.relations?.map((relation) => relation.name)).toEqual(['comments'])
    expect(posts?.skippedRelations).toEqual([
      { name: 'latestComments', reason: 'chained' },
      { name: 'viaQuery', reason: 'chained' },
      { name: 'audited', reason: 'shape' },
      { name: 'forKey', reason: 'shape' },
      { name: 'later', reason: 'shape' },
      { name: 'asGetter', reason: 'shape' },
      { name: 'wrapped', reason: 'shape' },
      { name: 'templated', reason: 'arguments' },
      { name: 'byConstant', reason: 'arguments' },
      { name: 'unknownClass', reason: 'arguments' },
    ])
    expect(problems).toHaveLength(10)
    const chained = problems.find((problem) => problem.includes('Post.latestComments()'))
    expect(chained).toContain('chained')
    expect(chained).toContain("can't be included")
  })
})

describe('the ORM default key names, shared with the metadata', () => {
  test('singulars and keys', () => {
    expect(relationSingular('categories')).toBe('category')
    expect(relationSingular('addresses')).toBe('address')
    expect(relationSingular('order_items')).toBe('order_item')
    expect(relationSingular('staff')).toBe('staff')
    expect(defaultBelongsToKey('customers')).toBe('customer_id')
    expect(defaultHasManyKey('orders')).toBe('order_id')
    // Laravel's pivot: the two singulars in alphabetical order, whichever side declares it.
    expect(defaultPivot('products', 'categories')).toEqual({
      table: 'category_product',
      foreignPivotKey: 'product_id',
      relatedPivotKey: 'category_id',
    })
    expect(defaultPivot('categories', 'products').table).toBe('category_product')
  })
})

const IMPORT = "import { Model } from '@strutvane/framework/database'\n"

describe('readAppModels: relation methods read from the model files', () => {
  test('names, kinds and keys, with the ORM defaults and import aliases', () => {
    const root = project({
      'app/models/order.ts': `${IMPORT}import { OrderItem as Line } from './order-item.ts'
import { Customer } from './customer.ts'
export class Order extends Model('orders', { fillable: ['number'] }) {
  customer() { return this.belongsTo(Customer) }
  items(): unknown { return this.hasMany(Line, 'order_id') }
  sendInvoice() { return undefined }
  static helper() { return this.hasMany(Line) }
}
`,
      'app/models/order-item.ts': `${IMPORT}export class OrderItem extends Model('order_items', {}) {}\n`,
      'app/models/customer.ts': `${IMPORT}export class Customer extends Model('customers', {}) {}\n`,
      'app/models/nested/product.ts': `${IMPORT}import { Category } from '../category.ts'
export default class Product extends Model('products', {}) {
  categories() { return this.belongsToMany(Category) }
}
`,
      'app/models/category.ts': `${IMPORT}import Product from './nested/product.ts'
export class Category extends Model('categories', {}) {
  products() { return this.belongsToMany(Product, 'category_product', 'category_id', 'product_id') }
}
`,
    })
    const { tables, problems } = readAppModels(root)
    expect(problems).toEqual([])
    expect(tables.get('orders')?.relations).toEqual([
      {
        name: 'customer',
        kind: 'belongsTo',
        table: 'customers',
        foreignKey: 'customer_id',
        ownerKey: 'id',
      },
      {
        name: 'items',
        kind: 'hasMany',
        table: 'order_items',
        foreignKey: 'order_id',
        ownerKey: 'id',
      },
    ])
    const fromProducts = tables.get('products')?.relations
    const fromCategories = tables.get('categories')?.relations
    expect(fromProducts).toEqual([
      {
        name: 'categories',
        kind: 'belongsToMany',
        table: 'categories',
        foreignKey: 'product_id',
        ownerKey: 'id',
        pivot: { table: 'category_product', relatedKey: 'category_id' },
      },
    ])
    // Defaults on one side, spelled out on the other: the same pivot and keys.
    expect(fromCategories?.[0]?.pivot).toEqual({
      table: 'category_product',
      relatedKey: 'product_id',
    })
    expect(tables.get('order_items')?.relations).toEqual([])
  })

  test('a model wrapped in a mixin keeps its relations (strutvane-search#14)', () => {
    const root = project({
      'app/models/product.ts': `${IMPORT}import { Searchable } from '@strutvane/search'
import { Category } from './category.ts'
import { Review } from './review.ts'
import { Label } from './label.ts'
export class Product extends Searchable(Model('products', { fillable: ['name'] }), {
  searchable: ['name'],
  filterable: ['category_id'],
}) {
  category() { return this.belongsTo(Category) }
  reviews() { return this.hasMany(Review) }
  labels() { return this.belongsToMany(Label) }
}
`,
      // Nested and curried wrappers, and the type-only casts the tree strips.
      'app/models/category.ts': `${IMPORT}import { Product } from './product.ts'
export class Category extends Audited(withTags({ max: 5 })(Model('categories', {}) as never)) {
  products() { return this.hasMany(Product) }
}
`,
      'app/models/review.ts': `${IMPORT}export class Review extends Model('reviews', {}) {}\n`,
      'app/models/label.ts': `${IMPORT}export class Label extends Model('labels', {}) {}\n`,
    })
    const { tables, problems } = readAppModels(root)
    expect(problems).toEqual([])
    expect(tables.get('products')?.fillable).toEqual(['name'])
    expect(tables.get('products')?.model).toBe('Product')
    expect(
      tables.get('products')?.relations?.map((relation) => [relation.name, relation.table]),
    ).toEqual([
      ['category', 'categories'],
      ['reviews', 'reviews'],
      ['labels', 'labels'],
    ])
    expect(tables.get('categories')?.relations).toEqual([
      {
        name: 'products',
        kind: 'hasMany',
        table: 'products',
        foreignKey: 'category_id',
        ownerKey: 'id',
      },
    ])
  })

  test('a wrapper holding two Model calls, or none, attaches the methods to no table (fail closed)', () => {
    const root = project({
      'app/models/odd.ts': `${IMPORT}import { Order } from './order.ts'
export class Odd extends Merge(Model('odds', {}), Model('evens', {})) {
  order() { return this.belongsTo(Order) }
}
const Base = Model('bases', {})
export class FromBase extends Searchable(Base) {
  order() { return this.belongsTo(Order) }
}
// A Model call in the wrapper's options is not the base class.
export class Opts extends Searchable(Thing, { base: Model('opts', {}) }) {
  order() { return this.belongsTo(Order) }
}
`,
      'app/models/order.ts': `${IMPORT}export class Order extends Model('orders', {}) {}\n`,
    })
    const { tables } = readAppModels(root)
    for (const table of ['odds', 'evens', 'bases', 'opts'])
      expect(tables.get(table)?.relations, table).toEqual([])
  })

  test('wrappers are followed to a bounded depth, never throwing (property)', () => {
    const parse = (source: string): AstNode => {
      const parsed = parseSync('m.ts', source, { sourceType: 'module', lang: 'ts' })
      const statement = (parsed.program as unknown as { body: AstNode[] }).body[0]
      if (statement === undefined || !isAstNode(statement['superClass'])) throw new Error(source)
      return statement['superClass']
    }
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('Searchable', 'withTags({})', 'Audited', 'x.y'), {
          maxLength: 10,
        }),
        fc.boolean(),
        (wrappers, extra) => {
          const inner = `Model('t', {})${extra ? ', { a: [1] }' : ''}`
          const clause = wrappers.reduce((base, wrapper) => `${wrapper}(${base})`, inner)
          const call = modelCallOfSuperClass(parse(`class A extends ${clause} {}`))
          // Each wrapper is one step (the curried `withTags({})(…)` too): found within the limit.
          expect(call !== undefined).toBe(wrappers.length <= 8)
        },
      ),
    )
  })

  test('a relation that cannot be read is reported and left out (fail closed)', () => {
    const root = project({
      'app/models/order.ts': `${IMPORT}const KEY = 'order_id'
export class Order extends Model('orders', {}) {
  items() { return this.hasMany(Missing) }
  lines() { return this.hasMany(Order, KEY) }
  extra() { return this.belongsTo(Order, 'a', 'b', 'c') }
  ok() { return this.belongsTo(Order, 'parent_id') }
}
`,
    })
    const { tables, problems } = readAppModels(root)
    expect(tables.get('orders')?.relations?.map((relation) => relation.name)).toEqual(['ok'])
    expect(problems).toHaveLength(3)
    for (const name of ['items', 'lines', 'extra'])
      expect(problems.some((problem) => problem.includes(`Order.${name}()`))).toBe(true)
    expect(problems[0]).toContain("can't be included")
  })

  test('two classes with one name for different tables: relations to it are ambiguous', () => {
    const root = project({
      'app/models/a.ts': `${IMPORT}export class Item extends Model('items', {}) {}\n`,
      'app/models/b.ts': `${IMPORT}export class Item extends Model('other_items', {}) {}\n`,
      'app/models/order.ts': `${IMPORT}import { Item } from './a.ts'
export class Order extends Model('orders', {}) { items() { return this.hasMany(Item) } }
`,
    })
    const { tables, problems } = readAppModels(root)
    expect(tables.get('orders')?.relations).toEqual([])
    expect(problems.some((problem) => problem.includes('two classes named Item'))).toBe(true)
  })

  test('two models for one table keep only the relations both declare', () => {
    const root = project({
      'app/models/post.ts': `${IMPORT}export class Post extends Model('posts', {}) {
  parent() { return this.belongsTo(Post, 'parent_id') }
  children() { return this.hasMany(Post, 'parent_id') }
}
export class PublishedPost extends Model('posts', {}) {
  parent() { return this.belongsTo(Post, 'parent_id') }
}
`,
    })
    expect(
      readAppModels(root)
        .tables.get('posts')
        ?.relations?.map((relation) => relation.name),
    ).toEqual(['parent'])
  })
})

/** orders → order_items ← products ↔ categories (pivot), users (internal), a tenant pivot. */
const state = applyOperations(
  EMPTY_SCHEMA,
  recordOperations((schema) => {
    schema.create('customers', (t) => {
      t.id()
      t.string('name')
    })
    schema.create('users', (t) => {
      t.id()
      t.string('email')
    })
    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.foreignId('user_id').constrained()
      t.timestamps()
    })
    schema.create('products', (t) => {
      t.id()
      t.string('name')
    })
    schema.create('order_items', (t) => {
      t.id()
      t.foreignId('order_id').constrained()
      t.foreignId('product_id').constrained()
      t.integer('quantity')
    })
    schema.create('categories', (t) => {
      t.id()
      t.string('name')
    })
    schema.create('category_product', (t) => {
      t.id()
      t.foreignId('category_id').constrained().cascadeOnDelete()
      t.foreignId('product_id').constrained().cascadeOnDelete()
      t.timestamps()
    })
    schema.create('product_user', (t) => {
      t.foreignId('product_id').constrained()
      t.foreignId('user_id').constrained()
    })
  }, EMPTY_SCHEMA),
)

const table = (name: string) => {
  const found = state.tables.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no table ${name}`)
  return found
}

function model(name: string, relations: readonly DeclaredRelation[]): ModelOptions {
  return {
    model: name,
    file: `app/models/${name}.ts`,
    fillable: [],
    hidden: [],
    allowSensitive: [],
    relations,
  }
}

describe('generateMetadata: relations from the model, pivots without a screen', () => {
  test('a model lists exactly its declared, schema-backed relations', () => {
    const models = new Map<string, ModelOptions>([
      [
        'orders',
        model('Order', [
          {
            name: 'customer',
            kind: 'belongsTo',
            table: 'customers',
            foreignKey: 'customer_id',
            ownerKey: 'id',
          },
          {
            name: 'items',
            kind: 'hasMany',
            table: 'order_items',
            foreignKey: 'order_id',
            ownerKey: 'id',
          },
          // Not backed: the column doesn't exist.
          {
            name: 'shop',
            kind: 'belongsTo',
            table: 'customers',
            foreignKey: 'shop_id',
            ownerKey: 'id',
          },
          // Never: the related table is internal.
          {
            name: 'user',
            kind: 'belongsTo',
            table: 'users',
            foreignKey: 'user_id',
            ownerKey: 'id',
          },
        ]),
      ],
      [
        'products',
        model('Product', [
          {
            name: 'categories',
            kind: 'belongsToMany',
            table: 'categories',
            foreignKey: 'product_id',
            ownerKey: 'id',
            pivot: { table: 'category_product', relatedKey: 'category_id' },
          },
          // Not backed: no such pivot table.
          {
            name: 'tags',
            kind: 'belongsToMany',
            table: 'categories',
            foreignKey: 'product_id',
            ownerKey: 'id',
            pivot: { table: 'product_tag', relatedKey: 'tag_id' },
          },
          // Not backed: the pivot has no such column.
          {
            name: 'wrong',
            kind: 'belongsToMany',
            table: 'categories',
            foreignKey: 'item_id',
            ownerKey: 'id',
            pivot: { table: 'category_product', relatedKey: 'category_id' },
          },
        ]),
      ],
      ['customers', model('Customer', [])],
    ])
    const metadata = generateMetadata(state, {}, models)
    const relations = (name: string) =>
      metadata.resources.find((resource) => resource.table === name)?.relations
    expect(relations('orders')?.map((relation) => relation.name)).toEqual(['customer', 'items'])
    expect(relations('products')).toEqual([
      {
        name: 'categories',
        kind: 'belongsToMany',
        resource: 'categories',
        foreignKey: 'product_id',
        ownerKey: 'id',
        pivot: { table: 'category_product', relatedKey: 'category_id' },
      },
    ])
    // What the schema doesn't back is not includable, and said so (reason `schema`).
    const skipped = (name: string) =>
      metadata.resources.find((resource) => resource.table === name)?.skippedRelations
    expect(skipped('orders')).toEqual([
      { name: 'shop', reason: 'schema' },
      { name: 'user', reason: 'schema' },
    ])
    expect(skipped('products')).toEqual([
      { name: 'tags', reason: 'schema' },
      { name: 'wrong', reason: 'schema' },
    ])
    expect(skipped('customers')).toBeUndefined()
    // A model that declares nothing lists nothing (the derived `orders` could never be included).
    expect(relations('customers')).toEqual([])
    // Without a model: names derived from foreign keys, as before.
    expect(relations('order_items')?.map((relation) => relation.name)).toEqual(['order', 'product'])
  })

  test('pure pivots are flagged and hidden; an override can show one again', () => {
    expect(isPurePivot(state, table('category_product'))).toBe(true)
    // A quantity makes it an entity of its own.
    expect(isPurePivot(state, table('order_items'))).toBe(false)
    // A key to an internal table (users): not a pivot between two resources.
    expect(isPurePivot(state, table('product_user'))).toBe(false)
    expect(isPurePivot(state, table('orders'))).toBe(false)
    const metadata = generateMetadata(state)
    const pivot = metadata.resources.find((resource) => resource.table === 'category_product')
    expect(pivot).toMatchObject({ pivot: true, sidebar: { hidden: true } })
    expect(
      metadata.resources.find((resource) => resource.table === 'products')?.pivot,
    ).toBeUndefined()
    const shown = generateMetadata(state, { category_product: { hidden: false } })
    expect(
      shown.resources.find((resource) => resource.table === 'category_product')?.sidebar.hidden,
    ).toBe(false)
  })

  test('a pivot between tenant tables is still a pivot', () => {
    const tenantState = applyOperations(
      EMPTY_SCHEMA,
      recordOperations((schema) => {
        schema.create('labels', (t) => {
          t.uuid('id').primary()
          t.tenant()
        })
        schema.create('tasks', (t) => {
          t.uuid('id').primary()
          t.tenant()
        })
        schema.create('label_task', (t) => {
          t.tenant()
          t.foreignUuid('label_id').constrained('labels')
          t.foreignUuid('task_id').constrained('tasks')
        })
      }, EMPTY_SCHEMA),
    )
    const pivot = tenantState.tables.find((candidate) => candidate.name === 'label_task')
    if (pivot === undefined) throw new Error('no pivot')
    expect(isPurePivot(tenantState, pivot)).toBe(true)
  })
})

describe('the manifest and migrate output for a pivot', () => {
  const pathsIn = async (metadata: ReturnType<typeof generateMetadata>): Promise<string[]> => {
    const controllerMeta = (tableName: string, modelName: string): ResourceMetadata =>
      ({
        table: tableName,
        model: modelName,
        primaryKey: 'id',
        label: { singular: modelName, plural: `${modelName}s` },
        fields: [],
      }) as unknown as ResourceMetadata
    const allowAll = { before: () => true }
    const resources: ManifestResource[] = [
      {
        path: 'products',
        actions: new Set(['index', 'show']),
        metadata: controllerMeta('products', 'Product'),
        policy: allowAll,
      },
      {
        path: 'category-product',
        actions: new Set(['index', 'store']),
        metadata: controllerMeta('category_product', 'CategoryProduct'),
        policy: allowAll,
      },
    ]
    const manifest = await buildAppManifest({
      app: { name: 'Shop', apiVersion: '' },
      resources,
      metadata,
      user: null,
      now: () => new Date(0),
    })
    return manifest.resources.map((resource) => resource.path)
  }

  test('a pure pivot is not in the manifest; its neighbours are', async () => {
    expect(await pathsIn(generateMetadata(state))).toEqual(['products'])
  })

  test('only pivots leave: an app hiding an entity keeps its screen, `hidden: false` shows a pivot', async () => {
    // `hidden` overrides had no effect on the manifest before RFC-0009; they still don't for
    // entities, so no app loses a screen it has today.
    expect(await pathsIn(generateMetadata(state, { products: { hidden: true } }))).toEqual([
      'products',
    ])
    expect(
      (await pathsIn(generateMetadata(state, { category_product: { hidden: false } }))).sort(),
    ).toEqual(['category-product', 'products'])
  })

  test('a pure pivot without a unique index over its keys gets the line to add', () => {
    const pivots = applyOperations(
      EMPTY_SCHEMA,
      recordOperations((schema) => {
        for (const name of ['products', 'tags'])
          schema.create(name, (t) => {
            t.id()
            t.string('name')
          })
        // Each link once by the index: nothing to say.
        schema.create('product_tag', (t) => {
          t.id()
          t.foreignId('product_id').constrained()
          t.foreignId('tag_id').constrained()
          t.unique(['product_id', 'tag_id'])
        })
        // A unique index over a part of the link is stricter, and still unique per link.
        schema.create('featured_tag', (t) => {
          t.id()
          t.foreignId('product_id').constrained().unique()
          t.foreignId('tag_id').constrained()
        })
        // The id is no part of the link: an index with it doesn't stop a duplicate link.
        schema.create('tag_tracking', (t) => {
          t.id()
          t.foreignId('product_id').constrained()
          t.foreignId('tag_id').constrained()
          t.unique(['id', 'product_id'])
        })
        // Soft deletes make an entity, not a pure pivot: no trashed links exist.
        schema.create('tag_history', (t) => {
          t.id()
          t.foreignId('product_id').constrained()
          t.foreignId('tag_id').constrained()
          t.softDeletes()
        })
      }, EMPTY_SCHEMA),
    )
    const of = (name: string) => {
      const found = pivots.tables.find((candidate) => candidate.name === name)
      if (found === undefined) throw new Error(`no table ${name}`)
      return found
    }
    expect(pivotUniqueLinkHint(pivots, of('product_tag'))).toBeUndefined()
    expect(pivotUniqueLinkHint(pivots, of('featured_tag'))).toBeUndefined()
    expect(pivotUniqueLinkHint(pivots, of('tag_tracking'))).toBe(
      "t.unique(['product_id', 'tag_id'])",
    )
    expect(isPurePivot(pivots, of('tag_history'))).toBe(false)
    expect(pivotUniqueLinkHint(pivots, of('tag_history'))).toBeUndefined()
    expect(pivotUniqueLinkHint(pivots, of('products'))).toBeUndefined()
    // The shared fixture's pivot has no index yet.
    expect(pivotUniqueLinkHint(state, table('category_product'))).toBe(
      "t.unique(['category_id', 'product_id'])",
    )
    expect(pivotUniqueLinkHint(state, table('order_items'))).toBeUndefined()
  })

  test('migrate announces a pivot as API-only', () => {
    expect(
      registeredLine(
        {
          table: 'category_product',
          model: 'CategoryProduct',
          route: 'category-product',
          menu: 'Category product',
          ownController: false,
          pivot: true,
        },
        '/api',
      ),
    ).toBe('registered: API /api/category-product (pivot table: no screen or menu entry)')
    expect(
      registeredLine(
        {
          table: 'products',
          model: 'Product',
          route: 'products',
          menu: 'Products',
          ownController: false,
        },
        '/api',
      ),
    ).toBe('registered: API /api/products · UI /products · menu "Products"')
  })
})
