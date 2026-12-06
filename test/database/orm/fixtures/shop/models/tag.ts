import { Model } from '../../../../../../src/database/index.ts'
import { Product } from './product.ts'

/** A tag: the other side of `Product.tags()`. */
export class Tag extends Model('tags', { fillable: ['name'] }) {
  /** Products with this tag. */
  products() {
    return this.belongsToMany(Product, 'product_tag')
  }

  /**
   * A stale relation: in the relation shape, but `tags` has no `featured_product_id` (the column
   * was dropped). `migrate` skips it with the reason `schema`, and the types catch it too.
   */
  featured() {
    // @ts-expect-error: no column featured_product_id on tags (the point of this fixture)
    return this.belongsTo(Product, 'featured_product_id')
  }
}
