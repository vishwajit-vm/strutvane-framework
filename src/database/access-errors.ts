/**
 * "The database refused this role": a missing GRANT, told as one, with the SQL that fixes it
 * (acceptance B-14, 2026-12-15).
 *
 * A login that works but may not use the database (PostgreSQL 15+ gives a new role no `CREATE` on
 * schema `public`; a role without `CONNECT` can't open the database at all; a MySQL account
 * without rights on the schema) used to reach the CLI as "Unexpected error … report the bug".
 * That is a setup step, not a bug, and the developer can only fix it with the exact statement.
 *
 * | Engine | Recognised by |
 * |---|---|
 * | PostgreSQL | SQLSTATE `42501` (`insufficient_privilege`) |
 * | MySQL / MariaDB | errno 1044 (`ER_DBACCESS_DENIED_ERROR`), 1142 (table), 1143 (column), 1227 (`ER_SPECIFIC_ACCESS_DENIED_ERROR`) |
 *
 * Deliberately not here: a wrong password (PostgreSQL `28P01`, MySQL 1045), which is a login
 * problem with its own message, and SQLite, which has no roles.
 *
 * The HTTP layer is unchanged: a request that meets a missing GRANT stays a 500 whose problem
 * says nothing about roles (the server log keeps the driver's message), because role and
 * database names are not for API clients.
 *
 * @module
 */

/** How deep a `cause` chain is followed (a wrapper around the driver's error). */
const MAX_DEPTH = 5

/** MySQL / MariaDB "access denied" errors for a login that is valid. */
const MYSQL_DENIED: ReadonlySet<number> = new Set([1044, 1142, 1143, 1227])

/**
 * The driver's own permission error in `error` or its `cause` chain, or `undefined`.
 *
 * @example
 * permissionDenial(Object.assign(new Error('permission denied for schema public'), { code: '42501' }))
 */
export function permissionDenial(error: unknown): Error | undefined {
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    const { code, errno } = current as { code?: unknown; errno?: unknown }
    if (
      current instanceof Error &&
      (code === '42501' || (typeof errno === 'number' && MYSQL_DENIED.has(errno)))
    )
      return current
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/**
 * Who was refused, and where: what {@link DatabaseAccessError} needs to write the GRANT.
 *
 * @example
 * const target: AccessTarget = { engine: 'pgsql', database: 'crm', username: 'crm_app', migrationRole: false, prefix: 'DB_' }
 */
export interface AccessTarget {
  readonly engine: 'pgsql' | 'mysql' | 'mariadb'
  readonly database: string
  readonly username: string
  /** The role came from `DB_MIGRATION_USERNAME` (the owner credentials), not `DB_USERNAME`. */
  readonly migrationRole: boolean
  /** The connection's key prefix (`DB_`, `DB_REPORTS_`), so the hint names the right keys. */
  readonly prefix: string
}

/** A PostgreSQL identifier, quoted (`"crm_app"`; a `"` inside is doubled). */
const pgIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`
/** A MySQL schema name, quoted with backticks (doubled inside). */
const myIdent = (name: string): string => `\`${name.replace(/`/g, '``')}\``
/** A MySQL account name, quoted as a string (`'crm_app'`; a `'` inside is doubled). */
const myString = (name: string): string => `'${name.replace(/'/g, "''")}'`

/**
 * The SQL that gives `target` what the refused statement needed, picked from the driver's message:
 * `CONNECT` on the database, `USAGE, CREATE` on a schema, or ownership of a table another role
 * owns. Empty when the message names none of these: the hint then offers the owner role only.
 *
 * @example
 * grantStatements({ engine: 'pgsql', database: 'crm', username: 'crm_app', migrationRole: false, prefix: 'DB_' }, 'permission denied for schema public')
 * // ['GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_app";']
 */
export function grantStatements(target: AccessTarget, driverMessage: string): string[] {
  if (target.engine !== 'pgsql')
    return [
      `GRANT ALL PRIVILEGES ON ${myIdent(target.database)}.* TO ${myString(target.username)}@'%';`,
    ]
  const role = pgIdent(target.username)
  if (/permission denied for database/i.test(driverMessage))
    return [`GRANT CONNECT ON DATABASE ${pgIdent(target.database)} TO ${role};`]
  const schema = /permission denied for schema ([A-Za-z_][\w$]*)/i.exec(driverMessage)?.[1]
  if (schema !== undefined) return [`GRANT USAGE, CREATE ON SCHEMA ${pgIdent(schema)} TO ${role};`]
  // A table another role owns: only its owner may change it, so migrations need that ownership.
  const table = /permission denied for (?:table|relation|sequence) ([A-Za-z_][\w$]*)/i.exec(
    driverMessage,
  )?.[1]
  if (table !== undefined) return [`ALTER TABLE ${pgIdent(table)} OWNER TO ${role};`]
  return []
}

/**
 * The database refused a valid login the rights a command needs. `code` is stable
 * (`database_permission_denied`); `hint` holds the GRANT to run and the owner-role alternative.
 * The CLI prints both and exits with its database code (5), never "report the bug".
 *
 * @example
 * throw new DatabaseAccessError(target, driverError)
 */
export class DatabaseAccessError extends Error {
  override readonly name = 'DatabaseAccessError'
  /** A stable code tools can match on. */
  readonly code = 'database_permission_denied'
  /** What to run (as a superuser or the database owner), and the owner-role alternative. */
  readonly hint: string
  /** The statements of {@link hint}, for tools that want to show or run them. */
  readonly grants: readonly string[]

  constructor(target: AccessTarget, cause: Error) {
    const engine =
      target.engine === 'pgsql' ? 'PostgreSQL' : target.engine === 'mysql' ? 'MySQL' : 'MariaDB'
    super(
      `${engine} refused ${target.migrationRole ? 'the migration role' : 'the role'} "${target.username}" on database "${target.database}": ${cause.message}`,
      { cause },
    )
    this.grants = Object.freeze(grantStatements(target, cause.message))
    const runAs =
      target.engine === 'pgsql'
        ? 'as a superuser or the database owner (psql)'
        : 'as an account that may grant (for example root)'
    const userKey = `${target.prefix}${target.migrationRole ? 'MIGRATION_USERNAME' : 'USERNAME'}`
    const ownerRole = target.migrationRole
      ? `or set ${userKey} to a role that already owns the database`
      : `or keep ${target.prefix}USERNAME for the app and set ${target.prefix}MIGRATION_USERNAME / ${target.prefix}MIGRATION_PASSWORD to a role that owns the database: migrations then run as that role (see .env.example)`
    this.hint =
      this.grants.length === 0
        ? `Give the role the rights this command needs (${runAs}), ${ownerRole}.`
        : `Run ${runAs}: ${this.grants.join(' ')} Then run the command again; ${ownerRole}.`
  }
}

/**
 * `error` as a {@link DatabaseAccessError} when it is (or wraps) a permission denial, else
 * `undefined`.
 *
 * @example
 * throw accessError(error, target) ?? error
 */
export function accessError(error: unknown, target: AccessTarget): DatabaseAccessError | undefined {
  if (error instanceof DatabaseAccessError) return error
  const denial = permissionDenial(error)
  return denial === undefined ? undefined : new DatabaseAccessError(target, denial)
}
