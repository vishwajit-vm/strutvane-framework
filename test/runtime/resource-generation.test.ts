/**
 * `node strut migrate` generates the CRUD API (acceptance FW-4, 2026-11-20): after
 * `make:migration create_products_table` and `migrate`, the demo app had no
 * `routes/resources.gen.ts`, `route:list` showed 4 routes and `GET /api/products` was a 404.
 *
 * Proven here on a skeleton-shaped app: the machine-owned routes file is written and linked into
 * `routes/api.ts` once, the DX contract's `registered:` line is printed for new resources only,
 * a second migrate changes nothing, the developer's files win (own controller, opt-out, removed
 * link), internal tables never get an API, and the generated routes serve real requests (admins
 * only until the app writes a policy, deny by default).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { policyStub } from '../../src/console/make/migration-first.ts'
import { LoggerToken } from '../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { Application } from '../../src/foundation/application.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import { defineRoutes, type RouteEntry } from '../../src/routing/route.ts'
import { adminOnlyNotice } from '../../src/runtime/admin-only-notice.ts'
import {
  hasAdminUi,
  importsGeneratedRoutes,
  registeredLine,
} from '../../src/runtime/resource-generation.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY, MemoryLogger } from '../app/helpers.ts'
import { strut } from '../commands/helpers.ts'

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
const USERS = migration(`    schema.create('users', (t) => {
      t.id()
      t.string('name')
      t.string('email').unique()
    })`)
const NOTES = migration(`    schema.create('notes', (t) => {
      t.id()
      t.string('title', 100)
      t.integer('owner_id')
      t.timestamps()
    })`)
const FILLABLE: Readonly<Record<string, string>> = {
  notes: "['title']",
  users: "['name', 'email']",
  customers: "['name', 'email']",
  order_items: "['sku', 'quantity']",
}
const model = (name: string, table: string, extra = ''): string =>
  `import { Model } from '${SRC}/database/index.ts'

export class ${name} extends Model('${table}', { fillable: ${FILLABLE[table] ?? '[]'} }) {${extra}}
`
const API_ROUTES = `// API routes, served under /api.
import { defineRoutes, Route } from '@strutvane/framework'
import { HealthController } from '../app/http/controllers/health.controller.ts'

export default defineRoutes([Route.get('/health', HealthController).name('api.health')])
`
/**
 * The skeleton's `template/routes/api.ts`, verbatim (strutvane-skeleton main, 2026-12-01). Copied
 * because CI never sees a sibling checkout. Its comment names `routes/resources.gen.ts`, which
 * made migrate believe the file was already linked (acceptance F-01).
 */
