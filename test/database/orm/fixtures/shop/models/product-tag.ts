import { Model } from '../../../../../../src/database/index.ts'
import { Product } from './product.ts'
import { Tag } from './tag.ts'

/** The `product_tag` pivot's model: an API (how rows are attached today), but no screen. */
export class ProductTag extends Model('product_tag', { fillable: ['product_id', 'tag_id'] }) {
  /** The product linked. */
  product() {
    return this.belongsTo(Product)
  }

  /** The tag linked. */
  tag() {
    return this.belongsTo(Tag)
  }
}
