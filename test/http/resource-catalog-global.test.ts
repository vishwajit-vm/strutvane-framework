/**
 * `ResourceDescription.global` (framework#170, RFC-0027 amendment): the catalog marks a table
 * created `{ global: true }` so a `PermissionProvider` can tell data shared with every team from a
 * table that only lacks a tenant column. The mark must never appear on any other table, and never
 * next to a tenant column (fail closed: a provider then keeps treating the table as platform-wide
 * or as team data, both narrower than "shared").
 */
import { afterEach, describe, expect, test } from 'vitest'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { resetTenancyForTests } from '../../src/database/orm/config.ts'
import { createResourceCatalog, describeTable } from '../../src/http/app/resource-catalog.ts'

afterEach(() => {
  resetTenancyForTests()
  registerSchema({ version: 1, tables: {} })
})

const id = { name: 'id', kind: 'id', nullable: false }
const name = { name: 'name', kind: 'string', nullable: false, length: 100 }
const tenant = { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true }

/**
 * projects (team data), categories (`{ global: true }`), legacy_rows (no tenant column, not
 * marked), and odd_rows: a snapshot that claims both the mark and a tenant column, which schema
 * itself refuses, to prove the tenant column wins.
 */
function register(): void {
  registerSchema(
    JSON.parse(
      JSON.stringify({
        version: 1,
        tables: {
          projects: { name: 'projects', columns: [id, tenant, name], indexes: [] },
          categories: { name: 'categories', global: true, columns: [id, name], indexes: [] },
          legacy_rows: { name: 'legacy_rows', columns: [id, name], indexes: [] },
          odd_rows: { name: 'odd_rows', global: true, columns: [id, tenant, name], indexes: [] },
        },
      }),
    ),
  )
}

describe('ResourceDescription.global', () => {
  test('teams on: only the table marked { global: true } carries the mark', () => {
    register()
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const catalog = createResourceCatalog()
    const categories = catalog.describe('category')
    expect(categories?.global).toBe(true)
    expect(categories?.tenantColumn).toBeUndefined()
    expect(categories?.columns.map((column) => column.name)).toEqual(['id', 'name'])

    const projects = catalog.describe('project')
    expect(projects?.tenantColumn).toBe('tenant_id')
    expect(projects).not.toHaveProperty('global')

    // A table that merely lacks a tenant column is not "shared": no mark, so a provider keeps
    // reading it as platform-wide.
    const legacy = catalog.describe('legacyRow')
    expect(legacy?.tenantColumn).toBeUndefined()
    expect(legacy).not.toHaveProperty('global')
  })

  test('a tenant column always wins over the mark (never both)', () => {
    register()
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const odd = describeTable('odd_rows')
    expect(odd?.tenantColumn).toBe('tenant_id')
    expect(odd).not.toHaveProperty('global')
  })

  test('the mark is read from the schema, also when teams are off', () => {
    register()
    configureOrm({ tenancy: false })
    expect(describeTable('categories')?.global).toBe(true)
    expect(describeTable('legacy_rows')).not.toHaveProperty('global')
  })

  test('descriptions stay frozen, mark included', () => {
    register()
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const categories = describeTable('categories')
    expect(Object.isFrozen(categories)).toBe(true)
    expect(Reflect.set(categories ?? {}, 'global', false)).toBe(false)
    expect(categories?.global).toBe(true)
  })
})