const SKELETON_API_ROUTES = `// API routes, served under /api/v1 (bootstrap/app.ts \`apiPrefix\`) with the api middleware group
// (CSRF for cookie requests, the \`api\` rate limiter). A later /api/v2 is a second prefix.
//
// The CRUD routes for your models are added by \`node strut migrate\` (routes/resources.gen.ts).
import { defineRoutes, Route } from '@strutvane/framework'
import { HealthController } from '../app/http/controllers/health.controller.ts'

export default defineRoutes([Route.get('/health', HealthController).name('api.health')])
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

/** A skeleton-shaped app: routes/api.ts as `create-strutvane` writes it, plus models. */
function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-gen-'))
  folders.push(root)
  write(root, 'routes/api.ts', API_ROUTES)
  write(root, 'config/api.ts', "export default { prefix: '/api' }\n")
  write(root, 'database/migrations/2026_01_01_000000_create_users_table.ts', USERS)
  write(root, 'database/migrations/2026_01_02_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'app/models/user.ts', model('User', 'users'))
  write(root, 'app/models/customer.ts', model('Customer', 'customers'))
  return root
}

interface Output {
  readonly success: string[]
  readonly info: string[]
  readonly warn: string[]
}

async function migrate(root: string): Promise<Output> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const output: Output = { success: [], info: [], warn: [] }
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...ENV, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: (text: string) => output.success.push(text),
      info: (text: string) => output.info.push(text),
      warn: (text: string) => output.warn.push(text),
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  return output
}

describe('migrate generates the CRUD API (FW-4)', () => {
  test('writes routes/resources.gen.ts, links it once, and announces new resources', async () => {
    const root = appFolder()
    const first = await migrate(root)
    expect(first.success).toContain(
      'registered: API /api/customers · UI /customers · menu "Customers"',
    )
    // Identity tables never get an auto API (security review F-01).
    expect(first.success.join('\n')).not.toContain('/api/users')
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain("import { Customer } from '../app/models/customer.ts'")
    expect(generated).toContain('const CustomerController = resourceController(Customer)')
    expect(generated).toContain("Route.apiResource('customers', CustomerController)")
    expect(generated).toContain("Route.post('/customers/{customer}/restore'")
    expect(generated).not.toContain('users')
    const api = read(root, 'routes/api.ts')
    expect(api).toContain("import resources from './resources.gen.ts'")
    expect(api).toContain('...resources,')
    expect(first.info).toEqual(
      expect.arrayContaining(['Updated routes/resources.gen.ts', 'Updated routes/api.ts']),
    )

    // Idempotent: nothing new, nothing written, nothing announced.
    const second = await migrate(root)
    expect(second.success.filter((line) => line.startsWith('registered:'))).toEqual([])
    expect(second.info.filter((line) => line.includes('routes/'))).toEqual([])
    expect(read(root, 'routes/resources.gen.ts')).toBe(generated)

    // A new table: only it is announced; a dashed path gets an explicit parameter name.
    write(root, 'database/migrations/2026_01_03_000000_create_order_items_table.ts', ORDER_ITEMS)
    write(root, 'app/models/order-item.ts', model('OrderItem', 'order_items'))
    const third = await migrate(root)
    expect(third.success.filter((line) => line.startsWith('registered:'))).toEqual([
      'registered: API /api/order-items · UI /order-items · menu "Order items"',
    ])
    expect(read(root, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('order-items', OrderItemController, { parameter: 'order_item' })",
    )
  })

  test('a pivot table without a unique index on its keys is warned about until it has one', async () => {
    const root = appFolder()
    write(
      root,
      'database/migrations/2026_01_03_000000_create_tags_table.ts',
      migration(`    schema.create('tags', (t) => {
      t.id()
      t.string('name', 40)
    })`),
    )
    write(
      root,
      'database/migrations/2026_01_04_000000_create_customer_tag_table.ts',
      migration(`    schema.create('customer_tag', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.foreignId('tag_id').constrained()
    })`),
    )
    write(root, 'app/models/tag.ts', model('Tag', 'tags'))
    write(root, 'app/models/customer-tag.ts', model('CustomerTag', 'customer_tag'))
    const first = await migrate(root)
    expect(first.success).toContain(
      'registered: API /api/customer-tag (pivot table: no screen or menu entry)',
    )
    const warned = (output: Output): string[] =>
      output.warn.filter((line) => line.startsWith('customer_tag is a pivot table'))
    expect(warned(first)).toEqual([
      "customer_tag is a pivot table without a unique index on its two keys, so two requests that store the same link at the same moment can both succeed. Add one in a new migration (remove duplicate links first): schema.table('customer_tag', (t) => { t.unique(['customer_id', 'tag_id']) })",
    ])
    // Still said on the next migrate, until the index exists.
    expect(warned(await migrate(root))).toHaveLength(1)
    write(
      root,
      'database/migrations/2026_01_05_000000_add_unique_link_to_customer_tag_table.ts',
      migration(`    schema.table('customer_tag', (t) => {
      t.unique(['customer_id', 'tag_id'])
    })`),
    )
    expect(warned(await migrate(root))).toEqual([])
  })

  test("the developer's files win: own controller, opt-out, and a removed link stays removed", async () => {
    const root = appFolder()
    write(
      root,
      'app/http/controllers/customer.controller.ts',
      'export class CustomerController {}\n',
    )
    write(root, 'app/models/user.ts', model('User', 'users'))
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain(
      "import { CustomerController } from '../app/http/controllers/customer.controller.ts'",
    )
    expect(generated).not.toContain('resourceController(Customer)')

    // Opt out with `static readonly api = false`.
    write(
      root,
      'app/models/customer.ts',
      model('Customer', 'customers', '\n  static readonly api = false\n'),
    )
    await migrate(root)
    expect(read(root, 'routes/resources.gen.ts')).not.toContain('customers')

    // The developer unlinks the generated routes: migrate never adds them back.
    write(root, 'routes/api.ts', API_ROUTES)
    await migrate(root)
    expect(read(root, 'routes/api.ts')).toBe(API_ROUTES)
  })

  test("the skeleton's routes/api.ts gets linked although its comment names the generated file (F-01)", async () => {
    const root = appFolder()
    write(root, 'routes/api.ts', SKELETON_API_ROUTES)
    const output = await migrate(root)
    const api = read(root, 'routes/api.ts')
    expect(importsGeneratedRoutes(api)).toBe(true)
    expect(api).toContain(
      "health.controller.ts'\nimport resources from './resources.gen.ts'\n\nexport default",
    )
    expect(api).toContain('defineRoutes([\n  // The CRUD API')
    expect(api).toContain("...resources,\n  Route.get('/health'")
    // The skeleton's own comment is kept as it was.
    expect(api).toContain('// The CRUD routes for your models are added by `node strut migrate`')
    expect(output.info).toContain('Updated routes/api.ts')
    expect(output.warn.join('\n')).not.toContain('routes/api.ts')
  })

  test('an app whose generated file exists but is not linked is told so on every migrate (F-01)', async () => {
    const root = appFolder()
    write(root, 'routes/api.ts', SKELETON_API_ROUTES)
    // As next.4 left it: resources.gen.ts written, api.ts untouched.
    await migrate(root)
    write(root, 'routes/api.ts', SKELETON_API_ROUTES)
    const output = await migrate(root)
    expect(read(root, 'routes/api.ts')).toBe(SKELETON_API_ROUTES)
    expect(output.warn.join('\n')).toContain(
      "routes/api.ts does not use routes/resources.gen.ts, so the generated CRUD API (1 resource(s)) is not served. Add:\n  import resources from './resources.gen.ts'",
    )
  })

  test('an api.ts of another shape is left alone, with the lines to add printed', async () => {
    const root = appFolder()
    const custom =
      "import { defineRoutes } from '@strutvane/framework'\nconst routes = defineRoutes([])\nexport default routes\n"
    write(root, 'routes/api.ts', custom)
    const output = await migrate(root)
    expect(read(root, 'routes/api.ts')).toBe(custom)
    expect(output.warn.join('\n')).toContain("import resources from './resources.gen.ts'")
    expect(existsSync(join(root, 'routes', 'resources.gen.ts'))).toBe(true)
  })

  test('the generated routes serve requests: admins only until a policy exists', async () => {
    const root = appFolder()
    await migrate(root)
    // Load the generated file as the app would, with the package name pointed at this checkout.
    const source = read(root, 'routes/resources.gen.ts').replace(
      "from '@strutvane/framework'",
      `from '${SRC}/index.ts'`,
    )
    write(root, 'routes/resources.loaded.ts', source)
    const loaded = (await import(
      pathToFileURL(join(root, 'routes', 'resources.loaded.ts')).href
    )) as {
      default: readonly RouteEntry[]
    }
    const app = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_KEY, ...ENV },
    })
      .withRouting({ api: defineRoutes([...loaded.default]) })
      .create()
    apps.push(app)
    await app.boot()
    const client = testClient(app).withoutCsrf()
    // Signed out: the `auth` middleware answers first.
    expect((await client.getJson('/api/customers')).status).toBe(401)
    // Signed in without a policy file: deny by default, except admins.
    expect((await client.actingAs(MEMBER).getJson('/api/customers')).status).toBe(403)
    const admin = client.actingAs(ADMIN)
    ;(await admin.postJson('/api/customers', { name: 'Acme', email: 'a@acme.test' })).assertStatus(
      201,
    )
    const list = await admin.getJson('/api/customers')
    list.assertStatus(200)
    expect(list.json).toMatchObject({ data: [{ name: 'Acme' }], meta: { page: { number: 1 } } })
    const id = String((list.json as { data: { id: number }[] }).data[0]?.id)
    ;(await admin.deleteJson(`/api/customers/${id}`)).assertStatus(204)
    ;(await admin.postJson(`/api/customers/${id}/restore`, {})).assertStatus(200)

    // The manifest follows the same policy as the API (acceptance F-02): the admin the API
    // serves gets the screens; a member and a guest, whom it refuses, see nothing of it.
    const manifestOf = async (as: AuthUser | null) => {
      const scoped = as === null ? client : client.actingAs(as)
      const response = await scoped.getJson('/.well-known/strutvane.json')
      response.assertStatus(200)
      return (response.json as { resources: { path: string; capabilities: object }[] }).resources
    }
    expect(await manifestOf(ADMIN)).toMatchObject([
      {
        path: 'customers',
        capabilities: { list: true, view: true, create: true, update: true, delete: true },
      },
    ])
    expect(await manifestOf(MEMBER)).toEqual([])
    expect(await manifestOf(null)).toEqual([])

    // A policy file wins over the admin-only default.
    write(
      root,
      'app/policies/customer.policy.ts',
      'export default class CustomerPolicy { viewAny(user) { return user !== null } }\n',
    )
    const withPolicy = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_KEY, ...ENV },
    })
      .withRouting({ api: defineRoutes([...loaded.default]) })
      .create()
    apps.push(withPolicy)
    ;(await testClient(withPolicy).actingAs(MEMBER).getJson('/api/customers')).assertStatus(200)
  })

  test('make:controller --resource replaces the generated controller and owns its rows', async () => {
    const root = appFolder()
    write(root, 'bootstrap/app.ts', 'export {}\n')
    write(root, 'database/migrations/2026_01_03_000000_create_notes_table.ts', NOTES)
    write(root, 'app/models/note.ts', model('Note', 'notes'))
    await migrate(root)
    // The text the generated file and the owner policy point at is a real command now.
    expect(read(root, 'routes/resources.gen.ts')).toContain('node strut make:controller')
    const made = await strut(['make:controller', 'NoteController', '--resource', '--json'], {
      cwd: root,
    })
    expect(made.code).toBe(0)
    expect(made.json().data).toMatchObject({ ownerColumn: true, replacesGenerated: true })
    write(
      root,
      'app/policies/note.policy.ts',
      policyStub('notes', 'owner').replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`),
    )
    // Point the package name at this checkout, as an installed app would resolve it.
    const controller = read(root, 'app/http/controllers/note.controller.ts')
    write(
      root,
      'app/http/controllers/note.controller.ts',
      controller.replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`),
    )
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated).toContain(
      "import { NoteController } from '../app/http/controllers/note.controller.ts'",
    )
    expect(generated).not.toContain('resourceController(Note)')
    write(
      root,
      'routes/resources.loaded.ts',
      generated.replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`),
    )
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
    const member = testClient(app).withoutCsrf().actingAs(MEMBER)
    // The owner comes from the signed-in user; a client-sent owner_id is refused, never used.
    ;(await member.postJson('/api/notes', { title: 'Mine' })).assertStatus(201)
    expect((await member.postJson('/api/notes', { title: 'x', owner_id: 1 })).status).toBe(422)
    const mine = await member.getJson('/api/notes')
    mine.assertStatus(200)
    expect(mine.json).toMatchObject({ data: [{ title: 'Mine', owner_id: Number(MEMBER.id) }] })
    const other = { ...MEMBER, id: '3' } as AuthUser
    expect(
      ((await testClient(app).actingAs(other).getJson('/api/notes')).json as { data: unknown[] })
        .data,
    ).toEqual([])
  })
})

