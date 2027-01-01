/**
 * The pieces the application's data layer is built from: where the `DB_*` values come from,
 * loading `.strutvane/schema.json`, the tenancy switch, and the model connection outside an app.
 * The end-to-end proof (rows over HTTP on every engine) is test/database/orm/app-database.test.ts.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { createContainer } from '../../src/core/container.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { defaultConnection, runWithConnection } from '../../src/database/db/manager.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import {
  configureOrm,
  isTenancyKnown,
  ormConfig,
  resetTenancyForTests,
} from '../../src/database/orm/config.ts'
import {
  registerRelationAllowList,
  relationAllowListVersion,
} from '../../src/database/orm/relation-allow-list.ts'
import { allTables, registeredSchema, registerSchema } from '../../src/database/schema/registry.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { Application } from '../../src/foundation/application.ts'
import { loadConfig } from '../../src/foundation/config.ts'
import {
  bindDatabase,
  configureTenancy,
  configureTenancyFromFiles,
  DatabaseConnectionToken,
  databaseEnv,
  loadRelationAllowList,
  loadSchemaSnapshot,
} from '../../src/foundation/database.ts'
import { defineConfig } from '../../src/index.ts'
import { QUEUE_TABLE_COLUMNS } from '../../src/queue/tables.ts'
import { APP_KEY } from '../app/helpers.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})
afterEach(() => {
  configureOrm({ tenancy: false })
  registerSchema({ version: 1, tables: {} })
})

function folder(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-foundation-db-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split('/'))
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

describe('databaseEnv: config/database.ts over .env, secrets from the environment', () => {
  const config = (values: Record<string, unknown>) =>
    loadConfig({ database: defineConfig(() => values) }, {})

  test('config keys map onto DB_* and win over .env', () => {
    const env = databaseEnv(
      config({
        default: 'pgsql',
        host: 'db.internal',
        port: 6543,
        database: 'app',
        username: 'web',
        socket: '',
        sslmode: 'require',
      }),
      { DB_CONNECTION: 'mysql', DB_HOST: 'localhost', DB_PASSWORD: 'from-env', DB_URL: undefined },
      'production',
    )
    expect(env).toMatchObject({
      DB_CONNECTION: 'pgsql',
      DB_HOST: 'db.internal',
      DB_PORT: '6543',
      DB_DATABASE: 'app',
      DB_USERNAME: 'web',
      DB_SSLMODE: 'require',
      DB_PASSWORD: 'from-env',
    })
    // An empty config value doesn't erase the environment's.
    expect(env['DB_SOCKET']).toBeUndefined()
  })

  test('test_database is used only with APP_ENV=testing', () => {
    const files = config({ database: 'app', test_database: 'app_test' })
    expect(databaseEnv(files, {}, 'testing')['DB_DATABASE']).toBe('app_test')
    expect(databaseEnv(files, {}, 'local')['DB_DATABASE']).toBe('app')
  })

  test('without config/database.ts the environment is used as it is', () => {
    const env = databaseEnv(loadConfig({}, {}), { DB_CONNECTION: 'sqlite' }, 'testing')
    expect(env).toEqual({ DB_CONNECTION: 'sqlite' })
  })
})

describe('bindDatabase', () => {
  test('binds a lazy connection that reads the settings only when first resolved', () => {
    const container = createContainer()
    let reads = 0
    bindDatabase(container, {
      basePath: tmpdir(),
      env: () => {
        reads += 1
        return { DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }
      },
    })
    expect(reads).toBe(0)
    const connection = container.make(DatabaseConnectionToken)
    expect(reads).toBe(1)
    expect(connection.grammar.dialect).toBe('sqlite')
  })

  test('keeps a connection bound earlier (a provider or a test double)', () => {
    const container = createContainer()
    const own = new Connection(sqliteDriver(':memory:'))
    container.value(DatabaseConnectionToken, own)
    bindDatabase(container, { basePath: tmpdir(), env: () => ({}) })
    expect(container.make(DatabaseConnectionToken)).toBe(own)
  })

  test('invalid DB_* keys fail on first use, naming the key', () => {
    const container = createContainer()
    bindDatabase(container, { basePath: tmpdir(), env: () => ({ DB_CONNECTION: 'oracle' }) })
    expect(() => container.make(DatabaseConnectionToken)).toThrow(/DB_CONNECTION|oracle/)
  })
})

describe('loadSchemaSnapshot', () => {
  test('no .strutvane/schema.json: nothing to load', () => {
    expect(loadSchemaSnapshot(folder())).toBe(false)
  })

  test('registers the snapshot for the ORM', () => {
    const root = folder({
      '.strutvane/schema.json': JSON.stringify({
        version: 1,
        tables: {
          notes: {
            name: 'notes',
            global: true,
            columns: [{ name: 'id', kind: 'id', nullable: false }],
            indexes: [],
          },
        },
      }),
    })
    expect(loadSchemaSnapshot(root)).toBe(true)
    expect(allTables()).toEqual(['notes'])
  })

  test.each([
    ['not JSON', '{'],
    ['a wrong shape', JSON.stringify({ version: 9, tables: [] })],
  ])('%s stops the boot with the fix', (_, content) => {
    const root = folder({ '.strutvane/schema.json': content })
    expect(() => loadSchemaSnapshot(root)).toThrow(
      expect.objectContaining({ code: 'invalid_schema_snapshot' }),
    )
  })
})

describe('loadRelationAllowList (RFC-0009 §1)', () => {
  afterEach(() => registerRelationAllowList(undefined))

  /** A logger that keeps what it was told. */
  function logger(): {
    readonly info: string[]
    readonly warn: string[]
    readonly sink: { info(message: string): void; warn(message: string): void }
  } {
    const info: string[] = []
    const warn: string[] = []
    return { info, warn, sink: { info: (m) => info.push(m), warn: (m) => warn.push(m) } }
  }

  test('no resources.json: the allow-list a previous boot left is cleared (fail closed)', () => {
    registerRelationAllowList([])
    expect(relationAllowListVersion()).toBeDefined()
    const log = logger()
    expect(loadRelationAllowList(folder(), log.sink)).toBe(false)
    expect(relationAllowListVersion()).toBeUndefined()
    expect(log.info).toEqual([])
  })

  test.each([
    ['not JSON', '{'],
    ['another version', JSON.stringify({ version: 2, resources: [] })],
    ['no resources array', JSON.stringify({ version: 1, resources: {} })],
    ['not an object', 'null'],
  ])('%s: not a boot error, and nothing is includable', (_, content) => {
    registerRelationAllowList([])
    const root = folder({ '.strutvane/resources.json': content })
    expect(loadRelationAllowList(root, logger().sink)).toBe(false)
    expect(relationAllowListVersion()).toBeUndefined()
  })

  test('registers the list and logs each skipped relation once, at info, with the reason', () => {
    const root = folder({
      '.strutvane/resources.json': JSON.stringify({
        version: 1,
        resources: [
          {
            table: 'products',
            model: 'Product',
            relations: [],
            skippedRelations: [
              { name: 'latestTags', reason: 'chained' },
              { name: 'audited', reason: 'shape' },
              // Malformed entries are ignored, never logged with made-up text.
              { name: 'x', reason: 'because' },
              { name: 7, reason: 'shape' },
              'latest',
            ],
          },
          { table: 'tags', relations: [], skippedRelations: [{ name: 'owner', reason: 'schema' }] },
          { table: 'orders', relations: [], skippedRelations: 'chained' },
          null,
        ],
      }),
    })
    const log = logger()
    expect(loadRelationAllowList(root, log.sink)).toBe(true)
    expect(relationAllowListVersion()).toBeDefined()
    expect(log.info).toHaveLength(3)
    expect(log.info[0]).toMatch(
      /^Product\.latestTags\(\) is not includable through the generated API: /,
    )
    expect(log.info[1]).toMatch(/^Product\.audited\(\) is not includable/)
    expect(log.info[2]).toMatch(/^A model\.owner\(\) is not includable/)
    expect(log.warn).toEqual([])
  })
})

