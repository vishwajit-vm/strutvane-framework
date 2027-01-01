/**
 * MySQL 8.4+ through mysql2 (the default engine for new Strutvane apps).
 *
 * The pool settings are the part that matters; each one prevents a real bug:
 * - `timezone: 'Z'`: DATETIME has no zone, so both directions are UTC. Without it mysql2 uses the
 *   Node process' local zone and every timestamp shifts by the server's offset.
 * - `dateStrings: ['DATE']`: a DATE stays `'2026-11-14'`; as a JS Date it would become local
 *   midnight and could show the previous day.
 * - `supportBigNumbers`: BIGINT values beyond 2^53 come back as strings instead of rounded numbers
 *   (the ORM then refuses them loudly instead of corrupting ids).
 * - `decimalNumbers: false` (the default): DECIMAL stays an exact string, like on PostgreSQL.
 * - Statements go through `execute()`: real server-side prepared statements, cached per
 *   connection by mysql2, so values never touch the SQL text.
 * - A connection that fails mid-transaction is destroyed, never returned to the pool.
 * - Every new connection pins its session (security review F-08): a strict `sql_mode` (bad
 *   values are errors, not silently truncated or zeroed), UTC, and utf8mb4. Servers configured
 *   loosely (Laravel's usual setup, managed defaults) can't weaken the app's guarantees.
 * - `jsonStrings`: JSON columns arrive as text and the ORM parses them once. mysql2 would parse
 *   MySQL's JSON type and MariaDB 11's JSON alias itself, but MariaDB 10.4's JSON is a plain
 *   LONGTEXT; asking for text always makes every server behave the same.
 *
 * - Cancel (RFC-0014 §4): a statement run with a `signal` that fires mid-statement rejects at once;
 *   its pooled connection is destroyed, but only once the statement has ended (the pool slot stays
 *   taken until then, see `cancel.ts`). A statement with a signal or a time limit carries a
 *   server-side backstop that ends it on the server: the `MAX_EXECUTION_TIME` optimizer hint on a
 *   MySQL `SELECT`, `SET STATEMENT max_statement_time=… FOR` on MariaDB ({@link withBackstop}).
 *   With server-side cancel turned on (`cancel: true`, `DB_QUERY_CANCEL=true`; **off by
 *   default**) it is also stopped with `KILL QUERY <thread id>` on a separate, unpooled connection
 *   (the same credentials), at most `maxCancels` at once and the rest queued. Behind a proxy
 *   (ProxySQL, a managed proxy) the thread id may not be the server's: keep it off there.
 *
 * MariaDB (`DB_CONNECTION=mariadb`, what XAMPP ships) uses the same driver with its own dialect:
 * pass `{ dialect: 'mariadb' }`, or let {@link connectMysqlFamily} detect it from `VERSION()`.
 */
import { Socket } from 'node:net'
import type { Pool, PoolConnection } from 'mysql2/promise'

/**
 * mysql2 pool options (a URL as `uri`, or host/port/user/password/database/socketPath/ssl).
 * Declared structurally so `mysql2` stays an optional peer: it is loaded on first use.
 *
 * @example
 * const options: MysqlPoolOptions = { uri: 'mysql://app:secret@127.0.0.1:3306/app' }
 */
export interface MysqlPoolOptions {
  readonly uri?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly password?: string
  readonly database?: string
  readonly socketPath?: string
  readonly ssl?: string | Readonly<Record<string, unknown>>
  /**
   * The server's RSA public key (PEM) for a `caching_sha2_password` sign-in without TLS, so the
   * client never asks the server for it (`DB_SERVER_PUBLIC_KEY`).
   */
  readonly serverPublicKey?: string
  /**
   * Let mysql2 (3.26+) ask the server for its RSA public key over a connection without TLS
   * (`DB_ALLOW_PUBLIC_KEY_RETRIEVAL`). Off by default: someone on the network path could answer
   * with their own key and recover the password. Prefer TLS (`ssl`) or {@link serverPublicKey}.
   */
  readonly allowPublicKeyRetrieval?: boolean
  readonly connectionLimit?: number
  readonly [option: string]: unknown
}

/**
 * mysql2's `flags` option with `FOUND_ROWS` forced on (RFC-0042 W1): any `-FOUND_ROWS` the caller
 * passed is dropped and `FOUND_ROWS` added, so `UPDATE` reports matched rows on MySQL and MariaDB
 * like on PostgreSQL and SQLite. Other flags are kept as given.
 *
 * @example
 * withFoundRows('-FOUND_ROWS, COMPRESS') // ['COMPRESS', 'FOUND_ROWS']
 */
export function withFoundRows(flags: unknown): string[] {
  const given = Array.isArray(flags)
    ? flags.map((flag) => String(flag))
    : typeof flags === 'string'
      ? flags.split(',')
      : []
  const kept = given
    .map((flag) => flag.trim().toUpperCase())
    .filter((flag) => flag !== '' && flag !== '-FOUND_ROWS' && flag !== 'FOUND_ROWS')
  return [...kept, 'FOUND_ROWS']
}