describe('a resource only admins can use says so (acceptance #126)', () => {
  const AUTH_CONFIG = "export default { roles: { owner: ['*'], member: ['*.viewAny'] } }\n"
  const notes = (output: Output): string[] =>
    output.info.filter((line) => line.startsWith('Only admins can use'))
  const customers = {
    table: 'customers',
    model: 'Customer',
    route: 'customers',
    menu: 'Customers',
    ownController: false,
  } as const

  test('migrate names the new admin-only resources and the two ways to open them, once', async () => {
    const root = appFolder()
    write(root, 'config/auth.ts', AUTH_CONFIG)
    const first = await migrate(root)
    expect(notes(first)).toEqual([
      "Only admins can use Customer yet: it has no policy file, so other signed-in users get 403 (forbidden) on them. Write the rules in a policy (node strut make:policy Customer), or let the roles of config/auth.ts decide with generatedResources: 'role-map' there (node strut permissions lists what that would open first).",
    ])
    // Only with new resources, like the registered: line.
    expect(notes(await migrate(root))).toEqual([])
  })

  test('a teams app is told why owners and members get 403', async () => {
    const root = appFolder()
    write(root, 'config/auth.ts', AUTH_CONFIG)
    write(root, 'config/tenancy.ts', "export default { column: 'tenant_id' }\n")
    expect(adminOnlyNotice(root, [customers])).toContain(
      'it has no policy file, so team owners and members get 403 (forbidden) on them.',
    )
  })

  test('nothing to say: opted in, a policy, an own controller, or no sign-in at all', () => {
    const root = appFolder()
    // No config/auth.ts: nobody but the app itself signs in.
    expect(adminOnlyNotice(root, [customers])).toBeUndefined()
    write(root, 'config/auth.ts', AUTH_CONFIG)
    expect(adminOnlyNotice(root, [customers])).toBeDefined()
    expect(adminOnlyNotice(root, [{ ...customers, ownController: true }])).toBeUndefined()
    // The opt-in in either file (0.6 moves it to config/api.ts); a commented-out one doesn't count.
    write(root, 'config/api.ts', "export default {\n  // generatedResources: 'role-map',\n}\n")
    expect(adminOnlyNotice(root, [customers])).toBeDefined()
    write(root, 'config/api.ts', "export default { generatedResources: 'role-map' }\n")
    expect(adminOnlyNotice(root, [customers])).toBeUndefined()
    write(root, 'config/api.ts', 'export default {}\n')
    write(root, 'config/auth.ts', `export default { generatedResources: "role-map" }\n`)
    expect(adminOnlyNotice(root, [customers])).toBeUndefined()
    write(root, 'config/auth.ts', AUTH_CONFIG)
    write(root, 'app/policies/customer.policy.ts', 'export default class CustomerPolicy {}\n')
    expect(adminOnlyNotice(root, [customers])).toBeUndefined()
  })

  test('the API logs why it refused a signed-in non-admin, once per resource; clients see only 403', async () => {
    const root = appFolder()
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
    const logger = new MemoryLogger()
    app.container.value(LoggerToken, logger)
    await app.boot()
    const client = testClient(app).withoutCsrf()
    const hints = (): string[] =>
      logger.messages('info').filter((line) => line.startsWith('Customer (customers) refused'))

    // A guest and an admin never trigger it.
    expect((await client.getJson('/api/customers')).status).toBe(401)
    ;(await client.actingAs(ADMIN).getJson('/api/customers')).assertStatus(200)
    expect(hints()).toEqual([])

    const refused = await client.actingAs(MEMBER).getJson('/api/customers')
    expect(refused.status).toBe(403)
    // The client gets the standard problem, nothing about files or settings.
    expect(JSON.stringify(refused.json)).not.toContain('policy')
    expect(JSON.stringify(refused.json)).not.toContain('generatedResources')
    expect(hints()).toEqual([
      "Customer (customers) refused a signed-in user who is not an admin: it is served by the generated controller and has no policy file, so only admins may use it (generatedResources: 'admin-only', the default). In a teams app this is why team owners and members get 403. To let other roles in, add app/policies/customer.policy.ts (node strut make:policy Customer), or set generatedResources: 'role-map' in config/auth.ts so the role map decides (node strut permissions lists what that would open first). Clients only see 403 \"forbidden\"; this hint is logged once per resource.",
    ])
    // Bounded: more refusals (and the manifest's capability checks) log nothing more.
    expect((await client.actingAs(MEMBER).postJson('/api/customers', { name: 'x' })).status).toBe(
      403,
    )
    ;(await client.actingAs(MEMBER).getJson('/.well-known/strutvane.json')).assertStatus(200)
    expect(hints()).toHaveLength(1)
  })
})

