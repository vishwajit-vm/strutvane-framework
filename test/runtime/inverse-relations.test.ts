/**
 * H-01 (acceptance 2026-12-06): `node strut migrate` writes the parent side of each new
 * `belongsTo`. What is added, the names, and every case where it must not touch a model: a method
 * the developer wrote is never overwritten or duplicated, and each skip says why. The end-to-end
 * proof (real migrate, boot and includes) is shop-relations.test.ts.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { modelStub } from '../../src/console/make/migration-stubs.ts'
import {
  addInverseRelations,
  insertRelationMethod,
  planInverseRelations,
} from '../../src/runtime/inverse-relations.ts'
import { fillModelStubs } from '../../src/runtime/model-generation.ts'
import type { ColumnDef, SchemaState, TableState } from '../../src/schema/columns.ts'
import { hasManyRelationName } from '../../src/schema/generate/metadata.ts'
import { readAppModels } from '../../src/schema/generate/model-options.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function app(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-inverse-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const read = (root: string, path: string): string =>
  readFileSync(join(root, ...path.split('/')), 'utf8')

const col = (name: string, kind: ColumnDef['kind'], extra: Partial<ColumnDef> = {}): ColumnDef => ({
  name,
  kind,
  nullable: false,
  ...extra,
})
const table = (name: string, columns: readonly ColumnDef[]): TableState => ({
  name,
  columns,
  indexes: [],
})
const fk = (name: string, parent: string, column = 'id'): ColumnDef =>
  col(name, 'foreignId', { references: { table: parent, column, onDelete: 'no action' } })

const customers = table('customers', [col('id', 'id'), col('name', 'string')])
const orders = table('orders', [
  col('id', 'id'),
  fk('customer_id', 'customers'),
  col('total', 'decimal'),
])

/** A model the developer wrote (not an untouched stub), so only the inverse step edits it. */
const HAND_WRITTEN_CUSTOMER = `import { Model } from '@strutvane/framework/database'
export class Customer extends Model('customers', { fillable: ['name'] }) {}
`

/** Fill the stubs, then add the inverses: what `migrate` does. */
function migrateModels(root: string, state: SchemaState) {
  const filled = fillModelStubs(root, state, readAppModels(root))
  return addInverseRelations(root, state, filled)
}

const PLAN = {
  table: 'orders',
  name: 'orderItems',
  related: 'OrderItem',
  relatedFile: 'app/models/order-item.ts',
  call: "this.hasMany(OrderItem, 'order_id')",
  doc: 'The order_items rows that point at this one.',
}

describe('names', () => {
  test('the hasMany name is the child table in camelCase, disambiguated by key', () => {
    expect(hasManyRelationName('order_items', 'order_id', false)).toBe('orderItems')
    expect(hasManyRelationName('orders', 'customer_id', false)).toBe('orders')
    expect(hasManyRelationName('posts', 'author_id', true)).toBe('postsAsAuthor')
  })

  test('two keys from one child to one parent get two named hasMany', () => {
    const root = app({
      'app/models/user.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class User extends Model('users_x', { fillable: [] }) {}\n",
      'app/models/post.ts': modelStub('posts'),
    })
    const users = table('users_x', [col('id', 'id'), col('name', 'string')])
    // A title makes posts an entity, not a pure pivot between two users.
    const posts = table('posts', [
      col('id', 'id'),
      col('title', 'string'),
      fk('author_id', 'users_x'),
      fk('editor_id', 'users_x'),
    ])
    const outcome = migrateModels(root, { tables: [users, posts] })
    expect(outcome.added.map((added) => added.name)).toEqual(['postsAsAuthor', 'postsAsEditor'])
    const user = read(root, 'app/models/user.ts')
    expect(user).toContain("return this.hasMany(Post, 'author_id')")
    expect(user).toContain("return this.hasMany(Post, 'editor_id')")
    expect(user.match(/import \{ Post \}/g)).toHaveLength(1)
  })

  test('a key to a column other than id passes the local key', () => {
    const plans = planInverseRelations(
      { tables: [table('orders', [col('id', 'id'), fk('customer_code', 'customers', 'code')])] },
      [
        {
          table: 'orders',
          model: 'Order',
          file: 'app/models/order.ts',
          fillable: [],
          leftOut: [],
          content: '',
          relations: [
            {
              name: 'customer',
              column: 'customer_code',
              model: 'Customer',
              importFrom: './customer.ts',
              parentTable: 'customers',
              parentColumn: 'code',
            },
          ],
        },
      ],
    )
    expect(plans.planned[0]?.call).toBe("this.hasMany(Order, 'customer_code', 'code')")
  })
})

