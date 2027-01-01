/**
 * The checks an application's database connections get when they open (CONSISTENCY #132):
 * every connection, the default `DB_*` one and each extra `DB_<NAME>_*` one, the same way.
 *
 * | Check | When | Production | Elsewhere |
 * |---|---|---|---|
 * | settings (`DB_*` values, TLS rules) | first use of the connection | refused: `invalid_database_config` naming each key | the same |
 * | PostgreSQL runtime role: superuser, `BYPASSRLS`, or owner of a tenant table | first open, before the first statement | refused: `privileged_database_role` (unless `DB_UNSAFE_PRIVILEGED_ROLE=true`) | a warning in the log, once per open |
 *
 * **Why on first use, never at boot.** A generated app lists every key in `.env`, many of them
 * empty until somebody needs them. An empty or wrong value must stop the first query that needs
 * the connection, with the key to fix, not an app (or its `/up` health route) that never uses it.
 *
 * **Why the role check runs on the server, not on `DB_USERNAME`.** Only the catalog knows whether
 * a role is a superuser, has `BYPASSRLS` or owns the tables: a role called `app` can be all three.
 * Row-level security keeps tenants apart only while the role running the app's queries is subject
 * to it (ADR-0007 rule 4); the owner of a table can switch its row-level security off.
 *
 * @module
 */
import { EnvValidationError } from '../core/index.ts'
import {
  type DatabaseSettings,
  databaseSettings,
  migrationSettings,
  openDatabase,
  openDatabaseLazily,
  tlsReport,
} from '../database/config.ts'
import type { Connection } from '../database/db/connection.ts'
import type { Driver } from '../database/db/driver.ts'
import {
  type CatalogReader,
  inspectRuntimeRole,
  type RuntimeRole,
  runtimeRoleReasons,
} from '../database/runtime-role.ts'
import { auditConnection, tenancyAudit } from '../migrations/rls.ts'
import { BootError, isBootError } from './boot-error.ts'
import type { EnvSource } from './env.ts'

/** What the checks of one connection need from the application. */
export interface ConnectionSafetyOptions {
  /** The connection's name in messages: `default` or the name in `config/database.ts`. */
  readonly name: string
  /** The app's tenant column (`tenant_id`, `team_id`), or `undefined` when tenancy is off. */
  readonly tenantColumn: () => string | undefined
  /** Where a privileged role is reported outside production (the app's logger). */
  readonly warn: (message: string) => void
}

/**
 * Turn an `EnvValidationError` from the settings into the `invalid_database_config` boot error
 * that names every key to fix; anything else is rethrown unchanged.
 *
 * @example
 * try { databaseSettings(env, root) } catch (error) { throw invalidDatabaseConfig('default', error) }
 */
export function invalidDatabaseConfig(name: string, error: unknown): unknown {
  if (!(error instanceof EnvValidationError)) return error
  const keys = error.problems.map((problem) => problem.key)
  const where =
    name === 'default' ? 'config/database.ts' : `connections.${name} in config/database.ts`
  return new BootError(
    'invalid_database_config',
    `The "${name}" database connection has ${keys.length === 1 ? 'a bad setting' : `${keys.length} bad settings`}:\n${error.problems.map((problem) => `  - ${problem.key}: ${problem.message}`).join('\n')}`,
    `Fix ${keys.join(', ')} in .env (or under ${where}).`,
    { cause: error },
  )
}

/**
 * The default (`DB_*`) connection's settings, with any problem as `invalid_database_config`.
 *
 * @example
 * defaultDatabaseSettings({ DB_CONNECTION: 'sqlite' }, '/srv/blog', 'local').connection // 'sqlite'
 */
export function defaultDatabaseSettings(
  env: EnvSource,
  basePath: string,
  environment?: string,
): DatabaseSettings {
  try {
    return databaseSettings(env, basePath, environment === undefined ? {} : { environment })
  } catch (error) {
    throw invalidDatabaseConfig('default', error)
  }
}

/**
 * The reasons the connected PostgreSQL role is privileged, and the message that says so.
 * `undefined` when it is not.
 *
 * @example
 * privilegedRoleMessage(role, 'default')?.message
 * // 'The "default" database connection runs as the PostgreSQL role "postgres", which is a superuser: …'
 */
export function privilegedRoleMessage(
  role: RuntimeRole,
  name: string,
): { readonly reasons: readonly string[]; readonly message: string } | undefined {
  const reasons = runtimeRoleReasons(role)
  if (reasons.length === 0) return undefined
  return {
    reasons,
    message: `The "${name}" database connection runs as the PostgreSQL role "${role.name}", which ${reasons.join(' and ')}: row-level security does not hold that role to one tenant.`,
  }
}