describe('configureTenancy', () => {
  test('config/tenancy.ts turns tenancy on with its column', async () => {
    const root = folder({
      'config/tenancy.ts': "export default { enabled: true, column: 'team_id' }\n",
    })
    expect(await configureTenancy(root, loadConfig({}, {}))).toBe('team_id')
    expect(ormConfig().tenancy).toEqual({ column: 'team_id' })
  })

  test('a tenancy config in the tree wins; enabled without a column means tenant_id', async () => {
    const root = folder({ 'config/tenancy.ts': 'export default { enabled: false }\n' })
    const config = loadConfig({ tenancy: defineConfig(() => ({ enabled: true })) }, {})
    expect(await configureTenancy(root, config)).toBe('tenant_id')
  })

  test('disabled turns it off; no setting at all leaves the ORM as it is', async () => {
    configureOrm({ tenancy: { column: 'tenant_id' } })
    expect(await configureTenancy(folder(), loadConfig({}, {}))).toBe('tenant_id')
    const off = folder({ 'config/tenancy.ts': 'export default { enabled: false }\n' })
    expect(await configureTenancy(off, loadConfig({}, {}))).toBeUndefined()
    expect(ormConfig().tenancy).toBe(false)
  })
})

describe('configureTenancyFromFiles: the schema commands decide like the booted app', () => {
  /** A config tree the way `config/index.ts` exports it (a `defineConfig` has `build(env)`). */
  const treeWithTenancy = (body: string): string =>
    `export default { tenancy: { build: (env) => (${body}) } }\n`

  test("the config tree's tenancy key wins over config/tenancy.ts, built with the env", async () => {
    const root = folder({
      'config/tenancy.ts': 'export default { enabled: false }\n',
      'config/index.ts': treeWithTenancy(
        "{ enabled: env.string('TEAMS', 'off') === 'on', column: 'team_id' }",
      ),
    })
    expect(await configureTenancyFromFiles(root, { TEAMS: 'on' })).toBe('team_id')
    expect(ormConfig().tenancy).toEqual({ column: 'team_id' })
    expect(await configureTenancyFromFiles(root, { TEAMS: 'off' })).toBeUndefined()
    expect(ormConfig().tenancy).toBe(false)
  })

  test('a config tree without a tenancy key falls back to config/tenancy.ts', async () => {
    const root = folder({
      'config/index.ts': 'export default { app: { build: () => ({}) } }\n',
      'config/tenancy.ts': "export default { enabled: true, column: 'org_id' }\n",
    })
    expect(await configureTenancyFromFiles(root, {})).toBe('org_id')
  })

  test('enabled: false turns tenancy off even when it was on (no stale setting)', async () => {
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const root = folder({ 'config/tenancy.ts': 'export default { enabled: false }\n' })
    expect(await configureTenancyFromFiles(root, {})).toBeUndefined()
    expect(ormConfig().tenancy).toBe(false)
  })

  test('tenancy is known only after a decision: a file that fails to load leaves it unknown', async () => {
    resetTenancyForTests()
    const broken = folder({
      'config/tenancy.ts': "throw new Error('config/tenancy.ts is broken')\nexport default {}\n",
    })
    await expect(configureTenancyFromFiles(broken, {})).rejects.toThrow(
      'config/tenancy.ts is broken',
    )
    expect(isTenancyKnown()).toBe(false)

    const brokenTree = folder({ 'config/index.ts': "throw new Error('index is broken')\n" })
    await expect(configureTenancyFromFiles(brokenTree, {})).rejects.toThrow('index is broken')
    expect(isTenancyKnown()).toBe(false)

    expect(await configureTenancyFromFiles(folder(), {})).toBeUndefined()
    expect(isTenancyKnown()).toBe(true)
  })
})

