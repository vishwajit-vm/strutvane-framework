import { Model } from '../../../../../../src/database/index.ts'
import { Category } from './category.ts'

/** A product with many-to-many categories, through the default pivot `category_product`. */
export class Product extends Model('products', { fillable: ['name'] }) {
  /** Categories, through the pivot (default name and keys). */
  categories() {
    return this.belongsToMany(Category)
  }
}
