/**
 * Connection safety on a real PostgreSQL server (CONSISTENCY #132, ADR-0007 rule 4), end to end:
 * `node strut migrate` as the owner role, then an `Application` that runs as a role that owns
 * nothing.
 *
 * What is proven, for the default connection and for an extra (`DB_REPORTS_*`) one:
 * - with `DB_MIGRATION_URL` (`DB_REPORTS_MIGRATION_URL`) the tables belong to the owner role and
 *   the runtime role owns nothing; production then runs with the runtime role;
 * - production refuses a runtime role that is a superuser, has `BYPASSRLS` or owns the tenant
 *   tables (`privileged_database_role`) on its first query, unless
 *   `DB_UNSAFE_PRIVILEGED_ROLE=true` accepts it; elsewhere the same role works and is logged;
 * - `tenancyAudit` finds tenant tables by the app's column (`team_id`, not only `tenant_id`);
 * - `security:check` reports TLS, the role and tenancy per connection;
 * - plaintext to this machine (`DB_SSLMODE=disable`, the local Docker setup) works in production.
 *
 * Every role and database here is created for this file with a random name and dropped after.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { securityFindings } from '../../../src/console/commands/app/security-check.ts'
import { LoggerToken } from '../../../src/core/tokens.ts'
import { databaseSettings, openDatabase } from '../../../src/database/config.ts'
import { configureOrm, db, registerSchema, sql } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import { BootError } from '../../../src/foundation/boot-error.ts'
import { defineConfig } from '../../../src/foundation/config.ts'
import { auditConnection, tenancyAudit } from '../../../src/migrations/rls.ts'
import { APP_KEY, MemoryLogger } from '../../app/helpers.ts'
import {
  type ServerDatabase,
  serverDatabase,
  serverInfo,
  skipReason,
} from '../../helpers/server-database.ts'

const skipped = skipReason('postgres')
const title = (text: string): string =>
  skipped === undefined ? text : `${text} (skipped: ${skipped})`

const PROJECTS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('projects', (t) => {
      t.id()
      t.tenant('team_id')
      t.string('name', 50)
    })
  },
  down(schema) { schema.dropIfExists('projects') },
})
`

const folders: string[] = []
const suffix = randomBytes(4).toString('hex')
/** The roles of this file: the owner, the runtime role, and one with BYPASSRLS. */
const ROLES = {
  owner: `sv_owner_${suffix}`,
  app: `sv_app_${suffix}`,
  bypass: `sv_bypass_${suffix}`,
  /** A plain role that is a member of the BYPASSRLS one (it can SET ROLE to it). */
  member: `sv_member_${suffix}`,
} as const
const PASSWORD = randomBytes(12).toString('hex')

let main: ServerDatabase | undefined
let reports: ServerDatabase | undefined

/** Run SQL as the server's superuser, on the database of `url`. */
async function admin(url: string, ...statements: readonly string[]): Promise<pg.QueryResult[]> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const results: pg.QueryResult[] = []
    for (const statement of statements) results.push(await client.query(statement))
    return results
  } finally {
    await client.end()
  }
}

/** `url` with another user (and this file's password); the superuser's own URL for `postgres`. */
function as(url: string, role: string | undefined): string {
  if (role === undefined) return url
  const parsed = new URL(url)
  parsed.username = role
  parsed.password = PASSWORD
  return parsed.toString()
}

/**
 * What a DBA does once per database: the owner may create tables, and what it creates is
 * readable and writable (not alterable) by the runtime roles.
 */
async function prepareDatabase(url: string): Promise<void> {
  const runtime = `${ROLES.app}, ${ROLES.bypass}`
  await admin(
    url,
    `GRANT CREATE, USAGE ON SCHEMA public TO ${ROLES.owner}`,
    `GRANT USAGE ON SCHEMA public TO ${runtime}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${ROLES.owner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtime}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${ROLES.owner} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${runtime}`,
  )
}

beforeAll(async () => {
  if (skipped !== undefined) return
  const info = serverInfo('postgres')
  if (!('url' in info)) return
  await admin(
    info.url,
    `CREATE ROLE ${ROLES.owner} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}'`,
    `CREATE ROLE ${ROLES.app} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}'`,
    `CREATE ROLE ${ROLES.bypass} LOGIN NOSUPERUSER BYPASSRLS PASSWORD '${PASSWORD}'`,
    `CREATE ROLE ${ROLES.member} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}'`,
    `GRANT ${ROLES.bypass} TO ${ROLES.member}`,
  )
  main = await serverDatabase('postgres')
  reports = await serverDatabase('postgres')
  await prepareDatabase(main.url)
  await prepareDatabase(reports.url)
})

afterAll(async () => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  if (skipped !== undefined) return
  await main?.drop()
  await reports?.drop()
  const info = serverInfo('postgres')
  if ('url' in info) await admin(info.url, `DROP ROLE IF EXISTS ${Object.values(ROLES).join(', ')}`)
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** An app folder: one team-scoped migration, tenancy on `team_id`, a `reports` connection. */
function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-app-safety-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_projects_table.ts', PROJECTS)
  write(root, 'config/tenancy.ts', `export default { enabled: true, column: 'team_id' }\n`)
  write(
    root,
    'config/database.ts',
    `export default { build: () => ({ connections: { reports: { driver: 'pgsql' } } }) }\n`,
  )
  return root
}