describe('migrate never overwrites what the developer owns, and names the real API prefix (FW-4)', () => {
  test('a hand-edited resources.gen.ts is left alone, with a way back', async () => {
    const root = appFolder()
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    expect(generated.split('\n')[0]).toMatch(/^\/\/ strut:generated sha256:[0-9a-f]{64}$/)
    const edited = `${generated}// my own route\n`
    write(root, 'routes/resources.gen.ts', edited)
    write(root, 'database/migrations/2026_01_03_000000_create_order_items_table.ts', ORDER_ITEMS)
    write(root, 'app/models/order-item.ts', model('OrderItem', 'order_items'))
    const output = await migrate(root)
    expect(read(root, 'routes/resources.gen.ts')).toBe(edited)
    expect(output.success.filter((line) => line.startsWith('registered:'))).toEqual([])
    expect(output.warn.join('\n')).toContain('was changed by hand')
    // Deleting it brings the generated file back, with every resource.
    rmSync(join(root, 'routes', 'resources.gen.ts'))
    const back = await migrate(root)
    expect(read(root, 'routes/resources.gen.ts')).toContain("Route.apiResource('order-items'")
    expect(back.success).toContain(
      'registered: API /api/customers · UI /customers · menu "Customers"',
    )
  })

  test('a CRLF checkout of an unchanged file still counts as unchanged', async () => {
    const root = appFolder()
    await migrate(root)
    const generated = read(root, 'routes/resources.gen.ts')
    write(root, 'routes/resources.gen.ts', generated.replaceAll('\n', '\r\n'))
    write(root, 'database/migrations/2026_01_03_000000_create_order_items_table.ts', ORDER_ITEMS)
    write(root, 'app/models/order-item.ts', model('OrderItem', 'order_items'))
    const output = await migrate(root)
    expect(output.success).toContain(
      'registered: API /api/order-items · UI /order-items · menu "Order items"',
    )
  })

  test('the registered line uses bootstrap/app.ts apiPrefix (/api/v1 in the skeleton)', async () => {
    const root = appFolder()
    write(
      root,
      'bootstrap/app.ts',
      "export default Application.configure({}).withRouting({ web, api, apiPrefix: '/api/v1', health: '/up' }).create()\n",
    )
    const output = await migrate(root)
    expect(output.success).toContain(
      'registered: API /api/v1/customers · UI /customers · menu "Customers"',
    )
  })

  test('a writable foreign key without its belongsTo is reported before the API refuses to boot', async () => {
    const root = appFolder()
    write(
      root,
      'database/migrations/2026_01_03_000000_create_orders_table.ts',
      migration(`    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 20)
    })`),
    )
    write(
      root,
      'app/models/order.ts',
      `import { Model } from '${SRC}/database/index.ts'\n\nexport class Order extends Model('orders', { fillable: ['customer_id', 'number'] }) {}\n`,
    )
    const output = await migrate(root)
    expect(output.warn.join('\n')).toContain(
      "no belongsTo relation uses it. Add customer() { return this.belongsTo(<Model of customers>, 'customer_id') }",
    )
  })

  // #136: the relation is found by its key, whatever the method is called (the boot check agrees).
  const ORDERS = migration(`    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 20)
    })`)
  const order = (body: string): string =>
    `import { Model } from '${SRC}/database/index.ts'\nimport { Customer } from './customer.ts'\n\nexport class Order extends Model('orders', { fillable: ['customer_id', 'number'] }) {\n${body}\n}\n`

  test('a belongsTo on the key under another name is enough: no warning (#136)', async () => {
    const root = appFolder()
    write(root, 'database/migrations/2026_01_03_000000_create_orders_table.ts', ORDERS)
    write(
      root,
      'app/models/order.ts',
      order(`  buyer() {\n    return this.belongsTo(Customer, 'customer_id')\n  }`),
    )
    const output = await migrate(root)
    expect(output.warn.join('\n')).not.toContain('customer_id')
  })

  test('a relation on another key, or a hasMany, does not count (#136)', async () => {
    const root = appFolder()
    write(root, 'database/migrations/2026_01_03_000000_create_orders_table.ts', ORDERS)
    write(
      root,
      'app/models/order.ts',
      order(
        `  buyer() {\n    return this.belongsTo(Customer, 'number')\n  }\n  customers() {\n    return this.hasMany(Customer, 'customer_id')\n  }`,
      ),
    )
    const output = await migrate(root)
    expect(output.warn.join('\n')).toContain('lets clients write customer_id')
  })

  test('two belongsTo on one key, neither named like it, is reported as ambiguous (#136)', async () => {
    const root = appFolder()
    write(root, 'database/migrations/2026_01_03_000000_create_orders_table.ts', ORDERS)
    write(
      root,
      'app/models/order.ts',
      order(
        `  buyer() {\n    return this.belongsTo(Customer, 'customer_id')\n  }\n  client() {\n    return this.belongsTo(Customer, 'customer_id')\n  }`,
      ),
    )
    const output = await migrate(root)
    expect(output.warn.join('\n')).toContain('buyer() and client() both belong to customer_id')
  })
})

