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
 * The driver's own words go into the message only through `redactDetail` (the same check as a
 * failed connection: no configured password or URL, no credentials, at most
 * `MAX_DETAIL_LENGTH` characters), else only the driver's error code. The driver's error is
 * not kept as `cause`, so nothing that prints the error can reach its raw text.
 *
 * @module
 */

import { driverCode, NOT_SHOWN, redactDetail } from './connection-errors.ts'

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
 * const target: AccessTarget = { engine: 'pgsql', database: 'crm', username: 'crm_app', migrationRole: false, prefix: 'DB_', secrets: [] }
 */
export interface AccessTarget {
  readonly engine: 'pgsql' | 'mysql' | 'mariadb'
  readonly database: string
  readonly username: string
  /** The role came from `DB_MIGRATION_USERNAME` (the owner credentials), not `DB_USERNAME`. */
  readonly migrationRole: boolean
  /** The connection's key prefix (`DB_`, `DB_REPORTS_`), so the hint names the right keys. */
  readonly prefix: string
  /**
   * The configured passwords and URLs of this connection: the driver's words are shown only when
   * none of them appears there (see `redactDetail`).
   */
  readonly secrets: readonly string[]
}

/** A PostgreSQL identifier, quoted (`"crm_app"`; a `"` inside is doubled). */
const pgIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`
/**
 * MySQL names a statement is written for. MySQL string literals treat a backslash as an escape
 * (unless `NO_BACKSLASH_ESCAPES`), so a name that needs any quoting beyond these characters gets
 * no statement at all: a hint that is wrong on some servers is worse than none.
 */
const MYSQL_NAME = /^[A-Za-z0-9_$.-]{1,64}$/
/** A MySQL host part: names, addresses (IPv4/IPv6) and the `%` / `_` wildcards. */
const MYSQL_HOST = /^[A-Za-z0-9_.%:-]{1,255}$/
/**
 * The privileges `node strut migrate` and `db:seed` use on MySQL / MariaDB: create, change and
 * drop tables and indexes, foreign keys, and the rows seeders write. Not `ALL PRIVILEGES`
 * (no `GRANT OPTION`, `EVENT`, `TRIGGER`, `CREATE ROUTINE`…).
 */
const MYSQL_MIGRATION_PRIVILEGES =
  'CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE'

/**
 * A database name as `GRANT … ON \`name\`.*` reads it: there `_` and `%` are wildcards (`crm_app`
 * would also match `crmxapp`), so they are escaped as `\_` and `\%` to grant on exactly this
 * database. Only names {@link MYSQL_NAME} accepts get here, so nothing else needs escaping.
 */
function mysqlGrantDatabase(name: string): string {
  return name.replace(/[_%]/g, (wildcard) => `\\${wildcard}`)
}

