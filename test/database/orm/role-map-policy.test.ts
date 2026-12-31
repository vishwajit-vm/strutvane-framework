/**
 * Acceptance B-02 (2026-12-15): with `generatedResources: 'role-map'` in `config/api.ts` (opt in,
 * 0.5.6; `config/auth.ts` until 0.6, still read with a warning until 0.7), a generated CRUD resource without `app/policies/<model>.policy.ts` is governed by the
 * role map (the bound `PermissionProvider`), admins always. Without the opt-in it stays admins
 * only, as before. With teams on, the team owner got 403 on every request and the platform admin
 * `tenant_required`, so a new resource was usable by nobody.
 *
 * The provider here plays `@strutvane/auth`'s documented role-map rules with the framework's
 * `ResourceCatalog` (the contract the framework adds for them): resource wildcards reach only team
 * data (a tenant column) inside a team, and `{ own: true }` compares the owner column. Attack-style,
 * on SQLite and on PostgreSQL, MySQL and MariaDB when Docker runs them:
 *
 * - deny by default: no provider → admins only; a role without a grant → 403; anonymous → refused;
 * - no cross-tenant reads or writes: another team's row is a 404 for show, update and delete,
 *   whatever the role map grants, and a list never shows it;
 * - `own` grants: a member may update only the rows they own, and the list filter for an own-only
 *   view is applied in SQL;
 * - an in-team wildcard never reaches data every team shares;
 * - a provider filter the list conditions can't express exactly lists nothing (narrowed, never
 *   widened), while single-row checks still go through `can()`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import type { Actor } from '../../../src/contracts/actor.ts'
import { HTTP_HOOKS, type HttpRequestHookPayload } from '../../../src/contracts/http-hooks.ts'
import type { PermissionProvider } from '../../../src/contracts/permission.ts'
import type { QueryFilter } from '../../../src/contracts/query-filter.ts'
import {
  HooksToken,
  PermissionProviderToken,
  ResourceCatalogToken,
} from '../../../src/core/tokens.ts'
import {
  configureOrm,
  registerSchema,
  runWithConnection,
  runWithoutTenant,
  runWithTenant,
} from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import { DatabaseConnectionToken } from '../../../src/foundation/database.ts'
import { resourceController } from '../../../src/http/app/resource-controller.ts'
import { defineRoutes, Route } from '../../../src/routing/route.ts'
import { testClient } from '../../../src/testing/app-client.ts'
import { APP_KEY } from '../../app/helpers.ts'
import { serverDatabase, skipReason } from '../../helpers/server-database.ts'
import { Country } from './fixtures/app/models/country.ts'
import { Ticket } from './fixtures/app/models/ticket.ts'

const USERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('users', (t) => {
      t.id()
      t.string('name', 50)
      t.string('email', 100)
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('users') },
})
`
const TICKETS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('tickets', (t) => {
      t.id()
      t.tenant()
      t.foreignId('owner_id').constrained('users')
      t.string('title', 50)
    })
  },
  down(schema) { schema.dropIfExists('tickets') },
})
`
const COUNTRIES = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('countries', (t) => {
      t.id()
      t.string('code', 2)
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('countries') },
})
`

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

const actor = (id: number, roles: readonly string[], tenantId?: string): Actor =>
  ({
    id: String(id),
    type: 'user',
    roles: [...roles],
    ...(tenantId === undefined ? {} : { tenantId }),
    attrs: {},
  }) as Actor

const ADMIN = actor(4, ['admin'])
/** Team A's owner (user 1), a member of team A (user 2), the owner of team B (user 3). */
const OWNER_A = actor(1, ['owner'], A)
const MEMBER_A = actor(2, ['member'], A)
const OWNER_B = actor(3, ['owner'], B)

// ---------------------------------------------------------------------------------------------
// A role-map provider with auth's documented semantics, reading the framework's ResourceCatalog
// ---------------------------------------------------------------------------------------------

type Grant = string | { readonly action: string; readonly own: true }
const ROLES: Readonly<Record<string, readonly Grant[]>> = {
  owner: ['*'],
  member: ['*.viewAny', '*.view', { action: '*.update', own: true }],
}

const TRUE: QueryFilter = { op: 'true' }
const FALSE: QueryFilter = { op: 'false' }

