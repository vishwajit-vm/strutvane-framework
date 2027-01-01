/**
 * PostgreSQL in WebAssembly (PGlite), for tests and local development.
 *
 * Production Postgres uses a pooled node-postgres driver with the same contract (the framework's
 * `pgDatabase` already implements the ADR-0007 connection rules); PGlite has one connection, so
 * it gets the same single-connection lock as SQLite.
 */
import type { PGlite } from '@electric-sql/pglite'
import type { Driver, DriverSession, QueryResult } from './driver.ts'
import { Mutex } from './mutex.ts'

/**
 * Wrap an open PGlite instance. The caller owns creating it (data dir, extensions).
 *
 * @example
 * const driver = pgliteDriver(await PGlite.create())
 */
export function pgliteDriver(client: PGlite): Driver {
  const mutex = new Mutex()
  let closed = false
  /** A broken session's reset failed: later sessions are refused (see release below). */
  let stuck = false

  const run = async (sql: string, params: readonly unknown[]): Promise<QueryResult> => {
    const result = await client.query<Record<string, unknown>>(sql, [...params])
    return { rows: result.rows, rowsAffected: result.affectedRows ?? result.rows.length }
  }

  return {
    dialect: 'postgres',
    async acquire(): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This PGlite database is closed. Create a new connection instead of reusing a closed one.',
        )
      const unlock = await mutex.lock()
      if (stuck) {
        unlock()
        throw new Error(
          'This PGlite connection is unusable: a transaction could not be rolled back, so later statements would run inside it. Close it and open a new one.',
        )
      }
      // PGlite has one connection, so a broken session can't be destroyed and replaced like a
      // pooled one. It is reset instead: a transaction it left open (a ROLLBACK that failed, a
      // BEGIN whose outcome was lost) is rolled back, and its session state discarded, before the
      // next session gets the lock. A ROLLBACK outside a transaction is only a notice. If even that fails, the driver refuses
      // every later session (fail closed) rather than run them inside the old transaction.
      const release = (broken = false): void => {
        if (!broken || closed) {
          unlock()
          return
        }
        // DISCARD ALL then drops what the session may have changed outside the transaction
        // (SET ROLE, session settings, session advisory locks); it can only run outside one.
        void client
          .query('ROLLBACK')
          .then(() => client.query('DISCARD ALL'))
          .then(
            () => undefined,
            () => {
              stuck = true
            },
          )
          .finally(unlock)
      }
      return { run, release }
    },
    async close() {
      if (closed) return
      closed = true
      await client.close()
    },
  }
}
