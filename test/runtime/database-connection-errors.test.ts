/**
 * framework#60 on real engines: a database that can't be reached and a refused login are told as
 * `database_unreachable` / `database_login_failed` (exit 5) by `migrate`, `migrate:status` and
 * `db:seed`, never "Unexpected error … report the bug", and nothing the CLI prints or returns
 * holds a password, `DB_URL` or a connection string.
 *
 * - **Unreachable** (every engine, no Docker needed): PostgreSQL and MySQL/MariaDB on a port of
 *   this machine that nothing listens on, by `DB_HOST`/`DB_PORT`, by `DB_URL` and (PostgreSQL)
 *   by `localhost`, where Node tries `::1` and `127.0.0.1` and reports an `AggregateError`;
 *   SQLite with a missing folder, a folder as the file, and a file that is not a database.
 * - **Refused login** (the run's Docker servers; skipped with the reason without them): a wrong
 *   password for the server's real account, by URL, by keys and by `DB_MIGRATION_*`.
 * - **MySQL sign-in without TLS** (framework#70, RFC-0007 amendment 1): a new MySQL 8.4 account
 *   (default `caching_sha2_password`, nothing cached, no TLS) is `database_public_key_required`
 *   without an opt-in, and signs in with `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`, a pinned
 *   `DB_SERVER_PUBLIC_KEY` or `DB_SSLMODE=require`; a wrong pinned key is a refused login. A new
 *   MariaDB account needs none of it.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { DatabaseConnectionError } from '../../src/database/connection-errors.ts'
import { serverDatabase, serverInfo, skipReason } from '../helpers/server-database.ts'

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

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-connect-'))
  dirs.push(root)
  const file = join(root, 'database', 'migrations', '2026_01_01_000000_create_notes_table.ts')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, MIGRATION)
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

/** A port on 127.0.0.1 that nothing listens on (it was free a moment ago). */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

/**
 * Run `name`; it must fail with `code`, rendered by the CLI with exit 5 and no secret anywhere
 * in what a person or a tool would see (text, hint, `--json` envelope, `--verbose` stack).
 */
async function failure(
  root: string,
  name: string,
  env: Readonly<Record<string, string>>,
  code: 'database_unreachable' | 'database_login_failed' | 'database_public_key_required',
  secrets: readonly string[],
): Promise<{ error: DatabaseConnectionError; message: string; hint: string; data: unknown }> {
  const thrown: unknown = await run(root, name, env).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(thrown, `${name}: ${String(thrown)}`).toBeInstanceOf(DatabaseConnectionError)
  const error = thrown as DatabaseConnectionError
  const result = toFailure(error)
  expect(result).toMatchObject({ code, exitCode: EXIT.DATABASE, unexpected: false })
  const { message, hint } = renderMessages(result)
  if (hint === undefined) throw new Error('no hint')
  // What `--json` prints: the envelope the runner builds from the same failure.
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
  return { error, message, hint, data: result.data }
}

const secret = (): string => `Pw-${randomBytes(9).toString('hex')}`

