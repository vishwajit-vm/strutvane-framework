/**
 * The `manifest.build` and `resource.beforeWrite` hooks on the v2 `Application` (framework#44).
 *
 * Both are documented extension points (hub `docs/17-integration-map.md` §4: `@strutvane/auth`
 * uses `auth.fieldManifest` and `auth.fieldWrite`), but until 0.5.9 only the v1 `createHttpApp`
 * path ran them: on a v2 app a registered handler silently did nothing, so a field-level write
 * rule never refused anything and the admin manifest was never adapted to the actor.
 *
 * Proven here over HTTP on a real migrated app (SQLite, and MySQL, MariaDB and PostgreSQL when
 * Docker runs them):
 * 1. `manifest.build` handlers run for every manifest request, in registration order, with the
 *    request's actor; what they return is served; the framework's relation pass still runs after
 *    the last handler (a relation a handler adds to a missing target is dropped); a failing
 *    handler fails the request, never serves an unadapted manifest;
 * 2. `resource.beforeWrite` handlers run for every create and update, after the policy allowed
 *    the action and before anything is written, with the documented payload (`resource`, `type`,
 *    `action`, `actor`, `tenantId`, and a frozen `input` holding only the validated fields the
 *    client sent); a handler that throws a Strutvane error refuses the write with that problem
 *    (deny wins: no later handler runs and nothing is stored); any other error is a 500 and
 *    nothing is stored either (fail closed).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import {
  type Actor,
  MANIFEST_PATH,
  type ResourceDescriptor,
  type ResourceManifest,
} from '../../../src/contracts/index.ts'
import { ForbiddenError } from '../../../src/core/errors/errors.ts'
import { HooksToken, LoggerToken } from '../../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import type { AuthUser } from '../../../src/foundation/registry.ts'
import { ResourceController } from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY, MemoryLogger } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Customer } from './fixtures/app/models/customer.ts'

const CUSTOMERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('customers', (t) => {
      t.id()
      t.string('name', 100)
      t.string('email').unique()
      t.enum('status', ['active', 'inactive']).default('active')
      t.decimal('credit_limit', 12, 2).default(0)
      t.text('notes').nullable()
      t.string('api_token', 80).nullable()
      t.timestamps()
      t.softDeletes()
    })
  },
  down(schema) { schema.dropIfExists('customers') },
})
`
// Admins may do everything; members may list and view, nothing else.
const CUSTOMER_POLICY = `export default class CustomerPolicy {
  before(user) { return user !== null && Array.isArray(user.roles) && user.roles.includes('admin') ? true : undefined }
  viewAny(user) { return user !== null }
  view(user) { return user !== null }
}
`

const ADMIN: AuthUser = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
const MEMBER: AuthUser = { id: '2', type: 'user', roles: ['member'], attrs: {} } as AuthUser

class CustomerController extends ResourceController<typeof Customer> {
  protected readonly model = Customer
}

/** What a `resource.beforeWrite` handler receives (hub docs/17 §4). */
interface BeforeWritePayload {
  readonly resource: string
  readonly type: string
  readonly action: 'create' | 'update'
  readonly actor: Actor | null
  readonly tenantId: string | undefined
  readonly input: Readonly<Record<string, unknown>>
}

/** What a `manifest.build` handler receives (hub docs/17 §4). */
interface ManifestPayload {
  readonly actor: Actor | null
  readonly manifest: ResourceManifest
}

/** Everything the handlers saw, in the order they ran. */
interface Seen {
  readonly writes: { readonly handler: string; readonly payload: BeforeWritePayload }[]
  readonly manifests: { readonly handler: string; readonly payload: ManifestPayload }[]
}

const customerOf = (manifest: ResourceManifest): ResourceDescriptor | undefined =>
  manifest.resources.find((resource) => resource.name === 'Customer')

/**
 * A package like `@strutvane/auth`: registers its handlers on `HooksToken` in `boot()`. Writes
 * that send `notes` are refused (auth's field-level write rule), a write named `boom` fails with
 * a plain error (a bug in a handler), and the manifest is relabelled and given a relation to a
 * resource that doesn't exist (which the framework must drop after the handlers).
 */