describe('an API-only app is told about its API only (acceptance B-18)', () => {
  const registered = (output: Output): string[] =>
    output.success.filter((line) => line.startsWith('registered:'))

  test('without @strutvane/ui, migrate names no screen and no menu entry', async () => {
    const root = appFolder()
    write(
      root,
      'package.json',
      JSON.stringify({
        dependencies: { '@strutvane/framework': '^0.5.0', '@strutvane/auth': '^0.5.0' },
      }),
    )
    expect(registered(await migrate(root))).toEqual(['registered: API /api/customers'])
  })

  test('with @strutvane/ui (dependencies or devDependencies), the screen and menu are named', async () => {
    for (const key of ['dependencies', 'devDependencies']) {
      const root = appFolder()
      write(root, 'package.json', JSON.stringify({ [key]: { '@strutvane/ui': '^0.5.0' } }))
      expect(registered(await migrate(root)), key).toEqual([
        'registered: API /api/customers · UI /customers · menu "Customers"',
      ])
    }
  })

  test('hasAdminUi reads package.json as data and keeps the old answer when it cannot', () => {
    const root = appFolder()
    expect(hasAdminUi(root)).toBe(true) // no package.json
    write(root, 'package.json', '{ not json')
    expect(hasAdminUi(root)).toBe(true)
    write(root, 'package.json', 'null')
    expect(hasAdminUi(root)).toBe(true)
    write(root, 'package.json', JSON.stringify({ dependencies: ['@strutvane/ui'] }))
    expect(hasAdminUi(root)).toBe(false)
    // An inherited key is not a dependency.
    write(root, 'package.json', JSON.stringify({ dependencies: { constructor: '1' } }))
    expect(hasAdminUi(root)).toBe(false)
    write(root, 'package.json', JSON.stringify({ peerDependencies: { '@strutvane/ui': '1' } }))
    expect(hasAdminUi(root)).toBe(false)
  })

  test('registeredLine with ui: false drops the screen for pivots too', () => {
    const pivot = {
      table: 'product_tag',
      model: 'ProductTag',
      route: 'product-tag',
      menu: 'Product tag',
      ownController: false,
      pivot: true,
    } as const
    expect(registeredLine(pivot, '/api', { ui: false })).toBe('registered: API /api/product-tag')
    expect(registeredLine(pivot, '/api')).toBe(
      'registered: API /api/product-tag (pivot table: no screen or menu entry)',
    )
  })
})