/** mysql2/promise, loaded once on first use (an optional peer dependency). */
function loadMysql2(): Promise<typeof import('mysql2/promise')> {
  return import('mysql2/promise').then((module) => module.default ?? module)
}

import {
  assertReleaseCeiling,
  CANCEL_TIMEOUT_MS,
  CancelGate,
  cancellable,
  DEFAULT_MAX_CANCELS,
  InFlight,
  RELEASE_GRACE_MS,
  type RunningStatement,
  StatementCancelledError,
  StatementTimeLimitError,
  settleWithin,
} from './cancel.ts'
import type {
  AcquireOptions,
  Driver,
  DriverSession,
  QueryResult,
  Row,
  StatementOptions,
} from './driver.ts'
import { reportDriverProblem } from './report.ts'
import { ConnectionSlots } from './slots.ts'

/** How long closing a discarded connection may take before its socket is closed by force. */
const CLOSE_TIMEOUT_MS = 5_000

/**
 * The TCP keep-alive delay a pool gets when the app sets none (`keepAliveInitialDelay`), in
 * milliseconds. mysql2 turns keep-alive on but leaves the delay to the operating system (two hours
 * on Linux), so a connection whose network path went silent mid-statement (a half-open TCP
 * connection) would keep its pool place that long when the statement has no known server limit.
 * With 30 s, the operating system starts probing after 30 s of silence and the socket fails once
 * the probes go unanswered (how many and how often is the operating system's setting). The app's
 * own `keepAliveInitialDelay` wins.
 */
export const DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS = 30_000

/** The socket under a mysql2 pooled connection (`connection.connection.stream`), when present. */
function socketOf(connection: PoolConnection): Socket | undefined {
  const core: unknown = Reflect.get(connection, 'connection')
  const stream: unknown =
    typeof core === 'object' && core !== null ? Reflect.get(core, 'stream') : undefined
  return stream instanceof Socket ? stream : undefined
}

/** Resolves once `socket` has closed (at once when there is none or it already closed). */
function socketClosed(socket: Socket | undefined): Promise<void> {
  if (socket === undefined || socket.closed) return Promise.resolve()
  return new Promise<void>((resolve) => {
    socket.once('close', () => resolve())
  })
}

/**
 * The prepared statements mysql2 keeps per connection (its default, 16 000, is far too many).
 *
 * **Fleet arithmetic:** the server caps prepared statements across *all* connections
 * (`max_prepared_stmt_count`, 16 382 by default). Every app instance can hold up to
 * pool size × 256, so instances × pool size × 256 must stay below the server's cap: 6 instances
 * with 10 connections each use at most 15 360. Above that, raise `max_prepared_stmt_count` or pass
 * a lower `maxPreparedStatements` in the pool options (which win over this default).
 */
const MAX_PREPARED_STATEMENTS = 256

/**
 * The session's own statement limit, read once per server connection: `0` = none, `null` = the
 * server would not say (an old server, a proxy that refuses the variable).
 */
const limitsInForce = new WeakMap<object, number | null>()

/** The key a server connection is cached under: mysql2's connection behind the promise wrapper. */
function limitKey(connection: PoolConnection): object {
  const core: unknown = Reflect.get(connection, 'connection')
  return typeof core === 'object' && core !== null ? core : connection
}

/**
 * A statement that may change the session's own limit (`SET SESSION max_execution_time = …`,
 * `SET @@max_statement_time = …`): the cached value is read again before the next limited statement.
 */
const SESSION_LIMIT_SETTING = /\bmax_(?:execution|statement)_time\b/i

/** Forget the cached limit of a connection whose statement may have changed it. */
function forgetLimitInForce(connection: PoolConnection, sql: string): void {
  if (SESSION_LIMIT_SETTING.test(sql)) limitsInForce.delete(limitKey(connection))
}

/**
 * Errors that mean "this server will not say": the variable doesn't exist on it (an old server:
 * 1193 ER_UNKNOWN_SYSTEM_VARIABLE, 1238 ER_INCORRECT_GLOBAL_LOCAL_VAR) or the account may not read
 * it (1044, 1045, 1142, 1143, 1227: access denied). Asking again would get the same answer.
 */
const LIMIT_NOT_REPORTED: ReadonlySet<number> = new Set([1193, 1238, 1044, 1045, 1142, 1143, 1227])

/**
 * The time limit a connection's session already has, in milliseconds: MySQL's
 * `@@max_execution_time` (SELECT only), MariaDB's `@@max_statement_time` (seconds). Read on the
 * connection's first statement that needs a backstop, cached for the connection's lifetime, and
 * read again after a statement that may have changed it. `undefined` when the server will not say
 * (the variable is unknown to it, or the account may not read it): cached as unknown, then no hint
 * is sent at all (one warning per pool), since one could raise a limit the driver can't see.
 * Every other failure is the statement's own and is thrown, never cached: a read the server never
 * answers (a time-limit failure), an interrupted read (1317 ER_QUERY_INTERRUPTED, a `KILL QUERY`)
 * and a fatal error (the connection is gone).
 */
