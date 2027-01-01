/**
 * RFC-0046: `node strut migrate` writes the extra resource routes only when the app opts in.
 *
 * - Without `resourceExtras: true` in `config/api.ts` nothing changes on upgrade: no `extras:`.
 * - With it, every model served by `resourceController()` gets `options`, `count`, `export`,
 *   `bulk`, and `trash` only on a soft-deleting table. An app's own controller gets none unless
 *   its model lists them (its overridden actions are not what the extras call).
 * - A model chooses with `static readonly api = { extras: [...] }` or `{ extras: false }`; an
 *   unknown name or an unreadable value is a warning and opens nothing.
 * - The generated file serves: the extras are admins only until a policy exists, and the
 *   manifest offers them (with the limits) only to whoever the API serves.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { Application } from '../../src/foundation/application.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import { defineRoutes, type RouteEntry } from '../../src/routing/route.ts'
import { resourceExtrasEnabled } from '../../src/runtime/resource-generation.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src')).href
const migration = (body: string): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
${body}
  },
  down(schema) {},
})
`
const CUSTOMERS = migration(`    schema.create('customers', (t) => {
      t.id()
      t.string('name', 100)
      t.string('email').unique()
      t.timestamps()
      t.softDeletes()
    })`)
const ORDER_ITEMS = migration(`    schema.create('order_items', (t) => {
      t.id()
      t.string('sku', 40)
      t.integer('quantity').default(1)
    })`)
const model = (name: string, table: string, fillable: string, extra = ''): string =>
  `import { Model } from '${SRC}/database/index.ts'

export class ${name} extends Model('${table}', { fillable: ${fillable} }) {${extra}}
`
const API_ROUTES = `import { defineRoutes } from '@strutvane/framework'

export default defineRoutes([])
`
const ADMIN = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser
const ENV = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function read(root: string, path: string): string {
  return readFileSync(join(root, ...path.split('/')), 'utf8')
}

function appFolder(api = "export default { prefix: '/api' }\n"): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-extras-gen-'))
  folders.push(root)
  write(root, 'routes/api.ts', API_ROUTES)
  write(root, 'config/api.ts', api)
  write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'database/migrations/2026_01_02_000000_create_order_items_table.ts', ORDER_ITEMS)
  write(root, 'app/models/customer.ts', model('Customer', 'customers', "['name', 'email']"))
  write(root, 'app/models/order-item.ts', model('OrderItem', 'order_items', "['sku', 'quantity']"))
  return root
}

async function migrate(root: string): Promise<string[]> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const warnings: string[] = []
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...ENV, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: (text: string) => warnings.push(text),
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  return warnings
}

const ON = "export default {\n  prefix: '/api',\n  // RFC-0046\n  resourceExtras: true,\n}\n"

describe('migrate writes the RFC-0046 extras only when the app opts in', () => {
  test('without resourceExtras nothing changes: no extras are written', async () => {
    const root = appFolder()
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain("Route.apiResource('customers', CustomerController)")
    expect(generated).not.toContain('extras')
  })

  test('with resourceExtras: true, every generated resource gets them; trash only on soft deletes', async () => {
    const root = appFolder(ON)
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain(
      "Route.apiResource('customers', CustomerController, { extras: ['options', 'count', 'export', 'bulk', 'trash'] })",
    )
    expect(generated).toContain(
      "Route.apiResource('order-items', OrderItemController, { parameter: 'order_item', extras: ['options', 'count', 'export', 'bulk'] })",
    )
  })

  test('a commented-out switch is not a switch', () => {
    const root = appFolder('export default {\n  // resourceExtras: true,\n}\n')
    expect(resourceExtrasEnabled(root)).toBe(false)
    expect(resourceExtrasEnabled(appFolder(ON))).toBe(true)
  })

  test("an app's own controller gets extras only when its model lists them", async () => {
    const root = appFolder(ON)
    write(
      root,
      'app/http/controllers/customer.controller.ts',
      'export class CustomerController {}\n',
    )
    await migrate(root)
    expect(read(root, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('customers', CustomerController).middleware('auth')",
    )
    write(
      root,
      'app/models/customer.ts',
      model(
        'Customer',
        'customers',
        "['name', 'email']",
        "\n  static readonly api = { extras: ['count', 'trash'] }\n",
      ),
    )
    await migrate(root)
    expect(read(root, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('customers', CustomerController, { extras: ['count', 'trash'] })",
    )
  })

  test('a model chooses its own list, or none, whatever the app says', async () => {
    const root = appFolder()
    write(
      root,
      'app/models/customer.ts',
      model(
        'Customer',
        'customers',
        "['name', 'email']",
        "\n  static readonly api = { extras: ['options'] }\n",
      ),
    )
    write(
      root,
      'app/models/order-item.ts',
      model(
        'OrderItem',
        'order_items',
        "['sku', 'quantity']",
        "\n  static readonly api = { extras: ['trash', 'count'] }\n",
      ),
    )
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain("{ extras: ['options'] }")
    // No trash on a table without deleted_at, even when asked.
    expect(generated).toContain("{ parameter: 'order_item', extras: ['count'] }")

    const on = appFolder(ON)
    write(
      on,
      'app/models/customer.ts',
      model(
        'Customer',
        'customers',
        "['name', 'email']",
        '\n  static readonly api = { extras: false }\n',
      ),
    )
    await migrate(on)
    expect(read(on, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('customers', CustomerController).middleware('auth')",
    )
    // Spread over several lines, the opt-out is still read (not the app's default).
    write(
      on,
      'app/models/customer.ts',
      model(
        'Customer',
        'customers',
        "['name', 'email']",
        '\n  static readonly api = {\n    extras: false,\n  }\n',
      ),
    )
    await migrate(on)
    expect(read(on, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('customers', CustomerController).middleware('auth')",
    )
  })

  test('an unknown name or an unreadable value is a warning and opens nothing extra', async () => {
    const root = appFolder()
    write(
      root,
      'app/models/customer.ts',
      model(
        'Customer',
        'customers',
        "['name', 'email']",
        "\n  static readonly api = { extras: ['count', 'exports'] }\n",
      ),
    )
    write(
      root,
      'app/models/order-item.ts',
      model(
        'OrderItem',
        'order_items',
        "['sku', 'quantity']",
        '\n  static readonly api = settings\n',
      ),
    )
    const warnings = await migrate(root)
    expect(warnings.join('\n')).toContain('"exports" is not an extra route')
    expect(warnings.join('\n')).toContain("can't be read without running the file")
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain("{ extras: ['count'] }")
    expect(generated).toContain(
      "Route.apiResource('order-items', OrderItemController, { parameter: 'order_item' })",
    )
  })

  test('the generated extras serve: admins only until a policy exists, and the manifest says so', async () => {
    const root = appFolder(ON)
    await migrate(root)
    const source = read(root, 'routes/resources.gen.ts').replace(
      "from '@strutvane/framework'",
      `from '${SRC}/index.ts'`,
    )
    write(root, 'routes/resources.loaded.ts', source)
    const loaded = (await import(
      pathToFileURL(join(root, 'routes', 'resources.loaded.ts')).href
    )) as { default: readonly RouteEntry[] }
    const app = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_KEY, ...ENV },
    })
      .withRouting({ api: defineRoutes([...loaded.default]) })
      .create()
    apps.push(app)
    await app.boot()
    const client = testClient(app).withoutCsrf()
    expect((await client.getJson('/api/customers/count')).status).toBe(401)
    expect((await client.actingAs(MEMBER).getJson('/api/customers/count')).status).toBe(403)
    const admin = client.actingAs(ADMIN)
    ;(
      await admin.postJson('/api/customers/bulk', {
        data: [
          { name: 'Acme', email: 'a@acme.test' },
          { name: 'Bolt', email: 'b@bolt.test' },
        ],
      })
    ).assertStatus(201)
    ;(await admin.getJson('/api/customers/count')).assertJsonPath('data.count', 2)
    ;(await admin.getJson('/api/customers/options')).assertStatus(200)
    // The admins-only fallback's before() allows export and force delete too (RFC-0046 §7).
    ;(await admin.getJson('/api/customers/export')).assertStatus(200)

    const manifest = await admin.getJson('/.well-known/strutvane.json')
    const customers = (
      manifest.json as {
        resources: { path: string; capabilities: Record<string, boolean>; limits?: object }[]
      }
    ).resources.find((resource) => resource.path === 'customers')
    expect(customers?.capabilities).toMatchObject({
      export: true,
      options: true,
      count: true,
      bulkCreate: true,
      bulkUpdate: true,
      bulkDelete: true,
      trash: true,
      bulkRestore: true,
      forceDelete: true,
    })
    expect(customers?.limits).toEqual({
      maxBatch: 100,
      maxExportRows: 10_000,
      maxOptionsPerPage: 50,
    })
    const items = (
      manifest.json as { resources: { path: string; capabilities: Record<string, boolean> }[] }
    ).resources.find((resource) => resource.path === 'order-items')
    expect(items?.capabilities).not.toHaveProperty('trash')
    const member = await client.actingAs(MEMBER).getJson('/.well-known/strutvane.json')
    expect((member.json as { resources: unknown[] }).resources).toEqual([])
  })
})