describe('insertRelationMethod: only ever adds', () => {
  const order = `import { Model } from '@strutvane/framework/database'

// é: offsets are UTF-16, like the strings they index.
export class Order extends Model('orders', { fillable: ['total'] }) {
  total2(): number {
    return 2
  }
}
`

  test('appends after the last member and imports the related model once', () => {
    const edited = insertRelationMethod(order, 'app/models/order.ts', PLAN)
    expect(edited).toEqual({
      content: order
        .replace(
          "from '@strutvane/framework/database'\n",
          "from '@strutvane/framework/database'\nimport { OrderItem } from './order-item.ts'\n",
        )
        .replace(
          '    return 2\n  }\n',
          "    return 2\n  }\n\n  /** The order_items rows that point at this one. */\n  orderItems() {\n    return this.hasMany(OrderItem, 'order_id')\n  }\n",
        ),
    })
  })

  test('an empty body becomes a body with the method; CRLF files stay CRLF', () => {
    const stub = modelStub('orders').replace(/\n/g, '\r\n')
    const edited = insertRelationMethod(stub, 'app/models/order.ts', PLAN)
    if (!('content' in edited)) throw new Error(edited.reason)
    expect(edited.content).toContain('}) {\r\n  /** The order_items')
    expect(edited.content.replace(/\r\n/g, '')).not.toContain('\n')
  })

  test('a body with only a comment keeps the comment', () => {
    const source =
      "import { Model } from 'x'\nexport class Order extends Model('orders', {}) {\n  // relations go here\n}\n"
    const edited = insertRelationMethod(source, 'app/models/order.ts', PLAN)
    if (!('content' in edited)) throw new Error(edited.reason)
    expect(edited.content).toContain('  // relations go here\n  /** The order_items')
  })

  test('an existing import of the related model (any extension) is reused', () => {
    const source = `import { Model } from 'x'\nimport { OrderItem } from './order-item.js'\nexport class Order extends Model('orders', {}) {}\n`
    const edited = insertRelationMethod(source, 'app/models/order.ts', PLAN)
    if (!('content' in edited)) throw new Error(edited.reason)
    expect(edited.content.match(/import \{ OrderItem \}/g)).toHaveLength(1)
  })

  test.each([
    [
      'a member with that name (a method the developer wrote)',
      `import { Model } from 'x'\nexport class Order extends Model('orders', {}) {\n  orderItems() { return [] }\n}\n`,
      'Order already has a member named orderItems',
    ],
    [
      'a property with that name',
      `import { Model } from 'x'\nexport class Order extends Model('orders', {}) {\n  static orderItems = 1\n}\n`,
      'Order already has a member named orderItems',
    ],
    [
      'the related name imported from somewhere else',
      `import { Model } from 'x'\nimport { OrderItem } from './legacy/line.ts'\nexport class Order extends Model('orders', {}) {}\n`,
      'OrderItem already means something else in app/models/order.ts',
    ],
    [
      'a type-only import of the related name',
      `import { Model } from 'x'\nimport type { OrderItem } from './order-item.ts'\nexport class Order extends Model('orders', {}) {}\n`,
      'OrderItem already means something else',
    ],
    [
      'a local declaration of the related name',
      `import { Model } from 'x'\nconst OrderItem = 1\nexport class Order extends Model('orders', {}) {}\n`,
      'OrderItem already means something else',
    ],
    [
      'two classes on the table',
      `import { Model } from 'x'\nexport class Order extends Model('orders', {}) {}\nexport class Order2 extends Model('orders', {}) {}\n`,
      "does not hold exactly one class extending Model('orders', …)",
    ],
    [
      'no class on the table',
      `import { Model } from 'x'\nexport class Order extends Model('purchases', {}) {}\n`,
      "does not hold exactly one class extending Model('orders', …)",
    ],
    ['a file that does not parse', 'export class Order extends Model(', 'could not be parsed'],
  ])('skips with a reason: %s', (_case, source, reason) => {
    const edited = insertRelationMethod(source, 'app/models/order.ts', PLAN)
    expect(edited).toMatchObject({ reason: expect.stringContaining(reason) })
    // Only a clash on the planned name itself says the name is taken (finding 7, PR #36).
    expect('nameTaken' in edited && edited.nameTaken).toBe(reason.includes('already has a member'))
  })

  test('a model wrapped in a mixin gains the method in its own class body (strutvane-search#14)', () => {
    const source = `import { Model } from 'x'\nimport { Searchable } from '@strutvane/search'\nexport class Order extends Searchable(Model('orders', {}), { searchable: ['number'] }) {\n  total2() { return 2 }\n}\n`
    const edited = insertRelationMethod(source, 'app/models/order.ts', PLAN)
    if (!('content' in edited)) throw new Error(edited.reason)
    expect(edited.content).toContain("import { OrderItem } from './order-item.ts'")
    expect(edited.content).toContain(
      "  total2() { return 2 }\n\n  /** The order_items rows that point at this one. */\n  orderItems() {\n    return this.hasMany(OrderItem, 'order_id')\n  }\n}\n",
    )
  })

  test('a mixin around a Model call for another table is still not this table', () => {
    const source = `import { Model } from 'x'\nexport class Order extends Searchable(Model('purchases', {})) {}\n`
    expect(insertRelationMethod(source, 'app/models/order.ts', PLAN)).toMatchObject({
      reason: expect.stringContaining(
        "does not hold exactly one class extending Model('orders', …)",
      ),
    })
  })

  test('a self-reference needs no import', () => {
    const source =
      "import { Model } from 'x'\nexport class Category extends Model('categories', {}) {}\n"
    const edited = insertRelationMethod(source, 'app/models/category.ts', {
      ...PLAN,
      table: 'categories',
      name: 'categories',
      related: 'Category',
      relatedFile: 'app/models/category.ts',
      call: "this.hasMany(Category, 'parent_id')",
    })
    if (!('content' in edited)) throw new Error(edited.reason)
    expect(edited.content).not.toContain('import { Category }')
    expect(edited.content).toContain("return this.hasMany(Category, 'parent_id')")
  })
})

