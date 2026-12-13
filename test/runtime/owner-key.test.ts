/**
 * Acceptance N-01 (2026-12-13): `make:migration create_projects_table` with
 * `t.foreignId('user_id').constrained('users')`, then `migrate`, gave a resource that could not
 * create a single row: sending `user_id` was 422 `unknown_field` (it is privilege-like, security
 * review F-10), leaving it out was a 500 (NOT NULL). The admin UI's create form had the same 500.
 *
 * Proven here on that exact migration, through `migrate` and the generated routes file:
 *
 * - the generated API sets a required owner key (`user_id`/`owner_id` → `users`) from the
 *   signed-in user, and a client still can't choose it (the F-10 rule stands);
 * - any other required column a request may not send is warned about by `migrate`;
 * - a create that still lacks a required value is a 422, never a 500;
 * - the rule itself (`actor-owner.ts`) for every shape of column and caller.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { modelStub } from '../../src/console/make/migration-stubs.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { Application } from '../../src/foundation/application.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import { actorOwnedColumns, ownerValue } from '../../src/http/app/actor-owner.ts'
import { defineRoutes, type RouteEntry } from '../../src/routing/route.ts'
import type { ColumnDef } from '../../src/schema/columns.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src')).href
const ENV = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
const ADMIN = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser

const migration = (body: string): string => `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
${body}
  },
  down(schema) {},
})
`
const USERS = migration(`    schema.create('users', (t) => {
      t.id()
      t.string('name')
      t.string('email').unique()
    })`)
/** The acceptance run's migration, verbatim apart from the enum values. */
const PROJECTS = migration(`    schema.create('projects', (t) => {
      t.id()
      t.string('name', 120)
      t.integer('budget').nullable()
      t.enum('status', ['draft', 'active']).default('draft')
      t.foreignId('user_id').constrained('users').cascadeOnDelete()
      t.timestamps()
    })`)
/** A required column nobody can set: `is_public` is privilege-like and has no default. */
const NOTICES = migration(`    schema.create('notices', (t) => {
      t.id()
      t.string('title')
      t.boolean('is_public')
    })`)
const USER_MODEL = `import { Model } from '@strutvane/framework/database'

export class User extends Model('users', { fillable: ['name', 'email'] }) {}
`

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

function app(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-owner-'))
  folders.push(root)
  write(
    root,
    'routes/api.ts',
    "import { defineRoutes } from '@strutvane/framework'\n\nexport default defineRoutes([])\n",
  )
  write(root, 'config/api.ts', "export default { prefix: '/api' }\n")
  write(root, 'database/migrations/2026_12_13_000000_create_users_table.ts', USERS)
  write(root, 'database/migrations/2026_12_13_000001_create_projects_table.ts', PROJECTS)
  write(root, 'database/migrations/2026_12_13_000002_create_notices_table.ts', NOTICES)
  write(root, 'app/models/user.ts', USER_MODEL)
  write(root, 'app/models/project.ts', modelStub('projects'))
  write(root, 'app/models/notice.ts', modelStub('notices'))
  return root
}

async function migrate(root: string): Promise<{ info: string[]; warn: string[] }> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const output = { info: [] as string[], warn: [] as string[] }
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...ENV, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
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

/** Boot the generated routes file and the models it imports, with the package name pointed here. */
async function boot(root: string): Promise<Application> {
  for (const file of ['user', 'project', 'notice'])
    write(
      root,
      `app/models/${file}.loaded.ts`,
      read(root, `app/models/${file}.ts`)
        .replaceAll("'@strutvane/framework/database'", `'${SRC}/database/index.ts'`)
        .replaceAll(/from '\.\/(user|project|notice)\.ts'/g, "from './$1.loaded.ts'"),
    )
  write(
    root,
    'routes/resources.loaded.ts',
    read(root, 'routes/resources.gen.ts')
      .replace("from '@strutvane/framework'", `from '${SRC}/index.ts'`)
      .replaceAll(/models\/(user|project|notice)\.ts'/g, "models/$1.loaded.ts'"),
  )
  const loaded = (await import(
    pathToFileURL(join(root, 'routes', 'resources.loaded.ts')).href
  )) as {
    default: readonly RouteEntry[]
  }
  const application = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_KEY, ...ENV },
  })
    .withRouting({ api: defineRoutes([...loaded.default]) })
    .create()
  apps.push(application)
  return application
}

