/**
 * Acceptance B-14 (2026-12-15): a login without the rights a migration command needs gets the
 * exact GRANT to run, never "Unexpected error … report the bug".
 *
 * On real servers, for each refusal a new app's role really meets:
 * - PostgreSQL, the app's role without `CONNECT` → `GRANT CONNECT ON DATABASE …` (the one right
 *   the runtime role is ever offered);
 * - PostgreSQL 15+, the app's role without `CREATE` on schema `public` → no statement for it: the
 *   hint leads with `DB_MIGRATION_USERNAME` (ADR-0007: the runtime role owns and creates nothing);
 * - PostgreSQL, that owner role without `CREATE` → `GRANT USAGE, CREATE ON SCHEMA …` for it;
 * - MySQL / MariaDB, an account with no rights on the schema → the migration privileges (not
 *   `ALL PRIVILEGES`) for the account the server named.
 * Each case then runs the printed statement as the administrator and proves the same command
 * succeeds: the hint is the fix, not a guess. Skipped (with the reason) without Docker.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { DatabaseAccessError } from '../../src/database/access-errors.ts'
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
  const root = mkdtempSync(join(tmpdir(), 'sv-grants-'))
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

/** The command's failure, which must be a DatabaseAccessError the CLI renders with its GRANT. */
async function refusal(
  root: string,
  name: string,
  env: Readonly<Record<string, string>>,
): Promise<DatabaseAccessError> {
  const error: unknown = await run(root, name, env).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(DatabaseAccessError)
  const failure = toFailure(error)
  expect(failure).toMatchObject({
    code: 'database_permission_denied',
    exitCode: EXIT.DATABASE,
    unexpected: false,
  })
  // `--json` data carries the statements as a list (framework#59), the same ones the hint shows.
  expect(failure.data).toMatchObject({
    code: 'database_permission_denied',
    grants: [...(error as DatabaseAccessError).grants],
    grantsFor: (error as DatabaseAccessError).grantsFor,
  })
  const rendered = renderMessages(failure)
  expect(rendered.message).not.toMatch(/report the bug|Unexpected error/)
  // The statement to run, or (the app's own role on PostgreSQL) the owner role to set up.
  expect(rendered.message).toMatch(/GRANT|DB_MIGRATION_USERNAME/)
  return error as DatabaseAccessError
}

const secret = (): string => randomBytes(12).toString('hex')

