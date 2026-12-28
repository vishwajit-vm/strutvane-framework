/**
 * framework#64 on real servers: a database that does not exist is told as `database_missing`
 * (exit 5) by `migrate`, `migrate:status` and `db:seed` on PostgreSQL 18, MySQL 8.4 and MariaDB
 * 11.4, with the one `CREATE DATABASE` statement in `--json` `data.statements`. The statement is
 * then run as the server's administrator, exactly as given, and the same command succeeds: proof
 * that it is valid SQL for that engine and creates exactly the database the settings name, even
 * for names full of quotes, backticks, backslashes, `;` and `--`.
 *
 * On PostgreSQL, migrations that sign in as an owner role (`DB_MIGRATION_*`) get `OWNER "role"`,
 * and that role can then run the migrations in the new database.
 *
 * Needs the run's Docker servers (`test/helpers/db-servers.ts`); skipped with the reason without
 * them. Everything created here (databases, the owner role) is dropped at the end.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { DatabaseConnectionError } from '../../src/database/connection-errors.ts'
import { serverInfo, skipReason } from '../helpers/server-database.ts'

const MIGRATION = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('notes', (t) => {
      t.id()
      t.string('title', 100)
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('notes') },
})
`

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src')).href
/** A seeder that does nothing: without one, db:seed stops before it touches the database. */
const SEEDER = `import { defineSeeder } from '${SRC}/entries/database.ts'
export default defineSeeder({
  async run() {},
})
`

const dirs: string[] = []
/** Run at the end, whatever happened: drop what this file created on the servers. */
const cleanups: (() => Promise<void>)[] = []
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-missing-'))
  dirs.push(root)
  const file = join(root, 'database', 'migrations', '2026_01_01_000000_create_notes_table.ts')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, MIGRATION)
  const seeder = join(root, 'database', 'seeders', 'database.seeder.ts')
  mkdirSync(dirname(seeder), { recursive: true })
  writeFileSync(seeder, SEEDER)
  return root
}

async function run(root: string, name: string, env: Readonly<Record<string, string>>) {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) throw new Error(name)
  const quiet = (): undefined => undefined
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'local',
    services: { env: { ...env, APP_ENV: 'local', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: { line: quiet, success: quiet, info: quiet, warn: quiet, table: quiet },
  }
  return command.run(ctx)
}

interface Missing {
  readonly message: string
  readonly hint: string
  readonly data: Record<string, unknown>
  readonly statement: string
}

/**
 * Run `name`; it must fail with `database_missing`, exit 5, one statement, and no secret in
 * anything a person or a tool would see (text, hint, `--json` envelope, `--verbose` stack).
 */
async function missing(
  root: string,
  name: string,
  env: Readonly<Record<string, string>>,
  secrets: readonly string[],
): Promise<Missing> {
  const thrown: unknown = await run(root, name, env).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(thrown, `${name}: ${String(thrown)}`).toBeInstanceOf(DatabaseConnectionError)
  const error = thrown as DatabaseConnectionError
  const result = toFailure(error)
  expect(result).toMatchObject({
    code: 'database_missing',
    exitCode: EXIT.DATABASE,
    unexpected: false,
  })
  const { message, hint } = renderMessages(result)
  if (hint === undefined) throw new Error('no hint')
  const envelope = JSON.stringify({
    ok: false,
    exitCode: result.exitCode,
    data: result.data,
    error: { code: result.code, message, hint },
  })
  const seen = [message, hint, envelope, error.message, error.stack ?? ''].join('\n')
  expect(seen).not.toMatch(/report the bug|Unexpected error|internal_error/)
  for (const secret of secrets)
    if (secret !== '') {
      expect(seen, 'a secret was shown').not.toContain(secret)
      expect(seen, 'a secret was shown').not.toContain(encodeURIComponent(secret))
    }
  const data = result.data as Record<string, unknown>
  const statements = data['statements']
  if (!Array.isArray(statements) || statements.length !== 1 || typeof statements[0] !== 'string')
    throw new Error(`expected one statement, got ${JSON.stringify(statements)}`)
  expect(hint).toContain(statements[0])
  return { message, hint, data, statement: statements[0] }
}

/** Run `sql` as the server's administrator (the admin URL of the run's container). */
async function asAdmin(engine: 'postgres' | 'mysql' | 'mariadb', sql: string): Promise<void> {
  const info = serverInfo(engine)
  if (!('url' in info)) throw new Error(info.skipped)
  if (engine === 'postgres') {
    const pg = await import('pg')
    const client = new pg.default.Client({ connectionString: info.url })
    await client.connect()
    try {
      await client.query(sql)
    } finally {
      await client.end()
    }
    return
  }
  const mysql = await import('mysql2/promise')
  const connection = await mysql.createConnection({ uri: info.url, connectTimeout: 60_000 })
  try {
    await connection.query(sql)
  } finally {
    await connection.end()
  }
}

const pgIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`
const myIdent = (name: string): string => `\`${name.replaceAll('`', '``')}\``

/** Drop `database` at the end of the file (safe if it was never created). */
function dropLater(engine: 'postgres' | 'mysql' | 'mariadb', database: string): void {
  cleanups.push(() =>
    asAdmin(
      engine,
      engine === 'postgres'
        ? `DROP DATABASE IF EXISTS ${pgIdent(database)} WITH (FORCE)`
        : `DROP DATABASE IF EXISTS ${myIdent(database)}`,
    ),
  )
}

const hex = (): string => randomBytes(4).toString('hex')

for (const engine of ['postgres', 'mysql', 'mariadb'] as const) {
  const skipped = skipReason(engine)
  describe.skipIf(skipped !== undefined)(
    `${engine}: a missing database${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    () => {
      const connection = engine === 'postgres' ? 'pgsql' : engine
      const admin = (): URL => {
        const info = serverInfo(engine)
        if (!('url' in info)) throw new Error(info.skipped)
        return new URL(info.url)
      }

      test('by keys and by URL, in migrate:status, migrate and db:seed; the statement creates it', async () => {
        const url = admin()
        const password = decodeURIComponent(url.password)
        const user = decodeURIComponent(url.username)
        // A hostile name: quotes of every kind, `;` and a comment, and on PostgreSQL a backslash
        // (MySQL gets no statement for one: some clients read it as an escape inside backticks).
        const database = engine === 'postgres' ? `sv "q";-- \\ '${hex()}` : `sv\`q";-- '${hex()}`
        dropLater(engine, database)
        const root = project()
        const keys = {
          DB_CONNECTION: connection,
          DB_HOST: url.hostname,
          DB_PORT: url.port,
          DB_DATABASE: database,
          DB_USERNAME: user,
          DB_PASSWORD: password,
        }
        const secrets = [password, url.toString()]

        const byKeys = await missing(root, 'migrate:status', keys, secrets)
        const expected =
          engine === 'postgres'
            ? `CREATE DATABASE ${pgIdent(database)};`
            : `CREATE DATABASE ${myIdent(database)} CHARACTER SET utf8mb4;`
        expect(byKeys.data).toEqual({
          code: 'database_missing',
          engine: connection,
          where: url.host,
          database,
          keys: 'DB_DATABASE',
          statements: [expected],
        })
        expect(byKeys.message).toContain(`has no database "${database}"`)
        expect(byKeys.hint).toContain('Or point DB_DATABASE in .env')

        // By URL (the name percent-encoded in the path, `;` as written: node-postgres decodes the
        // path with decodeURI, which would keep a `%3B`), and the other two commands.
        const byUrl = new URL(url.toString())
        byUrl.pathname = `/${encodeURI(database)}`
        const urlEnv = { DB_CONNECTION: connection, DB_URL: byUrl.toString() }
        for (const command of ['migrate', 'db:seed']) {
          const result = await missing(root, command, urlEnv, [...secrets, byUrl.toString()])
          expect(result.data).toMatchObject({ database, keys: 'DB_URL', statements: [expected] })
        }

        // The statement, run exactly as given by the administrator, creates exactly that database.
        await asAdmin(engine, byKeys.statement)
        await run(root, 'migrate', keys)
        await run(root, 'migrate:status', urlEnv)
        await run(root, 'db:seed', urlEnv)
      })

      if (engine === 'postgres')
        test('an owner role (DB_MIGRATION_*): OWNER, and the role then migrates it', async () => {
          const url = admin()
          const password = decodeURIComponent(url.password)
          const owner = `sv_owner_${hex()}`
          const ownerPassword = `Pw-${randomBytes(9).toString('hex')}`
          const database = `sv_owned_${hex()}`
          await asAdmin(
            engine,
            `CREATE ROLE ${pgIdent(owner)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${ownerPassword}'`,
          )
          // Cleanups run last-in first-out: the database (registered next) goes first, then the role.
          cleanups.push(() => asAdmin(engine, `DROP ROLE IF EXISTS ${pgIdent(owner)}`))
          dropLater(engine, database)
          const root = project()
          const env = {
            DB_CONNECTION: 'pgsql',
            DB_HOST: url.hostname,
            DB_PORT: url.port,
            DB_DATABASE: database,
            DB_USERNAME: decodeURIComponent(url.username),
            DB_PASSWORD: password,
            DB_MIGRATION_USERNAME: owner,
            DB_MIGRATION_PASSWORD: ownerPassword,
          }
          const result = await missing(root, 'migrate', env, [password, ownerPassword])
          expect(result.statement).toBe(
            `CREATE DATABASE ${pgIdent(database)} OWNER ${pgIdent(owner)};`,
          )
          expect(result.data).toMatchObject({ database, keys: 'DB_DATABASE' })
          await asAdmin(engine, result.statement)
          // The owner role, which can't create databases, now creates the tables in its own one.
          await run(root, 'migrate', env)
        })
    },
  )
}
