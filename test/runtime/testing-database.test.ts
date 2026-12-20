/**
 * `APP_ENV=testing node strut migrate` works on the TEST database, end to end through the real CLI
 * runner, on real engines (acceptance 0.3, 2026-12-05).
 *
 * The bug this guards against: the process environment said `testing`, `.env` said `local`, and
 * the database commands migrated the development database: the default connection never applied
 * `DB_TEST_DATABASE`. These tests run the command line the way `node strut` does (the runner
 * resolves APP_ENV, writes it into the process environment, the command loads `.env` without
 * overriding it) and then look at the database files and servers themselves.
 *
 * They also prove the fail-closed rule: under `APP_ENV=testing`, a database command whose test
 * database is missing, or lands on the development database anyway, changes nothing and says
 * which key to set.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, inject, test } from 'vitest'
import { commands } from '../../src/commands.ts'
import { BUILTIN_COMMANDS } from '../../src/console/commands/builtins.ts'
import type { AnyCommand } from '../../src/console/framework/command.ts'
import { runCli } from '../../src/console/framework/run.ts'
import { Connection, sqliteDriver } from '../../src/database/index.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { type ServerDatabase, serverDatabase } from '../helpers/server-database.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/**
 * The runner and the commands write into `process.env` (the runner exports the resolved APP_ENV,
 * the commands load `.env` without overriding): restore every key a test could have touched, so
 * one test's `.env` never leaks into the next.
 */
const TOUCHED = /^(APP_ENV|DB_[A-Z0-9_]*)$/
let saved: Record<string, string | undefined> = {}
beforeEach(() => {
  saved = {}
  for (const key of Object.keys(process.env)) if (TOUCHED.test(key)) saved[key] = process.env[key]
  for (const key of Object.keys(saved)) delete process.env[key]
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (TOUCHED.test(key)) delete process.env[key]
  for (const [key, value] of Object.entries(saved))
    if (value !== undefined) process.env[key] = value
})

const USERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('users', (t) => {
      t.id()
      t.string('name', 100)
      t.timestamps()
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('users') },
})
`

function write(root: string, rel: string, content: string): void {
  const file = join(root, ...rel.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** A migration-first app (a `strut.js` marks its root) with `.env` as given. */
function app(dotenv: string): string {
  // The real path: on macOS os.tmpdir() is under /var, a link to /private/var, and the commands
  // report the project's real path (`Database: sqlite:/private/var/…`).
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sv-testing-db-')))
  dirs.push(root)
  write(root, 'strut.js', '// marks the app root\n')
  write(root, 'database/migrations/2026_01_01_000000_create_users_table.ts', USERS)
  write(root, '.env', dotenv)
  return root
}

/** The CLI's built-ins, with the framework's real database commands in place of placeholders. */
const FRAMEWORK = new Set(commands.map((c) => c.name))
const BUILTINS: readonly AnyCommand[] = [
  ...BUILTIN_COMMANDS.filter((c) => !FRAMEWORK.has(c.name)),
  // The plugin loader hands contributed commands to the runner the same way (validated, then
  // used as commands): their context is a superset of CommandContextLike.
  ...commands.map((c) => c as unknown as AnyCommand),
]

/**
 * `node strut <argv>` in `root`, with `processEnv` set in the real process environment first
 * (what `APP_ENV=testing node strut migrate` does), exactly as `console/main.ts` runs it.
 */
async function strut(
  root: string,
  argv: readonly string[],
  processEnv: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  for (const [key, value] of Object.entries(processEnv)) process.env[key] = value
  let stdout = ''
  let stderr = ''
  const code = await runCli({
    argv,
    cwd: root,
    builtins: BUILTINS,
    appCommands: async () => [],
    applyEnv: (vars) => {
      for (const [key, value] of vars) process.env[key] = value
    },
    services: { env: { ...process.env }, isTTY: false },
    streams: {
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
  })
  // The next command line starts from the shell's environment again, not from what this one
  // loaded from `.env`.
  for (const key of Object.keys(process.env)) if (TOUCHED.test(key)) delete process.env[key]
  return { code, stdout, stderr }
}

/** The tables in a SQLite file; `undefined` when the file does not exist. */
async function sqliteTables(file: string): Promise<string[] | undefined> {
  if (!existsSync(file)) return undefined
  const connection = new Connection(sqliteDriver(file))
  try {
    const { rows } = await connection.run(
      trustedSql([
        {
          kind: 'text',
          text: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        },
      ]),
    )
    return rows.map((row) => String(row['name']))
  } finally {
    await connection.close()
  }
}

async function sqliteCount(file: string, table: string): Promise<number> {
  const connection = new Connection(sqliteDriver(file))
  try {
    await connection.run(
      trustedSql([{ kind: 'text', text: `INSERT INTO "${table}" ("name") VALUES ('x')` }]),
    )
    const { rows } = await connection.run(
      trustedSql([{ kind: 'text', text: `SELECT COUNT(*) AS n FROM "${table}"` }]),
    )
    return Number(rows[0]?.['n'])
  } finally {
    await connection.close()
  }
}

const SQLITE_ENV = [
  'APP_ENV=local',
  'DB_CONNECTION=sqlite',
  'DB_DATABASE=database/database.sqlite',
  '',
].join('\n')

describe('APP_ENV=testing in the process, APP_ENV=local in .env (SQLite)', () => {
  test('migrate migrates the test database and leaves the development database untouched', async () => {
    const root = app(`${SQLITE_ENV}DB_TEST_DATABASE=database/testing.sqlite\n`)
    const dev = join(root, 'database', 'database.sqlite')
    const testing = join(root, 'database', 'testing.sqlite')

    const run = await strut(root, ['migrate'], { APP_ENV: 'testing' })
    expect(run.code, run.stderr).toBe(0)
    // Progress lines (`Database: …`) go to stderr, like every CLI's.
    expect(run.stderr).toContain(`Database: sqlite:${testing}`)
    expect(await sqliteTables(testing)).toContain('users')
    expect(await sqliteTables(dev)).toBeUndefined()

    // And the other way round: without APP_ENV in the process, `.env` (local) decides.
    expect((await strut(root, ['migrate'])).code).toBe(0)
    expect(await sqliteTables(dev)).toContain('users')
  })

  test('migrate:status and migrate:fresh use the test database too', async () => {
    const root = app(`${SQLITE_ENV}DB_TEST_DATABASE=database/testing.sqlite\n`)
    const dev = join(root, 'database', 'database.sqlite')
    const testing = join(root, 'database', 'testing.sqlite')
    expect((await strut(root, ['migrate'])).code).toBe(0) // the development database, on purpose
    expect(await sqliteCount(dev, 'users')).toBe(1)

    const env = { APP_ENV: 'testing' }
    expect((await strut(root, ['migrate'], env)).code).toBe(0)
    const status = await strut(root, ['migrate:status'], env)
    expect(status.code, status.stderr).toBe(0)
    expect(status.stderr).toContain(`Database: sqlite:${testing}`)
    const fresh = await strut(root, ['migrate:fresh'], env)
    expect(fresh.code, fresh.stderr).toBe(0)
    expect(fresh.stderr).toContain(`Database: sqlite:${testing}`)
    // The development row survived migrate:fresh under testing.
    expect(await sqliteCount(dev, 'users')).toBe(2)
  })

  test('APP_ENV=testing in .env alone switches too (the bug was not only about precedence)', async () => {
    const root = app(
      [
        'APP_ENV=testing',
        'DB_CONNECTION=sqlite',
        'DB_DATABASE=database/database.sqlite',
        'DB_TEST_DATABASE=database/testing.sqlite',
        '',
      ].join('\n'),
    )
    const run = await strut(root, ['migrate'])
    expect(run.code, run.stderr).toBe(0)
    expect(await sqliteTables(join(root, 'database', 'testing.sqlite'))).toContain('users')
    expect(await sqliteTables(join(root, 'database', 'database.sqlite'))).toBeUndefined()
  })

  test('config/database.ts test_database wins over DB_TEST_DATABASE, as in the app', async () => {
    const root = app(`${SQLITE_ENV}DB_TEST_DATABASE=database/testing.sqlite\n`)
    write(
      root,
      'config/database.ts',
      "export default { test_database: 'database/config.sqlite' }\n",
    )
    const run = await strut(root, ['migrate'], { APP_ENV: 'testing' })
    expect(run.code, run.stderr).toBe(0)
    expect(await sqliteTables(join(root, 'database', 'config.sqlite'))).toContain('users')
    expect(await sqliteTables(join(root, 'database', 'testing.sqlite'))).toBeUndefined()
    expect(await sqliteTables(join(root, 'database', 'database.sqlite'))).toBeUndefined()
  })

  test('--database=<name>: its DB_<NAME>_TEST_DATABASE, or a refusal naming that key', async () => {
    const connections = "export default { connections: { reports: { driver: 'sqlite' } } }\n"
    const root = app(
      `${SQLITE_ENV}DB_TEST_DATABASE=database/testing.sqlite\nDB_REPORTS_DATABASE=database/reports.sqlite\nDB_REPORTS_TEST_DATABASE=database/reports-testing.sqlite\n`,
    )
    write(root, 'config/database.ts', connections)
    const env = { APP_ENV: 'testing' }
    const run = await strut(root, ['migrate', '--database=reports'], env)
    expect(run.code, run.stderr).toBe(0)
    expect(await sqliteTables(join(root, 'database', 'reports-testing.sqlite'))).toContain('users')
    expect(await sqliteTables(join(root, 'database', 'reports.sqlite'))).toBeUndefined()

    const bare = app(`${SQLITE_ENV}DB_REPORTS_DATABASE=database/reports.sqlite\n`)
    write(bare, 'config/database.ts', connections)
    expect((await strut(bare, ['migrate', '--database=reports'])).code).toBe(0)
    const refused = await strut(bare, ['migrate:fresh', '--database=reports', '--json'], env)
    const doc = JSON.parse(refused.stdout) as { error?: { code?: string; message?: string } }
    expect(doc.error?.code).toBe('test_database_required')
    expect(doc.error?.message).toContain('DB_REPORTS_TEST_DATABASE')
    expect(await sqliteTables(join(bare, 'database', 'reports.sqlite'))).toContain('users')

    // A connection configured only for tests has no development database to protect.
    const testOnly = app(`${SQLITE_ENV}DB_REPORTS_TEST_DATABASE=database/reports-only.sqlite\n`)
    write(testOnly, 'config/database.ts', connections)
    const fresh = await strut(testOnly, ['migrate:fresh', '--database=reports'], env)
    expect(fresh.code, fresh.stderr).toBe(0)
    expect(await sqliteTables(join(testOnly, 'database', 'reports-only.sqlite'))).toContain('users')
  })

  /** Every command, under APP_ENV=testing: `refused` fail closed; the rest must succeed with a warning. */
  async function expectGuarded(
    root: string,
    refused: readonly (readonly string[])[],
    warned: readonly (readonly string[])[],
  ): Promise<void> {
    for (const argv of refused) {
      const run = await strut(root, [...argv, '--json'], { APP_ENV: 'testing' })
      const doc = JSON.parse(run.stdout) as { error?: { code?: string; message?: string } }
      expect(doc.error?.code, argv.join(' ')).toBe('test_database_required')
      expect(doc.error?.message, argv.join(' ')).toContain('DB_TEST_DATABASE')
      expect(run.code, argv.join(' ')).not.toBe(0)
    }
    for (const argv of warned) {
      const run = await strut(root, [...argv, '--json'], { APP_ENV: 'testing' })
      const doc = JSON.parse(run.stdout) as { ok?: boolean; warnings?: unknown }
      expect(doc.ok, argv.join(' ')).toBe(true)
      expect(JSON.stringify(doc.warnings), argv.join(' ')).toContain('DB_TEST_DATABASE')
    }
  }

  const DESTRUCTIVE = [
    ['migrate:fresh'],
    ['migrate:reset'],
    ['migrate:refresh'],
    ['migrate:rollback'],
    ['migrate:rollback', '--pretend'],
  ]

  test.each([
    ['DB_TEST_DATABASE is not set', SQLITE_ENV],
    [
      'DB_TEST_DATABASE is empty',
      `${SQLITE_ENV}DB_TEST_DATABASE=
