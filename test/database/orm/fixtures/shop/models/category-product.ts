import { Model } from '../../../../../../src/database/index.ts'
import { Category } from './category.ts'
import { Product } from './product.ts'

/** The pivot's own model, as `node strut migrate` generates it: an API, but no screen. */
export class CategoryProduct extends Model('category_product', {
  fillable: ['category_id', 'product_id'],
}) {
  /** The category linked. */
  category() {
    return this.belongsTo(Category)
  }

  /** The product linked. */
  product() {
    return this.belongsTo(Product)
  }
}