describe('the model connection inside and outside an application', () => {
  test('runWithConnection wins over the process-wide connection, only inside', () => {
    const inside = new Connection(sqliteDriver(':memory:'))
    expect(
      runWithConnection(
        () => inside,
        () => defaultConnection(),
      ),
    ).toBe(inside)
  })

  test('querying in a provider register() (before the kernel binds it) says what to do', async () => {
    let caught: unknown
    const app = Application.configure({
      basePath: folder(),
      env: { APP_ENV: 'testing', APP_KEY },
    })
      .withProviders([
        {
          name: 'too.early',
          register: () => {
            try {
              defaultConnection()
            } catch (error) {
              caught = error
            }
          },
        },
      ])
      .create()
    await app.boot()
    expect(caught).toMatchObject({ code: 'no_connection' })
    expect(String((caught as Error).message)).toContain('boot()')
    // After boot it resolves, without opening anything.
    expect(app.run(() => defaultConnection())).toBe(app.make(DatabaseConnectionToken))
    await app.shutdown()
  })
})

describe('app.databaseEnv() (RFC-0029 §5.1)', () => {
  const app = (
    root: string,
    env: Readonly<Record<string, string>>,
    database?: Record<string, unknown>,
  ): Application =>
    Application.configure({ basePath: root, env: { APP_KEY, ...env } })
      .withConfig(database === undefined ? {} : { database: defineConfig(() => database) })
      .create()

  test('throws not_booted before boot', () => {
    expect(() => app(folder(), { APP_ENV: 'local' }).databaseEnv()).toThrow(
      expect.objectContaining({ code: 'not_booted' }),
    )
  })

  test('the values the default connection opened: config over .env, password from config', async () => {
    const root = folder()
    const booted = app(
      root,
      { APP_ENV: 'local', DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/env.sqlite' },
      { database: 'database/config.sqlite', password: 'cfg-only-password' },
    )
    await booted.boot()
    const env = booted.databaseEnv()
    expect(env['DB_DATABASE']).toBe('database/config.sqlite')
    expect(env['DB_PASSWORD']).toBe('cfg-only-password')
    expect(env['DB_CONNECTION']).toBe('sqlite')
    expect(Object.isFrozen(env)).toBe(true)
    // The same path as bindDatabase: the connection opened the file databaseEnv() names.
    mkdirSync(join(root, 'database'), { recursive: true })
    await booted.make(DatabaseConnectionToken).run(sql`SELECT 1`)
    expect(existsSync(join(root, 'database', 'config.sqlite'))).toBe(true)
    expect(existsSync(join(root, 'database', 'env.sqlite'))).toBe(false)
    await booted.shutdown()
  })

  test('APP_ENV=testing switches to the test database, as the connection does', async () => {
    const root = folder()
    const booted = app(
      root,
      { APP_ENV: 'testing', DB_CONNECTION: 'sqlite' },
      { database: 'database/app.sqlite', test_database: 'database/app_test.sqlite' },
    )
    await booted.boot()
    expect(booted.databaseEnv()['DB_DATABASE']).toBe('database/app_test.sqlite')
    mkdirSync(join(root, 'database'), { recursive: true })
    await booted.make(DatabaseConnectionToken).run(sql`SELECT 1`)
    expect(existsSync(join(root, 'database', 'app_test.sqlite'))).toBe(true)
    expect(existsSync(join(root, 'database', 'app.sqlite'))).toBe(false)
    await booted.shutdown()
  })
})

describe('boot marks the queue tables global under tenancy (hub RFC-0042 §3.4)', () => {
  /**
   * A snapshot as `migrate` wrote it before 0.6.1: the queue tables internal, not global, with
   * their real columns ({@link QUEUE_TABLE_COLUMNS}); `jobsExtra` adds columns to the jobs table.
   */
  function snapshot(jobsExtra: readonly string[] = []): string {
    const table = (name: string, columns: readonly string[]) => ({
      name,
      internal: true,
      columns: columns.map((column) => ({ name: column, kind: 'string', nullable: false })),
      indexes: [],
    })
    return JSON.stringify({
      version: 1,
      tables: {
        jobs: table('jobs', [...QUEUE_TABLE_COLUMNS.jobs, ...jobsExtra]),
        failed_jobs: table('failed_jobs', QUEUE_TABLE_COLUMNS.failed),
        work_done: table('work_done', QUEUE_TABLE_COLUMNS.completed),
      },
    })
  }

  async function boot(root: string, queue?: Readonly<Record<string, unknown>>): Promise<void> {
    const app = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_KEY },
    })
      .withConfig(queue === undefined ? {} : { queue: defineConfig(() => queue) })
      .create()
    await app.boot()
    await app.shutdown()
  }

  /** Every line the app logged to storage/logs. */
  function logged(root: string): string {
    const dir = join(root, 'storage', 'logs')
    if (!existsSync(dir)) return ''
    return readdirSync(dir)
      .map((file) => readFileSync(join(dir, file), 'utf8'))
      .join('\n')
  }

  test('an app migrated before the flag boots with its queue tables global, renamed ones included', async () => {
    const root = folder({
      '.strutvane/schema.json': snapshot(),
      'config/tenancy.ts': 'export default { enabled: true }\n',
    })
    await boot(root, { completed: { table: 'work_done' } })
    expect(registeredSchema()?.tables['jobs']?.global).toBe(true)
    expect(registeredSchema()?.tables['failed_jobs']?.global).toBe(true)
    expect(registeredSchema()?.tables['work_done']?.global).toBe(true)
    expect(logged(root)).not.toContain('queue_table_has_tenant_column')
  })

  test('a queue table with the tenant column stays scoped, and boot warns naming it and the fix', async () => {
    const root = folder({
      '.strutvane/schema.json': snapshot(['tenant_id']),
      'config/tenancy.ts': 'export default { enabled: true }\n',
    })
    await boot(root)
    expect(registeredSchema()?.tables['jobs']?.global).toBeUndefined()
    expect(registeredSchema()?.tables['failed_jobs']?.global).toBe(true)
    const log = logged(root)
    expect(log).toContain('queue_table_has_tenant_column')
    expect(log).toContain('The queue table "jobs" has a tenant column (tenant_id)')
  })
})