`,
    ],
  ])(
    '%s: destructive commands fail closed and change nothing; the others warn',
    async (_, dotenv) => {
      const root = app(dotenv)
      const dev = join(root, 'database', 'database.sqlite')
      expect((await strut(root, ['migrate'])).code).toBe(0)
      expect(await sqliteCount(dev, 'users')).toBe(1)
      // migrate and migrate:status use the database the app itself would use under testing (a CI
      // job may have only DB_DATABASE), and say so: never silently.
      await expectGuarded(root, DESTRUCTIVE, [['migrate'], ['migrate:status']])
      // Still exactly the development data: nothing was dropped, rolled back or re-created.
      expect(await sqliteCount(dev, 'users')).toBe(2)
    },
  )

  test.each([
    ['the development database', 'database/database.sqlite'],
    ['the development database, spelled differently', './database/../database/database.sqlite'],
    ['the development database, in other letter case', 'DATABASE/Database.SQLITE'],
  ])('DB_TEST_DATABASE is %s: every command fails closed and changes nothing', async (_, same) => {
    const root = app(`${SQLITE_ENV}DB_TEST_DATABASE=${same}
`)
    const dev = join(root, 'database', 'database.sqlite')
    expect((await strut(root, ['migrate'])).code).toBe(0)
    expect(await sqliteCount(dev, 'users')).toBe(1)
    // A test database was asked for and can't be reached: nothing runs on the development one.
    await expectGuarded(
      root,
      [...DESTRUCTIVE, ['migrate'], ['migrate', '--pretend'], ['migrate:status'], ['db:seed']],
      [],
    )
    expect(await sqliteCount(dev, 'users')).toBe(2)
  })
})

const postgres = inject('postgres')

describe.skipIf(!('url' in postgres))(
  `APP_ENV=testing in the process, APP_ENV=local in .env (PostgreSQL)${'skipped' in postgres ? `: ${postgres.skipped}` : ''}`,
  () => {
    const databases: ServerDatabase[] = []
    afterAll(async () => {
      for (const db of databases) await db.drop()
    })

    /** Whether `table` exists in the server database at `url`. */
    async function hasTable(url: string, table: string): Promise<boolean> {
      const pg = await import('pg')
      const client = new pg.default.Client({ connectionString: url })
      await client.connect()
      try {
        const { rows } = await client.query('SELECT to_regclass($1) AS t', [`public.${table}`])
        return rows[0]?.t !== null
      } finally {
        await client.end()
      }
    }

    test('migrate migrates DB_TEST_DATABASE; DB_DATABASE stays empty', async () => {
      const dev = await serverDatabase('postgres')
      const testing = await serverDatabase('postgres')
      databases.push(dev, testing)
      const devUrl = new URL(dev.url)
      const testUrl = new URL(testing.url)
      const root = app(
        [
          'APP_ENV=local',
          'DB_CONNECTION=pgsql',
          `DB_HOST=${devUrl.hostname}`,
          `DB_PORT=${devUrl.port}`,
          `DB_USERNAME=${decodeURIComponent(devUrl.username)}`,
          `DB_DATABASE=${devUrl.pathname.slice(1)}`,
          `DB_TEST_DATABASE=${testUrl.pathname.slice(1)}`,
          '',
        ].join('\n'),
      )
      // The password is the server's random one: given through the process, never in a file.
      const env = { APP_ENV: 'testing', DB_PASSWORD: decodeURIComponent(devUrl.password) }
      const run = await strut(root, ['migrate'], env)
      expect(run.code, run.stderr).toBe(0)
      expect(await hasTable(testing.url, 'users')).toBe(true)
      expect(await hasTable(dev.url, 'users')).toBe(false)
      expect(await hasTable(dev.url, 'migrations')).toBe(false)

      // A DB_MIGRATION_URL names its own (development) database and wins over DB_TEST_DATABASE
      // for the commands: they refuse rather than migrate or seed the development database.
      const env2 = { ...env, DB_MIGRATION_URL: dev.url }
      for (const argv of [['migrate'], ['db:seed'], ['migrate:fresh']]) {
        const refused = await strut(root, [...argv, '--json'], env2)
        const doc = JSON.parse(refused.stdout) as { error?: { code?: string; message?: string } }
        expect(doc.error?.code, argv.join(' ')).toBe('test_database_required')
        expect(doc.error?.message, argv.join(' ')).toContain('DB_MIGRATION_URL')
        expect(refused.stdout, 'the password never reaches the output').not.toContain(
          decodeURIComponent(devUrl.password),
        )
      }
      expect(await hasTable(dev.url, 'migrations')).toBe(false)
    })
  },
)