describe('unreachable servers (a closed port on this machine)', () => {
  for (const engine of ['pgsql', 'mysql', 'mariadb'] as const) {
    test(`${engine}: by DB_HOST / DB_PORT, by DB_URL, and through migrate`, async () => {
      const port = await closedPort()
      const password = secret()
      const root = project()
      const keys = {
        DB_CONNECTION: engine,
        DB_HOST: '127.0.0.1',
        DB_PORT: String(port),
        DB_DATABASE: 'crm',
        DB_USERNAME: 'crm_app',
        DB_PASSWORD: password,
      }
      const byKeys = await failure(root, 'migrate:status', keys, 'database_unreachable', [password])
      expect(byKeys.data).toEqual({
        code: 'database_unreachable',
        engine,
        where: `127.0.0.1:${port}`,
        keys: 'DB_HOST / DB_PORT',
      })
      expect(byKeys.message).toMatch(new RegExp(`at 127\\.0\\.0\\.1:${port}: .*ECONNREFUSED`))
      expect(byKeys.hint).toContain('DB_HOST / DB_PORT in .env')

      const scheme = engine === 'pgsql' ? 'postgres' : 'mysql'
      const url = `${scheme}://crm_app:${encodeURIComponent(password)}@127.0.0.1:${port}/crm` // trufflehog:ignore
      const byUrl = await failure(
        root,
        'migrate',
        { DB_CONNECTION: engine, DB_URL: url },
        'database_unreachable',
        [password, url],
      )
      expect(byUrl.data).toMatchObject({ where: `127.0.0.1:${port}`, keys: 'DB_URL' })
    })
  }

  test('pgsql: localhost (an AggregateError over ::1 and 127.0.0.1) still names the cause', async () => {
    const port = await closedPort()
    const { message } = await failure(
      project(),
      'migrate:status',
      { DB_CONNECTION: 'pgsql', DB_HOST: 'localhost', DB_PORT: String(port), DB_PASSWORD: 'x1' },
      'database_unreachable',
      ['x1'],
    )
    expect(message).toMatch(
      new RegExp(`^Could not reach the PostgreSQL server at localhost:${port}: .+`),
    )
    expect(message).toContain('ECONNREFUSED')
  })

  test('mysql: db:seed too (it opens its own connection)', async () => {
    const port = await closedPort()
    await failure(
      project(),
      'db:seed',
      { DB_CONNECTION: 'mysql', DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_PASSWORD: 'x2' },
      'database_unreachable',
      ['x2'],
    )
  })
})