/** The account in a MySQL denial message (`… user 'crm'@'172.18.0.1' …`), when it names one. */
function mysqlAccount(message: string): { user: string; host: string } | undefined {
  const match = /user\s+'([^']*)'@'([^']*)'/i.exec(message)
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { user: match[1], host: match[2] }
}

/**
 * The SQL that gives `target` what the refused statement needed, picked from the driver's message.
 *
 * - **PostgreSQL, the migration role** (`DB_MIGRATION_*`): `CONNECT` on the database, `USAGE,
 *   CREATE` on a schema, or ownership of a table another role owns.
 * - **PostgreSQL, the app's runtime role** (no `DB_MIGRATION_*`): only `CONNECT`. The runtime role
 *   must own nothing and create nothing (ADR-0007 rule 4: an owner can turn row-level security
 *   off), so schema `CREATE` and table ownership are never offered to it; the hint says to set
 *   `DB_MIGRATION_USERNAME` instead.
 * - **MySQL / MariaDB:** the migration privileges on the schema, to the account the server named
 *   in its message (user and host). No statement when the message names no account or a name
 *   would need escaping.
 *
 * Empty when there is nothing safe to write: the hint then gives the steps in words.
 *
 * @example
 * grantStatements({ engine: 'pgsql', database: 'crm', username: 'crm_owner', migrationRole: true, prefix: 'DB_' }, 'permission denied for schema public')
 * // ['GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_owner";']
 */
export function grantStatements(target: AccessTarget, driverMessage: string): string[] {
  if (target.engine !== 'pgsql') {
    const account = mysqlAccount(driverMessage)
    if (
      account === undefined ||
      !MYSQL_NAME.test(account.user) ||
      !MYSQL_HOST.test(account.host) ||
      !MYSQL_NAME.test(target.database)
    )
      return []
    return [
      `GRANT ${MYSQL_MIGRATION_PRIVILEGES} ON \`${mysqlGrantDatabase(target.database)}\`.* TO '${account.user}'@'${account.host}';`,
    ]
  }
  const role = pgIdent(target.username)
  if (/permission denied for database/i.test(driverMessage))
    return [`GRANT CONNECT ON DATABASE ${pgIdent(target.database)} TO ${role};`]
  // Creating in a schema or owning tables is for the migration role only.
  if (!target.migrationRole) return []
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
 * (`database_permission_denied`); `hint` holds the statement to run and the owner-role advice.
 * The CLI prints both and exits with its database code (5), never "report the bug".
 *
 * @example
 * throw new DatabaseAccessError(target, driverError)
 */
export class DatabaseAccessError extends Error {
  override readonly name = 'DatabaseAccessError'
  /** A stable code tools can match on. */
  readonly code = 'database_permission_denied'
  /** What to do: the statement to run (as a superuser or the owner), or the owner-role setup. */
  readonly hint: string
  /**
   * The statements of {@link hint}, one complete statement each, for tools that want to show
   * them one per line. Show them with the hint, never alone: the hint says who runs them and,
   * for the app's runtime role, that an owner role for migrations comes first.
   */
  readonly grants: readonly string[]
  /**
   * Whose rights {@link grants} are for: `'runtime'` (the app's own role, `DB_USERNAME`: only
   * ever `CONNECT` on PostgreSQL) or `'migration'` (the owner role of `DB_MIGRATION_*`).
   */
  readonly grantsFor: 'runtime' | 'migration'

  constructor(target: AccessTarget, driverError: Error) {
    const engine =
      target.engine === 'pgsql' ? 'PostgreSQL' : target.engine === 'mysql' ? 'MySQL' : 'MariaDB'
    // Shown only when safe; never kept as `cause` (see the module doc).
    const detail =
      redactDetail(driverError.message, target.secrets) ?? `${driverCode(driverError)} ${NOT_SHOWN}`
    super(
      `${engine} refused ${target.migrationRole ? 'the migration role' : 'the role'} "${target.username}" on database "${target.database}": ${detail}`,
    )
    // The raw words are read here only to pick the statement; they are never shown.
    this.grants = Object.freeze(grantStatements(target, driverError.message))
    this.grantsFor = target.migrationRole ? 'migration' : 'runtime'
    this.hint = hintFor(target, this.grants)
  }
}

/** The hint: what to run, and (for PostgreSQL's runtime role) the owner role first. */
function hintFor(target: AccessTarget, grants: readonly string[]): string {
  const key = (name: string): string => `${target.prefix}${name}`
  const owner = `set ${key('MIGRATION_USERNAME')} / ${key('MIGRATION_PASSWORD')} to a role that owns the database: node strut migrate, migrate:* and db:seed then run as that role, and ${key('USERNAME')} stays the app's role, which owns nothing (see .env.example)`
  const statements = grants.join(' ')
  if (target.engine === 'pgsql') {
    const runAs = 'as a superuser or the database owner (psql)'
    if (!target.migrationRole) {
      // Lead with the owner role: the runtime role is never given CREATE or ownership.
      const connect =
        grants.length === 0
          ? ''
          : ` If the app's role can't connect at all, also run ${runAs}: ${statements}`
      return `Migrations need a role that owns the database: ${owner}.${connect}`
    }
    return grants.length === 0
      ? `Give ${key('MIGRATION_USERNAME')} the rights this command needs (${runAs}), or set it to a role that already owns the database.`
      : `Run ${runAs}: ${statements} Then run the command again, or set ${key('MIGRATION_USERNAME')} to a role that already owns the database.`
  }
  const runAs = 'as an account that may grant (for example root)'
  if (!target.migrationRole) {
    // The app's own account was refused: like PostgreSQL, lead with a separate account for
    // migrations, so the account the app runs as needs no schema rights.
    const grant =
      grants.length === 0
        ? `Or give the account of ${key('USERNAME')} ${MYSQL_MIGRATION_PRIVILEGES} on \`${target.database}\` (${runAs}); SELECT CURRENT_USER(); as that login shows the account name the server uses.`
        : `Or, to let the app's own account migrate, run ${runAs}: ${statements}`
    return `Migrations need an account that owns the schema: ${owner}. ${grant}`
  }
  return grants.length === 0
    ? `Give the account of ${key('MIGRATION_USERNAME')} ${MYSQL_MIGRATION_PRIVILEGES} on \`${target.database}\` (${runAs}); run SELECT CURRENT_USER(); as that login to see the account name the server uses.`
    : `Run ${runAs}: ${statements} Then run the command again.`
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
