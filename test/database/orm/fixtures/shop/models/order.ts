import { Model } from '../../../../../../src/database/index.ts'
import { Customer } from '../../app/models/customer.ts'
import { OrderItem } from './order-item.ts'

/** Calls of methods that must never run from a request (`?include=<method>`). */
export const sideEffects: string[] = []

/**
 * An order whose hasMany is named after the method (`items`), not after the child table
 * (`orderItems`): acceptance F-11.
 */
export class Order extends Model('orders', {
  fillable: ['customer_id', 'number', 'total', 'quantity'],
}) {
  /** The customer who placed the order. */
  customer() {
    return this.belongsTo(Customer, 'customer_id')
  }

  /** The order's lines. */
  items() {
    return this.hasMany(OrderItem, 'order_id')
  }

  /** Not a relation: it acts. A request naming it must never run it. */
  sendInvoice() {
    sideEffects.push('sendInvoice')
    return undefined
  }

  /** A relation with an extra statement: not the one-line shape, so never includable. */
  audited() {
    sideEffects.push('audited')
    return this.hasMany(OrderItem, 'order_id')
  }
}
