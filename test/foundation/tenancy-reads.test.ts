/**
 * `tenantColumn()` and `tenantMode()` from `/database` (RFC-0029 §2): the app's tenancy, read the
 * way the ORM reads it, and fail closed before it is known.
 *
 * - In a provider's `register()` (before the kernel reads the app's tenancy) both throw
 *   `tenancy_unknown`, never a guessed "single-tenant"; in `boot()` they answer.
 * - That holds for the three ways an app declares tenancy: in the config tree, only in
 *   `config/tenancy.ts`, or not at all (then `undefined` / `'global'`, no throw).
 * - The add-on view equals the guard: for random columns, `tenantColumn()` is the column the guard
 *   puts in a rendered statement, and `ResourceCatalog`'s `tenantColumn` (RFC-0027) agrees.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { ResourceCatalogToken } from '../../src/core/tokens.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { runWithConnection } from '../../src/database/db/manager.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import {
  configureOrm,
  packageModel,
  registerSchema,
  runWithTenant,
  tenantColumn,
  tenantMode,
} from '../../src/database/index.ts'
import { resetTenancyForTests } from '../../src/database/orm/config.ts'
import { TENANCY_UNKNOWN_MESSAGE } from '../../src/database/orm/tenancy-reads.ts'
import { describeTable } from '../../src/http/app/resource-catalog.ts'
import { Application, defineConfig, ServiceProvider } from '../../src/index.ts'
import { APP_KEY } from '../app/helpers.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})
afterEach(() => {
  resetTenancyForTests()
  registerSchema({ version: 1, tables: {} })
})

const A = '0193a0b2-0000-7000-8000-00000000000a'

/** A schema with one team table (`projects`) and one shared table (`countries`). */
function schemaJson(column: string): string {
  return JSON.stringify({
    version: 1,
    tables: {
      projects: {
        name: 'projects',
        columns: [
          { name: 'id', kind: 'id', nullable: false },
          { name: column, kind: 'uuid', nullable: false, tenant: true },
          { name: 'name', kind: 'string', nullable: false, length: 100 },
        ],
        indexes: [],
      },
      countries: {
        name: 'countries',
        global: true,
        columns: [
          { name: 'id', kind: 'id', nullable: false },
          { name: 'name', kind: 'string', nullable: false, length: 100 },
        ],
        indexes: [],
      },
    },
  })
}

function folder(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-tenancy-reads-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split('/'))
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

interface Seen {
  register?: unknown
  boot?: unknown
}

/** Boot an app whose provider reads both functions in register() and boot(). */
async function bootReading(
  files: Readonly<Record<string, string>>,
  config: Record<string, ReturnType<typeof defineConfig>> = {},
  table = 'projects',
): Promise<{ readonly app: Application; readonly seen: Seen }> {
  const seen: Seen = {}
  const read = (): unknown => {
    try {
      return { column: tenantColumn(), mode: tenantMode(table) }
    } catch (error) {
      return error
    }
  }
  class AddOnProvider extends ServiceProvider {
    override register(): void {
      seen.register = read()
    }
    override boot(): void {
      seen.boot = read()
    }
  }
  const app = Application.configure({
    basePath: folder(files),
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY },
  })
    .withConfig(config)
    .withProviders([AddOnProvider])
    .create()
  await app.boot()
  return { app, seen }
}

const unknown = expect.objectContaining({
  code: 'tenancy_unknown',
  message: TENANCY_UNKNOWN_MESSAGE,
})

describe('tenantColumn() / tenantMode(): register() throws, boot() answers', () => {
  test('tenancy in the config tree', async () => {
    const { app, seen } = await bootReading(
      { '.strutvane/schema.json': schemaJson('team_id') },
      { tenancy: defineConfig(() => ({ enabled: true, column: 'team_id' })) },
    )
    expect(seen.register).toEqual(unknown)
    expect(seen.boot).toEqual({ column: 'team_id', mode: 'scoped' })
    await app.shutdown()
  })

  test('tenancy only in config/tenancy.ts', async () => {
    const { app, seen } = await bootReading({
      '.strutvane/schema.json': schemaJson('tenant_id'),
      'config/tenancy.ts': "export default { enabled: true, column: 'tenant_id' }\n",
    })
    expect(seen.register).toEqual(unknown)
    expect(seen.boot).toEqual({ column: 'tenant_id', mode: 'scoped' })
    await app.shutdown()
  })

  test('no tenancy setting at all: undefined and global, no throw after boot', async () => {
    const { app, seen } = await bootReading(
      { '.strutvane/schema.json': schemaJson('tenant_id').replace(', "tenant": true', '') },
      {},
      'countries',
    )
    expect(seen.register).toEqual(unknown)
    expect(seen.boot).toEqual({ column: undefined, mode: 'global' })
    await app.shutdown()
  })

  test("tenantMode keeps the ORM's refusals once tenancy is known", () => {
    registerSchema(JSON.parse(schemaJson('tenant_id')))
    expect(() => tenantColumn()).toThrow(unknown)
    configureOrm({ tenancy: false })
    expect(tenantColumn()).toBeUndefined()
    // A table built with t.tenant() while tenancy is off: refused, not "global".
    expect(() => tenantMode('projects')).toThrow(
      expect.objectContaining({ code: 'tenancy_not_configured' }),
    )
    configureOrm({ tenancy: { column: 'team_id' } })
    expect(tenantMode('projects')).toBe('unscopable')
    expect(tenantMode('countries')).toBe('global')
  })
})

describe('the add-on view equals the guard (property)', () => {
  test('tenantColumn() is the column the guard requires, and the ResourceCatalog agrees', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      await fc.assert(
        fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/), async (column) => {
          fc.pre(!['id', 'name'].includes(column))
          registerSchema(JSON.parse(schemaJson(column)))
          configureOrm({ tenancy: { column } })
          const rendered = await runWithConnection(
            () => connection,
            () => runWithTenant(A, async () => packageModel('projects').query().toSql()),
          )
          expect(tenantColumn()).toBe(column)
          expect(rendered.sql).toContain(`"${column}" = `)
          expect(rendered.params).toContain(A)
          expect(describeTable('projects')?.tenantColumn).toBe(tenantColumn())
        }),
        { numRuns: 40 },
      )
    } finally {
      await connection.close()
    }
  })

  test('the bound ResourceCatalogToken agrees with tenantColumn() after boot', async () => {
    const { app } = await bootReading(
      { '.strutvane/schema.json': schemaJson('team_id') },
      { tenancy: defineConfig(() => ({ enabled: true, column: 'team_id' })) },
    )
    expect(app.make(ResourceCatalogToken).describe('project')?.tenantColumn).toBe(tenantColumn())
    expect(tenantColumn()).toBe('team_id')
    await app.shutdown()
  })
})