const pgSkip = skipReason('postgres')
describe.skipIf(pgSkip !== undefined)(
  `PostgreSQL: missing GRANTs${pgSkip === undefined ? '' : ` (skipped: ${pgSkip})`}`,
  () => {
    test('no CONNECT, then no CREATE on public: each refusal prints the statement that fixes it', async () => {
      const info = serverInfo('postgres')
      if (!('url' in info)) throw new Error(info.skipped)
      const pg = await import('pg')
      const admin = async (sql: string): Promise<void> => {
        const client = new pg.default.Client({ connectionString: info.url })
        await client.connect()
        try {
          await client.query(sql)
        } finally {
          await client.end()
        }
      }
      const db = await serverDatabase('postgres')
      const database = new URL(db.url).pathname.slice(1)
      const role = `sv_app_${randomBytes(4).toString('hex')}`
      const owner = `sv_owner_${randomBytes(4).toString('hex')}`
      const password = secret()
      const ownerPassword = secret()
      await admin(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
      await admin(`CREATE ROLE "${owner}" LOGIN PASSWORD '${ownerPassword}'`)
      try {
        // A database the role may not even open (PUBLIC has CONNECT by default).
        await admin(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`)
        const url = new URL(db.url)
        url.username = role
        url.password = password
        const env = { DB_CONNECTION: 'pgsql', DB_URL: url.toString() }
        const root = project()

        const noConnect = await refusal(root, 'migrate:status', env)
        expect(noConnect.grants).toEqual([`GRANT CONNECT ON DATABASE "${database}" TO "${role}";`])
        expect(noConnect.hint).toContain('DB_MIGRATION_USERNAME')
        for (const statement of noConnect.grants) await admin(statement)

        // PostgreSQL 15+: the app's role may connect but not create tables in schema public.
        // It is never offered CREATE: the hint leads with an owner role for migrations.
        const appRole = await refusal(root, 'migrate', env)
        expect(appRole.grants).toEqual([])
        expect(appRole.hint).toMatch(
          /^Migrations need a role that owns the database: set DB_MIGRATION_USERNAME/,
        )
        expect(appRole.hint).not.toMatch(/CREATE ON SCHEMA|OWNER TO/)
        // DB_MIGRATION_USERNAME set to the app's own role is still the app's role.
        const sameRole = await refusal(root, 'migrate', {
          ...env,
          DB_MIGRATION_USERNAME: role,
          DB_MIGRATION_PASSWORD: password,
        })
        expect(sameRole.grants).toEqual([])
        expect(sameRole.message).not.toContain('the migration role')
        expect(sameRole.hint).not.toMatch(/CREATE ON SCHEMA|OWNER TO/)

        // Following it: the owner role runs migrations, and gets the statement it needs.
        await admin(`GRANT CONNECT ON DATABASE "${database}" TO "${owner}"`)
        const withOwner = {
          ...env,
          DB_MIGRATION_USERNAME: owner,
          DB_MIGRATION_PASSWORD: ownerPassword,
        }
        const noCreate = await refusal(root, 'migrate', withOwner)
        expect(noCreate.message).toContain('the migration role')
        expect(noCreate.grants).toEqual([`GRANT USAGE, CREATE ON SCHEMA "public" TO "${owner}";`])
        // The statement is run inside the app's database, where the schema lives.
        const inDatabase = new pg.default.Client({ connectionString: db.url })
        await inDatabase.connect()
        try {
          for (const statement of noCreate.grants) await inDatabase.query(statement)
        } finally {
          await inDatabase.end()
        }

        // With the printed statements run, the same command succeeds, as the owner role.
        await run(root, 'migrate', withOwner)
      } finally {
        await db.drop()
        await admin(`DROP ROLE IF EXISTS "${role}"`)
        await admin(`DROP ROLE IF EXISTS "${owner}"`)
      }
    })
  },
)

for (const engine of ['mysql', 'mariadb'] as const) {
  const skipped = skipReason(engine)
  describe.skipIf(skipped !== undefined)(
    `${engine}: missing GRANTs${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
    () => {
      test('an account without rights on the schema gets the GRANT, and it works', async () => {
        const info = serverInfo(engine)
        if (!('url' in info)) throw new Error(info.skipped)
        const mysql = await import('mysql2/promise')
        const admin = async (sql: string): Promise<void> => {
          const connection = await mysql.createConnection({ uri: info.url, connectTimeout: 60_000 })
          try {
            await connection.query(sql)
          } finally {
            await connection.end()
          }
        }
        const db = await serverDatabase(engine)
        const url = new URL(db.url)
        const database = url.pathname.slice(1)
        const user = `sv_app_${randomBytes(4).toString('hex')}`
        const password = secret()
        await admin(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`)
        try {
          url.username = user
          url.password = password
          // A new MySQL account's first sign-in without TLS needs the server's public key
          // (framework#70): allowed here because the server is a local throw-away container.
          const env = {
            DB_CONNECTION: engine,
            DB_URL: url.toString(),
            DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
          }
          const root = project()

          const denied = await refusal(root, 'migrate', env)
          // The account the server named (the host it sees, or the % this test created).
          expect(denied.grants).toHaveLength(1)
          expect(denied.grants[0]).toMatch(
            new RegExp(
              `^GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON \`${database.replace(/[_%]/g, (c) => `\\\\${c}`)}\`\\.\\* TO '${user}'@'[^']+';$`,
            ),
          )
          expect(denied.grants[0]).not.toContain('ALL PRIVILEGES')
          for (const statement of denied.grants) await admin(statement)
          await run(root, 'migrate', env)
        } finally {
          await db.drop()
          await admin(`DROP USER IF EXISTS '${user}'@'%'`)
        }
      })
    },
  )
}