const quietOut: CommandContextLike['out'] = {
  line: () => undefined,
  success: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  table: () => undefined,
}

/** Run a `node strut` command on the folder in production, as the CLI does. */
async function strut(
  name: string,
  root: string,
  env: Readonly<Record<string, string>>,
  flags: Readonly<Record<string, string | boolean>> = {},
): Promise<unknown> {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) throw new Error(`no ${name} command`)
  try {
    return await command.run({
      flags: { force: true, ...flags },
      appEnv: 'production',
      services: {
        env: { ...env, APP_ENV: 'production', DB_MIGRATION_REPLAY_TIMEOUT: '2min' },
      },
      requireProject: () => ({ root }),
      out: quietOut,
    })
  } finally {
    // Forget what the command told the ORM: the application loads the schema itself.
    registerSchema({ version: 1, tables: {} })
    configureOrm({ tenancy: false })
  }
}

/** An application on `root` with `env`, its log in memory. */
function application(
  root: string,
  env: Readonly<Record<string, string>>,
): { readonly app: Application; readonly logger: MemoryLogger } {
  const app = Application.configure({ basePath: root, env: { APP_KEY, ...env } })
    .withConfig({
      app: defineConfig((reader) => ({
        env: reader.string('APP_ENV', 'production'),
        url: reader.string('APP_URL', 'https://blog.example.com'),
        key: reader.string('APP_KEY'),
      })),
      database: defineConfig(() => ({
        default: 'pgsql',
        connections: { reports: { driver: 'pgsql' } },
      })),
    })
    .create()
  const logger = new MemoryLogger()
  app.container.value(LoggerToken, logger)
  return { app, logger }
}

/** The first query on a connection of a booted app: what it throws, or `undefined`. */
async function firstQuery(app: Application, connection?: string): Promise<unknown> {
  await app.boot()
  return app.run(async () => {
    try {
      await db.connection(connection).run(sql`SELECT 1 AS one`)
      return undefined
    } catch (error) {
      return error
    }
  })
}

/** The tables in `public` that `role` owns or could become the owner of. */
async function ownedBy(url: string, role: string): Promise<string[]> {
  const [result] = await admin(
    url,
    `SELECT c.relname FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S')
        AND pg_catalog.pg_has_role('${role}', c.relowner, 'MEMBER')
      ORDER BY 1`,
  )
  return (result?.rows ?? []).map((row: { relname: string }) => row.relname)
}

/** The env of an app whose default connection runs as `role` (the superuser without one). */
function runtimeEnv(appEnv: string, role: string | undefined): Record<string, string> {
  if (main === undefined) throw new Error('no database')
  return {
    APP_ENV: appEnv,
    DB_CONNECTION: 'pgsql',
    DB_URL: as(main.url, role),
    // The local Docker setup: plaintext to this machine, accepted even in production.
    DB_SSLMODE: 'disable',
  }
}