describe('N-01: a required owner key to users works out of the box', () => {
  test('migrate explains the owner key and warns about a required column nobody can set', async () => {
    const root = app()
    const output = await migrate(root)
    const project = read(root, 'app/models/project.ts')
    expect(project).toContain("fillable: ['name', 'budget', 'status'],")
    expect(project).toContain(
      '//   user_id: the owner: the generated API sets it to the signed-in user',
    )
    expect(project).toContain("return this.belongsTo(User, 'user_id')")
    // The owner key is handled, so nothing is warned about it.
    expect(output.warn.join('\n')).not.toContain('projects.user_id')
    // A required column that is neither fillable nor set by the API makes every create fail.
    expect(output.warn).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^notices\.is_public is required \(NOT NULL, no default\) but a request may not send it \(privilege-like.*node strut make:controller NoticeController --resource\)\.$/,
        ),
      ]),
    )
  })

  test('the generated API creates the row as the signed-in user; the client cannot pick the owner', async () => {
    const root = app()
    await migrate(root)
    const database = new DatabaseSync(join(root, 'database', 'database.sqlite'))
    try {
      database.exec(
        "INSERT INTO users (id, name, email) VALUES (1, 'Admin', 'admin@example.test'), (2, 'Other', 'other@example.test')",
      )
    } finally {
      database.close()
    }
    const application = await boot(root)
    await application.boot()
    const admin = testClient(application).withoutCsrf().actingAs(ADMIN)

    const created = await admin.postJson('/api/projects', { name: 'Apollo', budget: 10 })
    created.assertStatus(201)
    expect(created.json).toMatchObject({ data: { name: 'Apollo', status: 'draft', user_id: 1 } })

    // F-10 still holds: the owner is never taken from the request.
    const chosen = await admin.postJson('/api/projects', { name: 'Gemini', user_id: 2 })
    chosen.assertStatus(422)
    expect(JSON.stringify(chosen.json)).toContain('unknown_field')

    // A caller that is not a row of users is not stamped: the create fails closed, as a 422.
    const service = { id: 'svc-1', type: 'service', roles: ['admin'], attrs: {} } as AuthUser
    const unowned = await testClient(application)
      .withoutCsrf()
      .actingAs(service)
      .postJson('/api/projects', { name: 'Mercury' })
    unowned.assertStatus(422)
    expect(JSON.stringify(unowned.json)).toContain('user_id')

    // An update never moves the owner either.
    const id = (created.json as { data: { id: number } }).data.id
    ;(await admin.patchJson(`/api/projects/${id}`, { user_id: 2 })).assertStatus(422)
  })
})

describe('the owner rule, for every shape of column and caller', () => {
  const owner = (extra: Partial<ColumnDef> = {}): ColumnDef =>
    ({
      name: 'user_id',
      kind: 'foreignId',
      nullable: false,
      references: { table: 'users', column: 'id', onDelete: 'cascade' },
      ...extra,
    }) as ColumnDef

  test.each([
    ['a required user_id → users', [owner()], undefined, ['user_id']],
    ['a required owner_id → users', [owner({ name: 'owner_id' })], undefined, ['owner_id']],
    ['nullable: nothing failed, nothing changes', [owner({ nullable: true })], undefined, []],
    ['with a default', [owner({ default: 1 })], undefined, []],
    ['listed in fillable: the model chose the request', [owner()], ['user_id'], []],
    [
      'pointing at another table',
      [owner({ references: { table: 'teams', column: 'id', onDelete: 'cascade' } })],
      undefined,
      [],
    ],
    ['another privilege-like name', [owner({ name: 'approved_by' })], undefined, []],
    [
      'not a foreign key',
      [{ name: 'user_id', kind: 'integer', nullable: false } as ColumnDef],
      undefined,
      [],
    ],
  ])('%s', (_name, columns, fillable, expected) => {
    expect(actorOwnedColumns(columns, fillable)).toEqual(expected)
  })

  test.each([
    ['a numeric user id', { id: '7', type: 'user' }, 7],
    ['a number id', { id: 7, type: 'user' }, 7],
    [
      'a UUID',
      { id: '0b9c6f1e-1d7a-4c39-9d0e-5a3f5d1b2c3d', type: 'user' },
      '0b9c6f1e-1d7a-4c39-9d0e-5a3f5d1b2c3d',
    ],
    ['an id past 2^53 stays text', { id: '9007199254740993', type: 'user' }, '9007199254740993'],
    ['a leading zero stays text', { id: '007', type: 'user' }, '007'],
    ['a service actor', { id: '7', type: 'service' }, undefined],
    ['a system actor', { id: '7', type: 'system' }, undefined],
    ['an empty id', { id: '', type: 'user' }, undefined],
    ['an unsafe number id', { id: 2 ** 60, type: 'user' }, undefined],
    ['no id', { type: 'user' }, undefined],
    ['nobody', null, undefined],
  ])('%s', (_name, user, expected) => {
    expect(ownerValue(user)).toBe(expected)
  })
})