export async function limitInForce(
  connection: PoolConnection,
  dialect: 'mysql' | 'mariadb',
  warnUnknown: (error: unknown) => void,
): Promise<number | undefined> {
  const key = limitKey(connection)
  const known = limitsInForce.get(key)
  if (known !== undefined) return known ?? undefined
  let rows: unknown
  try {
    ;[rows] = await connection.query({
      sql:
        dialect === 'mysql'
          ? 'SELECT @@SESSION.max_execution_time AS v'
          : 'SELECT @@SESSION.max_statement_time AS v',
      // Bounded like a cancel: a server that stopped answering must not hold the statement.
      timeout: CANCEL_TIMEOUT_MS,
    })
  } catch (error) {
    if (!notReported(error)) throw error
    limitsInForce.set(key, null)
    warnUnknown(error)
    return undefined
  }
  const first = Array.isArray(rows) ? rows[0] : undefined
  const raw = Number(isRow(first) ? first['v'] : 0)
  const ms =
    Number.isFinite(raw) && raw > 0 ? Math.round(dialect === 'mysql' ? raw : raw * 1000) : 0
  limitsInForce.set(key, ms)
  return ms
}

/** Did the server refuse to report a variable (see {@link LIMIT_NOT_REPORTED})? */
function notReported(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if (Reflect.get(error, 'fatal') === true) return false
  const errno: unknown = Reflect.get(error, 'errno')
  return typeof errno === 'number' && LIMIT_NOT_REPORTED.has(errno)
}

/**
 * Did a time limit end the statement? `server`: the server stopped it (MySQL 3024
 * ER_QUERY_TIMEOUT, MariaDB 1969 ER_STATEMENT_TIMEOUT); `client`: mysql2's per-query timeout
 * gave up on it (the server may still be running it, so the connection is discarded).
 */
function timeLimitKind(error: unknown): 'server' | 'client' | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const errno: unknown = Reflect.get(error, 'errno')
  const code: unknown = Reflect.get(error, 'code')
  if (errno === 3024 || errno === 1969) return 'server'
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT') return 'client'
  return undefined
}

/** mysql2's own default pool size, used when the options don't set `connectionLimit`. */
const MYSQL_DEFAULT_CONNECTION_LIMIT = 10

/**
 * Which server of the MySQL family is on the other end, and what it supports.
 *
 * @example
 * const server: MysqlServer = { dialect: 'mariadb', insertReturning: true }
 */
export interface MysqlServer {
  readonly dialect: 'mysql' | 'mariadb'
  /** `INSERT … RETURNING` (MariaDB 10.5+). Undefined means "the dialect's default". */
  readonly insertReturning?: boolean
}

/**
 * Cancel settings (RFC-0014 §4).
 *
 * @example
 * mysqlDriver({ uri }, { dialect: 'mysql' }, { cancel: true, maxCancels: 4 })
 */
export interface MysqlCancelOptions {
  /**
   * Send `KILL QUERY` for a statement whose signal fired mid-statement. Default `false`
   * (`DB_QUERY_CANCEL`): the caller is still rejected at once and the connection destroyed, and
   * the statement ends at its backstop. Keep it off behind ProxySQL or a managed proxy (the
   * thread id may not be the server's) until it is proven there.
   */
  readonly cancel?: boolean
  /**
   * Concurrent `KILL QUERY` connections, 0–64 (default 2, `DB_MAX_CANCELS`). Further cancels wait
   * in a queue no longer than the pool, so the pool never holds more than
   * `connectionLimit + maxCancels` server connections.
   */
  readonly maxCancels?: number
  /**
   * The server-side backstop, in milliseconds, for a statement that has a signal but no time limit
   * of its own (`timeout(ms)` sets one). Default {@link DEFAULT_BACKSTOP_MS} (5 s, the
   * PostgreSQL pool's default `statement_timeout`); `0` sends none.
   */
  readonly statementTimeoutMs?: number
  /**
   * The longest a released connection waits for its aborted statement, in milliseconds, whatever
   * the server limits are (`DB_RELEASE_CEILING_MS`); past it the connection is closed and counted
   * in `orphans`. Default: none (see `InFlight`): a MySQL write has no server limit, so without
   * server cancel its place is held until it ends.
   */
  readonly releaseCeilingMs?: number
}

/** The default backstop for a statement with a signal and no time limit (see above). */
export const DEFAULT_BACKSTOP_MS = 5_000

/** The longest backstop: one day, like `timeout(ms)`. */
const MAX_BACKSTOP_MS = 86_400_000

/** The steps per decade a backstop is rounded down to (the E12-like series 1, 1.2 … 8). */
const BACKSTOP_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8] as const

