/**
 * `Model.relationNames()` and `relation.describe()` (RFC-0009, acceptance F-11): what the running
 * ORM knows about a model's relations, so `?include=` and the metadata agree with
 * `.strutvane/resources.json`.
 *
 * - The names are the model's one-line relation methods, read from their source **without running
 *   them**: a method with side effects (`sendInvoice`) or another shape (`audited`) is never
 *   listed and never runs. Getters and inherited framework methods are not relations.
 * - `describe()` gives kind, related table and keys, with the ORM's defaults.
 */
import { describe, expect, test } from 'vitest'
import { Model, registerSchema } from '../../../src/database/index.ts'
import { Post } from './fixtures/app/models/post.ts'
import { User } from './fixtures/app/models/user.ts'
import { snapshot } from './fixtures/schema.ts'
import { Category } from './fixtures/shop/models/category.ts'
import { Order, sideEffects } from './fixtures/shop/models/order.ts'
import { OrderItem } from './fixtures/shop/models/order-item.ts'
import { Product } from './fixtures/shop/models/product.ts'

describe('Model.relationNames()', () => {
  test('lists the one-line relation methods, and runs none of them', () => {
    sideEffects.length = 0
    expect(Order.relationNames()).toEqual(['customer', 'items'])
    expect(sideEffects).toEqual([])
    // A getter (`isPublished`) is not a relation.
    expect(Post.relationNames()).toEqual(['author', 'tags'])
    expect(User.relationNames()).toEqual(['posts'])
    // `latestTags()` chains `.orderBy()`: not the relation shape.
    expect(Product.relationNames()).toEqual(['categories', 'tags'])
    expect(Category.relationNames()).toEqual(['products'])
  })

  test('a relation-shaped method whose arguments would run code is not listed, and never runs', () => {
    class Tricky extends Model('orders', {}) {
      get key(): 'order_id' {
        sideEffects.push('key getter')
        return 'order_id'
      }
      // The shape of a relation, but `this.key` reads a getter on the instance.
      lines() {
        return this.hasMany(OrderItem, this.key)
      }
      items() {
        return this.hasMany(OrderItem, 'order_id')
      }
    }
    sideEffects.length = 0
    expect(Tricky.relationNames()).toEqual(['items'])
    expect(sideEffects).toEqual([])
  })

  test('is read once per class and frozen', () => {
    const names = Order.relationNames()
    expect(Order.relationNames()).toBe(names)
    expect(Object.isFrozen(names)).toBe(true)
  })
})

describe('relation.describe()', () => {
  test('kind, related table and keys of each kind', () => {
    registerSchema(snapshot)
    // `relation()` is the runtime side (what includes use), reached through `runtime()`.
    const post = Post.make().runtime()
    const user = User.make().runtime()
    expect(post.relation('author').describe()).toEqual({
      kind: 'belongsTo',
      table: 'users',
      foreignKey: 'author_id',
      ownerKey: 'id',
    })
    expect(user.relation('posts').describe()).toEqual({
      kind: 'hasMany',
      table: 'posts',
      foreignKey: 'author_id',
      ownerKey: 'id',
    })
    expect(post.relation('tags').describe()).toEqual({
      kind: 'belongsToMany',
      table: 'tags',
      foreignKey: 'post_id',
      ownerKey: 'id',
      pivot: { table: 'post_tag', relatedKey: 'tag_id' },
    })
  })
})