/** The fix, naming the connection's own keys. */
function privilegedRoleHint(settings: DatabaseSettings): string {
  const prefix = settings.prefix ?? 'DB_'
  return `Run the app as a role that is not a superuser, has NOBYPASSRLS and owns no tenant table (${prefix}USERNAME and ${prefix}PASSWORD), and give node strut migrate the owner role (${prefix}MIGRATION_URL, or ${prefix}MIGRATION_USERNAME and ${prefix}MIGRATION_PASSWORD). To run with this role anyway, set ${prefix}UNSAFE_PRIVILEGED_ROLE=true.`
}

/**
 * The check a PostgreSQL connection runs when it opens, before its first statement: production
 * refuses a privileged runtime role (`privileged_database_role`) unless the connection's
 * `…UNSAFE_PRIVILEGED_ROLE=true` accepts it; elsewhere it is logged as a warning. Other engines
 * get no check (`undefined`).
 *
 * If reading the catalog fails, the error is passed on: the connection is not used unchecked.
 *
 * @example
 * openDatabaseLazily(settings, { afterOpen: runtimeRoleGuard(settings, options) })
 */
export function runtimeRoleGuard(
  settings: DatabaseSettings,
  options: ConnectionSafetyOptions,
): ((driver: Driver) => Promise<void>) | undefined {
  if (settings.connection !== 'pgsql') return undefined
  return async (driver) => {
    const role = await readRole(driver, options.tenantColumn())
    const found = privilegedRoleMessage(role, options.name)
    if (found === undefined) return
    const accepted = settings.unsafePrivilegedRole === true
    if (settings.production === true && !accepted)
      throw new BootError(
        'privileged_database_role',
        `${found.message} Production refuses it.`,
        privilegedRoleHint(settings),
      )
    options.warn(
      accepted
        ? `${found.message} Accepted with ${settings.prefix ?? 'DB_'}UNSAFE_PRIVILEGED_ROLE.`
        : `${found.message} Production would refuse it. ${privilegedRoleHint(settings)}`,
    )
  }
}

/** Read the role on one session of `driver`, giving the session back whatever happens. */
async function readRole(driver: Driver, tenantColumn: string | undefined): Promise<RuntimeRole> {
  const session = await driver.acquire()
  let broken = true
  try {
    const reader: CatalogReader = session
    const role = await inspectRuntimeRole(reader, tenantColumn)
    broken = false
    return role
  } finally {
    session.release(broken)
  }
}

/**
 * An application connection: built without I/O, its settings already checked, opened by the
 * first statement and checked again there (the runtime role, see {@link runtimeRoleGuard}).
 *
 * @example
 * const reports = openAppConnection(settings, { name: 'reports', tenantColumn: () => 'tenant_id', warn })
 */
export function openAppConnection(
  settings: DatabaseSettings,
  options: ConnectionSafetyOptions,
): Connection {
  const afterOpen = runtimeRoleGuard(settings, options)
  // The name goes on every query event (RFC-0042 O1), so an inspector tells connections apart.
  return openDatabaseLazily(settings, {
    name: options.name,
    ...(afterOpen === undefined ? {} : { afterOpen }),
  })
}

/**
 * One line of the database part of `node strut security:check` (same shape as its findings).
 *
 * @example
 * const finding: DatabaseFinding = { check: 'database-tls:default', status: 'pass', detail: 'verify-full to db.example.com' }
 */
export interface DatabaseFinding {
  readonly check: string
  readonly status: 'pass' | 'warn' | 'fail' | 'skip'
  readonly detail: string
}

/** What {@link databaseFindings} needs: the app's connections and how deep to look. */
export interface DatabaseFindingsOptions {
  /** The connection names to check: `default` and every declared one. */
  readonly names: readonly string[]
  /** Each connection's checked settings (throws what its first use would throw). */
  readonly settings: (name: string) => DatabaseSettings
  /** The app's tenant column, or `undefined` when tenancy is off. */
  readonly tenantColumn: string | undefined
  /** `APP_ENV` is production: problems there fail, elsewhere they warn. */
  readonly production: boolean
  /** Connect to each PostgreSQL connection to check its role and its tenant tables. */
  readonly connect: boolean
}

/**
 * The database checks of `node strut security:check`, for every connection:
 *
 * | Check | What |
 * |---|---|
 * | `database:<name>` | the settings are valid (an unconfigured extra connection is skipped: it fails only when used) |
 * | `database-tls:<name>` | the TLS mode and where it goes (see `tlsReport`) |
 * | `database-migration-tls:<name>` | the same for the owner URL (`DB_MIGRATION_URL`), when set |
 * | `database-role:<name>` | PostgreSQL: the runtime role is not a superuser, has no `BYPASSRLS` and owns no tenant table |
 * | `tenancy:<name>` | PostgreSQL with tenancy on: `tenancyAudit` with the app's tenant column |
 *
 * A server that can't be reached is a warning (the deploy may run before the database exists).
 *
 * @example
 * await databaseFindings({ names: ['default'], settings, tenantColumn: 'team_id', production: true, connect: true })
 */
