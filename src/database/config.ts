/**
 * Database settings from the environment, Laravel's way, and opening an ORM {@link Connection}.
 *
 * | Key | Meaning |
 * |---|---|
 * | `DB_CONNECTION` | `mysql` (default), `mariadb`, `pgsql` (`postgres` accepted as an alias, #14) or `sqlite` |
 * | `DB_URL` | a full URL (`mysql://…`, `mariadb://…`, `postgres://…`); wins over the discrete keys |
 * | `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD` | discrete settings with local-friendly defaults |
 * | `DB_SOCKET` | a Unix socket (MySQL/MariaDB socket file, or the PostgreSQL socket directory) |
 * | `DB_SSLMODE` | `disable`, `prefer`, `require`, `verify-ca` or `verify-full` (libpq's names) |
 * | `DB_SSL_CA` | path to the CA certificate (or bundle, at most 1 MiB) that signs the server's certificate |
 * | `DB_SERVER_PUBLIC_KEY` | MySQL/MariaDB: path to the server's RSA public key (PEM), for a sign-in without TLS (`mysql-public-key.ts`) |
 * | `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` | MySQL/MariaDB: `true` lets the client ask the server for that key without TLS (default `false`; `mysql-public-key.ts`) |
 * | `DB_QUERY_CANCEL` | `true` cancels an aborted statement on the server too (default `false`; keep it off behind PgBouncer transaction pooling or a MySQL proxy until proven there) |
 * | `DB_MAX_CANCELS` | concurrent server-cancel connections per pool, 0–64 (default 2); further cancels queue |
 * | `DB_STATEMENT_TIMEOUT_MS` | server-side limit of a statement without its own `timeout(ms)`, 0–86400000 ms (default 5000; 0 = none): PostgreSQL's pool `statement_timeout`, MySQL/MariaDB's limit for a statement with a signal |
 * | `DB_CLIENT_CHECK_INTERVAL_MS` | PostgreSQL 14+ only: `client_connection_check_interval` for each connection, 0–86400000 ms (default 1000; 0 = leave the server's setting): a busy backend stops a statement whose connection was closed |
 * | `DB_RELEASE_CEILING_MS` | the longest any released connection waits for its aborted statement, whatever the server limits, 0–86400000 ms (default 0 = none); past it the connection is closed and counted as an orphan |
 *
 * For SQLite, `DB_DATABASE` is the file (default `database/database.sqlite`, #96), relative to the
 * project root, or `:memory:`.
 *
 * An extra connection (`config/database.ts` → `connections`, CONSISTENCY #132) reads the same keys
 * with its own prefix (`DB_REPORTS_HOST`, …) and names its engine with `DB_REPORTS_DRIVER`; see
 * {@link DatabaseKeys} and `foundation/database-connections.ts`.
 *
 * Every problem is reported at once, naming the key (an `EnvValidationError`: the CLI shows it as
 * a configuration error, exit 3). A MySQL-family server is identified from `VERSION()` at connect
 * time, so an XAMPP machine (MariaDB) configured as `mysql` still gets the MariaDB grammar (#43).
 *
 * @module
 */
import { isAbsolute, resolve } from 'node:path'
import { type EnvProblem, type EnvSource, EnvValidationError } from '../core/index.ts'
import { pgPoolOptions } from './connect.ts'
import { MAX_MAX_CANCELS, MAX_RELEASE_CEILING_MS } from './db/cancel.ts'
import { Connection } from './db/connection.ts'
import type { Driver } from './db/driver.ts'
import { lazyDriver } from './db/lazy-driver.ts'
import { connectMysqlFamily, type MysqlPoolOptions } from './db/mysql-driver.ts'
import { pgDriver } from './db/pg-driver.ts'
import { reportDriverProblem } from './db/report.ts'
import { sqliteDriver } from './db/sqlite-driver.ts'
import { fileOf, flag, value, wholeNumberOf } from './env-values.ts'
import { isLoopbackHost } from './loopback.ts'
import {
  type MysqlPublicKeySettings,
  mysqlPublicKeyOptions,
  publicKeyRetrievalNote,
  readMysqlPublicKey,
} from './mysql-public-key.ts'
import { refuseMysqlUrlParams } from './mysql-url.ts'

/** The `DB_CONNECTION` values (Laravel's names). */
export type DatabaseConnectionName = 'mysql' | 'mariadb' | 'pgsql' | 'sqlite'

/** libpq's TLS modes, used for every engine. */
export type DatabaseSslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'

/**
 * Resolved database settings. Secrets (the password) are kept here only to open the connection;
 * never log this object (use {@link describeDatabase}).
 *
 * @example
 * const settings = databaseSettings(process.env, projectRoot)
 */
