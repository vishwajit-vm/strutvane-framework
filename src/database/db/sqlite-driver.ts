/**
 * SQLite through Node's built-in `node:sqlite` (no native addon to compile, no dependency).
 *
 * Why node:sqlite for the default: it ships with Node 24+, so `npm create strutvane` works on
 * any machine without a C++ toolchain; better-sqlite3 is faster on some workloads but needs a
 * prebuilt binary per platform, and libSQL is the pick when the database is remote (Turso).
 * The ORM only needs the {@link Driver} contract, so all three can be offered.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Driver, DriverSession, QueryResult, Row } from './driver.ts'
import { Mutex } from './mutex.ts'

/**
 * The SQL function the ORM's SQLite driver registers for Unicode lower case (search).
 *
 * @example
 * sql`${sql.id('name')}` // searched as sv_lower("name") on SQLite
 */
export const SQLITE_UNICODE_LOWER = 'sv_lower'

/** Prepared statements kept per connection. Re-preparing is the main cost of small queries. */
const STATEMENT_CACHE_LIMIT = 256

/**
 * Open a SQLite database (`':memory:'` or a file path).
 *
 * @example
 * const driver = sqliteDriver(':memory:')
 */
export function sqliteDriver(location: string): Driver {
  const database = new DatabaseSync(location)
  // SQLite ships with foreign keys off for backwards compatibility; Strutvane migrations rely on them.
  database.exec('PRAGMA foreign_keys = ON')
  // SQLite's built-in lower() folds only A-Z, so a case-insensitive search for 'émile' missed
  // 'Émile' here while PostgreSQL and MySQL found it. The query builder's search folds with this
  // Unicode lower case instead (deterministic, so SQLite may use it in indexes). The built-in
  // lower() is left alone: policy filters (ADR-0008) rely on its ASCII-only folding.
  database.function(SQLITE_UNICODE_LOWER, { deterministic: true }, (value) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  // The busy timeout as opened: a broken session's release puts it back (see release below).
  const openedBusyTimeout = busyTimeoutOf(database)
  const statements = new Map<string, StatementSync>()
  const mutex = new Mutex()
  let closed = false
  /**
   * Set when a broken session's reset could not end the transaction it left open. node:sqlite has
   * one connection for the whole file, so every later statement would silently run inside that
   * transaction (autocommit writes that never commit): the driver refuses new sessions instead.
   */
  let stuck = false

  const prepare = (sql: string): StatementSync => {
    const cached = statements.get(sql)
    if (cached !== undefined) return cached
    const statement = database.prepare(sql)
    // Evict the oldest entry: Map iteration order is insertion order.
    if (statements.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = statements.keys().next()
      if (oldest.done !== true) statements.delete(oldest.value)
    }
    statements.set(sql, statement)
    return statement
  }

  const run = async (sql: string, params: readonly unknown[]): Promise<QueryResult> => {
    const statement = prepare(sql)
    const args = params.map(toSqliteValue)
    // Statements that produce columns (SELECT, … RETURNING) are read with all(); others with run().
    if (statement.columns().length > 0) {
      const rows: Row[] = statement.all(...args)
      return { rows, rowsAffected: rows.length }
    }
    const result = statement.run(...args)
    return { rows: [], rowsAffected: Number(result.changes) }
  }

  return {
    dialect: 'sqlite',
    async acquire(): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This SQLite database is closed. Create a new connection instead of reusing a closed one.',
        )
      const unlock = await mutex.lock()
      if (stuck) {
        unlock()
        throw new Error(
          'This SQLite connection is unusable: a transaction could not be rolled back, so later statements would run inside it. Close this connection and open a new one (restarting the process does that).',
        )
      }
      // node:sqlite has one connection for the whole file, so a broken session can't be
      // destroyed and replaced like a pooled one. It is reset instead: a transaction it left open
      // (a ROLLBACK that failed, a BEGIN whose outcome was lost) is rolled back, and the busy
      // timeout goes back to its value at open, so the next session starts clean.
      const release = (broken = false): void => {
        if (broken && !closed && !resetSession(database, openedBusyTimeout)) stuck = true
        unlock()
      }
      return { run, release }
    },
    async close() {
      if (closed) return
      closed = true
      database.close()
    },
  }
}

/** The connection's busy timeout in milliseconds (0 when it can't be read). */
function busyTimeoutOf(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA busy_timeout').get()
  const value = Number(Object.values(row ?? {})[0] ?? 0)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/**
 * Roll back an open transaction and put the busy timeout and foreign keys back as opened. Never
 * throws; `false` when a transaction is still open or foreign keys stay off afterwards (the caller
 * then refuses every later session: fail closed).
 */
function resetSession(database: DatabaseSync, busyTimeout: number): boolean {
  try {
    if (database.isTransaction) database.exec('ROLLBACK')
  } catch {
    // Checked just below: a transaction still open makes the driver unusable.
  }
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeout}`)
  } catch {
    // Best effort. The value is a checked integer read from this connection at open.
  }
  try {
    // A session may have switched foreign keys off (the migrator does, around a table rebuild):
    // the next session gets them back on, as opened, or none at all.
    database.exec('PRAGMA foreign_keys = ON')
    const row = database.prepare('PRAGMA foreign_keys').get()
    return !database.isTransaction && Number(Object.values(row ?? {})[0]) === 1
  } catch {
    // The database can't even say: treat it as stuck.
    return false
  }
}

type SqliteValue = null | number | bigint | string | Uint8Array

/** SQLite has no boolean or Date type: store booleans as 0/1 and refuse anything else unknown. */
function toSqliteValue(raw: unknown): SqliteValue {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (
    typeof raw === 'number' ||
    typeof raw === 'bigint' ||
    typeof raw === 'string' ||
    raw instanceof Uint8Array
  )
    return raw
  if (raw instanceof Date) return raw.toISOString()
  throw new TypeError(
    `SQLite can't store a value of type ${typeof raw}. Convert it to a string, number or JSON first.`,
  )
}
