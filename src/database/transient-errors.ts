/**
 * Which database errors mean "busy or briefly gone, try again" rather than "this request or the
 * app's code is wrong". The HTTP layer answers these with 503 `service_unavailable` and a
 * `Retry-After`, never a bare 500: a 500 tells the client the app has a bug and retrying is
 * pointless, while every condition below clears up by itself (gate run 2026-12-05, where a
 * starved process hit the pool's connect timeout and a CRUD `DELETE` answered 500).
 *
 * | Condition | PostgreSQL | MySQL / MariaDB | SQLite | Driver / network |
 * |---|---|---|---|---|
 * | Can't connect, connection lost | class `08` (not `08P01`), `57P01`–`57P03`, `57P05` | errno 1053, 1927, 2002, 2003, 2006, 2013, 4031; `PROTOCOL_CONNECTION_LOST` | | `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `ECONNABORTED`, `EAI_AGAIN`; node-postgres "Connection terminated…", "…not queryable" |
 * | Out of connections or resources | class `53` | errno 1040, 1203 | | node-postgres "timeout exceeded when trying to connect" |
 * | Took too long | `57014` (statement timeout), `55P03` (lock timeout), `25P03` | errno 1205, 3024, 1969; `PROTOCOL_SEQUENCE_TIMEOUT` | | node-postgres "Query read timeout" |
 * | Lost a race with another transaction | `40001`, `40P01` | errno 1213 | `SQLITE_BUSY`, `SQLITE_LOCKED` | |
 *
 * Deliberately **not** transient: constraint violations (the ORM maps those to 422/409), syntax
 * and permission errors, `08P01` (a protocol violation is a bug or a broken proxy), `ENOTFOUND`
 * (an unknown host is a configuration mistake that retrying never fixes). Those stay 500s, and
 * the error log keeps the driver's message for every one of them.
 *
 * @module
 */

/** PostgreSQL SQLSTATEs (outside the whole classes `08` and `53`). */
const POSTGRES_STATES: ReadonlySet<string> = new Set([
  '57014', // query_canceled: statement_timeout
  '55P03', // lock_not_available: lock_timeout
  '25P03', // idle_in_transaction_session_timeout
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (starting up, recovering)
  '57P05', // idle_session_timeout
  '40001', // serialization_failure
  '40P01', // deadlock_detected
])

/** MySQL / MariaDB server and client error numbers. */
const MYSQL_ERRNOS: ReadonlySet<number> = new Set([
  1040, // ER_CON_COUNT_ERROR: too many connections
  1053, // ER_SERVER_SHUTDOWN
  1203, // ER_TOO_MANY_USER_CONNECTIONS
  1205, // ER_LOCK_WAIT_TIMEOUT
  1213, // ER_LOCK_DEADLOCK
  1927, // ER_CONNECTION_KILLED (MariaDB)
  1969, // ER_STATEMENT_TIMEOUT (MariaDB max_statement_time)
  2002, // CR_CONNECTION_ERROR
  2003, // CR_CONN_HOST_ERROR
  2006, // CR_SERVER_GONE_ERROR
  2013, // CR_SERVER_LOST
  3024, // ER_QUERY_TIMEOUT (MySQL max_execution_time)
  4031, // ER_CLIENT_INTERACTION_TIMEOUT
])

/** String codes: Node's network errors and mysql2's protocol errors. */
const CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
])

/**
 * Driver messages without a code. node-postgres reports its own client-side timeouts and dead
 * connections only by message; SQLite drivers sometimes only by message too.
 */
const MESSAGES =
  /^(?:timeout exceeded when trying to connect|Query read timeout|Connection terminated(?: unexpectedly| due to connection timeout)?|Client has encountered a connection error and is not queryable|Client was closed and is not queryable)$|\bSQLITE_BUSY\b|\bdatabase (?:table )?is locked\b/i

/** How deep a `cause` chain is followed (a hook error wrapping an ORM error wrapping the driver's). */
const MAX_DEPTH = 5

/**
 * Is this (or anything in its `cause` chain) a database error that clears up by itself: a lost or
 * refused connection, an exhausted pool, a timeout, or a deadlock / serialization failure?
 *
 * Used by the HTTP layer to answer 503 instead of 500. Not exported from `/database`: the list is
 * an implementation detail that grows with the drivers.
 *
 * @example
 * isTransientDatabaseError(Object.assign(new Error('canceling statement'), { code: '57014' })) // true
 * isTransientDatabaseError(Object.assign(new Error('duplicate key'), { code: '23505' })) // false
 */
export function isTransientDatabaseError(error: unknown): boolean {
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    if (isTransient(current)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function isTransient(error: object): boolean {
  const { code, errno } = error as { code?: unknown; errno?: unknown }
  if (typeof code === 'string') {
    if (CODES.has(code) || POSTGRES_STATES.has(code)) return true
    // SQLite's busy / locked, with their extended codes (SQLITE_BUSY_TIMEOUT, SQLITE_LOCKED_SHAREDCACHE…).
    if (/^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)) return true
    // SQLSTATE classes: 08 connection exception (except 08P01 protocol violation), 53 resources.
    if (/^(?:08[0-9A-Z]{3}|53[0-9A-Z]{3})$/.test(code) && code !== '08P01') return true
  }
  if (typeof errno === 'number' && MYSQL_ERRNOS.has(errno)) return true
  return error instanceof Error && MESSAGES.test(error.message)
}
