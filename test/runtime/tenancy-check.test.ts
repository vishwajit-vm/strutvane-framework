/**
 * Acceptance B-01 (2026-12-15): in a teams app, `node strut migrate` refuses a table with a model
 * that tenancy can never serve (no tenant column, not `{ global: true }`), before any SQL runs.
 * It used to apply the table, print "registered: API … · UI … · menu …" for a resource that
 * answered every request with an error, and leave only a seeder warning as a clue.
 *
 * On a real project folder and SQLite: a table a pending migration creates is refused with the
 * two fixes named and nothing migrated; `migrate:fresh` / `migrate:refresh` refuse too, rollback
 * never does; a table already migrated without the column is a warning that never holds back
 * other migrations; a table without a model is a warning only; global and tenant tables pass; an
 * app without teams is never checked.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import {
  databaseSeederStub,
  factoryStub,
  registerSeederV2,
  seederStub,
} from '../../src/console/make/migration-first.ts'
import { ValidationError } from '../../src/core/index.ts'
import { Connection, configureOrm, registerSchema, sqliteDriver } from '../../src/database/index.ts'
import { TenantRequiredError } from '../../src/database/orm/errors.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { seederRetryHint } from '../../src/runtime/schema-commands.ts'
import { tenancyGapMessage } from '../../src/runtime/tenancy-check.ts'

const ENTRY = JSON.stringify(
  fileURLToPath(new URL('../../src/entries/database.ts', import.meta.url)).replace(/\\/g, '/'),
)

const dirs: string[] = []
afterAll(() => {
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, rel: string, content: string): void {
  const file = join(root, ...rel.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const create = (
  table: string,
  body: string,
  options = '',
) => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
      t.id()
${body}    }${options})
  },
  down(schema) { schema.dropIfExists('${table}') },
})
`

const model = (name: string, table: string) =>
  `import { Model } from ${ENTRY}\nexport class ${name} extends Model('${table}', { fillable: [] }) {}\n`

interface AppOptions {
  readonly teams?: boolean
  readonly migrations: Readonly<Record<string, string>>
  readonly models?: Readonly<Record<string, string>>
}

function app(options: AppOptions): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-tenancy-check-'))
  dirs.push(root)
  if (options.teams !== false)
    write(root, 'config/tenancy.ts', "export default { enabled: true, column: 'tenant_id' }\n")
  for (const [name, content] of Object.entries(options.migrations))
    write(root, `database/migrations/${name}.ts`, content)
  for (const [file, content] of Object.entries(options.models ?? {}))
    write(root, `app/models/${file}.ts`, content)
  return root
}

/** Run a command; every output line, prefixed with its kind (`warn …`, `info …`). */
async function lines(root: string, name: string, flags: CommandContextLike['flags'] = {}) {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) throw new Error(name)
  const out: string[] = []
  const ctx: CommandContextLike = {
    flags,
    appEnv: 'local',
    services: {
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite', APP_ENV: 'local' },
    },
    requireProject: () => ({ root }),
    out: {
      line: (text = '') => out.push(text),
      success: (text) => out.push(`ok ${text}`),
      info: (text) => out.push(`info ${text}`),
      warn: (text) => out.push(`warn ${text}`),
      table: () => undefined,
    },
  }
  try {
    await command.run(ctx)
  } finally {
    registerSchema({ version: 1, tables: {} })
    configureOrm({ tenancy: false })
  }
  return out
}

/** The warnings of a command run. */
const run = async (root: string, name: string, flags: CommandContextLike['flags'] = {}) =>
  (await lines(root, name, flags))
    .filter((line) => line.startsWith('warn '))
    .map((line) => line.slice('warn '.length))

const refusal = async (promise: Promise<unknown>): Promise<ValidationError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(ValidationError)
  return error as ValidationError
}

const PROJECTS = '2026_01_01_000000_create_projects_table'