describe('addInverseRelations', () => {
  test("a developer's model gains the method; every byte already there stays", () => {
    const customer = `import { Model } from '@strutvane/framework/database'

export class Customer extends Model('customers', { fillable: ['name'] }) {
  get display(): string {
    return 'x'
  }
}
`
    const root = app({
      'app/models/customer.ts': customer,
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [customers, orders] })
    expect(outcome.added).toEqual([
      {
        file: 'app/models/customer.ts',
        model: 'Customer',
        name: 'orders',
        kind: 'hasMany',
        call: "this.hasMany(Order, 'customer_id')",
      },
    ])
    const after = read(root, 'app/models/customer.ts')
    // Remove what was added: the developer's file is back, byte for byte.
    expect(
      after
        .replace("import { Order } from './order.ts'\n", '')
        .replace(/\n\n {2}\/\*\* The orders rows[\s\S]*?\n {2}\}\n/, '\n'),
    ).toBe(customer)
  })

  test('a relation the model already declares, under any name, is not added again', () => {
    const customer = `import { Model } from '@strutvane/framework/database'
import { Order } from './order.ts'

export class Customer extends Model('customers', { fillable: ['name'] }) {
  purchases() {
    return this.hasMany(Order, 'customer_id')
  }
}
`
    const root = app({
      'app/models/customer.ts': customer,
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [customers, orders] })
    expect(outcome.added).toEqual([])
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        name: 'orders',
        already: true,
        reason: 'Customer.purchases() already declares it',
      }),
    ])
    expect(read(root, 'app/models/customer.ts')).toBe(customer)
  })

  test('a column with the name is a skip, with the method to add by hand', () => {
    const withColumn = table('customers', [...customers.columns, col('orders', 'integer')])
    const root = app({
      'app/models/customer.ts': modelStub('customers'),
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [withColumn, orders] })
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        name: 'orders',
        already: false,
        reason: 'customers has a column named orders',
        call: "this.hasMany(Order, 'customer_id')",
        example: "ordersRows() { return this.hasMany(Order, 'customer_id') }",
      }),
    ])
    expect(read(root, 'app/models/customer.ts')).not.toContain('this.hasMany')
  })

  test('a member with the planned name: the example suggests a free name, not the taken one', () => {
    const customer = `import { Model } from '@strutvane/framework/database'
export class Customer extends Model('customers', { fillable: ['name'] }) {
  orders(): number {
    return 0
  }
}
`
    const root = app({
      'app/models/customer.ts': customer,
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [customers, orders] })
    // Before the fix the warning said "e.g. orders() { … }": the very clash it had refused.
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        name: 'orders',
        reason: 'Customer already has a member named orders',
        example: "ordersRows() { return this.hasMany(Order, 'customer_id') }",
      }),
    ])
    expect(read(root, 'app/models/customer.ts')).toBe(customer)
  })

  test('a free name keeps the planned name in the example', () => {
    const root = app({
      'app/models/customer.ts': HAND_WRITTEN_CUSTOMER,
      'app/models/order.ts': modelStub('orders'),
    })
    const state = { tables: [customers, orders] }
    const filled = fillModelStubs(root, state, readAppModels(root))
    const busy = (): never => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    }
    const [skipped] = addInverseRelations(root, state, filled, { write: busy }).skipped
    expect(skipped?.example).toBe("orders() { return this.hasMany(Order, 'customer_id') }")
  })

  test('two models on the parent table: skipped, nothing written', () => {
    const extra =
      "import { Model } from '@strutvane/framework/database'\nexport class Vip extends Model('customers', { fillable: [] }) {}\n"
    const customer =
      "import { Model } from '@strutvane/framework/database'\nexport class Customer extends Model('customers', { fillable: [] }) {}\n"
    const root = app({
      'app/models/customer.ts': customer,
      'app/models/vip.ts': extra,
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [customers, orders] })
    // No single parent class: the child gets no belongsTo, so there is no inverse to plan.
    expect(outcome.added).toEqual([])
    expect(read(root, 'app/models/customer.ts')).toBe(customer)
  })

  test('a pure pivot to itself is reported, not guessed', () => {
    const people = table('people', [col('id', 'id'), col('name', 'string')])
    const follows = table('person_person', [
      col('id', 'id'),
      fk('follower_id', 'people'),
      fk('followed_id', 'people'),
    ])
    const root = app({
      'app/models/person.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class Person extends Model('people', { fillable: [] }) {}\n",
      'app/models/person-person.ts': modelStub('person_person'),
    })
    const outcome = migrateModels(root, { tables: [people, follows] })
    expect(outcome.added).toEqual([])
    expect(outcome.skipped.map((skipped) => skipped.reason)).toEqual([
      'person_person links people to itself, so which side is which is yours to name',
      'person_person links people to itself, so which side is which is yours to name',
    ])
  })

  test('a pure pivot whose key points at another column than id is reported', () => {
    const products = table('products', [col('id', 'id'), col('sku', 'string')])
    const tags = table('tags', [col('id', 'id'), col('name', 'string')])
    const pivot = table('product_tag', [
      col('id', 'id'),
      fk('product_id', 'products', 'sku'),
      fk('tag_id', 'tags'),
    ])
    const root = app({
      'app/models/product.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class Product extends Model('products', { fillable: [] }) {}\n",
      'app/models/tag.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class Tag extends Model('tags', { fillable: [] }) {}\n",
      'app/models/product-tag.ts': modelStub('product_tag'),
    })
    const outcome = migrateModels(root, { tables: [products, tags, pivot] })
    expect(outcome.added).toEqual([])
    expect(outcome.skipped).toHaveLength(2)
    expect(outcome.skipped[0]?.reason).toContain('points at a column other than id')
  })

  test('a model file another program holds open (EBUSY) is a skip with the code, file unchanged', () => {
    const customer = HAND_WRITTEN_CUSTOMER
    const root = app({
      'app/models/customer.ts': customer,
      'app/models/order.ts': modelStub('orders'),
    })
    const state = { tables: [customers, orders] }
    const filled = fillModelStubs(root, state, readAppModels(root))
    const busy = (): never => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    // Before the fix the error escaped and crashed migrate after the migration had committed.
    const outcome = addInverseRelations(root, state, filled, { write: busy })
    expect(outcome.added).toEqual([])
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        name: 'orders',
        already: false,
        reason: 'app/models/customer.ts could not be written: EBUSY',
        call: "this.hasMany(Order, 'customer_id')",
      }),
    ])
    expect(read(root, 'app/models/customer.ts')).toBe(customer)
  })

  test('the default write is atomic: no temporary file is left next to the model', () => {
    const root = app({
      'app/models/customer.ts': modelStub('customers'),
      'app/models/order.ts': modelStub('orders'),
    })
    const outcome = migrateModels(root, { tables: [customers, orders] })
    expect(outcome.added.map((added) => added.name)).toEqual(['orders'])
    expect(readdirSync(join(root, 'app', 'models')).sort()).toEqual(['customer.ts', 'order.ts'])
  })

  // Root ignores file permissions on Linux and macOS, so the check can't be made there.
  test.skipIf(process.getuid?.() === 0)(
    'a read-only model file is a skip with the code, file unchanged',
    () => {
      const customer = HAND_WRITTEN_CUSTOMER
      const root = app({
        'app/models/customer.ts': customer,
        'app/models/order.ts': modelStub('orders'),
      })
      const file = join(root, 'app', 'models', 'customer.ts')
      chmodSync(file, 0o444)
      try {
        const outcome = migrateModels(root, { tables: [customers, orders] })
        expect(outcome.added).toEqual([])
        expect(outcome.skipped).toEqual([
          expect.objectContaining({
            name: 'orders',
            reason: expect.stringMatching(
              /^app\/models\/customer\.ts could not be written: E(?:ACCES|PERM)$/,
            ),
          }),
        ])
        expect(read(root, 'app/models/customer.ts')).toBe(customer)
      } finally {
        chmodSync(file, 0o644)
      }
    },
  )

  test('a pure pivot with only one parent model is reported for that parent, not skipped silently', () => {
    const products = table('products', [col('id', 'id'), col('name', 'string')])
    const tags = table('tags', [col('id', 'id'), col('name', 'string')])
    const pivot = table('product_tag', [
      col('id', 'id'),
      fk('product_id', 'products'),
      fk('tag_id', 'tags'),
    ])
    const product =
      "import { Model } from '@strutvane/framework/database'\nexport class Product extends Model('products', { fillable: [] }) {}\n"
    // No tag model: the pivot's stub gets a belongsTo to Product only.
    const root = app({
      'app/models/product.ts': product,
      'app/models/product-tag.ts': modelStub('product_tag'),
    })
    const outcome = migrateModels(root, { tables: [products, tags, pivot] })
    expect(outcome.added).toEqual([])
    // Before the fix: no entry at all, so migrate said nothing about the missing tags().
    expect(outcome.skipped).toEqual([
      {
        table: 'products',
        file: undefined,
        name: 'tags',
        call: "this.belongsToMany(Tag, 'product_tag', 'product_id', 'tag_id')",
        reason:
          "tags has no single model yet, so product_tag can't link products to it (create its model, then add the method)",
        already: false,
        example: "tags() { return this.belongsToMany(Tag, 'product_tag', 'product_id', 'tag_id') }",
        includable: true,
      },
    ])
    expect(read(root, 'app/models/product.ts')).toBe(product)
  })

  test.each([
    ['flagged internal', 'members', true],
    ['a known framework name', 'users', false],
  ])('an internal parent table (%s) gets no method, with the reason', (_case, name, flag) => {
    const parent: TableState = {
      ...table(name, [col('id', 'id'), col('email', 'string')]),
      ...(flag ? { internal: true as const } : {}),
    }
    // A title makes posts an entity, not a pivot.
    const posts = table('posts', [col('id', 'id'), col('title', 'string'), fk('author_id', name)])
    const model = `import { Model } from '@strutvane/framework/database'\nexport class Owner extends Model('${name}', { fillable: [] }) {}\n`
    const root = app({
      'app/models/owner.ts': model,
      'app/models/post.ts': modelStub('posts'),
    })
    const outcome = migrateModels(root, { tables: [parent, posts] })
    // Before the fix: Owner.posts() was written and migrate said "so ?include=posts works", but a
    // framework table has no API resource to include it from.
    expect(outcome.added).toEqual([])
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        table: name,
        name: 'posts',
        includable: false,
        reason: `${name} is a framework table with no API resource, so ?include= can't reach it; add posts() { return this.hasMany(Post, 'author_id') } by hand if your code needs it`,
      }),
    ])
    expect(read(root, 'app/models/owner.ts')).toBe(model)
  })

  test('nothing filled, nothing planned, no file read', () => {
    expect(addInverseRelations(app(), { tables: [] }, [])).toEqual({ added: [], skipped: [] })
  })
})