export interface DatabaseSettings extends MysqlPublicKeySettings {
  readonly connection: DatabaseConnectionName
  readonly url?: string
  readonly host: string
  readonly port: number
  readonly database: string
  readonly username: string
  readonly password?: string
  readonly socket?: string
  readonly sslMode?: DatabaseSslMode
  /** The CA certificate's contents (read from `DB_SSL_CA`). */
  readonly sslCa?: string
  /** SQLite only: the absolute file path, or `:memory:`. */
  readonly filename?: string
  /** The key prefix the settings were read with (`DB_`, `DB_REPORTS_`): messages name its keys. */
  readonly prefix?: string
  /** The server is on this machine (a loopback host or a socket), so plaintext is acceptable. */
  readonly local?: boolean
  /** Where the driver connects (host, socket, or a URL's real endpoint), for messages. */
  readonly endpoint?: string
  /**
   * `APP_ENV` is `production` (or unset: an unknown environment gets the strict rules). Decides
   * the TLS rules and whether a privileged PostgreSQL runtime role is refused or only reported.
   */
  readonly production?: boolean
  /** `DB_UNSAFE_NO_TLS=true`: plaintext to a remote server in production, accepted explicitly. */
  readonly unsafeNoTls?: boolean
  /**
   * `DB_UNSAFE_PRIVILEGED_ROLE=true`: a PostgreSQL runtime role that is a superuser, has
   * `BYPASSRLS` or owns tenant tables, accepted explicitly in production.
   */
  readonly unsafePrivilegedRole?: boolean
  /** The owner credentials for migrations and seeders (`DB_MIGRATION_*`), when set. */
  readonly migration?: DatabaseMigrationCredentials
  /**
   * `DB_QUERY_CANCEL=true`: a statement whose signal fires mid-statement is also cancelled on the
   * server (PostgreSQL CancelRequest, MySQL/MariaDB `KILL QUERY`). Off by default; see
   * {@link databaseSettings}.
   */
  readonly queryCancel?: boolean
  /** `DB_MAX_CANCELS`: concurrent server-cancel connections per pool, 0–64 (default 2). */
  readonly maxCancels?: number
  /**
   * `DB_STATEMENT_TIMEOUT_MS`: the server-side limit, in milliseconds, of a statement without a
   * `timeout(ms)` of its own (0 = none; default 5 s): PostgreSQL's pool `statement_timeout`, and
   * on MySQL/MariaDB the limit of a statement that has a signal. Raise it for long jobs.
   */
  readonly statementTimeoutMs?: number
  /**
   * `DB_CLIENT_CHECK_INTERVAL_MS` (PostgreSQL 14+ only): how often a busy backend checks that its
   * client is still connected, in milliseconds (default 1000; 0 = the server's own setting).
   */
  readonly clientCheckIntervalMs?: number
  /**
   * `DB_RELEASE_CEILING_MS`: the longest a released connection waits for its aborted statement to
   * end, in milliseconds, counted from the release and whatever the server limits are (default
   * none). Past it the connection is closed by force and counted as an orphan: the pool place comes
   * back, but the server may still be running the statement.
   */
  readonly releaseCeilingMs?: number
}

/**
 * The credentials `node strut migrate`, `migrate:*` and `db:seed` connect with, so the tables are
 * owned by a role the app never uses at runtime (ADR-0007 rule 4: the runtime role owns nothing).
 *
 * @example
 * const owner: DatabaseMigrationCredentials = { username: 'blog_owner', password: '…' }
 */
export interface DatabaseMigrationCredentials {
  /** `DB_MIGRATION_URL`: wins over the two keys below (it holds the password). */
  readonly url?: string
  readonly username?: string
  readonly password?: string
  /**
   * The TLS mode for the owner connection, by the same rules as the runtime one, checked against
   * the migration URL's own host (it may differ: a direct endpoint next to a pooler).
   */
  readonly sslMode?: DatabaseSslMode
  /** The migration URL's host is this machine. */
  readonly local?: boolean
  /** Where the migration URL connects, for messages. */
  readonly endpoint?: string
}

const CONNECTIONS: Readonly<Record<string, DatabaseConnectionName>> = {
  mysql: 'mysql',
  mariadb: 'mariadb',
  pgsql: 'pgsql',
  postgres: 'pgsql',
  postgresql: 'pgsql',
  sqlite: 'sqlite',
}
const SSL_MODES: ReadonlySet<string> = new Set([
  'disable',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
])
const DEFAULT_PORT: Readonly<Record<DatabaseConnectionName, number>> = {
  mysql: 3306,
  mariadb: 3306,
  pgsql: 5432,
  sqlite: 0,
}
const URL_SCHEMES: Readonly<Record<string, DatabaseConnectionName>> = {
  'mysql:': 'mysql',
  'mariadb:': 'mariadb',
  'postgres:': 'pgsql',
  'postgresql:': 'pgsql',
}

/** The default SQLite file, relative to the project root (Laravel's). */
export const DEFAULT_SQLITE_FILE = 'database/database.sqlite'

/**
 * The engine a driver name means (`postgres` → `pgsql`), or `undefined` for a name that is not an
 * engine. An extra connection called `mysql`, `pgsql` or `sqlite` uses that engine by default.
 *
 * @example
 * databaseEngineOf('postgres') // 'pgsql'
 * databaseEngineOf('reports') // undefined
 */
export function databaseEngineOf(name: string): DatabaseConnectionName | undefined {
  return Object.hasOwn(CONNECTIONS, name.toLowerCase())
    ? CONNECTIONS[name.toLowerCase()]
    : undefined
}

/** The engine a URL names (`postgres://…` → pgsql), or undefined. */
function schemeOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    return URL_SCHEMES[new URL(url).protocol]
  } catch {
    return undefined
  }
}

/**
 * Which keys {@link databaseSettings} reads. The default connection reads `DB_*`; an extra
 * connection (`config/database.ts` → `connections.reports`) reads `DB_REPORTS_*`, so every problem
 * names the key the developer has to fix.
 *
 * @example
 * const keys: DatabaseKeys = { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' }
 */
export interface DatabaseKeys {
  /** Prepended to `URL`, `HOST`, `PORT`, … Default `DB_`. */
  readonly prefix?: string
  /** The key that names the engine. Default `DB_CONNECTION`. */
  readonly driverKey?: string
  /**
   * `APP_ENV`, which decides the TLS rules for a remote server. Default: the environment's
   * `APP_ENV`, else `production` (an unknown environment gets the strict rules).
   */
  readonly environment?: string
}

export { isLoopbackHost }