function hookingProvider(seen: Seen, failManifest: () => boolean) {
  return {
    name: 'test.hooks',
    register: () => undefined,
    boot: (app: Application) => {
      const hooks = app.make(HooksToken)
      hooks.on(
        'resource.beforeWrite',
        (payload) => {
          seen.writes.push({ handler: 'first', payload: payload as BeforeWritePayload })
          return undefined
        },
        { name: 'test.first' },
      )
      hooks.on(
        'resource.beforeWrite',
        (payload) => {
          const write = payload as BeforeWritePayload
          seen.writes.push({ handler: 'rule', payload: write })
          if (Object.hasOwn(write.input, 'notes')) throw new ForbiddenError()
          if (write.input['name'] === 'boom') throw new Error('handler bug')
          return undefined
        },
        { name: 'test.fieldWrite' },
      )
      hooks.on(
        'resource.beforeWrite',
        (payload) => {
          seen.writes.push({ handler: 'last', payload: payload as BeforeWritePayload })
          return undefined
        },
        { name: 'test.last' },
      )
      hooks.on(
        'manifest.build',
        (payload) => {
          const built = payload as ManifestPayload
          seen.manifests.push({ handler: 'relabel', payload: built })
          if (failManifest()) throw new Error('manifest handler bug')
          const resources = built.manifest.resources.map((resource) =>
            resource.name === 'Customer'
              ? {
                  ...resource,
                  label: 'Client',
                  fields: resource.fields.map((field) =>
                    field.name === 'credit_limit' ? { ...field, readOnly: true } : field,
                  ),
                  relations: [
                    {
                      name: 'ghosts',
                      kind: 'manyToMany' as const,
                      target: 'Ghost',
                      titleField: 'id',
                    } as unknown as NonNullable<ResourceDescriptor['relations']>[number],
                  ],
                }
              : resource,
          )
          return { ...built, manifest: { ...built.manifest, resources } }
        },
        { name: 'test.relabel' },
      )
      hooks.on(
        'manifest.build',
        (payload) => {
          seen.manifests.push({ handler: 'after', payload: payload as ManifestPayload })
          return undefined
        },
        { name: 'test.after' },
      )
    },
  }
}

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

function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-hooks-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'app/policies/customer.policy.ts', CUSTOMER_POLICY)
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

async function bootedApp(
  root: string,
  env: Readonly<Record<string, string>>,
  seen: Seen,
  failManifest: () => boolean = () => false,
): Promise<Application> {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([hookingProvider(seen, failManifest)])
    .withRouting({ api: defineRoutes([Route.apiResource('customers', CustomerController)]) })
    .create()
  apps.push(app)
  app.container.value(LoggerToken, new MemoryLogger())
  await app.boot()
  return app
}

interface EngineCase {
  readonly name: 'sqlite' | 'postgres' | 'mysql' | 'mariadb'
  readonly skipped: string | undefined
  database(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }>
}

const server =
  (engine: 'postgres' | 'mysql' | 'mariadb'): EngineCase['database'] =>
  async () => {
    const db = await serverDatabase(engine)
    const connection = engine === 'postgres' ? 'pgsql' : engine
    return { env: { DB_CONNECTION: connection, DB_URL: db.url }, drop: () => db.drop() }
  }

const ENGINES: readonly EngineCase[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    database: async () => ({
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' },
      drop: async () => undefined,
    }),
  },
  { name: 'postgres', skipped: skipReason('postgres'), database: server('postgres') },
  { name: 'mysql', skipped: skipReason('mysql'), database: server('mysql') },
  { name: 'mariadb', skipped: skipReason('mariadb'), database: server('mariadb') },
]

