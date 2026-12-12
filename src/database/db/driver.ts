/**
 * The driver contract: the smallest thing an engine must do for the ORM.
 *
 * Drivers only move bytes. They never build SQL, never decide on transactions and never know
 * about models. That keeps each one ~60 lines and makes a new engine (node-postgres, mysql2,
 * libSQL) a small, separately testable piece.
 */
import type { Dialect } from '../sql/grammar.ts'

/** A row as a driver returns it: column name → raw value. */
export type Row = Readonly<Record<string, unknown>>

/**
 * The result of one statement.
 *
 * @example
 * const result: QueryResult = { rows: [], rowsAffected: 1 }
 */
export interface QueryResult {
  readonly rows: readonly Row[]
  readonly rowsAffected: number
  /** The auto-increment id of an INSERT, where the engine reports one (MySQL needs it: no RETURNING). */
  readonly insertId?: number | string
}

/**
 * Options for one statement (RFC-0014 §4).
 *
 * @example
 * await session.run('SELECT pg_sleep(5)', [], { signal: AbortSignal.timeout(100) })
 */
export interface StatementOptions {
  /**
   * Cancels the statement. A driver that can, cancels it on the server when the signal fires
   * mid-statement, rejects at once, and destroys the connection on release whatever the outcome
   * (a late cancel must never hit the next statement on that backend). A driver that ignores it
   * keeps working: it just can't cancel, and the connection checks the signal around the call.
   */
  readonly signal?: AbortSignal
}

/**
 * Options for {@link Driver.acquire}.
 *
 * @example
 * const session = await driver.acquire({ signal: request.signal })
 */
export interface AcquireOptions {
  /**
   * Stop waiting for a connection when it fires. Optional for drivers: the connection races the
   * wait anyway, and gives a connection that arrives too late straight back.
   */
  readonly signal?: AbortSignal
}

/**
 * One borrowed connection. Everything a transaction does goes through the same session, and it
 * must be released exactly once.
 *
 * @example
 * const session = await driver.acquire()
 * try { await session.run('SELECT 1', []) } finally { session.release() }
 */
export interface DriverSession {
  run(sql: string, params: readonly unknown[], options?: StatementOptions): Promise<QueryResult>
  /** Give the connection back. `broken: true` destroys it instead of reusing it (ADR-0007 rule 5). */
  release(broken?: boolean): void
}

/**
 * An engine.
 *
 * @example
 * const driver: Driver = sqliteDriver(':memory:')
 */
export interface Driver {
  readonly dialect: Dialect
  /** Set when the server version changes the dialect's default (MariaDB 10.4: no INSERT … RETURNING). */
  readonly insertReturning?: boolean
  /** Borrow a connection, waiting if none is free. */
  acquire(options?: AcquireOptions): Promise<DriverSession>
  /** Close every connection. Safe to call twice. */
  close(): Promise<void>
}
