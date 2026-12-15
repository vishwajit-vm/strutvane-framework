/**
 * The framework's {@link ResourceCatalog}: every non-internal table of the app's schema (the
 * snapshot `node strut migrate` writes and the ORM registers at boot), described for a
 * `PermissionProvider` (contract: `contracts/resource-catalog.ts`; acceptance B-02).
 *
 * - **Type:** `camelCase(singular(table))`: `projects` → `project`, `order_items` → `orderItem`,
 *   the names `config/auth.ts` role maps and `wildcardExclude` use.
 * - **Tenant column:** the ORM's tenant column, when tenancy is on and the table has it.
 * - **Owner column:** `owner_id`, else `user_id`, when it references `users`: the same columns
 *   the generated API fills from the signed-in user (`actor-owner.ts`).
 * - **Columns:** those whose values memory and SQL compare alike (text, uuid, integers, doubles,
 *   booleans); dates, decimals and JSON are left out on purpose.
 *
 * Internal tables (framework and identity tables) are never described: they are never served by
 * a generated resource, and the identity package has its own rules for them.
 *
 * @module
 */
import type {
  ResourceCatalog,
  ResourceColumn,
  ResourceColumnType,
  ResourceDescription,
} from '../../contracts/resource-catalog.ts'
import { camelCase, singularize } from '../../core/inflection.ts'
import { tenantColumn } from '../../database/orm/tenant-scope.ts'
import { allTables, hasTable, tableState } from '../../database/schema/registry.ts'
import type { ColumnDef, ColumnKind } from '../../schema/columns.ts'
import { isInternalTable } from '../../schema/internal-tables.ts'
import { ownerColumnOf } from './actor-owner.ts'

const TYPES: Partial<Readonly<Record<ColumnKind, ResourceColumnType>>> = {
  id: 'integer',
  integer: 'integer',
  bigInteger: 'integer',
  foreignId: 'integer',
  string: 'text',
  text: 'text',
  slug: 'text',
  enum: 'text',
  uuid: 'uuid',
  double: 'float',
  boolean: 'boolean',
}

/**
 * The permission resource name of a table.
 *
 * @example
 * resourceTypeOf('order_items') // 'orderItem'
 */
export function resourceTypeOf(table: string): string {
  return camelCase(singularize(table))
}

/**
 * Describe one table, or `undefined` when it is not in the schema or is internal.
 *
 * @example
 * describeTable('projects') // { type: 'project', table: 'projects', tenantColumn: 'tenant_id', … }
 */
export function describeTable(table: string): ResourceDescription | undefined {
  if (!hasTable(table) || isInternalTable(table)) return undefined
  const state = tableState(table)
  if (state.internal === true) return undefined
  const columns: ResourceColumn[] = []
  for (const column of state.columns) {
    const type = columnType(column)
    if (type !== undefined) columns.push(Object.freeze({ name: column.name, type }))
  }
  const tenant = tenantColumn()
  const owner = ownerColumnOf(state.columns)
  return Object.freeze({
    type: resourceTypeOf(table),
    table,
    columns: Object.freeze(columns),
    ...(tenant !== undefined && state.columns.some((column) => column.name === tenant)
      ? { tenantColumn: tenant }
      : {}),
    ...(owner === undefined ? {} : { ownerColumn: owner }),
  })
}

function columnType(column: ColumnDef): ResourceColumnType | undefined {
  return TYPES[column.kind]
}

/**
 * The catalog the application binds under `ResourceCatalogToken`. It reads the registered schema
 * on every call (cheap, and always the schema of the current boot).
 *
 * @example
 * createResourceCatalog().describe('project')
 */
export function createResourceCatalog(): ResourceCatalog {
  return Object.freeze({
    describe(type: string): ResourceDescription | undefined {
      if (typeof type !== 'string' || type === '') return undefined
      const table = allTables().find((name) => resourceTypeOf(name) === type)
      return table === undefined ? undefined : describeTable(table)
    },
  })
}