describe('SQLite: a file that cannot be used', () => {
  // db:seed opens the file before it looks for seeders, so it meets a file SQLite can't open. A
  // file that opens but is not a database fails only at the first query, and this bare project's
  // db:seed stops before that on its missing database.seeder.ts.
  const all = ['migrate:status', 'migrate', 'db:seed']
  const sqliteCases: readonly [string, (root: string) => string, readonly string[]][] = [
    ['its folder does not exist', (root) => join(root, 'no-such-folder', 'app.sqlite'), all],
    ['the path is a folder', (root) => join(root, 'database'), all],
    [
      'the file is not a SQLite database',
      (root) => {
        const file = join(root, 'database', 'notes.txt')
        writeFileSync(file, 'plain text, not a SQLite database: '.repeat(20))
        return file
      },
      ['migrate:status', 'migrate'],
    ],
  ]
  for (const [name, file, commandNames] of sqliteCases)
    test(`${name}: database_unreachable in ${commandNames.join(', ')}`, async () => {
      const root = project()
      const env = { DB_CONNECTION: 'sqlite', DB_DATABASE: file(root) }
      for (const command of commandNames) {
        const { error, message, hint, data } = await failure(
          root,
          command,
          env,
          'database_unreachable',
          [],
        )
        expect(error.engine).toBe('sqlite')
        expect(message).toMatch(/^Could not open the SQLite database .+: /)
        expect(hint).toMatch(/^Check DB_DATABASE in \.env/)
        expect(data).toMatchObject({ engine: 'sqlite', keys: 'DB_DATABASE' })
      }
    })

  test('a missing file in an existing folder is still created (unchanged)', async () => {
    const root = project()
    await run(root, 'migrate', { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/new.sqlite' })
  })
})

for (const engine of ['postgres', 'mysql', 'mariadb'] as const) {
  const skipped = skipReason(engine)
  describe.skipIf(skipped !== undefined)(
    `${engine}: a refused login${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    () => {
      test('a wrong password, by URL, by keys and by DB_MIGRATION_*', async () => {
        const info = serverInfo(engine)
        if (!('url' in info)) throw new Error(info.skipped)
        const admin = new URL(info.url)
        const realPassword = decodeURIComponent(admin.password)
        const wrong = secret()
        const connection = engine === 'postgres' ? 'pgsql' : engine
        const database = engine === 'postgres' ? 'postgres' : 'mysql'
        const user = decodeURIComponent(admin.username)
        const root = project()
        const secrets = [wrong, realPassword, info.url]
        // On MySQL 8 a wrong password always takes the full sign-in, which needs the server's
        // public key without TLS (framework#70): allowed here, a local throw-away server, so the
        // server's refusal is what is tested. Without it see mysql-public-key.test.ts.
        const optIn = engine === 'postgres' ? {} : { DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' }

        const url = new URL(info.url)
        url.password = encodeURIComponent(wrong)
        url.pathname = `/${database}`
        const byUrl = await failure(
          root,
          'migrate:status',
          { DB_CONNECTION: connection, DB_URL: url.toString(), ...optIn },
          'database_login_failed',
          [...secrets, url.toString()],
        )
        expect(byUrl.data).toEqual({
          code: 'database_login_failed',
          engine: connection,
          where: admin.host,
          user,
          keys: 'DB_URL',
        })
        expect(byUrl.message).toContain(`refused the login for user "${user}"`)
        // Only the driver's code, never its text (it can quote what was sent).
        expect(byUrl.message).toMatch(
          /: (?:28P01|ER_ACCESS_DENIED_ERROR \(errno 1045\)) \(driver message not shown\)$/,
        )

        const keys = {
          DB_CONNECTION: connection,
          DB_HOST: admin.hostname,
          DB_PORT: admin.port,
          DB_DATABASE: database,
          DB_USERNAME: user,
          DB_PASSWORD: wrong,
          ...optIn,
        }
        const byKeys = await failure(root, 'migrate', keys, 'database_login_failed', secrets)
        expect(byKeys.hint).toContain('DB_USERNAME / DB_PASSWORD in .env')

        // The app's own login is right; the migration login is the one refused.
        const byMigration = await failure(
          root,
          'migrate:status',
          {
            ...keys,
            DB_PASSWORD: realPassword,
            DB_MIGRATION_USERNAME: user,
            DB_MIGRATION_PASSWORD: wrong,
          },
          'database_login_failed',
          secrets,
        )
        expect(byMigration.hint).toContain('DB_MIGRATION_USERNAME / DB_MIGRATION_PASSWORD in .env')
      })
    },
  )
}

/**
 * A new account with every right on a new database: its first sign-in is a full one (the server
 * has nothing cached for it), which on MySQL 8 without TLS needs the server's public key.
 */
async function freshAccount(engine: 'mysql' | 'mariadb'): Promise<{
  readonly url: URL
  readonly password: string
  readonly admin: (sql: string) => Promise<unknown>
  drop(): Promise<void>
}> {
  const info = serverInfo(engine)
  if (!('url' in info)) throw new Error(info.skipped)
  const mysql = await import('mysql2/promise')
  // The admin connection signs in as root on a local throw-away server: retrieval is safe here.
  const admin = async (sql: string): Promise<unknown> => {
    const connection = await mysql.createConnection({
      uri: info.url,
      connectTimeout: 60_000,
      allowPublicKeyRetrieval: true,
    })
    try {
      const [rows] = await connection.query(sql)
      return rows
    } finally {
      await connection.end()
    }
  }
  const db = await serverDatabase(engine)
  const url = new URL(db.url)
  const database = url.pathname.slice(1)
  const user = `sv_pk_${randomBytes(4).toString('hex')}`
  const password = secret()
  await admin(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`)
  await admin(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO '${user}'@'%'`)
  url.username = user
  url.password = password
  return {
    url,
    password,
    admin,
    async drop() {
      await db.drop()
      await admin(`DROP USER IF EXISTS '${user}'@'%'`)
    },
  }
}

{
  const skipped = skipReason('mysql')
  describe.skipIf(skipped !== undefined)(
    `mysql: a sign-in without TLS that needs the server's public key${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    () => {
      test('no opt-in: database_public_key_required with the three fixes, even for a wrong password', async () => {
        const account = await freshAccount('mysql')
        try {
          const root = project()
          const info = serverInfo('mysql')
          const secrets = [account.password, account.url.toString(), 'url' in info ? info.url : '']
          const env = { DB_CONNECTION: 'mysql', DB_URL: account.url.toString() }
          const refused = await failure(
            root,
            'migrate',
            env,
            'database_public_key_required',
            secrets,
          )
          expect(refused.data).toEqual({
            code: 'database_public_key_required',
            engine: 'mysql',
            where: account.url.host,
            user: decodeURIComponent(account.url.username),
            keys: 'DB_SSLMODE / DB_SERVER_PUBLIC_KEY / DB_ALLOW_PUBLIC_KEY_RETRIEVAL',
          })
          expect(refused.message).toMatch(
            /needs its RSA public key to sign in user "sv_pk_[0-9a-f]+", and the connection has no TLS: PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED \(driver message not shown\)$/,
          )
          for (const fix of [
            'DB_SSLMODE=require',
            'DB_SERVER_PUBLIC_KEY',
            'DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true',
          ])
            expect(refused.hint).toContain(fix)

          // A wrong password takes the full sign-in too, so it gets the same answer.
          const wrong = new URL(account.url)
          wrong.password = secret()
          await failure(
            root,
            'migrate:status',
            { DB_CONNECTION: 'mysql', DB_URL: wrong.toString() },
            'database_public_key_required',
            [...secrets, wrong.toString(), decodeURIComponent(wrong.password)],
          )
        } finally {
          await account.drop()
        }
      })

      test('DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true signs in', async () => {
        const account = await freshAccount('mysql')
        try {
          await run(project(), 'migrate', {
            DB_CONNECTION: 'mysql',
            DB_URL: account.url.toString(),
            DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
          })
        } finally {
          await account.drop()
        }
      })

      test('a pinned DB_SERVER_PUBLIC_KEY signs in; a wrong pinned key is a refused login', async () => {
        const account = await freshAccount('mysql')
        const other = await freshAccount('mysql')
        try {
          const rows = (await account.admin(
            "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'",
          )) as readonly { readonly Value: string }[]
          const pem = rows[0]?.Value ?? ''
          expect(pem).toContain('-----BEGIN PUBLIC KEY-----')
          const root = project()
          writeFileSync(join(root, 'mysql-public.pem'), pem)
          await run(root, 'migrate', {
            DB_CONNECTION: 'mysql',
            DB_URL: account.url.toString(),
            DB_SERVER_PUBLIC_KEY: 'mysql-public.pem',
          })

          // Another server's key: the server can't read the password, so it refuses the login.
          const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
          const wrongRoot = project()
          writeFileSync(
            join(wrongRoot, 'wrong.pem'),
            publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          )
          const info = serverInfo('mysql')
          const refused = await failure(
            wrongRoot,
            'migrate:status',
            {
              DB_CONNECTION: 'mysql',
              DB_URL: other.url.toString(),
              DB_SERVER_PUBLIC_KEY: 'wrong.pem',
            },
            'database_login_failed',
            [other.password, other.url.toString(), 'url' in info ? info.url : ''],
          )
          // The hint also says to check that the pinned key still matches the server.
          expect(refused.hint).toContain('DB_SERVER_PUBLIC_KEY')
        } finally {
          await account.drop()
          await other.drop()
        }
      })

      test('DB_SSLMODE=require signs in (MySQL 8 offers TLS with its own certificate)', async () => {
        const account = await freshAccount('mysql')
        try {
          await run(project(), 'migrate', {
            DB_CONNECTION: 'mysql',
            DB_URL: account.url.toString(),
            DB_SSLMODE: 'require',
          })
        } finally {
          await account.drop()
        }
      })
    },
  )
}

{
  const skipped = skipReason('mariadb')
  describe.skipIf(skipped !== undefined)(
    `mariadb: a new account signs in without TLS and without a public key${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    () => {
      test('no opt-in needed (MariaDB does not ask for the key by default)', async () => {
        const account = await freshAccount('mariadb')
        try {
          await run(project(), 'migrate', {
            DB_CONNECTION: 'mariadb',
            DB_URL: account.url.toString(),
          })
        } finally {
          await account.drop()
        }
      })
    },
  )
}