function roleMapProvider(app: Application, filterOverride?: QueryFilter): PermissionProvider {
  const catalog = () => app.make(ResourceCatalogToken)
  /** The grants of `actor` matching `permission`, with the in-team wildcard bound applied. */
  const matching = (who: Actor | null, permission: string): Grant[] => {
    if (who === null) return []
    const [type = '', action = ''] = permission.split('.')
    const description = catalog().describe(type)
    if (description === undefined) return []
    const inTeam = who.tenantId !== undefined
    return who.roles.flatMap((role) =>
      (ROLES[role] ?? []).filter((grant) => {
        const pattern = typeof grant === 'string' ? grant : grant.action
        const [resource = '', act = '*'] = pattern === '*' ? ['*', '*'] : pattern.split('.')
        if (resource !== '*' && resource !== type) return false
        if (act !== '*' && act !== action) return false
        // A resource wildcard inside a team reaches team data only.
        return !(resource === '*' && inTeam && description.tenantColumn === undefined)
      }),
    )
  }
  return {
    async can(who, permission, resource) {
      for (const grant of matching(who, permission)) {
        if (typeof grant === 'string') return { allowed: true, reason: `role:${permission}` }
        const owner = resource?.record?.['ownerId']
        if (who !== null && owner !== undefined && owner !== null && String(owner) === who.id)
          return { allowed: true, reason: 'role:own' }
      }
      return { allowed: false, reason: 'default-deny' }
    },
    async filterFor(who, permission) {
      if (filterOverride !== undefined) return filterOverride
      const grants = matching(who, permission)
      if (grants.some((grant) => typeof grant === 'string')) return TRUE
      if (grants.length > 0) return { op: 'eq', field: 'ownerId', value: { $actor: 'id' } }
      return FALSE
    },
  }
}

// ---------------------------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------------------------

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

/**
 * `generatedResources`: the opt-in in config/api.ts, the default (no key), a typo, or the 0.5.x
 * opt-in in config/auth.ts (deprecated in 0.6, gone in 0.7).
 */
type Access = 'role-map' | 'default' | 'rolemap' | 'legacy-role-map'

function appFolder(access: Access): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-rolemap-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_users_table.ts', USERS)
  write(root, 'database/migrations/2026_01_02_000000_create_tickets_table.ts', TICKETS)
  write(root, 'database/migrations/2026_01_03_000000_create_countries_table.ts', COUNTRIES)
  write(root, 'config/tenancy.ts', "export default { enabled: true, column: 'tenant_id' }\n")
  write(
    root,
    'config/auth.ts',
    access === 'legacy-role-map'
      ? "export default { defaultRoles: [], generatedResources: 'role-map' }\n"
      : 'export default { defaultRoles: [] }\n',
  )
  if (access === 'role-map' || access === 'rolemap')
    write(root, 'config/api.ts', `export default { generatedResources: '${access}' }\n`)
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const quiet = (): undefined => undefined
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: { line: quiet, success: quiet, info: quiet, warn: quiet, table: quiet },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

/** The request's team comes from the signed-in actor, as auth's teams do. */
const tenantFromActor = {
  name: 'test.tenant',
  register: () => undefined,
  boot: (app: Application) => {
    app.make(HooksToken).on(
      HTTP_HOOKS.request,
      (payload) => {
        const request = payload as HttpRequestHookPayload
        const id = request.request.headers.get('x-test-team')
        return id === null ? undefined : { ...request, tenant: { id, strategy: 'column' as const } }
      },
      { name: 'test.tenant' },
    )
  },
}

function application(
  root: string,
  env: Readonly<Record<string, string>>,
  permissions: 'role-map' | 'none' | QueryFilter,
): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...env },
  })
    .withProviders([
      tenantFromActor,
      {
        name: 'test.permissions',
        register: (registering: Application) => {
          if (permissions === 'none') return
          registering.container.value(
            PermissionProviderToken,
            roleMapProvider(registering, permissions === 'role-map' ? undefined : permissions),
          )
        },
      },
    ])
    .withRouting({
      api: defineRoutes([
        // What routes/resources.gen.ts declares for a model without its own controller.
        Route.apiResource('tickets', resourceController(Ticket)),
        Route.apiResource('countries', resourceController(Country)),
      ]),
    })
    .withMiddleware((middleware) => {
      middleware.rateLimiter('api', { maxAttempts: 100_000, decaySeconds: 60 })
    })
    .create()
  apps.push(app)
  return app
}

/** A client acting as `who`, inside their team when they have one. */
const as = (app: Application, who: Actor) => {
  const client = testClient(app).withoutCsrf().actingAs(who)
  return who.tenantId === undefined ? client : client.withHeaders({ 'x-test-team': who.tenantId })
}

