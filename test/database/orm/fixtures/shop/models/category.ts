import { Model } from '../../../../../../src/database/index.ts'
import { Product } from './product.ts'

/** A category; the other side of the many-to-many, with the pivot spelled out. */
export class Category extends Model('categories', { fillable: ['name'] }) {
  /** Products in this category. */
  products() {
    return this.belongsToMany(Product, 'category_product', 'category_id', 'product_id')
  }
}