export async function databaseFindings(
  options: DatabaseFindingsOptions,
): Promise<DatabaseFinding[]> {
  const findings: DatabaseFinding[] = []
  for (const name of options.names) {
    let settings: DatabaseSettings
    try {
      settings = options.settings(name)
    } catch (error) {
      findings.push(settingsFinding(name, error))
      continue
    }
    const tls = tlsReport(settings)
    findings.push({ check: `database-tls:${name}`, status: tls.status, detail: tls.detail })
    // The owner URL may name another endpoint (a direct one next to a pooler): report it too.
    if (settings.migration?.url !== undefined) {
      const owner = tlsReport(migrationSettings(settings))
      findings.push({
        check: `database-migration-tls:${name}`,
        status: owner.status,
        detail: owner.detail,
      })
    }
    if (settings.connection !== 'pgsql') continue
    if (!options.connect) {
      findings.push({
        check: `database-role:${name}`,
        status: 'skip',
        detail: 'not connected (--offline)',
      })
      continue
    }
    findings.push(...(await serverFindings(name, settings, options)))
  }
  return findings
}

/** `database:<name>`: a connection whose settings can't be used. */
function settingsFinding(name: string, error: unknown): DatabaseFinding {
  if (isBootError(error) && error.code === 'database_not_configured')
    return {
      check: `database:${name}`,
      status: 'skip',
      detail: `not configured, so not used (${error.message})`,
    }
  return {
    check: `database:${name}`,
    status: 'fail',
    detail: (isBootError(error) ? `${error.message} ${error.hint}` : messageOf(error))
      .split('\n')
      .map((line) => line.trim())
      .join(' '),
  }
}

/** Connect once and read the role and the tenant tables. */
async function serverFindings(
  name: string,
  settings: DatabaseSettings,
  options: DatabaseFindingsOptions,
): Promise<DatabaseFinding[]> {
  let connection: Connection
  try {
    connection = await openDatabase(settings, { name })
  } catch (error) {
    return [unreachable(name, error)]
  }
  try {
    const audit = auditConnection(connection)
    const reader: CatalogReader = {
      run: async (text, params) => ({ rows: await audit.query(text, params), rowsAffected: 0 }),
    }
    const role = await inspectRuntimeRole(reader, options.tenantColumn)
    const findings = [roleFinding(name, settings, role, options.production)]
    if (options.tenantColumn !== undefined) {
      // The role's own findings are the database-role line above.
      const problems = (await tenancyAudit(audit, { column: options.tenantColumn })).filter(
        (finding) =>
          finding.problem !== 'role-owns-table' && finding.problem !== 'role-bypasses-rls',
      )
      findings.push(
        problems.length === 0
          ? {
              check: `tenancy:${name}`,
              status: 'pass',
              detail: `every table with ${options.tenantColumn} has forced row-level security and the tenant policy`,
            }
          : {
              check: `tenancy:${name}`,
              status: options.production ? 'fail' : 'warn',
              detail: problems.map((finding) => `${finding.table}: ${finding.problem}`).join(', '),
            },
      )
    }
    return findings
  } catch (error) {
    return [unreachable(name, error)]
  } finally {
    await connection.close().catch(() => undefined)
  }
}

function unreachable(name: string, error: unknown): DatabaseFinding {
  return {
    check: `database-role:${name}`,
    status: 'warn',
    detail: `could not check: ${messageOf(error)}. Run security:check where the database is reachable, or pass --offline.`,
  }
}

/** `database-role:<name>`: the runtime role, judged like {@link runtimeRoleGuard} does. */
function roleFinding(
  name: string,
  settings: DatabaseSettings,
  role: RuntimeRole,
  production: boolean,
): DatabaseFinding {
  const found = privilegedRoleMessage(role, name)
  if (found === undefined)
    return {
      check: `database-role:${name}`,
      status: 'pass',
      detail: `"${role.name}" is not a superuser, has no BYPASSRLS and owns no tenant table`,
    }
  const accepted = settings.unsafePrivilegedRole === true
  return {
    check: `database-role:${name}`,
    status: production && !accepted ? 'fail' : 'warn',
    detail: `"${role.name}" ${found.reasons.join(' and ')}${accepted ? ` (accepted with ${settings.prefix ?? 'DB_'}UNSAFE_PRIVILEGED_ROLE)` : ''}. ${privilegedRoleHint(settings)}`,
  }
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
}