describe('a table without a model is named by migrate, with the model to create (#129)', () => {
  /** tags and product_tag from one migration: only tags gets a model from make:migration. */
  const TAGS_AND_LINKS = (pivotColumns: string): string =>
    migration(`    schema.create('products', (t) => {
      t.id()
      t.string('name', 100)
    })
    schema.create('tags', (t) => {
      t.id()
      t.string('name', 40)
    })
    schema.create('product_tag', (t) => {
      t.id()
      t.foreignId('product_id').constrained()
      t.foreignId('tag_id').constrained()
${pivotColumns}
      t.timestamps()
      t.unique(['product_id', 'tag_id'])
    })`)
  const shop = (pivotColumns: string): string => {
    const root = appFolder()
    write(
      root,
      'database/migrations/2026_01_03_000000_create_tags_table.ts',
      TAGS_AND_LINKS(pivotColumns),
    )
    write(
      root,
      'app/models/product.ts',
      `import { Model } from '${SRC}/database/index.ts'

export class Product extends Model('products', { fillable: ['name'] }) {}
`,
    )
    write(
      root,
      'app/models/tag.ts',
      `import { Model } from '${SRC}/database/index.ts'

export class Tag extends Model('tags', { fillable: ['name'] }) {}
`,
    )
    return root
  }
  const notices = (output: Output): string[] =>
    output.warn.filter((line) => line.startsWith('product_tag has no model'))

  test('a pivot with columns of its own: why it has no API, and the model to create, once', async () => {
    const root = shop("      t.string('note').nullable()\n      t.integer('weight').default(0)")
    const first = await migrate(root)
    const [notice, ...more] = notices(first)
    expect(more).toEqual([])
    expect(notice).toContain('product_tag has no model, so it gets no API, screen or menu entry.')
    expect(notice).toContain(
      'It links products and tags and has columns of its own (note, weight), so it is a resource of its own rather than a hidden pivot',
    )
    expect(notice).toContain('Create app/models/product-tag.ts with:')
    expect(notice).toContain("export class ProductTag extends Model('product_tag', {")
    expect(notice).toContain("fillable: ['product_id', 'tag_id', 'note', 'weight']")
    expect(notice).toContain("return this.belongsTo(Product, 'product_id')")
    expect(notice).toContain('then run node strut migrate.')
    // Nothing serves it, and nothing pretends to.
    expect(read(root, 'routes/resources.gen.ts')).not.toContain('product-tag')

    // Said once: the next migrate knows the table (a table only your code reads needs no model).
    expect(notices(await migrate(root))).toEqual([])

    // The printed model, copied into place, is served as a resource of its own with a screen.
    const source = (notice ?? '')
      .split('\n')
      .filter((line) => line.startsWith('    ') || line === '')
      .map((line) => line.slice(4))
      .join('\n')
      .replace('@strutvane/framework/database', `${SRC}/database/index.ts`)
    write(root, 'app/models/product-tag.ts', `${source.trim()}\n`)
    const third = await migrate(root)
    expect(third.success).toContain(
      'registered: API /api/product-tag · UI /product-tag · menu "Product tag"',
    )
    expect(read(root, 'routes/resources.gen.ts')).toContain(
      "Route.apiResource('product-tag', ProductTagController, { parameter: 'product_tag' })",
    )
    expect(third.warn.filter((line) => line.includes('product_tag'))).toEqual([])
  })

  test('a pure pivot without a model: its links cannot be edited, and migrate says so', async () => {
    const root = shop('')
    const [notice] = notices(await migrate(root))
    expect(notice).toContain(
      'It is the pivot between products and tags: links are added and removed through its API, so without a model they can',
    )
    expect(notice).toContain("fillable: ['product_id', 'tag_id']")
  })
})