/**
 * Round a backstop **down** to the step at or below it: 1, 2, 3 … 10, 12, 15, 20, 25, 30, 40, 50,
 * 60, 80, 100 … ms (at most one day).
 *
 * **Why steps:** the backstop is written into the statement text, and mysql2 prepares and caches
 * one server-side statement per distinct text. A remaining time to the millisecond would create
 * a new prepared statement for almost every query; with steps there are at most about 75 variants
 * per statement (and the pool caps the cache, see `maxPreparedStatements`). **Why down:** the
 * server must never let a statement run longer than the caller allowed. Ending at most a fifth
 * earlier is reported as the caller's own timeout (`query_timed_out`).
 *
 * @example
 * backstopStep(300) // 300
 * backstopStep(4_999) // 4000
 */
export function backstopStep(ms: number): number {
  if (Number.isNaN(ms)) return 1
  if (ms >= MAX_BACKSTOP_MS) return MAX_BACKSTOP_MS
  const wanted = Math.max(1, Math.floor(ms))
  let best = 1
  for (let scale = 1; scale <= MAX_BACKSTOP_MS; scale *= 10)
    for (const step of BACKSTOP_STEPS) {
      const value = Math.round(step * scale)
      if (value <= wanted && value > best) best = value
    }
  return best
}

/**
 * What to send for a statement that should end within `wantedMs` on a connection whose session
 * already has a limit of `inForceMs` (`0` = none): the backstop must never *raise* that limit.
 * Returns the hint to write (none when the limit in force is already as low) and the limit the
 * statement really runs under.
 *
 * @example
 * planBackstop(60_000, 1_000) // { limitMs: 1000 } (no hint: the session's 1 s stays in force)
 * planBackstop(300, 0) // { hintMs: 300, limitMs: 300 }
 */
export function planBackstop(
  wantedMs: number,
  inForceMs: number,
): { readonly hintMs?: number; readonly limitMs: number } {
  const step = backstopStep(wantedMs)
  if (inForceMs > 0 && inForceMs <= step) return { limitMs: inForceMs }
  return { hintMs: step, limitMs: step }
}

/**
 * What a statement is sent with, and the limit the server is known to stop it by (`undefined`:
 * none known; then the driver neither gives up on it client-side nor frees its pool place early).
 *
 * - MySQL: `MAX_EXECUTION_TIME` (the hint and the session limit) only applies to `SELECT`, so a
 *   write has no known limit. MySQL also ignores it for a `SELECT` that is not read-only, one that
 *   calls a stored function which writes: the driver can't see that from the text, so such a
 *   statement counts as limited, its connection is given up on at the limit (counted in
 *   `orphans`) and it may still run, and commit, on the server. Don't call writing functions
 *   from a `SELECT` sent with a signal or a time limit, or turn on server cancel.
 * - An executable comment (`/*! … *\/`, MariaDB's `/*M! … *\/`) is SQL to the server, so a
 *   statement that starts with one is never taken for a `SELECT`: it gets no hint.
 * - MariaDB: `max_statement_time` applies to every statement; `SET STATEMENT` wraps reads and
 *   writes.
 * - An unknown session limit (`inForceMs` undefined) sends no hint: it could raise a limit the
 *   driver can't see.
 *
 * @example
 * planStatement('mysql', 'UPDATE t SET a = 1', 300, 0) // {} (no hint, no known limit)
 * planStatement('mariadb', 'UPDATE t SET a = 1', 300, 0) // { hintMs: 300, serverLimitMs: 300 }
 */
export function planStatement(
  dialect: 'mysql' | 'mariadb',
  sql: string,
  wantedMs: number,
  inForceMs: number | undefined,
): { readonly hintMs?: number; readonly serverLimitMs?: number } {
  if (inForceMs === undefined) return {}
  const covered = dialect === 'mysql' ? MYSQL_SELECT.test(sql) : MARIADB_BACKSTOP.test(sql)
  if (!covered)
    // MariaDB's session limit still applies to a statement it can't wrap; MySQL's doesn't.
    return dialect === 'mariadb' && inForceMs > 0 ? { serverLimitMs: inForceMs } : {}
  const plan = planBackstop(wantedMs, inForceMs)
  return plan.hintMs === undefined
    ? { serverLimitMs: plan.limitMs }
    : { hintMs: plan.hintMs, serverLimitMs: plan.limitMs }
}

/**
 * Comments that may lead a statement: not an optimizer hint `/*+`, and not an executable comment
 * (`/*!`, `/*!50000`, MariaDB's `/*M!`), which the server runs as SQL: what follows it is not
 * necessarily the statement's verb.
 */
