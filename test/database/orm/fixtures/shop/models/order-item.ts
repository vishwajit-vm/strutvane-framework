import { Model } from '../../../../../../src/database/index.ts'
import { Order } from './order.ts'
import { Product } from './product.ts'

/** An order line: an entity between orders and products (it has a quantity), so not a pivot. */
export class OrderItem extends Model('order_items', {
  fillable: ['order_id', 'product_id', 'quantity'],
}) {
  /** The order this line belongs to. */
  order() {
    return this.belongsTo(Order, 'order_id')
  }

  /** The product ordered. */
  product() {
    return this.belongsTo(Product)
  }
}
