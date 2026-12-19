/**
 * Did the MySQL/MariaDB server definitely refuse a statement (so it took no effect), or might it
 * have run it?
 *
 * Resuming an interrupted migration (`runner.ts`) checks whether the next statement's change is
 * already in the database. That check alone can't tell "the run was killed right after the
 * statement" from "the statement was refused because a same-shaped object was already there"
 * (made by hand, or by another app sharing the database): both leave the same progress and the
 * same database. Adopting the second would let a later rollback drop an object the migration
 * never made. So when the server refuses a statement, the migrator records it, and a resume
 * never adopts that statement's change.
 *
 * "Definitely refused" means: the driver error (or one in its `cause` chain) carries a server
 * error number, and nothing says the connection or the statement was cut short. Lost
 * connections, timeouts, shutdowns, killed queries and client-side errors (2000–2999) are never
 * a definite refusal: the server may have applied the statement before the answer was lost.
 *
 * @module
 */
import { isTransientDatabaseError } from '../database/transient-errors.ts'

/** How deep a `cause` chain is followed (the ORM and the migrator wrap driver errors). */
const MAX_DEPTH = 5

/**
 * Server error numbers that say the statement was interrupted, not refused: it may or may not
 * have taken effect. (Connection-level numbers are in `isTransientDatabaseError` already.)
 */
const INTERRUPTED: ReadonlySet<number> = new Set([
  1053, // ER_SERVER_SHUTDOWN
  1317, // ER_QUERY_INTERRUPTED (KILL QUERY)
  1927, // ER_CONNECTION_KILLED (MariaDB)
  1969, // ER_STATEMENT_TIMEOUT (MariaDB)
  3024, // ER_QUERY_TIMEOUT (MySQL)
])

/**
 * `true` when the MySQL/MariaDB server answered this statement with an error, so it took no
 * effect (a refused DDL statement is not applied). `false` whenever that is not certain.
 *
 * @example
 * isDefiniteRejection(Object.assign(new Error("Duplicate column name 'code'"), { errno: 1060 })) // true
 * isDefiniteRejection(Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true })) // false
 */
export function isDefiniteRejection(error: unknown): boolean {
  if (isTransientDatabaseError(error)) return false
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    const { errno, fatal } = current as { errno?: unknown; fatal?: unknown }
    if (fatal === true) return false
    if (typeof errno === 'number') return isServerRefusal(errno)
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** A server error number (1000–1999, 3000 and up) that isn't an interruption. */
function isServerRefusal(errno: number): boolean {
  if (!Number.isInteger(errno) || errno < 1000) return false
  if (errno >= 2000 && errno < 3000) return false
  return !INTERRUPTED.has(errno)
}