// Each alternative starts with a different character and a block comment can't run past its
// own `*/`, so matching is linear in the statement length (no backtracking across comments).
const LEADING = String.raw`(?:\s|/\*(?![+!]|M!)(?:[^*]|\*(?!/))*\*/|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))*`
/** Statements MariaDB's `SET STATEMENT … FOR` wraps (never transaction control or DDL). */
const MARIADB_BACKSTOP = new RegExp(
  `^${LEADING}(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\\b`,
  'i',
)
/** The only statements MySQL's `MAX_EXECUTION_TIME` hint applies to (after any comments). */
const MYSQL_SELECT = new RegExp(`^(${LEADING})SELECT\\b`, 'i')

/**
 * Add a server-side time limit of `hintMs` (already a step, see {@link planBackstop}) to a
 * statement: MySQL's `MAX_EXECUTION_TIME` optimizer hint on a `SELECT` (MySQL ignores it
 * elsewhere; those statements are bounded by the driver's client-side timeout), or MariaDB's
 * `SET STATEMENT max_statement_time=<seconds> FOR …` on reads and writes. Leading comments are
 * allowed. Other statements are returned unchanged. The value is a number the driver computed,
 * never text from outside.
 *
 * @example
 * withBackstop('mysql', 'SELECT 1', 300) // 'SELECT /*+ MAX_EXECUTION_TIME(300) *\/ 1'
 * withBackstop('mariadb', 'SELECT 1', 300) // 'SET STATEMENT max_statement_time=0.3 FOR SELECT 1'
 */
export function withBackstop(dialect: 'mysql' | 'mariadb', sql: string, hintMs: number): string {
  const limit = backstopStep(hintMs)
  if (dialect === 'mysql')
    return sql.replace(
      MYSQL_SELECT,
      (_match, lead: string) => `${lead}SELECT /*+ MAX_EXECUTION_TIME(${String(limit)}) */`,
    )
  return MARIADB_BACKSTOP.test(sql)
    ? `SET STATEMENT max_statement_time=${String(limit / 1000)} FOR ${sql.trimStart()}`
    : sql
}

/**
 * The version-detection hook: read a `VERSION()` string and say which dialect it is.
 *
 * MariaDB reports `11.4.13-MariaDB-ubu2404`; old MariaDB handshakes prefix `5.5.5-` to keep old
 * MySQL clients happy (`5.5.5-10.4.32-MariaDB`). `INSERT … RETURNING` exists from MariaDB 10.5.
 *
 * @example
 * detectMysqlServer('8.4.13') // { dialect: 'mysql' }
 * detectMysqlServer('10.4.32-MariaDB') // { dialect: 'mariadb', insertReturning: false }
 */
export function detectMysqlServer(version: string): MysqlServer {
  if (!/mariadb/i.test(version)) return { dialect: 'mysql' }
  const match = /(?:^5\.5\.5-)?(\d+)\.(\d+)/.exec(version)
  const major = Number(match?.[1] ?? 0)
  const minor = Number(match?.[2] ?? 0)
  return { dialect: 'mariadb', insertReturning: major > 10 || (major === 10 && minor >= 5) }
}

/**
 * Connect to a MySQL-family server and pick the dialect from its version (one extra round trip at
 * boot). Use it when `DB_CONNECTION` doesn't say, or to check that it says the truth.
 *
 * @example
 * const driver = await connectMysqlFamily({ uri: process.env.DATABASE_URL })
 */
export async function connectMysqlFamily(
  options: MysqlPoolOptions,
  cancel: MysqlCancelOptions = {},
): Promise<Driver> {
  const mysql = await loadMysql2()
  const probe = await mysql.createConnection({ ...options })
  try {
    const [rows] = await probe.query('SELECT VERSION() AS version')
    const first = Array.isArray(rows) ? rows[0] : undefined
    const version = isRow(first) ? String(first['version']) : ''
    return mysqlDriver(options, detectMysqlServer(version), cancel)
  } finally {
    await probe.end()
  }
}

/**
 * Connect to MySQL (or MariaDB) with a connection URL or mysql2 options (merged over the safe
 * defaults).
 *
 * @example
 * const driver = mysqlDriver({ uri: 'mysql://app:secret@127.0.0.1:3306/app' })
 * const maria = mysqlDriver({ uri }, { dialect: 'mariadb' })
 */