/** MySQL's `ssl-mode` names → libpq's. */
const MYSQL_SSL_MODES: Readonly<Record<string, DatabaseSslMode>> = {
  disabled: 'disable',
  preferred: 'prefer',
  required: 'require',
  verify_ca: 'verify-ca',
  verify_identity: 'verify-full',
}

/**
 * Query parameters that say where a driver connects, overriding the URL's host: libpq's and
 * node-postgres' `host` / `hostaddr` (a host list or a socket directory) and mysql2's
 * `socketPath`. They decide whether the server is on this machine, not the URL's host part:
 * `postgres://u:p@localhost/app?host=db.example.com` goes to `db.example.com`.
 */
const ENDPOINT_PARAMS: ReadonlySet<string> = new Set(['host', 'hostaddr', 'socketpath'])

/** A URL with its TLS settings taken out, and where it really connects. */
interface SplitUrl {
  readonly url: string
  /** The TLS mode the URL asked for (`sslmode`, `ssl-mode`, `ssl`), unchecked. */
  readonly mode?: string
  /** Every endpoint is this machine (loopback host or socket). */
  readonly local: boolean
  /** Where it connects, for messages. */
  readonly where: string
}

/**
 * Take the TLS settings out of a connection URL. node-postgres and mysql2 would apply a URL's own
 * `sslmode`/`ssl` *over* the TLS options the framework sets, so a URL could quietly turn TLS off;
 * here they become the connection's mode instead (checked by the same rules as `DB_SSLMODE`), and
 * the URL handed to the driver carries none. Other `ssl*` parameters (certificate files) are
 * refused: `DB_SSL_CA` is the one supported way. Whether the server is on this machine is decided
 * from every endpoint the driver would use (the host, and `host`/`hostaddr`/`socketPath`
 * parameters), so a parameter can't make a remote server count as local.
 */
function splitUrlTls(
  url: string,
  keys: { readonly url: string; readonly sslMode: string; readonly sslCa: string },
  problems: EnvProblem[],
): SplitUrl {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // Reported by the URL check; strict (not local) so nothing is relaxed for a broken URL.
    return { url, local: false, where: 'the URL host' }
  }
  let mode: string | undefined
  const endpoints: string[] = parsed.hostname === '' ? [] : [parsed.hostname]
  for (const name of [...parsed.searchParams.keys()]) {
    const lower = name.toLowerCase()
    if (ENDPOINT_PARAMS.has(lower)) {
      for (const value of parsed.searchParams.getAll(name))
        endpoints.push(...value.split(',').map((item) => item.trim()))
      continue
    }
    if (!lower.startsWith('ssl')) continue
    const raw = (parsed.searchParams.get(name) ?? '').toLowerCase()
    if (lower === 'sslmode') mode = raw
    else if (lower === 'ssl-mode') mode = MYSQL_SSL_MODES[raw] ?? raw
    else if (lower === 'ssl')
      mode =
        raw === 'true' || raw === '1' ? 'require' : raw === 'false' || raw === '0' ? 'disable' : raw
    else
      problems.push({
        key: keys.url,
        message: `has a "${name}" parameter; set the TLS mode with ${keys.sslMode} and the CA file with ${keys.sslCa} instead`,
      })
    parsed.searchParams.delete(name)
  }
  const remote = endpoints.filter((endpoint) => !isLocalEndpoint(endpoint))
  return {
    url: parsed.toString(),
    ...(mode !== undefined ? { mode } : {}),
    // No endpoint at all: the driver's default, this machine.
    local: remote.length === 0,
    where: remote[0] ?? endpoints[0] ?? 'the local socket',
  }
}

/** A loopback host, or a socket path (`/run/postgresql`, `C:\…`), or empty (the default). */
function isLocalEndpoint(endpoint: string): boolean {
  return (
    endpoint === '' ||
    endpoint.startsWith('/') ||
    /^[a-z]:[\\/]/i.test(endpoint) ||
    isLoopbackHost(endpoint)
  )
}

/**
 * `DB_SSL_CA`: at most 1 MiB. A CA bundle (a cloud provider's regional bundle, the Mozilla roots)
 * is a few hundred KiB at most; anything bigger is not a certificate file.
 */
const CA_FILE_LIMITS = { what: 'CA certificate', maxBytes: 1_048_576 } as const

/** The longest `DB_STATEMENT_TIMEOUT_MS`: one day, like `timeout(ms)`. */
const MAX_STATEMENT_TIMEOUT_MS = 86_400_000

