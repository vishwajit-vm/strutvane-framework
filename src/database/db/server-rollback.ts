/**
 * Which statement errors make the **server** roll back the whole transaction, not just the
 * statement (framework#65).
 *
 * MySQL and MariaDB (InnoDB) roll back the entire transaction when they pick it as a deadlock
 * victim (errno 1213, `ER_LOCK_DEADLOCK`), and on a lock-wait timeout (errno 1205,
 * `ER_LOCK_WAIT_TIMEOUT`) when `innodb_rollback_on_timeout=ON`. Every savepoint goes with it, and
 * the connection is back in autocommit mode: a later `ROLLBACK TO SAVEPOINT` fails with
 * `ER_SP_DOES_NOT_EXIST` (1305), and any later statement commits on its own.
 *
 * **1205 is treated the same whatever the server setting (fail closed).** With the default
 * `innodb_rollback_on_timeout=OFF` the server keeps the transaction open, but the framework can't
 * know the setting without asking, and the server's own message already says "try restarting
 * transaction". Ending the whole transaction (the framework sends a real `ROLLBACK`) is always
 * safe; carrying on after a rollback the framework didn't notice is not.
 *
 * PostgreSQL and SQLite never do this: a PostgreSQL deadlock (`40P01`) inside a savepoint aborts
 * only that savepoint, and `ROLLBACK TO SAVEPOINT` recovers the transaction as before.
 *
 * @module
 */
import { type Dialect, isMysqlFamily } from '../sql/grammar.ts'

/** ER_LOCK_DEADLOCK and ER_LOCK_WAIT_TIMEOUT. */
const ROLLS_BACK_TRANSACTION: ReadonlySet<number> = new Set([1213, 1205])

/** How deep a `cause` chain is followed (a wrapper around the driver's error). */
const MAX_DEPTH = 5

/**
 * Did this statement error end the whole transaction on the server?
 *
 * @example
 * abortsWholeTransaction('mysql', Object.assign(new Error('Deadlock found'), { errno: 1213 })) // true
 * abortsWholeTransaction('postgres', Object.assign(new Error('deadlock'), { code: '40P01' })) // false
 */
export function abortsWholeTransaction(dialect: Dialect, error: unknown): boolean {
  if (!isMysqlFamily(dialect)) return false
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    const errno: unknown = Reflect.get(current, 'errno')
    if (typeof errno === 'number' && ROLLS_BACK_TRANSACTION.has(errno)) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}