describe('migrate in a teams app refuses tables tenancy cannot serve (B-01)', () => {
  test('a modelled table without the tenant column: refused before any SQL, both fixes named', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
      models: { project: model('Project', 'projects') },
    })
    const error = await refusal(run(root, 'migrate'))
    expect(error.issues).toHaveLength(1)
    const [issue] = error.issues
    expect(issue?.code).toBe('tenant_column_missing')
    expect(issue?.path).toEqual(['projects'])
    expect(issue?.message).toContain(`add t.tenant() to database/migrations/${PROJECTS}.ts`)
    expect(issue?.message).toContain('{ global: true }')
    expect(issue?.message).toContain('its API, screen and menu entry could never work')
    expect(issue?.message).toContain('Nothing was migrated.')
    // Nothing ran: no table in the database (only read to see what is pending), no generated API.
    expect(existsSync(join(root, 'routes', 'resources.gen.ts'))).toBe(false)
    const file = join(root, 'database', 'database.sqlite')
    if (existsSync(file)) {
      const connection = new Connection(sqliteDriver(file))
      try {
        const { rows } = await connection.run(
          trustedSql([
            { kind: 'text', text: "SELECT name FROM sqlite_master WHERE type = 'table'" },
          ]),
        )
        expect(rows.map((row) => row['name'])).toEqual([])
      } finally {
        await connection.close()
      }
    }
  })

  test('the same table without a model is a warning; nothing is registered for it', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
    })
    const warnings = await run(root, 'migrate')
    expect(warnings.join('\n')).toContain(
      '"projects" has no tenant_id column and is not marked global',
    )
    expect(warnings.join('\n')).not.toContain('could never work')
  })

  test('t.tenant() and { global: true } tables pass, with no warning', async () => {
    const root = app({
      migrations: {
        [PROJECTS]: create('projects', '      t.tenant()\n'),
        '2026_01_02_000000_create_countries_table': create(
          'countries',
          "      t.string('code', 2)\n",
          ', { global: true }',
        ),
      },
      models: { project: model('Project', 'projects'), country: model('Country', 'countries') },
    })
    const warnings = await run(root, 'migrate')
    expect(warnings.filter((line) => line.includes('not marked global'))).toEqual([])
  })

  test('migrate:fresh and migrate:refresh refuse too; rollback stays possible', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
    })
    // Applied while it had no model (a warning), then the model arrives.
    await run(root, 'migrate')
    write(root, 'app/models/project.ts', model('Project', 'projects'))
    // fresh and refresh run every migration again, so they refuse it.
    for (const command of ['migrate:fresh', 'migrate:refresh'])
      expect((await refusal(run(root, command))).issues[0]?.code, command).toBe(
        'tenant_column_missing',
      )
    // The way out: roll back, fix the migration, migrate again.
    await run(root, 'migrate:rollback')
    write(root, `database/migrations/${PROJECTS}.ts`, create('projects', '      t.tenant()\n'))
    await run(root, 'migrate')
  })

  test('a table already migrated without the column warns, and never holds back other migrations', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
    })
    // Migrated before it had a model (or before teams): already in the database.
    await run(root, 'migrate')
    write(root, 'app/models/project.ts', model('Project', 'projects'))
    // A new, unrelated migration (here: the very fix, adding the column) still runs.
    write(
      root,
      'database/migrations/2026_01_02_000000_create_countries_table.ts',
      create('countries', "      t.string('code', 2)\n", ', { global: true }'),
    )
    const out = await lines(root, 'migrate')
    const warnings = out.filter((line) => line.startsWith('warn ')).join('\n')
    expect(warnings).toContain('"projects" is already migrated without a tenant_id column')
    expect(warnings).toContain("schema.table('projects', (t) => { t.tenant() })")
    expect(warnings).toContain('Other migrations still run.')
    expect(out.join('\n')).toContain('Migrated 2026_01_02_000000_create_countries_table')
    // Running again: nothing pending, still only a warning.
    await run(root, 'migrate')
  })

  test('RFC-0027 Q4: an already migrated table marked global in a new migration passes, without a rollback', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
    })
    await run(root, 'migrate')
    write(root, 'app/models/project.ts', model('Project', 'projects'))
    expect((await run(root, 'migrate')).join('\n')).toContain(
      "schema.table('projects', () => {}, { global: true })",
    )
    const MARK = '2026_01_02_000000_mark_projects_global'
    const MARK_FILE = `database/migrations/${MARK}.ts`
    const mark = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) { schema.table('projects', () => {}, { global: true }) },
  down() {},
})
`
    write(root, MARK_FILE, mark)
    const out = await lines(root, 'migrate')
    expect(out.join('\n')).toContain(`Migrated ${MARK}`)
    expect(out.filter((line) => line.includes('not marked global'))).toEqual([])
    const snapshot = JSON.parse(readFileSync(join(root, '.strutvane', 'schema.json'), 'utf8')) as {
      tables: Record<string, { global?: boolean }>
    }
    expect(snapshot.tables['projects']?.global).toBe(true)
    // The mark runs no SQL, so rolling it back always works; without the file the table is as it
    // was before it (unscopable again: a warning).
    await run(root, 'migrate:rollback')
    rmSync(join(root, ...MARK_FILE.split('/')))
    expect((await run(root, 'migrate')).join('\n')).toContain('not marked global')
    // fresh runs every migration again: the create, then the mark, so it passes.
    write(root, MARK_FILE, mark)
    expect(
      (await run(root, 'migrate:fresh')).filter((line) => line.includes('not marked global')),
    ).toEqual([])
  })

  test('a new table in the same run as an existing one: only the new one is refused', async () => {
    const root = app({
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
    })
    await run(root, 'migrate')
    const TASKS = '2026_01_02_000000_create_tasks_table'
    write(
      root,
      `database/migrations/${TASKS}.ts`,
      create('tasks', "      t.string('title', 100)\n"),
    )
    write(root, 'app/models/project.ts', model('Project', 'projects'))
    write(root, 'app/models/task.ts', model('Task', 'tasks'))
    const error = await refusal(run(root, 'migrate'))
    expect(error.issues.map((issue) => issue.path)).toEqual([['tasks']])
    expect(error.issues[0]?.message).toContain(`add t.tenant() to database/migrations/${TASKS}.ts`)
  })

  test('an app without teams is never checked', async () => {
    const root = app({
      teams: false,
      migrations: { [PROJECTS]: create('projects', "      t.string('name', 100)\n") },
      models: { project: model('Project', 'projects') },
    })
    const warnings = await run(root, 'migrate')
    expect(warnings.filter((line) => line.includes('tenant'))).toEqual([])
  })

  test('the message uses the app tenant column and says when the migration file is unknown', () => {
    const text = tenancyGapMessage(
      { table: 'tasks', migration: undefined, model: false, pending: true },
      'team_id',
    )
    expect(text).toContain("add t.tenant('team_id') to its create migration")
    expect(text).toContain('"tasks" has no team_id column')
  })

  test('B-04: the generated seeder of a team table skips on migrate and seeds one team on purpose', async () => {
    const pkg = "'@strutvane/framework/database'"
    const local = (source: string): string => source.replace(pkg, ENTRY)
    const registered = registerSeederV2(
      databaseSeederStub(),
      'ProjectSeeder',
      './project.seeder.ts',
    )
    if (registered.status === 'unrecognised') throw new Error('no markers')
    const root = app({
      migrations: {
        [PROJECTS]: create(
          'projects',
          "      t.string('name', 100).nullable()\n      t.tenant()\n",
        ),
      },
      models: { project: model('Project', 'projects') },
    })
    write(root, 'database/factories/project.factory.ts', local(factoryStub('projects')))
    write(
      root,
      'database/seeders/project.seeder.ts',
      local(seederStub('projects', 4, { tenant: true })),
    )
    write(root, 'database/seeders/database.seeder.ts', local(registered.content))

    // migrate seeds in development with no team active: a skip that says what to run, no error.
    const migrated = (await lines(root, 'migrate')).join('\n')
    expect(migrated).toContain(
      'Skipped ProjectSeeder (projects rows belong to a team: run node strut db:seed --class ProjectSeeder --tenant <team id>)',
    )
    expect(migrated).not.toMatch(/failed and was rolled back|no tenant is active/)

    // Seeding one team on purpose gives its rows that team's id, and only once.
    const team = '0193a0b2-0000-7000-8000-00000000000a'
    await lines(root, 'db:seed', { class: 'ProjectSeeder', tenant: team })
    const again = (await lines(root, 'db:seed', { class: 'ProjectSeeder', tenant: team })).join(
      '\n',
    )
    expect(again).toContain('projects already has rows in this team')
    const connection = new Connection(sqliteDriver(join(root, 'database', 'database.sqlite')))
    try {
      const { rows } = await connection.run(
        trustedSql([
          {
            kind: 'text',
            text: 'SELECT tenant_id, COUNT(*) AS n FROM projects GROUP BY tenant_id',
          },
        ]),
      )
      expect(rows.map((row) => [row['tenant_id'], Number(row['n'])])).toEqual([[team, 4]])
    } finally {
      await connection.close()
    }
  })

  test('B-26: a seeder without a team on a team table says how to seed it, not "migrate again"', async () => {
    const pkg = "'@strutvane/framework/database'"
    const local = (source: string): string => source.replace(pkg, ENTRY)
    const registered = registerSeederV2(
      databaseSeederStub(),
      'ProjectSeeder',
      './project.seeder.ts',
    )
    if (registered.status === 'unrecognised') throw new Error('no markers')
    const root = app({
      migrations: {
        [PROJECTS]: create(
          'projects',
          "      t.string('name', 100).nullable()\n      t.tenant()\n",
        ),
      },
      models: { project: model('Project', 'projects') },
    })
    write(root, 'database/factories/project.factory.ts', local(factoryStub('projects')))
    // The seeder a 0.5.5 app has (or one written by hand): it calls the factory with no team.
    write(root, 'database/seeders/project.seeder.ts', local(seederStub('projects', 4)))
    write(root, 'database/seeders/database.seeder.ts', local(registered.content))

    const migrated = (await lines(root, 'migrate')).join('\n')
    expect(migrated).toContain('warn ProjectSeeder failed and was rolled back')
    // The ORM error says why the seeders' tenant-free scope does not cover model queries…
    expect(migrated).toContain('This code runs without a tenant on purpose (seeders)')
    // …and both it and the retry hint name the command that works.
    expect(migrated).toContain(
      'seed this one per tenant: node strut db:seed --class ProjectSeeder --tenant <tenant id>',
    )
    expect(migrated).not.toContain('then run node strut migrate again')
  })
})

describe('seederRetryHint and the tenant-required messages (B-26)', () => {
  test('tenant_required gets the --tenant command; anything else the usual retry', () => {
    const tenant = Object.assign(new Error('no tenant'), { code: 'tenant_required' })
    expect(seederRetryHint('ProjectSeeder', tenant)).toContain(
      'node strut db:seed --class ProjectSeeder --tenant <tenant id>',
    )
    for (const other of [new Error('boom'), 'text', null, { code: 'other' }])
      expect(seederRetryHint('PostSeeder', other)).toBe(
        'Fix it (often its factory), then run node strut migrate again or node strut db:seed --class PostSeeder.',
      )
  })

  test('the raw-SQL message no longer claims seeders cover model queries', () => {
    const raw = new TenantRequiredError('projects', 'raw').message
    expect(raw).toContain('covers hand-written SQL only')
    expect(raw).not.toContain('already run that way')
    const plain = new TenantRequiredError('projects').message
    expect(plain).not.toContain('on purpose')
    const scoped = new TenantRequiredError('projects', 'query', 'nightly report').message
    expect(scoped).toContain('(nightly report)')
    expect(scoped).toContain('runWithTenant(tenantId')
  })
})