/**
 * Read the `DB_*` keys (or another connection's prefixed keys, see {@link DatabaseKeys}). Throws
 * an `EnvValidationError` listing every problem, without echoing secret values.
 *
 * **TLS** (`DB_SSLMODE`, or the URL's own `sslmode`): a server on this machine (loopback host or
 * socket) may use any mode. A remote server in production defaults to `verify-full`, and
 * `disable`/`prefer` are refused unless `DB_UNSAFE_NO_TLS=true` says so explicitly: Node drivers
 * can't fall back from TLS, so `prefer` would mean plaintext. Outside production the mode is
 * used as configured (`node strut security:check` warns about plaintext to another machine), so
 * a local Docker database with `DB_SSLMODE=disable` keeps working.
 *
 * **Migrations** connect with `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` and
 * `DB_MIGRATION_PASSWORD`, when set (see {@link migrationSettings}).
 *
 * **Opt-outs** are explicit and per connection: `DB_UNSAFE_NO_TLS=true` (plaintext to another
 * machine in production) and `DB_UNSAFE_PRIVILEGED_ROLE=true` (a PostgreSQL runtime role that is
 * a superuser, has `BYPASSRLS` or owns tenant tables, in production). Anything but `true`/`1`,
 * `false`/`0` or empty is a problem: a typo must never read as yes.
 *
 * **MySQL sign-in without TLS** (RFC-0007 amendment 1): for MySQL and MariaDB only,
 * `DB_SERVER_PUBLIC_KEY` (a pinned RSA public key) and `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` (off by
 * default) are read by `mysql-public-key.ts`. TLS with `DB_SSLMODE=verify-full` stays the
 * recommended fix.
 *
 * **MySQL URL parameters** (`mysql-url.ts`): a MySQL/MariaDB URL may carry only `connectTimeout`,
 * `socketPath` and the TLS mode; any other parameter is a problem naming it, because mysql2 would
 * apply it as a connection option over the framework's settings.
 *
 * **Query cancel** (RFC-0014 §4): `DB_QUERY_CANCEL=true` turns on server-side cancel of a
 * statement whose `withSignal()`/`timeout()` fires mid-statement; it is off by default. Off, the
 * caller is still rejected at once, a statement is never sent after its signal fired, and the
 * statement ends at its server-side timeout. Behind PgBouncer in transaction pooling, or a MySQL
 * proxy (ProxySQL, a managed proxy), keep it off until it is proven there: the cancel addresses a
 * server connection the proxy may have handed to someone else. `DB_MAX_CANCELS` (0–64, default 2)
 * caps the cancel connections per pool; anything else is a problem.
 *
 * **Statements the server keeps running.** An aborted statement keeps its pool place until it has
 * ended on the server, so a pool never holds more server connections than its size. On PostgreSQL
 * 14+ each connection gets `client_connection_check_interval` (`DB_CLIENT_CHECK_INTERVAL_MS`,
 * default 1 s), so a statement whose connection was closed stops on the server too.
 * `DB_RELEASE_CEILING_MS` (off by default) bounds how long any released connection waits for its
 * aborted statement, counted from the release, whether a server limit is known or not; it matters
 * most where none is (a MySQL write without server cancel, a half-open TCP connection). Past it the
 * connection is closed and counted as an orphan, trading the pool bound for a bounded wait, so set
 * it above the server limits in force. Prefer those (`DB_STATEMENT_TIMEOUT_MS`) or
 * `DB_QUERY_CANCEL`.
 *
 * @example
 * databaseSettings({ DB_CONNECTION: 'pgsql', DB_DATABASE: 'app' }, '/srv/app').port // 5432
 * databaseSettings({ DB_REPORTS_DRIVER: 'sqlite', DB_REPORTS_DATABASE: 'r.sqlite' }, root, {
 *   prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER',
 * }).filename // '<root>/r.sqlite'
 */
