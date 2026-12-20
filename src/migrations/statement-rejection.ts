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
 * "Definitely refused" is an **allowlist**: only the server errors that say an object already
 * exists or doesn't exist (the answers a statement gets when someone else made its change
 * first). Every other error, including lost connections, timeouts, killed queries and errors
 * that might mean the statement half-ran, is not a definite refusal, and a resume falls back to
 * comparing the database with the statement.
 *
 * @module
 */
/** How deep a `cause` chain is followed (the ORM and the migrator wrap driver errors). */
const MAX_DEPTH = 5

/**
 * The MySQL/MariaDB errors that mean "that object already exists" or "that object doesn't
 * exist", raised before the statement changes anything.
 */
const OBJECT_STATE_REFUSALS: ReadonlyMap<number, string> = new Map([
  [1050, 'ER_TABLE_EXISTS_ERROR: CREATE TABLE / RENAME TABLE onto an existing table'],
  [1051, 'ER_BAD_TABLE_ERROR: DROP TABLE of a missing table'],
  [1054, 'ER_BAD_FIELD_ERROR: rename or drop of a missing column'],
  [1060, 'ER_DUP_FIELDNAME: ADD COLUMN / rename onto an existing column'],
  [1061, 'ER_DUP_KEYNAME: CREATE INDEX with an existing index name'],
  [1022, 'ER_DUP_KEY: a duplicate constraint name (InnoDB\'s "Duplicate key on write")'],
  [1068, 'ER_MULTIPLE_PRI_KEY: a second primary key'],
  [1091, 'ER_CANT_DROP_FIELD_OR_KEY: drop of a missing column, index or foreign key'],
  [1146, 'ER_NO_SUCH_TABLE: ALTER / RENAME of a missing table'],
  [1826, 'ER_FK_DUP_NAME: a foreign key with an existing name (MySQL)'],
])

/**
 * MariaDB reports a foreign key whose name is taken as the generic `ER_CANT_CREATE_TABLE` (1005)
 * with InnoDB's own `errno: 121` ("Duplicate key on write or update", HA_ERR_FOUND_DUPP_KEY) in
 * the message. Only that combination counts: a 1005 for any other reason (wrong column types,
 * a missing parent) says nothing about an existing object.
 */
function isDuplicateConstraintName(error: object, errno: number): boolean {
  if (errno !== 1005) return false
  const message: unknown = Reflect.get(error, 'message')
  return typeof message === 'string' && /\(errno: 121\b/.test(message)
}

/**
 * `true` only when the MySQL/MariaDB server refused this statement because an object it creates
 * already exists, or one it changes or drops doesn't (so the statement took no effect). `false`
 * for every other error.
 *
 * @example
 * isDefiniteRejection(Object.assign(new Error("Duplicate column name 'code'"), { errno: 1060 })) // true
 * isDefiniteRejection(Object.assign(new Error('Lost connection to server during query'), { errno: 2013 })) // false
 */
export function isDefiniteRejection(error: unknown): boolean {
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    const { errno, fatal } = current as { errno?: unknown; fatal?: unknown }
    if (fatal === true) return false
    if (typeof errno === 'number')
      return OBJECT_STATE_REFUSALS.has(errno) || isDuplicateConstraintName(current, errno)
    current = (current as { cause?: unknown }).cause
  }
  return false
}
