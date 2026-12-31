/**
 * The framework's {@link ResourceCatalog}: every non-internal table of the app's schema (the
 * snapshot `node strut migrate` writes and the ORM registers at boot), described for a
 * `PermissionProvider` (contract: `contracts/resource-catalog.ts`; acceptance B-02).
 *
 * - **Type:** `camelCase(singular(table))`: `projects` → `project`, `order_items` → `orderItem`,
 *   the names `config/auth.ts` role maps and `wildcardExclude` use.
 * - **Tenant column:** the ORM's tenant column, when tenancy is on and the table has it.
 * - **Global:** `global: true` when the table is marked `{ global: true }` (shared with every
 *   team, RFC-0027 §A3.2) and no tenant column is described; never on any other table, so a
 *   table that only lacks a tenant column stays platform-wide for the provider (fail closed).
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
import {
  allTables,
  hasTable,
  registeredSchema,
  tableState,
} from '../../database/schema/registry.ts'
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

/** Whether a table is one the catalog may describe: in the schema, and not internal. */
function describable(table: string): boolean {
  return hasTable(table) && !isInternalTable(table) && tableState(table).internal !== true
}

/**
 * What the catalog derives from one schema registration: the describable tables by type, and the
 * descriptions made so far. Rebuilt when {@link registerSchema} installs a new snapshot or the
 * ORM's tenant column changes, so every permission check doesn't rescan the whole schema.
 */
interface CatalogMemo {
  readonly schema: unknown
  readonly tenant: string | undefined
  readonly byType: ReadonlyMap<string, readonly string[]>
  readonly described: Map<string, ResourceDescription | undefined>
}

let memo: CatalogMemo | undefined

function current(): CatalogMemo {
  const schema = registeredSchema()
  const tenant = tenantColumn()
  if (memo !== undefined && memo.schema === schema && memo.tenant === tenant) return memo
  const byType = new Map<string, string[]>()
  for (const table of allTables()) {
    if (!describable(table)) continue
    const type = resourceTypeOf(table)
    byType.set(type, [...(byType.get(type) ?? []), table])
  }
  memo = { schema, tenant, byType, described: new Map() }
  return memo
}

/**
 * The describable tables whose resource type is `type`. More than one (`person` and `people`
 * both give `person`) means the type is ambiguous: the catalog then describes neither, so a
 * provider's rule for that type can't be applied to the wrong table (fails closed).
 */
function tablesOfType(type: string): readonly string[] {
  return current().byType.get(type) ?? []
}

/**
 * Tables whose resource type another table shares, each pair once, for a boot or `migrate`
 * warning: the role map treats neither as described (admins only), until one is renamed.
 *
 * @example
 * ambiguousResourceTypes() // [{ type: 'person', tables: ['people', 'persons'] }]
 */
export function ambiguousResourceTypes(): { readonly type: string; readonly tables: string[] }[] {
  return [...current().byType]
    .filter(([, tables]) => tables.length > 1)
    .map(([type, tables]) => ({ type, tables: [...tables].sort() }))
}

/**
 * Describe one table, or `undefined` when it is not in the schema, is internal, or shares its
 * resource type with another table (ambiguous: see {@link ambiguousResourceTypes}).
 *
 * @example
 * describeTable('projects') // { type: 'project', table: 'projects', tenantColumn: 'tenant_id', … }
 */
export function describeTable(table: string): ResourceDescription | undefined {
  const { described } = current()
  if (described.has(table)) return described.get(table)
  const description = describe(table)
  described.set(table, description)
  return description
}

function describe(table: string): ResourceDescription | undefined {
  if (!describable(table)) return undefined
  if (tablesOfType(resourceTypeOf(table)).length !== 1) return undefined
  const state = tableState(table)
  const columns: ResourceColumn[] = []
  for (const column of state.columns) {
    const type = columnType(column)
    if (type !== undefined) columns.push(Object.freeze({ name: column.name, type }))
  }
  const tenant = tenantColumn()
  const scoped = tenant !== undefined && state.columns.some((column) => column.name === tenant)
  const owner = ownerColumnOf(state.columns)
  return Object.freeze({
    type: resourceTypeOf(table),
    table,
    columns: Object.freeze(columns),
    ...(scoped ? { tenantColumn: tenant } : {}),
    // The mark and a tenant column never go together: schema refuses that pair, and should a
    // snapshot hold it anyway, the tenant column wins (narrower for every provider).
    ...(state.global === true && !scoped ? { global: true as const } : {}),
    ...(owner === undefined ? {} : { ownerColumn: owner }),
  })
}

function columnType(column: ColumnDef): ResourceColumnType | undefined {
  return TYPES[column.kind]
}

/**
 * The catalog the application binds under `ResourceCatalogToken`. Its answers are derived once per
 * schema registration (and tenant column) and reused, so they are always those of the current
 * boot without rescanning the schema on every permission check. An ambiguous type (two tables
 * with one resource name) is described as `undefined`, like an unknown one.
 *
 * Trust: the token is a container binding, so code running in the app's process (a provider,
 * a package) can rebind it. That code can already do anything the app can; the catalog is not a
 * boundary against it, only a description for the provider.
 *
 * @example
 * createResourceCatalog().describe('project')
 */
export function createResourceCatalog(): ResourceCatalog {
  return Object.freeze({
    describe(type: string): ResourceDescription | undefined {
      if (typeof type !== 'string' || type === '') return undefined
      const tables = tablesOfType(type)
      return tables.length === 1 && tables[0] !== undefined ? describeTable(tables[0]) : undefined
    },
  })
}