export function mysqlDriver(
  options: MysqlPoolOptions,
  server: MysqlServer = { dialect: 'mysql' },
  cancel: MysqlCancelOptions = {},
): Driver & { readonly activeCancels: number; readonly orphans: number } {
  let pool: Promise<Pool> | undefined
  let closed = false
  const requested = options.connectionLimit ?? MYSQL_DEFAULT_CONNECTION_LIMIT
  const limit =
    Number.isSafeInteger(requested) && requested > 0 ? requested : MYSQL_DEFAULT_CONNECTION_LIMIT
  const gate = new CancelGate(
    cancel.cancel === true ? (cancel.maxCancels ?? DEFAULT_MAX_CANCELS) : 0,
    limit,
  )
  // mysql2 frees a destroyed connection's place at once, before the server has closed it; the
  // driver counts connections itself so a destroyed one keeps its place until its socket closed.
  const slots = new ConnectionSlots(limit, {
    wait: options['waitForConnections'] !== false,
    queueLimit:
      typeof options['queueLimit'] === 'number' && Number.isSafeInteger(options['queueLimit'])
        ? options['queueLimit']
        : 0,
  })
  let warnedUnknownLimit = false
  const warnUnknown = (error: unknown): void => {
    if (warnedUnknownLimit) return
    warnedUnknownLimit = true
    reportDriverProblem(
      'The database would not report its session statement limit; statements are sent without a per-statement limit hint.',
      error,
    )
  }
  let orphans = 0
  const signalBackstop = cancel.statementTimeoutMs ?? DEFAULT_BACKSTOP_MS
  if (!Number.isSafeInteger(signalBackstop) || signalBackstop < 0)
    throw new RangeError(
      `statementTimeoutMs must be a whole number of milliseconds from 0; got ${String(signalBackstop)}.`,
    )
  /** The backstop for one statement: its own time left, else the default when it has a signal. */
  const backstopFor = (statement: StatementOptions | undefined): number | undefined => {
    if (statement?.timeoutMs !== undefined) return statement.timeoutMs
    if (statement?.signal !== undefined && signalBackstop > 0) return signalBackstop
    return undefined
  }
  // Checked now, not at the first release: a bad value must fail where it is configured.
  const inFlightOptions = { releaseCeilingMs: assertReleaseCeiling(cancel.releaseCeilingMs ?? 0) }
  const settings = sessionSettings(server.dialect)
  const open = (): Promise<Pool> => {
    pool ??= loadMysql2().then((mysql) => {
      const created = mysql.createPool({
        connectionLimit: MYSQL_DEFAULT_CONNECTION_LIMIT,
        keepAliveInitialDelay: DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS,
        // Each distinct statement text is a server-side prepared statement held per connection;
        // mysql2 keeps 16 000 by default, more than a server allows in total
        // (max_prepared_stmt_count, 16 382). The least recently used ones are closed past this.
        maxPreparedStatements: MAX_PREPARED_STATEMENTS,
        ...options,
        // RFC-0042 W1: affected rows must count rows *matched*, not rows changed, or a
        // compare-and-set update that writes the value a row already has would report 0 on MySQL
        // and MariaDB but 1 everywhere else. mysql2 sets CLIENT_FOUND_ROWS by default; it is
        // pinned here so an app's `flags: '-FOUND_ROWS'` can't silently turn it off.
        flags: withFoundRows(options['flags']),
        timezone: 'Z',
        dateStrings: ['DATE'],
        supportBigNumbers: true,
        bigNumberStrings: false,
        decimalNumbers: false,
        jsonStrings: true,
      })
      // mysql2 runs commands on one connection in order, so this SET always precedes the first
      // query. A failing SET is fatal for that connection (checked): it never serves unpinned.
      created.pool.on('connection', (connection) => {
        connection.query(settings)
      })
      return created
    })
    return pool
  }

  return {
    dialect: server.dialect,
    ...(server.insertReturning === undefined ? {} : { insertReturning: server.insertReturning }),
    /** `KILL QUERY` connections open right now (bounded by `maxCancels`). */
    get activeCancels(): number {
      return gate.active
    },
    /**
     * Connections closed by force while the server may still have been running their statement: a
     * cancelled statement that did not end by its ceiling, a statement the client-side timeout
     * gave up on, or a close the server did not finish.
     */
    get orphans(): number {
      return orphans
    },
    // The acquire signal is not used here: the connection races the pool wait (rule 2).
    async acquire(acquireOptions?: AcquireOptions): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This MySQL pool is closed. Create a new connection instead of reusing a closed one.',
        )
      const giveBack = await slots.take(acquireOptions?.signal)
      let connection: PoolConnection
      try {
        if (closed)
          throw new Error(
            'This MySQL pool is closed. Create a new connection instead of reusing a closed one.',
          )
        connection = await (await open()).getConnection()
      } catch (error) {
        giveBack()
        throw error
      }
      let released = false
      // Set once a statement was aborted mid-flight: destroy on release, whatever happens (rule 3).
      let poisoned = false
      // Set when the client-side timeout gave up on a statement: close the socket at once.
      let stuck = false
      const inFlight = new InFlight(reportDriverProblem, inFlightOptions)
      return {
        run: (sql, params, statement) => {
          const wanted = backstopFor(statement)
          const send = async (running: RunningStatement): Promise<QueryResult> => {
            if (wanted === undefined) {
              const result = await runOn(connection, sql, params)
              forgetLimitInForce(connection, sql)
              return result
            }
            let inForce: number | undefined
            try {
              // Never raise the limit the session already has (a global or per-user default).
              inForce = await limitInForce(connection, server.dialect, warnUnknown)
            } catch (error) {
              if (timeLimitKind(error) !== 'client') throw error
              // The connection didn't answer a variable read: it is dead. Nothing of the caller's
              // was sent, so nothing can still run on the server (not an orphan).
              poisoned = true
              stuck = true
              reportDriverProblem(
                'A database connection did not answer within the time limit; it was closed.',
              )
              throw new StatementTimeLimitError(error, false)
            }
            try {
              const signal = statement?.signal
              if (signal?.aborted === true) throw new StatementCancelledError(signal.reason)
              const plan = planStatement(server.dialect, sql, wanted, inForce)
              if (plan.serverLimitMs !== undefined) running.limitKnown(plan.serverLimitMs)
              const text =
                plan.hintMs === undefined ? sql : withBackstop(server.dialect, sql, plan.hintMs)
              // The client-side timeout only where the server is known to stop the statement:
              // giving up earlier would free the place while the server may still run it.
              const result = await runOn(
                connection,
                text,
                params,
                plan.serverLimitMs === undefined
                  ? undefined
                  : plan.serverLimitMs + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS,
              )
              forgetLimitInForce(connection, sql)
              return result
            } catch (error) {
              const kind = timeLimitKind(error)
              if (kind === undefined) throw error
              if (kind === 'client') {
                // The server never answered within its own limit: the connection is dead. Don't
                // wait for it to close politely either.
                poisoned = true
                stuck = true
                orphans++
                reportDriverProblem(
                  'A statement got no answer within its time limit; its connection was closed.',
                )
              }
              throw new StatementTimeLimitError(error, kind === 'server')
            }
          }
          return cancellable(
            () => {
              // Each statement is followed on its own: a caller rejected early may send the next
              // one while this one still runs on the server.
              const running = inFlight.open()
              return running.track(send(running))
            },
            statement?.signal,
            () => {
              poisoned = true
              const threadId = connection.threadId
              if (Number.isSafeInteger(threadId) && threadId > 0)
                gate.submit(
                  () => killQuery(options, threadId),
                  () => inFlight.busy,
                )
            },
          )
        },
        release(broken = false) {
          if (released) return
          released = true
          // The slot is given back only once the statement has ended on the server, or at the
          // ceiling (InFlight): then the socket is closed by force first.
          let overdue = false
          inFlight.whenIdle(
            () => {
              if (!broken && !poisoned) {
                try {
                  connection.release()
                  giveBack()
                  return
                } catch (error) {
                  // mysql2 would keep counting it as in use: close it instead (below).
                  reportDriverProblem(
                    'Returning a MySQL connection to its pool failed; it was closed instead.',
                    error,
                  )
                }
              }
              // destroy() half-closes the socket; it closes once the server has closed its end.
              let gone: Promise<void>
              const socket = socketOf(connection)
              try {
                gone = socketClosed(socket)
                connection.destroy()
              } catch (error) {
                reportDriverProblem('Closing a MySQL connection failed.', error)
                socket?.destroy()
                giveBack()
                return
              }
              const forced = overdue || stuck
              void settleWithin(gone, forced ? 0 : CLOSE_TIMEOUT_MS, () => {
                if (!forced) {
                  // The server did not close it in time. Counted only when a statement may still
                  // run there (an aborted one); an idle discard is only reported.
                  if (poisoned) orphans++
                  reportDriverProblem(
                    poisoned
                      ? 'A discarded MySQL connection was not closed by the server in time; it was closed by force, and the server may still be running its statement.'
                      : 'A discarded MySQL connection was not closed by the server in time; it was closed by force.',
                  )
                }
                socket?.destroy()
              }).then(giveBack)
            },
            () => {
              overdue = true
              orphans++
              poisoned = true
              socketOf(connection)?.destroy()
            },
          )
        },
      }
    },
    async close() {
      if (closed) return
      closed = true
      if (pool !== undefined) await (await pool).end()
    },
  }
}

