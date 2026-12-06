import { Model } from '../../../../../../src/database/index.ts'
import { Category } from './category.ts'
import { Tag } from './tag.ts'

/**
 * A product with two many-to-many relations: categories through the default pivot
 * `category_product`, and tags through `product_tag` (acceptance F-11: `?include=tags`).
 */
export class Product extends Model('products', { fillable: ['name'] }) {
  /** Categories, through the pivot (default name and keys). */
  categories() {
    return this.belongsToMany(Category)
  }

  /** Tags, through the `product_tag` pivot (the acceptance run's own shape). */
  tags() {
    return this.belongsToMany(Tag, 'product_tag')
  }

  /** A chained relation: it works in code, but is not includable (RFC-0009 §7). */
  latestTags() {
    return this.belongsToMany(Tag, 'product_tag').orderBy('id', 'desc')
  }
}