describe.skipIf(skipped !== undefined)('PostgreSQL runtime role', () => {
  let root = ''

  beforeAll(async () => {
    if (main === undefined || reports === undefined) throw new Error('no database')
    root = appFolder()
    await strut('migrate', root, {
      DB_CONNECTION: 'pgsql',
      DB_URL: as(main.url, ROLES.app),
      DB_MIGRATION_URL: as(main.url, ROLES.owner),
    })
    await strut(
      'migrate',
      root,
      {
        DB_REPORTS_URL: as(reports.url, ROLES.app),
        DB_REPORTS_MIGRATION_URL: as(reports.url, ROLES.owner),
      },
      { database: 'reports' },
    )
  })

  test(title('migrate runs as the owner: the runtime role owns nothing'), async () => {
    if (main === undefined || reports === undefined) throw new Error('no database')
    for (const url of [main.url, reports.url]) {
      expect(await ownedBy(url, ROLES.owner)).toEqual(
        expect.arrayContaining(['migrations', 'projects']),
      )
      expect(await ownedBy(url, ROLES.app)).toEqual([])
    }
    const [forced] = await admin(
      main.url,
      `SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE relname = 'projects'`,
    )
    expect(forced?.rows).toEqual([{ enabled: true, forced: true }])
  })

  test(title('production runs as the runtime role, on both connections'), async () => {
    if (reports === undefined) throw new Error('no database')
    const { app, logger } = application(root, {
      ...runtimeEnv('production', ROLES.app),
      DB_REPORTS_URL: as(reports.url, ROLES.app),
    })
    try {
      expect(await firstQuery(app)).toBeUndefined()
      expect(await firstQuery(app, 'reports')).toBeUndefined()
      expect(logger.messages('warn')).toEqual([])
    } finally {
      await app.shutdown()
    }
  })

  test.each([
    ['the superuser', undefined, 'is a superuser'],
    ['a BYPASSRLS role', ROLES.bypass, 'has BYPASSRLS'],
    ['the owner', ROLES.owner, 'owns the tenant table projects'],
    ['a member of a BYPASSRLS role', ROLES.member, `can SET ROLE to ${ROLES.bypass}`],
  ] as const)(
    title('production refuses %s; elsewhere it is logged'),
    async (_what, role, reason) => {
      const production = application(root, runtimeEnv('production', role))
      try {
        const error = await firstQuery(production.app)
        expect(error).toBeInstanceOf(BootError)
        expect((error as BootError).code).toBe('privileged_database_role')
        expect((error as BootError).message).toContain(reason)
        expect((error as BootError).hint).toContain('DB_UNSAFE_PRIVILEGED_ROLE=true')
        // Still refused on the next query: nothing unchecked is cached.
        expect(await firstQuery(production.app)).toBeInstanceOf(BootError)
      } finally {
        await production.app.shutdown()
      }

      const local = application(root, runtimeEnv('local', role))
      try {
        expect(await firstQuery(local.app)).toBeUndefined()
        const warnings = local.logger.messages('warn')
        expect(warnings).toEqual([expect.stringContaining(reason)])
        expect(warnings[0]).toContain('Production would refuse it')
      } finally {
        await local.app.shutdown()
      }

      const accepted = application(root, {
        ...runtimeEnv('production', role),
        DB_UNSAFE_PRIVILEGED_ROLE: 'true',
      })
      try {
        expect(await firstQuery(accepted.app)).toBeUndefined()
        expect(accepted.logger.messages('warn')).toEqual([
          expect.stringContaining('Accepted with DB_UNSAFE_PRIVILEGED_ROLE'),
        ])
      } finally {
        await accepted.app.shutdown()
      }
    },
  )

  test(title('an extra connection gets the same check, naming its own keys'), async () => {
    if (reports === undefined) throw new Error('no database')
    const { app } = application(root, {
      ...runtimeEnv('production', ROLES.app),
      DB_REPORTS_URL: as(reports.url, ROLES.owner),
    })
    try {
      expect(await firstQuery(app)).toBeUndefined()
      const error = await firstQuery(app, 'reports')
      expect((error as BootError).code).toBe('privileged_database_role')
      expect((error as BootError).message).toContain('"reports" database connection')
      expect((error as BootError).hint).toContain('DB_REPORTS_MIGRATION_URL')
      expect((error as BootError).hint).toContain('DB_REPORTS_UNSAFE_PRIVILEGED_ROLE=true')
    } finally {
      await app.shutdown()
    }
  })

  test(title('tenancyAudit uses the configured tenant column (team_id)'), async () => {
    if (main === undefined) throw new Error('no database')
    const audit = async (role: string, column?: string): Promise<unknown> => {
      const connection = await openDatabase(
        databaseSettings({ APP_ENV: 'local', DB_URL: as(main?.url ?? '', role) }, root),
      )
      try {
        return await tenancyAudit(
          auditConnection(connection),
          column === undefined ? {} : { column },
        )
      } finally {
        await connection.close()
      }
    }
    expect(await audit(ROLES.app, 'team_id')).toEqual([])
    expect(await audit(ROLES.owner, 'team_id')).toEqual([
      { table: 'projects', problem: 'role-owns-table' },
    ])
    // The old fixed column finds no tenant table at all here.
    expect(await audit(ROLES.owner)).toEqual([])
    await admin(main.url, 'ALTER TABLE projects NO FORCE ROW LEVEL SECURITY')
    try {
      expect(await audit(ROLES.app, 'team_id')).toEqual([
        { table: 'projects', problem: 'rls-not-forced' },
      ])
    } finally {
      await admin(main.url, 'ALTER TABLE projects FORCE ROW LEVEL SECURITY')
    }
  })

  test(title('security:check reports TLS, the role and tenancy per connection'), async () => {
    if (reports === undefined) throw new Error('no database')
    const check = async (role: string | undefined): Promise<Record<string, string>> => {
      const { app } = application(root, {
        ...runtimeEnv('production', role),
        DB_MIGRATION_URL: as(main?.url ?? '', ROLES.owner),
        DB_REPORTS_URL: as(reports?.url ?? '', ROLES.app),
      })
      try {
        const findings = await securityFindings(app)
        return Object.fromEntries(
          findings
            .filter((finding) => /^(database|tenancy)/.test(finding.check))
            .map((finding) => [finding.check, finding.status]),
        )
      } finally {
        await app.shutdown()
      }
    }
    expect(await check(ROLES.app)).toEqual({
      'database-tls:default': 'pass',
      'database-migration-tls:default': 'pass',
      'database-role:default': 'pass',
      'tenancy:default': 'pass',
      'database-tls:reports': 'pass',
      'database-role:reports': 'pass',
      'tenancy:reports': 'pass',
    })
    expect(await check(ROLES.owner)).toMatchObject({
      'database-role:default': 'fail',
      'tenancy:default': 'pass',
      'database-role:reports': 'pass',
    })
  })
})
