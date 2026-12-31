/**
 * The permission resource name of a table: the one string every layer uses to name a resource in
 * permissions (`invoiceLine.create`), role maps (`config/auth.ts`), the resource catalog a
 * `PermissionProvider` reads, and the `resource.beforeWrite` hook payload.
 *
 * Public on purpose: add-ons (charts, dashboards, …) check permissions on a model's table and must
 * name it exactly as the framework does. Re-deriving it on their own is how names drift.
 *
 * @module
 */
import { camelCase, singularize } from './inflection.ts'

/**
 * The permission resource name of a table: `camelCase(singular(table))`.
 *
 * Why one function: the generated CRUD API, the resource catalog, the role-map policy and every
 * add-on must agree on this name, or a permission granted under one name is checked under another
 * (and denied, since authorization is deny-by-default). Pass the model's table
 * (`Model.metadata().table`), never its class name: a model with a custom `table` option is
 * named after its table.
 *
 * @param table - A table name in `snake_case`, singular or plural (`invoice_lines`).
 * @returns The resource name in `camelCase`, singular (`invoiceLine`).
 *
 * @example
 * import { resourceTypeOf } from '@strutvane/framework/core'
 *
 * resourceTypeOf('invoice_lines') // 'invoiceLine'
 * resourceTypeOf('people') // 'person'
 * resourceTypeOf('news') // 'news'
 * // An add-on checking a permission on a model:
 * const permission = `${resourceTypeOf(Invoice.metadata().table)}.read` // 'invoice.read'
 */
export function resourceTypeOf(table: string): string {
  return camelCase(singularize(table))
}