/** Users 1–4, and tickets: team A has one of user 1's and one of user 2's, team B one of user 3's. */
async function seed(app: Application): Promise<{ a1: number; a2: number; b3: number }> {
  return runWithConnection(
    () => app.make(DatabaseConnectionToken),
    async () => {
      await runWithoutTenant('role-map suite: users and countries', async () => {
        const { User } = await import('./fixtures/app/models/user.ts')
        // Fresh tables: ids 1–4 in this order (the actors above use them).
        for (const name of ['ann', 'bob', 'cy', 'root'])
          await User.forceCreate({ name, email: `${name}@example.test` })
        await Country.forceCreate({ code: 'NL' })
      })
      const ticket = (tenant: string, owner: number, title: string) =>
        runWithTenant(tenant, async () => (await Ticket.forceCreate({ owner_id: owner, title })).id)
      return {
        a1: Number(await ticket(A, 1, 'a1')),
        a2: Number(await ticket(A, 2, 'a2')),
        b3: Number(await ticket(B, 3, 'b3')),
      }
    },
  )
}

const titles = (json: unknown): string[] =>
  ((json as { data?: { title: string }[] }).data ?? []).map((row) => row.title).sort()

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

describe.each(ENGINES)('the role map governs generated resources ($name)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  /** Migrate a fresh app on this engine, run `body`, then drop the database. */
  const withApp = async (
    permissions: 'role-map' | 'none' | QueryFilter,
    body: (app: Application, ids: { a1: number; a2: number; b3: number }) => Promise<void>,
    access: Access = 'role-map',
  ): Promise<void> => {
    const root = appFolder(access)
    const { env, drop } = await engine.database()
    try {
      await migrate(root, env)
      const app = application(root, env, permissions)
      await app.boot()
      await body(app, await seed(app))
      await app.shutdown()
    } finally {
      await drop()
    }
  }

  test.skipIf(engine.skipped !== undefined)(
    title("a team owner ('*') uses the API of a team table, inside their team only"),
    () =>
      withApp('role-map', async (app, { a1, a2, b3 }) => {
        // What the provider learns from the framework: tenant and owner columns, typed columns.
        const catalog = app.make(ResourceCatalogToken)
        expect(catalog.describe('ticket')).toMatchObject({
          type: 'ticket',
          table: 'tickets',
          tenantColumn: 'tenant_id',
          ownerColumn: 'owner_id',
        })
        expect(catalog.describe('ticket')?.columns).toEqual([
          { name: 'id', type: 'integer' },
          { name: 'tenant_id', type: 'uuid' },
          { name: 'owner_id', type: 'integer' },
          { name: 'title', type: 'text' },
        ])
        const countries = catalog.describe('country')
        expect(countries?.table).toBe('countries')
        expect(countries !== undefined && 'tenantColumn' in countries).toBe(false)
        for (const unknown of ['nope', '', 'tickets', 'Ticket', 'user'])
          expect(catalog.describe(unknown), unknown).toBeUndefined()

        const owner = as(app, OWNER_A)
        const list = await owner.getJson('/api/tickets')
        list.assertStatus(200)
        expect(titles(list.json)).toEqual(['a1', 'a2'])
        ;(await owner.getJson(`/api/tickets/${a2}`)).assertJsonPath('data.title', 'a2')
        const created = await owner.postJson('/api/tickets', { title: 'new' })
        created.assertStatus(201)
        // The owner column is the signed-in user's, never the client's.
        created.assertJsonPath('data.owner_id', 1)
        ;(await owner.patchJson(`/api/tickets/${a2}`, { title: 'a2!' })).assertStatus(200)
        ;(await owner.deleteJson(`/api/tickets/${a1}`)).assertStatus(204)

        // Another team's row: 404 for every verb, whatever the role map grants; never listed.
        for (const response of [
          await owner.getJson(`/api/tickets/${b3}`),
          await owner.patchJson(`/api/tickets/${b3}`, { title: 'stolen' }),
          await owner.deleteJson(`/api/tickets/${b3}`),
        ])
          expect(response.status).toBe(404)
        expect(titles((await owner.getJson(`/api/tickets?filter[id][eq]=${b3}`)).json)).toEqual([])
        expect(titles((await as(app, OWNER_B).getJson('/api/tickets')).json)).toEqual(['b3'])
      }),
  )

  test.skipIf(engine.skipped !== undefined)(
    title('a member: view everything in the team, update only their own rows, nothing else'),
    () =>
      withApp('role-map', async (app, { a1, a2 }) => {
        const member = as(app, MEMBER_A)
        expect(titles((await member.getJson('/api/tickets')).json)).toEqual(['a1', 'a2'])
        ;(await member.patchJson(`/api/tickets/${a2}`, { title: 'mine' })).assertStatus(200)
        ;(await member.patchJson(`/api/tickets/${a1}`, { title: 'not mine' })).assertStatus(403)
        ;(await member.postJson('/api/tickets', { title: 'x' })).assertStatus(403)
        ;(await member.deleteJson(`/api/tickets/${a2}`)).assertStatus(403)
        // A role outside the map grants nothing.
        ;(await as(app, actor(2, ['guest'], A)).getJson('/api/tickets')).assertStatus(403)
      }),
  )

  test.skipIf(engine.skipped !== undefined)(
    title(
      'an in-team wildcard never reaches data every team shares; the admin does, outside teams',
    ),
    () =>
      withApp('role-map', async (app) => {
        ;(await as(app, OWNER_A).getJson('/api/countries')).assertStatus(403)
        ;(await as(app, OWNER_A).postJson('/api/countries', { code: 'DE' })).assertStatus(403)
        const admin = await as(app, ADMIN).getJson('/api/countries')
        admin.assertStatus(200)
        expect(
          ((admin.json as { data: { code: string }[] }).data ?? []).map((row) => row.code),
        ).toEqual(['NL'])
        // The platform admin is outside every team: team rows stay closed (fail closed).
        ;(await as(app, ADMIN).getJson('/api/tickets')).assertProblem(403, 'tenant_required')
      }),
  )

  test.skipIf(engine.skipped !== undefined)(
    title('without the opt-in, policy-less resources serve admins only, as in 0.5.5'),
    () =>
      withApp(
        'role-map',
        async (app, { a1 }) => {
          // The provider would grant the owner everything; without the opt-in it is never asked.
          const owner = as(app, OWNER_A)
          ;(await owner.getJson('/api/tickets')).assertStatus(403)
          ;(await owner.postJson('/api/tickets', { title: 'x' })).assertStatus(403)
          // A row the user may not view answers like a missing one (no enumeration).
          for (const response of [
            await owner.getJson(`/api/tickets/${a1}`),
            await owner.patchJson(`/api/tickets/${a1}`, { title: 'y' }),
            await owner.deleteJson(`/api/tickets/${a1}`),
          ])
            expect([403, 404]).toContain(response.status)
          const kept = await runWithConnection(
            () => app.make(DatabaseConnectionToken),
            () => runWithTenant(A, async () => (await Ticket.find(a1))?.title),
          )
          expect(kept).toBe('a1')
          ;(await as(app, MEMBER_A).getJson('/api/tickets')).assertStatus(403)
          ;(await as(app, ADMIN).getJson('/api/countries')).assertStatus(200)
        },
        'default',
      ),
  )

  test.skipIf(engine.skipped !== undefined)(
    title('0.5.x apps: the opt-in in config/auth.ts still works in 0.6 (deprecated)'),
    () =>
      withApp(
        'role-map',
        async (app, { a1, a2 }) => {
          const member = as(app, MEMBER_A)
          expect(titles((await member.getJson('/api/tickets')).json)).toEqual(['a1', 'a2'])
          ;(await member.patchJson(`/api/tickets/${a1}`, { title: 'not mine' })).assertStatus(403)
          ;(await member.patchJson(`/api/tickets/${a2}`, { title: 'mine' })).assertStatus(200)
        },
        'legacy-role-map',
      ),
  )

  test.skipIf(engine.skipped !== undefined)(
    title('a generatedResources value that is not one of the two names stops the boot'),
    async () => {
      const root = appFolder('rolemap')
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env, 'role-map')
        await expect(app.boot()).rejects.toMatchObject({
          name: 'BootError',
          code: 'invalid_generated_resources',
        })
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title('deny by default: without a permission provider only admins get in'),
    () =>
      withApp('none', async (app) => {
        ;(await as(app, OWNER_A).getJson('/api/tickets')).assertStatus(403)
        ;(await as(app, OWNER_A).postJson('/api/tickets', { title: 'x' })).assertStatus(403)
        ;(await as(app, ADMIN).getJson('/api/countries')).assertStatus(200)
        // Anonymous: never a 2xx.
        const anonymous = await testClient(app).withoutCsrf().getJson('/api/countries')
        expect(anonymous.status).toBeGreaterThanOrEqual(400)
      }),
  )

  test.skipIf(engine.skipped !== undefined)(
    title('a list filter the API cannot express exactly lists nothing (narrowed, never widened)'),
    () =>
      withApp({ op: 'in', field: 'owner_id', values: [1, 2] }, async (app, { a2 }) => {
        const owner = as(app, OWNER_A)
        const list = await owner.getJson('/api/tickets')
        list.assertStatus(200)
        expect(titles(list.json)).toEqual([])
        // Single rows are still decided by can(): the owner's grant holds.
        ;(await owner.getJson(`/api/tickets/${a2}`)).assertStatus(200)
      }),
  )
})
