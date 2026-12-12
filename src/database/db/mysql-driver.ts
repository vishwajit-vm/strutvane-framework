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
  readonly connectionLimit?: number
  readonly [option: string]: unknown
}

/** mysql2/promise, loaded once on first use (an optional peer dependency). */
function loadMysql2(): Promise<typeof import('mysql2/promise')> {
  return import('mysql2/promise').then((module) => module.default ?? module)
}

import {
  CANCEL_TIMEOUT_MS,
  CancelGate,
  cancellable,
  DEFAULT_MAX_CANCELS,
  InFlight,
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
import { ConnectionSlots } from './slots.ts'

/** How long closing a discarded connection may take before its socket is closed by force. */
const CLOSE_TIMEOUT_MS = 5_000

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
}

/** The default backstop for a statement with a signal and no time limit (see above). */
export const DEFAULT_BACKSTOP_MS = 5_000

/** The longest backstop: one day, like `timeout(ms)`. */
const MAX_BACKSTOP_MS = 86_400_000

/**
 * Round a backstop up to the next step of 1, 2, 5, 10, 20, 50 … ms (at most one day).
 *
 * **Why steps:** the backstop is written into the statement text, and mysql2 prepares and caches
 * one server-side statement per distinct text. A remaining time to the millisecond would create
 * a new prepared statement for almost every query and could exhaust the server's
 * `max_prepared_stmt_count`. With steps there are at most 25 variants per statement. The caller
 * is still rejected on time by its own signal; the backstop only has to end the statement on the
 * server soon after, so rounding up costs nothing.
 *
 * @example
 * backstopStep(300) // 500
 * backstopStep(5_000) // 5000
 */
export function backstopStep(ms: number): number {
  if (!Number.isFinite(ms) || ms >= MAX_BACKSTOP_MS) return MAX_BACKSTOP_MS
  const wanted = Math.max(1, Math.ceil(ms))
  for (let scale = 1; scale < MAX_BACKSTOP_MS; scale *= 10)
    for (const step of [1, 2, 5]) if (step * scale >= wanted) return step * scale
  return MAX_BACKSTOP_MS
}

/** Statements MariaDB's `SET STATEMENT … FOR` wraps (never transaction control or DDL). */
const MARIADB_BACKSTOP = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\b/i
/** The only statements MySQL's `MAX_EXECUTION_TIME` hint applies to. */
const MYSQL_SELECT = /^\s*SELECT\b/i

/**
 * Add a server-side time limit of `ms` (rounded up by {@link backstopStep}) to a statement:
 * MySQL's `MAX_EXECUTION_TIME` optimizer hint on a `SELECT` (MySQL ignores it elsewhere), or
 * MariaDB's `SET STATEMENT max_statement_time=<seconds> FOR …` on reads and writes. Other
 * statements are returned unchanged. The value is a number this function computed, never text
 * from outside.
 *
 * @example
 * withBackstop('mysql', 'SELECT 1', 300) // 'SELECT /*+ MAX_EXECUTION_TIME(500) *\/ 1'
 * withBackstop('mariadb', 'SELECT 1', 300) // 'SET STATEMENT max_statement_time=0.5 FOR SELECT 1'
 */
export function withBackstop(dialect: 'mysql' | 'mariadb', sql: string, ms: number): string {
  const limit = backstopStep(ms)
  if (dialect === 'mysql')
    return MYSQL_SELECT.test(sql)
      ? sql.replace(MYSQL_SELECT, `SELECT /*+ MAX_EXECUTION_TIME(${String(limit)}) */`)
      : sql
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
): Driver & { readonly activeCancels: number } {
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
  const slots = new ConnectionSlots(limit)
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
  const settings = sessionSettings(server.dialect)
  const open = (): Promise<Pool> => {
    pool ??= loadMysql2().then((mysql) => {
      const created = mysql.createPool({
        connectionLimit: MYSQL_DEFAULT_CONNECTION_LIMIT,
        ...options,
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
    // The acquire signal is not used here: the connection races the pool wait (rule 2).
    async acquire(_options?: AcquireOptions): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This MySQL pool is closed. Create a new connection instead of reusing a closed one.',
        )
      const giveBack = await slots.take()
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
      const inFlight = new InFlight()
      return {
        run: (sql, params, statement) => {
          const backstop = backstopFor(statement)
          const text = backstop === undefined ? sql : withBackstop(server.dialect, sql, backstop)
          return cancellable(
            () => inFlight.track(runOn(connection, text, params)),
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
          // The slot is given back only once the statement has ended on the server.
          inFlight.whenIdle(() => {
            if (!broken && !poisoned) {
              connection.release()
              giveBack()
              return
            }
            // destroy() half-closes the socket; it closes once the server has closed its end.
            const socket = socketOf(connection)
            const gone = socketClosed(socket)
            connection.destroy()
            void settleWithin(gone, CLOSE_TIMEOUT_MS, () => socket?.destroy()).then(giveBack)
          })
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
): Promise<QueryResult> {
  // Transaction control (BEGIN, SAVEPOINT …) can't be prepared in MySQL's binary protocol.
  if (params.length === 0 && /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) {
    await connection.query(sql)
    return { rows: [], rowsAffected: 0 }
  }
  const [result] = await connection.execute(sql, params.map(toMysqlValue))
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