describe.each(ENGINES)('v2 resource and manifest hooks on $name (framework#44)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('resource.beforeWrite runs on create and update, and a refusal stores nothing'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const seen: Seen = { writes: [], manifests: [] }
        const app = await bootedApp(root, env, seen)
        const client = testClient(app).withoutCsrf()
        const admin = client.actingAs(ADMIN)
        const member = client.actingAs(MEMBER)

        // Allowed create: every handler ran, in registration order, with the documented payload.
        const created = await admin.postJson('/api/customers', {
          name: 'Acme',
          email: 'ops@acme.test',
        })
        created.assertStatus(201)
        expect(seen.writes.map((entry) => entry.handler)).toEqual(['first', 'rule', 'last'])
        const payload = seen.writes[0]?.payload
        expect(payload).toMatchObject({
          resource: 'Customer',
          type: 'customer',
          action: 'create',
          tenantId: undefined,
        })
        expect(payload?.actor?.id).toBe(ADMIN.id)
        // Only the validated fields the client sent, frozen: a handler can refuse, never change.
        expect(Object.keys(payload?.input ?? {}).sort()).toEqual(['email', 'name'])
        expect(Object.isFrozen(payload?.input)).toBe(true)
        const id = String((created.json as { data: { id: unknown } }).data.id)

        // Refused create: the handler's own problem (403), no later handler, nothing stored.
        seen.writes.length = 0
        const refused = await admin.postJson('/api/customers', {
          name: 'Bolt',
          email: 'hi@bolt.test',
          notes: 'secret',
        })
        refused.assertProblem(403, 'forbidden')
        expect(seen.writes.map((entry) => entry.handler)).toEqual(['first', 'rule'])

        // A handler bug fails closed: 500, and nothing is stored either.
        seen.writes.length = 0
        const broken = await admin.postJson('/api/customers', {
          name: 'boom',
          email: 'boom@x.test',
        })
        broken.assertStatus(500)
        expect(seen.writes.map((entry) => entry.handler)).toEqual(['first', 'rule'])

        const list = await admin.getJson('/api/customers')
        list.assertStatus(200)
        const names = (list.json as { data: { name: string }[] }).data.map((row) => row.name)
        expect(names).toEqual(['Acme'])

        // Update: same hook, action `update`, only the sent fields.
        seen.writes.length = 0
        const updated = await admin.patchJson(`/api/customers/${id}`, { status: 'inactive' })
        updated.assertStatus(200)
        expect(seen.writes.map((entry) => entry.handler)).toEqual(['first', 'rule', 'last'])
        expect(seen.writes[0]?.payload).toMatchObject({ action: 'update', resource: 'Customer' })
        expect(Object.keys(seen.writes[0]?.payload.input ?? {})).toEqual(['status'])

        // Refused update: 403, and the row keeps its stored values.
        const refusedUpdate = await admin.patchJson(`/api/customers/${id}`, {
          name: 'Renamed',
          notes: 'secret',
        })
        refusedUpdate.assertProblem(403, 'forbidden')
        const shown = await admin.getJson(`/api/customers/${id}`)
        shown.assertStatus(200)
        expect((shown.json as { data: Record<string, unknown> }).data).toMatchObject({
          name: 'Acme',
          status: 'inactive',
          notes: null,
        })

        // The policy decides first: a member who may not create never reaches the hook.
        seen.writes.length = 0
        ;(await member.postJson('/api/customers', { name: 'M', email: 'm@x.test' })).assertStatus(
          403,
        )
        expect(seen.writes).toEqual([])
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title('manifest.build runs for every manifest, in order, and the relation pass runs last'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const seen: Seen = { writes: [], manifests: [] }
        let failManifest = false
        const app = await bootedApp(root, env, seen, () => failManifest)
        const client = testClient(app).withoutCsrf()
        const admin = client.actingAs(ADMIN)

        const response = await admin.getJson(MANIFEST_PATH)
        response.assertStatus(200)
        const manifest = response.json as ResourceManifest
        const customer = customerOf(manifest)
        // What the handler returned is what is served.
        expect(customer?.label).toBe('Client')
        expect(customer?.fields.find((field) => field.name === 'credit_limit')?.readOnly).toBe(true)
        // Handlers may not add relations: the framework's last pass drops one to a missing target.
        expect(customer).not.toHaveProperty('relations')
        // Registration order, the request's actor, and each handler sees the one before it.
        expect(seen.manifests.map((entry) => entry.handler)).toEqual(['relabel', 'after'])
        expect(seen.manifests[0]?.payload.actor?.id).toBe(ADMIN.id)
        expect(customerOf(seen.manifests[0]?.payload.manifest as ResourceManifest)?.label).toBe(
          'Customer',
        )
        expect(customerOf(seen.manifests[1]?.payload.manifest as ResourceManifest)?.label).toBe(
          'Client',
        )

        // Per request, per actor: a guest's manifest goes through the handlers too.
        seen.manifests.length = 0
        ;(await client.getJson(MANIFEST_PATH)).assertStatus(200)
        expect(seen.manifests.map((entry) => entry.handler)).toEqual(['relabel', 'after'])
        expect(seen.manifests[0]?.payload.actor).toBeNull()

        // A failing handler fails the request: never a manifest the handlers didn't adapt.
        failManifest = true
        const failed = await admin.getJson(MANIFEST_PATH)
        failed.assertStatus(500)
        expect(failed.text).not.toContain('"resources"')
      } finally {
        await drop()
      }
    },
  )
})