/** mysql2 options that only a pool understands (a single connection warns about them). */
const POOL_ONLY_OPTIONS: ReadonlySet<string> = new Set([
  'connectionLimit',
  'waitForConnections',
  'queueLimit',
  'maxIdle',
  'idleTimeout',
])

/** The connection `KILL QUERY` is sent on (structural, so tests can stand in for a server). */
export interface KillerConnection {
  query(sql: string): Promise<unknown>
  destroy(): void
  /** Send COM_QUIT (mysql2 resolves at once; `end` fires once the server closed the socket). */
  end?(): Promise<void>
  once?(event: 'end', listener: () => void): unknown
}

/**
 * Close a cancel connection the polite way: COM_QUIT, then wait until the server closed it. A
 * plain socket close counts as an aborted client on the server (`Aborted_clients`, a warning in its
 * log) and its thread may linger a moment; the caller's time limit still bounds the wait.
 */
async function quit(connection: KillerConnection): Promise<void> {
  const { end, once } = connection
  if (end === undefined || once === undefined) return
  const closed = new Promise<void>((resolve) => {
    once.call(connection, 'end', resolve)
  })
  await end.call(connection)
  await closed
}

/** Options for {@link killQuery}. */
export interface KillQueryOptions {
  /** How long the whole cancel may take: connect, `KILL QUERY`, close. Default 5 s. */
  readonly timeoutMs?: number
  /** Opens the cancel connection. Default: `mysql2`'s `createConnection`. */
  readonly connect?: (options: Readonly<Record<string, unknown>>) => Promise<KillerConnection>
}