describe('related list routes in the generated file (RFC-0046 §5.3, §6)', () => {
  const ORDERS = migration(`    schema.create('orders', (t) => {
      t.id()
      t.foreignId('customer_id').constrained()
      t.string('number', 30)
    })`)
  const order = `import { Model } from '${SRC}/database/index.ts'
import { Customer } from './customer.ts'

export class Order extends Model('orders', { fillable: ['customer_id', 'number'] }) {
  customer() {
    return this.belongsTo(Customer, 'customer_id')
  }
}
`
  const customer = (api: string): string => `import { Model } from '${SRC}/database/index.ts'
import { Order } from './order.ts'

export class Customer extends Model('customers', { fillable: ['name', 'email'] }) {
  ${api}
  orders() {
    return this.hasMany(Order, 'customer_id')
  }
  restore() {
    return this.hasMany(Order, 'customer_id')
  }
}
`
  function shop(api: string): string {
    const root = appFolder()
    write(root, 'database/migrations/2026_01_03_000000_create_orders_table.ts', ORDERS)
    write(root, 'app/models/order.ts', order)
    write(root, 'app/models/customer.ts', customer(api))
    return root
  }
  const generatedLine = (root: string): string =>
    read(root, 'routes/resources.gen.ts')
      .split('\n')
      .find((line) => line.includes("Route.apiResource('customers'")) ?? ''

  test('off by default; a model lists its own, and wrong names are warned about', async () => {
    const plain = shop('')
    await migrate(plain)
    expect(generatedLine(plain)).toBe(
      "  Route.apiResource('customers', CustomerController).middleware('auth'),",
    )
    const listed = shop("static readonly api = { relations: ['orders', 'customer', 'nope'] }")
    const output = await migrate(listed)
    expect(generatedLine(listed)).toContain("{ relations: ['orders'] }")
    const warnings = output.warn.join('\n')
    expect(warnings).toContain(
      '"customer" in Customer\'s api.relations is not a hasMany or belongsToMany',
    )
    expect(warnings).toContain('"nope" in Customer\'s api.relations')
  })

  test('config/api.ts relatedRoutes turns them on; reserved names and the app’s own routes are skipped', async () => {
    const root = shop('')
    write(root, 'config/api.ts', "export default { prefix: '/api', relatedRoutes: true }\n")
    const output = await migrate(root)
    // `restore` would collide with the restore route: skipped, with a warning; the file boots.
    expect(generatedLine(root)).toContain("{ relations: ['orders'] }")
    expect(output.warn.join('\n')).toContain(
      'the relation "restore" would take /customers/{id}/restore',
    )
    // The app's own route for the same URL wins.
    write(
      root,
      'routes/api.ts',
      API_ROUTES.replace(
        "Route.get('/health', HealthController).name('api.health')",
        "Route.get('/health', HealthController).name('api.health'), Route.get('/customers/{customer}/orders', HealthController)",
      ),
    )
    const again = await migrate(root)
    expect(generatedLine(root)).not.toContain('relations')
    expect(again.warn.join('\n')).toContain('Your routes already serve /customers/{…}/orders')
  })

  test('targets that opted out, names a route can’t take, typed options and other routes files', async () => {
    const root = shop("static override readonly api: ApiOptions = { relations: ['orders'] }")
    write(root, 'config/api.ts', "export default { prefix: '/api', relatedRoutes: true }\n")
    // The typed, `override` form is read.
    await migrate(root)
    expect(generatedLine(root)).toContain("{ relations: ['orders'] }")
    // A target whose model opted out of the API is never listed through another model.
    write(
      root,
      'app/models/order.ts',
      order.replace('{\n  customer()', '{\n  static readonly api = false\n  customer()'),
    )
    const optedOut = await migrate(root)
    expect(generatedLine(root)).not.toContain('relations')
    expect(optedOut.warn.join('\n')).toContain(
      'points at orders, whose model says `static readonly api = false`',
    )
    // A route in another routes file wins too.
    write(root, 'app/models/order.ts', order)
    write(root, 'routes/web.ts', "export default [Route.get('/customers/{customer}/orders', X)]\n")
    const mine = await migrate(root)
    expect(generatedLine(root)).not.toContain('relations')
    expect(mine.warn.join('\n')).toContain('Your routes already serve /customers/{…}/orders')
  })

  test('a relation method that can’t name a segment is skipped, so the file still boots', async () => {
    const root = shop('')
    write(
      root,
      'app/models/customer.ts',
      customer('').replace(
        '  orders() {',
        "  order_lines() {\n    return this.hasMany(Order, 'customer_id')\n  }\n  orders() {",
      ),
    )
    write(root, 'config/api.ts', "export default { prefix: '/api', relatedRoutes: true }\n")
    const output = await migrate(root)
    expect(generatedLine(root)).toContain("{ relations: ['orders'] }")
    expect(output.warn.join('\n')).toContain(
      'the relation method "order_lines" can\'t name a route segment',
    )
  })

  test('relations: false opts a model out; an unreadable list is warned about and gives none', async () => {
    const off = shop('static readonly api = { relations: false }')
    write(off, 'config/api.ts', "export default { prefix: '/api', relatedRoutes: true }\n")
    await migrate(off)
    expect(generatedLine(off)).not.toContain('relations')
    const computed = shop('static readonly api = { relations: NAMES }')
    const output = await migrate(computed)
    expect(generatedLine(computed)).not.toContain('relations')
    expect(output.warn.join('\n')).toContain('is not a plain list of relation names')
  })
})