export function databaseSettings(
  env: EnvSource,
  root: string,
  keys: DatabaseKeys = {},
): DatabaseSettings {
  const prefix = keys.prefix ?? 'DB_'
  const driverKey = keys.driverKey ?? 'DB_CONNECTION'
  const environment = (keys.environment ?? value(env, 'APP_ENV') ?? 'production').toLowerCase()
  const key = (name: string): string => `${prefix}${name}`
  const problems: EnvProblem[] = []
  const rawUrl = value(env, key('URL'))
  // Without a driver key, a URL says which engine it is.
  const name = (value(env, driverKey) ?? schemeOf(rawUrl) ?? 'mysql').toLowerCase()
  let connection = CONNECTIONS[name]
  if (connection === undefined) {
    problems.push({
      key: driverKey,
      message: `must be mysql, mariadb, pgsql (or postgres) or sqlite, not "${name}"`,
    })
    connection = 'mysql'
  }
  const mysqlFamily = connection === 'mysql' || connection === 'mariadb'
  const checkUrl = (urlKey: string, url: string | undefined): void => {
    if (url === undefined || connection === 'sqlite') return
    let scheme: string | undefined
    try {
      scheme = new URL(url).protocol
    } catch {
      problems.push({
        key: urlKey,
        message: 'is not a valid URL (e.g. mysql://user:pass@host:3306/app)',
      })
    }
    const family = scheme === undefined ? undefined : URL_SCHEMES[scheme]
    if (scheme !== undefined && family === undefined)
      problems.push({
        key: urlKey,
        message: 'must start with mysql://, mariadb://, postgres:// or postgresql://',
      })
    else if (family !== undefined && (family === 'pgsql') !== (connection === 'pgsql'))
      problems.push({
        key: urlKey,
        message: `is a ${family === 'pgsql' ? 'PostgreSQL' : 'MySQL/MariaDB'} URL but ${driverKey} is ${name}`,
      })
    if (mysqlFamily) refuseMysqlUrlParams(url, urlKey, key, problems)
  }
  checkUrl(key('URL'), rawUrl)
  const split =
    rawUrl === undefined || connection === 'sqlite'
      ? undefined
      : splitUrlTls(
          rawUrl,
          { url: key('URL'), sslMode: key('SSLMODE'), sslCa: key('SSL_CA') },
          problems,
        )
  const url = split?.url
  const portText = value(env, key('PORT'))
  const port = portText === undefined ? DEFAULT_PORT[connection] : Number(portText)
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    problems.push({ key: key('PORT'), message: 'must be a port number from 1 to 65535' })
  const sslModeText = (value(env, key('SSLMODE')) ?? split?.mode)?.toLowerCase()
  if (sslModeText !== undefined && !SSL_MODES.has(sslModeText))
    problems.push({
      key: key('SSLMODE'),
      message: 'must be disable, prefer, require, verify-ca or verify-full',
    })
  const sslCa = fileOf(env, key('SSL_CA'), root, CA_FILE_LIMITS, problems)?.text
  const mysqlPublicKey = mysqlFamily ? readMysqlPublicKey(env, key, root, problems) : {}
  const unsafeNoTls = flag(env, key('UNSAFE_NO_TLS'), problems)
  const unsafePrivilegedRole = flag(env, key('UNSAFE_PRIVILEGED_ROLE'), problems)
  const queryCancel = flag(env, key('QUERY_CANCEL'), problems)
  const maxCancels = wholeNumberOf(env, key('MAX_CANCELS'), MAX_MAX_CANCELS, problems)
  const statementTimeoutMs = wholeNumberOf(
    env,
    key('STATEMENT_TIMEOUT_MS'),
    MAX_STATEMENT_TIMEOUT_MS,
    problems,
  )
  const clientCheckIntervalMs = wholeNumberOf(
    env,
    key('CLIENT_CHECK_INTERVAL_MS'),
    MAX_STATEMENT_TIMEOUT_MS,
    problems,
  )
  const releaseCeilingMs = wholeNumberOf(
    env,
    key('RELEASE_CEILING_MS'),
    MAX_RELEASE_CEILING_MS,
    problems,
  )

  const socket = value(env, key('SOCKET'))
  const host = value(env, key('HOST')) ?? '127.0.0.1'
  const local =
    connection === 'sqlite' ||
    (split === undefined ? socket !== undefined || isLoopbackHost(host) : split.local)
  const endpoint = split === undefined ? (socket ?? host) : split.where
  const production = environment === 'production'
  const tlsRules = {
    production,
    unsafeNoTls,
    key: key('SSLMODE'),
    unsafeKey: key('UNSAFE_NO_TLS'),
    problems,
  }
  const sslMode = tlsMode(sslModeText as DatabaseSslMode | undefined, {
    ...tlsRules,
    local,
    where: endpoint,
  })

  const migration =
    connection === 'sqlite'
      ? undefined
      : migrationCredentials(env, key, problems, {
          checkUrl,
          sslModeText: sslModeText as DatabaseSslMode | undefined,
          runtimeMode: sslMode,
          tlsRules,
        })
  if (problems.length > 0) throw new EnvValidationError(problems)

  const database = value(env, key('DATABASE'))
  const password = env[key('PASSWORD')]
  const base = {
    connection,
    host,
    port,
    database: database ?? (connection === 'sqlite' ? DEFAULT_SQLITE_FILE : 'strutvane'),
    username: value(env, key('USERNAME')) ?? (connection === 'pgsql' ? 'postgres' : 'root'),
    prefix,
    local,
    endpoint,
    production,
    ...(password !== undefined && password !== '' ? { password } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(socket !== undefined ? { socket } : {}),
    ...(sslMode !== undefined ? { sslMode } : {}),
    ...(sslCa !== undefined ? { sslCa } : {}),
    ...mysqlPublicKey,
    ...(unsafeNoTls ? { unsafeNoTls } : {}),
    ...(unsafePrivilegedRole ? { unsafePrivilegedRole } : {}),
    ...(migration !== undefined ? { migration } : {}),
    ...(queryCancel ? { queryCancel } : {}),
    ...(maxCancels !== undefined ? { maxCancels } : {}),
    ...(statementTimeoutMs !== undefined ? { statementTimeoutMs } : {}),
    ...(clientCheckIntervalMs !== undefined ? { clientCheckIntervalMs } : {}),
    ...(releaseCeilingMs !== undefined && releaseCeilingMs > 0 ? { releaseCeilingMs } : {}),
  }
  if (connection !== 'sqlite') return base
  const file = database ?? DEFAULT_SQLITE_FILE
  return { ...base, filename: file === ':memory:' || isAbsolute(file) ? file : resolve(root, file) }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/** The TLS rules every host of one connection is checked with (see {@link tlsMode}). */
interface TlsRules {
  readonly production: boolean
  readonly unsafeNoTls: boolean
  readonly key: string
  readonly unsafeKey: string
  readonly problems: EnvProblem[]
}

/**
 * The TLS mode a connection really uses, after the rules in {@link databaseSettings}. A server on
 * this machine keeps its mode. Outside production a server on another machine keeps it too,
 * except `prefer`, which means `require` there: libpq's `prefer` asks for TLS, and Node drivers
 * can't fall back, so passing it through would silently mean plaintext.
 */
function tlsMode(
  mode: DatabaseSslMode | undefined,
  context: TlsRules & { readonly local: boolean; readonly where: string },
): DatabaseSslMode | undefined {
  if (context.local) return mode
  if (!context.production) return mode === 'prefer' ? 'require' : mode
  if (mode === undefined) return 'verify-full'
  // Node drivers can't fall back from TLS to plaintext, so `prefer` connects without TLS.
  if ((mode === 'disable' || mode === 'prefer') && !context.unsafeNoTls)
    context.problems.push({
      key: context.key,
      message: `is ${mode} for ${context.where}, a server on another machine, in production: the connection (and its password) would travel unencrypted. Use verify-full (with the CA file for a private CA), or set ${context.unsafeKey}=true to accept plaintext`,
    })
  return mode
}

/**
 * Read `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` and `DB_MIGRATION_PASSWORD` (with the
 * connection's prefix). A password without a user is a problem, never ignored: migrating as the
 * runtime role by mistake is exactly what the keys exist to prevent. The migration URL carries no
 * TLS parameters of its own: `DB_SSLMODE` applies to it, checked against its own host.
 */
function migrationCredentials(
  env: EnvSource,
  key: (name: string) => string,
  problems: EnvProblem[],
  context: {
    readonly checkUrl: (urlKey: string, url: string | undefined) => void
    readonly sslModeText: DatabaseSslMode | undefined
    readonly runtimeMode: DatabaseSslMode | undefined
    readonly tlsRules: TlsRules
  },
): DatabaseMigrationCredentials | undefined {
  const urlKey = key('MIGRATION_URL')
  const migrationUrl = value(env, urlKey)
  const username = value(env, key('MIGRATION_USERNAME'))
  const password = env[key('MIGRATION_PASSWORD')]
  if (migrationUrl !== undefined) {
    context.checkUrl(urlKey, migrationUrl)
    const split = splitUrlTls(
      migrationUrl,
      { url: urlKey, sslMode: key('SSLMODE'), sslCa: key('SSL_CA') },
      problems,
    )
    if (split.mode !== undefined)
      problems.push({
        key: urlKey,
        message: `has a TLS parameter; migrations use ${key('SSLMODE')} like the app, so remove it from the URL`,
      })
    const sslMode = tlsMode(context.sslModeText, {
      ...context.tlsRules,
      local: split.local,
      where: split.where,
    })
    return {
      url: split.url,
      local: split.local,
      endpoint: split.where,
      ...(sslMode !== undefined ? { sslMode } : {}),
    }
  }
  if (username === undefined) {
    if (password !== undefined && password !== '')
      problems.push({
        key: key('MIGRATION_PASSWORD'),
        message: `is set without ${key('MIGRATION_USERNAME')}: set the owner role's name too, or remove the password`,
      })
    return undefined
  }
  return {
    username,
    ...(password !== undefined && password !== '' ? { password } : {}),
    ...(context.runtimeMode !== undefined ? { sslMode: context.runtimeMode } : {}),
  }
}

/**
 * The settings migrations and seeders connect with: the `DB_MIGRATION_*` owner credentials over
 * the runtime ones (a migration URL wins; a username replaces the user in `DB_URL` too), or the
 * settings unchanged when none are set.
 *
 * **Why a separate role:** the role that owns a table can turn its row-level security off or drop
 * its policies, so the role the app runs with must own nothing (ADR-0007 rule 4). The owner's
 * credentials are needed only by `node strut migrate`, `migrate:*` and `db:seed`.
 *
 * @example
 * await openDatabase(migrationSettings(settings), { forMigrations: { lockTimeoutMs: 10_000 } })
 */
export function migrationSettings(settings: DatabaseSettings): DatabaseSettings {
  const { migration, ...runtime } = settings
  if (migration === undefined) return runtime
  if (migration.url !== undefined) {
    const { sslMode: _sslMode, ...withoutTls } = runtime
    return {
      ...withoutTls,
      url: migration.url,
      local: migration.local === true,
      ...(migration.endpoint !== undefined ? { endpoint: migration.endpoint } : {}),
      ...(migration.sslMode !== undefined ? { sslMode: migration.sslMode } : {}),
    }
  }
  const username = migration.username ?? runtime.username
  const { password: _password, ...withoutPassword } = runtime
  const owner = {
    ...withoutPassword,
    username,
    ...(migration.password !== undefined ? { password: migration.password } : {}),
  }
  if (runtime.url === undefined) return owner
  const url = new URL(runtime.url)
  url.username = encodeURIComponent(username)
  url.password = migration.password === undefined ? '' : encodeURIComponent(migration.password)
  return { ...owner, url: url.toString() }
}

/**
 * The settings without secrets, for logs and `about`: engine, host, port, database, user, TLS.
 *
 * A connection URL loses its password **and its query string and fragment**: drivers accept the
 * password as a parameter too (`?password=…`), and other parameters can carry credentials or
 * tokens. Nothing in the query is needed to say which server and database this is; the TLS mode
 * is shown from the settings instead.
 *
 * @example
 * describeDatabase(settings) // 'mysql://root@127.0.0.1:3306/app (TLS: verify-full)'
 */
export function describeDatabase(settings: DatabaseSettings): string {
  if (settings.connection === 'sqlite') return `sqlite:${settings.filename ?? DEFAULT_SQLITE_FILE}`
  const tls = settings.sslMode === undefined ? '' : ` (TLS: ${settings.sslMode})`
  if (settings.url !== undefined) {
    const url = new URL(settings.url)
    url.password = ''
    url.search = ''
    url.hash = ''
    return `${url.toString()}${tls}`
  }
  const where = settings.socket ?? `${settings.host}:${settings.port}`
  return `${settings.connection}://${settings.username}@${where}/${settings.database}${tls}`
}

/** TLS options for a driver (`undefined` = no TLS). */
function tlsOptions(
  settings: DatabaseSettings,
): { readonly rejectUnauthorized: boolean; readonly ca?: string } | undefined {
  const mode = settings.sslMode
  // Node drivers can't fall back from TLS to plain text, so `prefer` connects without TLS. Use
  // `require` or `verify-full` for anything that crosses a network you don't own.
  if (mode === undefined || mode === 'disable' || mode === 'prefer') return undefined
  const ca = settings.sslCa !== undefined ? { ca: settings.sslCa } : {}
  // libpq's `require`: encrypted, certificate not verified. `verify-ca`/`verify-full`: verified
  // (Node always checks the host name too, so verify-ca behaves like verify-full).
  return { rejectUnauthorized: mode !== 'require', ...ca }
}

/** Options for {@link openDatabaseLazily}. */
export interface LazyDatabaseOptions {
  /** Checks on the freshly opened engine, before the first statement (see `lazyDriver`). */
  readonly afterOpen?: (driver: Driver) => Promise<void>
  /** The connection's configured name, reported on every query event (RFC-0042 O1). */
  readonly name?: string
}

/**
 * How a connection's TLS looks, for `node strut security:check`.
 *
 * | Connection | Status |
 * |---|---|
 * | SQLite, or a server on this machine (loopback host, socket) | pass, whatever the mode |
 * | `verify-full` / `verify-ca` to another machine | pass |
 * | `require` to another machine (encrypted, certificate not checked) | warn |
 * | plaintext to another machine, outside production or accepted with `DB_UNSAFE_NO_TLS` | warn |
 * | plaintext to another machine in production, not accepted | fail (the app refuses it too) |
 * | plaintext to another machine with MySQL public key retrieval on (`DB_ALLOW_PUBLIC_KEY_RETRIEVAL`), in any environment, accepted or not | fail |
 *
 * @example
 * tlsReport(settings) // { status: 'pass', detail: 'verify-full to db.example.com' }
 */
export function tlsReport(settings: DatabaseSettings): {
  readonly status: 'pass' | 'warn' | 'fail'
  readonly mode: DatabaseSslMode | 'none'
  readonly detail: string
} {
  if (settings.connection === 'sqlite')
    return { status: 'pass', mode: 'none', detail: 'SQLite file (no network)' }
  const mode = settings.sslMode ?? 'disable'
  const host = settings.url === undefined ? undefined : hostOf(settings.url)
  const where =
    settings.endpoint ??
    (settings.url === undefined
      ? (settings.socket ?? settings.host)
      : host === undefined || host === ''
        ? 'the local socket'
        : host)
  if (settings.local === true)
    return { status: 'pass', mode, detail: `${mode} to ${where} (this machine)` }
  if (mode === 'verify-full' || mode === 'verify-ca')
    return { status: 'pass', mode, detail: `${mode} to ${where}` }
  if (mode === 'require')
    return {
      status: 'warn',
      mode,
      detail: `require to ${where}: encrypted, but the server certificate is not verified. Use verify-full (with ${settings.prefix ?? 'DB_'}SSL_CA for a private CA).`,
    }
  const unsafeKey = `${settings.prefix ?? 'DB_'}UNSAFE_NO_TLS`
  const accepted = settings.unsafeNoTls === true
  const note = publicKeyRetrievalNote(settings, settings.prefix ?? 'DB_')
  // Public key retrieval over plaintext to another machine always fails, whatever the
  // environment and DB_UNSAFE_NO_TLS say (it exposes the password, not just the data).
  const fails = (settings.production === true && !accepted) || note !== ''
  return {
    status: fails ? 'fail' : 'warn',
    mode,
    detail: `${mode} to ${where}, another machine: the connection is not encrypted${accepted ? ` (accepted with ${unsafeKey})` : ''}.${note} Use verify-full.`,
  }
}

/**
 * The warning for a pool whose statements have no server-side limit (`DB_STATEMENT_TIMEOUT_MS=0`),
 * or `undefined`. Such a pool is for long-running jobs, not for one that serves a public API: a
 * cancelled statement then keeps its pool place until it really ends, however long that is.
 *
 * @example
 * statementTimeoutWarning({ ...settings, statementTimeoutMs: 0 }) // 'DB_STATEMENT_TIMEOUT_MS=0: …'
 */
export function statementTimeoutWarning(settings: DatabaseSettings): string | undefined {
  if (settings.statementTimeoutMs !== 0 || settings.connection === 'sqlite') return undefined
  const key = `${settings.prefix ?? 'DB_'}STATEMENT_TIMEOUT_MS`
  const pg =
    settings.connection === 'pgsql'
      ? ' On PostgreSQL the client gives up after its query timeout and closes the connection, but the server stops the statement only if it checks for closed connections (PostgreSQL 14+, DB_CLIENT_CHECK_INTERVAL_MS); otherwise it runs to its end.'
      : ''
  return `${key}=0: statements on this connection have no server-side time limit, so a cancelled statement keeps its pool place, and keeps running on the server, until it ends.${pg} Use it for long-running jobs, never for a connection that serves a public API.`
}

/** Options for {@link openDatabase}. */
export interface OpenDatabaseOptions {
  /**
   * Open the connection migrations and seeders use: one connection, no statement timeout, and a
   * PostgreSQL `lock_timeout` (`lockTimeoutMs`), so a schema change waiting behind live traffic
   * fails fast instead of queueing every request behind its own lock.
   */
  readonly forMigrations?: { readonly lockTimeoutMs: number }
  /**
   * The connection's configured name (`default`, `reports`, …), reported on every query event
   * (`QueryEvent.connection`, RFC-0042 O1). Leave it out for a connection with no app name.
   */
  readonly name?: string
}

/**
 * Open an ORM connection for the settings. MySQL-family servers are identified from their
 * version, so MariaDB gets its grammar whatever `DB_CONNECTION` says.
 *
 * @example
 * const connection = await openDatabase(databaseSettings(process.env, root))
 * useConnection(connection)
 */
export async function openDatabase(
  settings: DatabaseSettings,
  options: OpenDatabaseOptions = {},
): Promise<Connection> {
  if (options.forMigrations === undefined) warnAboutStatementTimeout(settings)
  const named = connectionOptions(options.name)
  switch (settings.connection) {
    case 'sqlite':
      return new Connection(sqliteDriver(settings.filename ?? DEFAULT_SQLITE_FILE), named)
    case 'pgsql':
      return new Connection(pgDriver(pgOptions(settings, options), cancelOptions(settings)), named)
    case 'mysql':
    case 'mariadb':
      return new Connection(
        await connectMysqlFamily(mysqlOptions(settings, options), cancelOptions(settings)),
        named,
      )
  }
}

/**
 * The connection an application's models use: built without any I/O, opened by the first
 * statement (Laravel's lazy connection), so requests and commands that never query (the `/up`
 * health route, `route:list`) never need the database, and a database that is down fails only the
 * work that needs it.
 *
 * The SQL grammar is fixed before the server answers, so for the MySQL family it is the one every
 * MySQL and MariaDB version runs: without `RETURNING` (an insert reads its row back by key). That
 * keeps an XAMPP MariaDB 10.4 configured as `mysql` (#43) working; the server version is still
 * detected when the pool opens, for its session settings (collation, SQL mode).
 *
 * @example
 * const connection = openDatabaseLazily(databaseSettings(process.env, root))
 * // nothing is open yet; `await User.first()` opens it
 */
export function openDatabaseLazily(
  settings: DatabaseSettings,
  options: LazyDatabaseOptions = {},
): Connection {
  const afterOpen = options.afterOpen === undefined ? {} : { afterOpen: options.afterOpen }
  const cancel = cancelOptions(settings)
  const named = connectionOptions(options.name)
  warnAboutStatementTimeout(settings)
  switch (settings.connection) {
    case 'sqlite': {
      const file = settings.filename ?? DEFAULT_SQLITE_FILE
      return new Connection(
        lazyDriver({ dialect: 'sqlite', open: async () => sqliteDriver(file), ...afterOpen }),
        named,
      )
    }
    case 'pgsql': {
      const pool = pgOptions(settings, {})
      return new Connection(
        lazyDriver({ dialect: 'postgres', open: async () => pgDriver(pool, cancel), ...afterOpen }),
        named,
      )
    }
    case 'mysql':
    case 'mariadb': {
      const pool = mysqlOptions(settings, {})
      return new Connection(
        lazyDriver({
          dialect: settings.connection,
          insertReturning: false,
          open: () => connectMysqlFamily(pool, cancel),
          ...afterOpen,
        }),
        named,
      )
    }
  }
}

/** The {@link Connection} options for a configured name (none: the connection's own default). */
function connectionOptions(name: string | undefined): { readonly name?: string } {
  return name === undefined ? {} : { name }
}

/** Log {@link statementTimeoutWarning} when it applies. */
function warnAboutStatementTimeout(settings: DatabaseSettings): void {
  const warning = statementTimeoutWarning(settings)
  if (warning !== undefined) reportDriverProblem(warning)
}

/**
 * The drivers' cancel options for the settings: server-side cancel only with
 * `DB_QUERY_CANCEL=true` (off by default), and `DB_MAX_CANCELS`, `DB_STATEMENT_TIMEOUT_MS`,
 * `DB_CLIENT_CHECK_INTERVAL_MS` and `DB_RELEASE_CEILING_MS` when set.
 */
function cancelOptions(settings: DatabaseSettings): {
  readonly cancel: boolean
  readonly maxCancels?: number
  readonly statementTimeoutMs?: number
  readonly clientCheckIntervalMs?: number
  readonly releaseCeilingMs?: number
} {
  return {
    cancel: settings.queryCancel === true,
    ...(settings.maxCancels === undefined ? {} : { maxCancels: settings.maxCancels }),
    ...(settings.statementTimeoutMs === undefined
      ? {}
      : { statementTimeoutMs: settings.statementTimeoutMs }),
    ...(settings.clientCheckIntervalMs === undefined
      ? {}
      : { clientCheckIntervalMs: settings.clientCheckIntervalMs }),
    ...(settings.releaseCeilingMs === undefined
      ? {}
      : { releaseCeilingMs: settings.releaseCeilingMs }),
  }
}

/** The node-postgres pool options for the settings. */
function pgOptions(
  settings: DatabaseSettings,
  options: OpenDatabaseOptions,
): Record<string, unknown> {
  const tls = tlsOptions(settings)
  const migrations = options.forMigrations
  return pgPoolOptions({
    driver: 'postgres',
    ...(settings.url !== undefined
      ? { url: settings.url }
      : {
          host: settings.socket ?? settings.host,
          port: settings.port,
          database: settings.database,
          user: settings.username,
          ...(settings.password !== undefined ? { password: settings.password } : {}),
        }),
    ...(tls !== undefined ? { ssl: tls } : {}),
    ...(migrations !== undefined
      ? {
          pool: {
            max: 1,
            statementTimeoutMs: 0,
            queryTimeoutMs: 0,
            lockTimeoutMs: migrations.lockTimeoutMs,
          },
        }
      : settings.statementTimeoutMs !== undefined
        ? { pool: { statementTimeoutMs: settings.statementTimeoutMs } }
        : {}),
  })
}

/**
 * The mysql2 pool options for the settings (also used for the version probe and the cancel
 * connection). Exported for tests only.
 *
 * @internal
 * @example
 * mysqlOptions({ ...settings, allowPublicKeyRetrieval: true }).allowPublicKeyRetrieval // true
 */
export function mysqlOptions(
  settings: DatabaseSettings,
  options: OpenDatabaseOptions = {},
): MysqlPoolOptions {
  const tls = tlsOptions(settings)
  return {
    ...(settings.url !== undefined
      ? { uri: settings.url.replace(/^mariadb:/, 'mysql:') }
      : {
          ...(settings.socket !== undefined
            ? { socketPath: settings.socket }
            : { host: settings.host, port: settings.port }),
          database: settings.database,
          user: settings.username,
          ...(settings.password !== undefined ? { password: settings.password } : {}),
        }),
    ...(tls !== undefined ? { ssl: tls } : {}),
    ...mysqlPublicKeyOptions(settings),
    ...(options.forMigrations !== undefined ? { connectionLimit: 1 } : {}),
  }
}