/**
 * Stop the statement running on `threadId` with `KILL QUERY`, on a new unpooled connection with the
 * pool's own credentials. The id is a server-issued integer, checked by the caller and written as a
 * literal (KILL takes no placeholder).
 *
 * The **whole** cancel (connect, `KILL QUERY`, close) is bounded by `timeoutMs`: a server that
 * accepts the connection and then stalls must not keep a cancel slot (and the killer connection)
 * forever. On timeout the killer connection is destroyed, including one that finishes connecting
 * later. Never rejects: errors (the thread already finished: "Unknown thread id") are ignored.
 *
 * @example
 * await killQuery({ uri }, 42)
 */
export async function killQuery(
  options: MysqlPoolOptions,
  threadId: number,
  kill: KillQueryOptions = {},
): Promise<void> {
  const timeoutMs = kill.timeoutMs ?? CANCEL_TIMEOUT_MS
  const single = Object.fromEntries(
    Object.entries(options).filter(([key]) => !POOL_ONLY_OPTIONS.has(key)),
  )
  const connect =
    kill.connect ??
    (async (settings: Readonly<Record<string, unknown>>): Promise<KillerConnection> =>
      (await loadMysql2()).createConnection({ ...settings }))
  let killer: KillerConnection | undefined
  let timedOut = false
  const work = (async (): Promise<void> => {
    const opened = await connect({ ...single, connectTimeout: timeoutMs })
    if (timedOut) {
      opened.destroy()
      return
    }
    killer = opened
    try {
      await opened.query(`KILL QUERY ${String(threadId)}`)
      await quit(opened)
    } finally {
      opened.destroy()
    }
  })()
  await settleWithin(work, timeoutMs, () => {
    timedOut = true
    killer?.destroy()
  })
}

/**
 * The session every connection runs with. STRICT_ALL_TABLES turns truncation and bad values into
 * errors; NO_BACKSLASH_ESCAPES makes string literals standard SQL (the ORM never writes literals,
 * but raw SQL and the migration DDL do). The connection collation is binary: MySQL's
 * `utf8mb4_0900_bin`, MariaDB's `utf8mb4_nopad_bin` (MariaDB only accepts the 0900 names from 11.4.5,
 * and its plain `utf8mb4_bin` is PAD SPACE: `'resume ' = 'resume'` is true there, checked on 11.4.13).
 *
 * @example
 * sessionSettings('mariadb') // "SET SESSION sql_mode = '…', time_zone = '+00:00', NAMES utf8mb4 COLLATE utf8mb4_nopad_bin"
 */
export function sessionSettings(dialect: 'mysql' | 'mariadb'): string {
  return (
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,ONLY_FULL_GROUP_BY,NO_BACKSLASH_ESCAPES', " +
    `time_zone = '+00:00', NAMES utf8mb4 COLLATE ${dialect === 'mariadb' ? 'utf8mb4_nopad_bin' : 'utf8mb4_0900_bin'}`
  )
}

async function runOn(
  connection: PoolConnection,
  sql: string,
  params: readonly unknown[],
  timeoutMs?: number,
): Promise<QueryResult> {
  // Transaction control (BEGIN, SAVEPOINT …) can't be prepared in MySQL's binary protocol.
  if (params.length === 0 && /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) {
    await connection.query(sql)
    return { rows: [], rowsAffected: 0 }
  }
  const [result] = await connection.execute(
    timeoutMs === undefined ? { sql } : { sql, timeout: timeoutMs },
    params.map(toMysqlValue),
  )
  if (Array.isArray(result)) {
    const rows: Row[] = []
    for (const item of result) if (isRow(item)) rows.push(item)
    return { rows, rowsAffected: rows.length }
  }
  if ('affectedRows' in result) {
    return {
      rows: [],
      rowsAffected: result.affectedRows,
      ...(result.insertId > 0 ? { insertId: result.insertId } : {}),
    }
  }
  return { rows: [], rowsAffected: 0 }
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type MysqlValue = null | number | bigint | string | Buffer

/** MySQL has no boolean type (BOOLEAN is TINYINT(1)), so booleans are sent as 0/1. */
function toMysqlValue(raw: unknown): MysqlValue {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (
    typeof raw === 'number' ||
    typeof raw === 'bigint' ||
    typeof raw === 'string' ||
    Buffer.isBuffer(raw)
  )
    return raw
  throw new TypeError(
    `MySQL can't take a value of type ${typeof raw} as a parameter. Convert it to a string, number or JSON first.`,
  )
}
