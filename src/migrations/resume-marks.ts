/**
 * The two extra bookkeeping columns MySQL and MariaDB need to resume an interrupted migration
 * safely (framework#53). Those engines commit each schema statement on its own, so the
 * `migrations` row records progress statement by statement (`progress`, `undo_progress`); these
 * columns record what a resume must also know:
 *
 * | Column | Holds | Why |
 * |---|---|---|
 * | `rejected_at` | The index of the statement the server last **refused** (cleared by the next statement that succeeds) | A refused statement took no effect, so if its change is in the database anyway, someone else made it: a resume must not adopt it (and a rollback must not later drop it). |
 * | `statements_checksum` | `up:` or `down:` and a SHA-256 of the statement list of the run in progress (set when the row is inserted or a rollback starts; cleared when `up` completes) | A framework update can compile the same migration to different SQL; resuming at statement N of a different list would skip or repeat changes. A checksum of the other direction counts as none. |
 *
 * Both are nullable and only ever added, so the table stays readable and writable by older
 * framework versions, and rows written by them (NULL in both) resume exactly as before. PostgreSQL
 * and SQLite run each migration in one transaction and never resume, so they don't get them.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { Connection } from '../database/db/connection.ts'
import { sql } from '../database/sql/fragment.ts'
import { MigrationError } from './migration-error.ts'
import { exec } from './runner-sql.ts'
import { isDefiniteRejection } from './statement-rejection.ts'

/** What a resume needs to know about an interrupted run, beyond its progress. */
export interface ResumeMarks {
  /** The index of the statement the server refused last, or `null`. */
  readonly rejectedAt: number | null
  /** The checksum of the statement list the interrupted run used, or `null` (older rows). */
  readonly statementsChecksum: string | null
}

/** The added columns and their definitions (both nullable: older rows and writers stay valid). */
const COLUMNS: readonly (readonly [name: string, definition: string])[] = [
  ['rejected_at', 'INTEGER NULL'],
  // `down:` + 64 hex digits, with room to spare.
  ['statements_checksum', 'VARCHAR(80) NULL'],
]

/**
 * How long (seconds) the one-time `ALTER TABLE` that adds the columns waits for a metadata lock
 * on `migrations` (another session reading it in an open transaction) before giving up with a
 * clear error, instead of the server default of a year.
 */
export const RESUME_COLUMNS_LOCK_WAIT_SECONDS = 30

/**
 * The column definitions to append to a new MySQL/MariaDB `migrations` table.
 *
 * @example
 * resumeColumnsSql() // ', `rejected_at` INTEGER NULL, `statements_checksum` VARCHAR(80) NULL'
 */
export function resumeColumnsSql(): string {
  return COLUMNS.map(([name, definition]) => `, \`${name}\` ${definition}`).join('')
}

/**
 * Add the columns to a `migrations` table an older version created, in one `ALTER TABLE`. Runs
 * in the migration lock's pinned session; a column another process added in the meantime (errno
 * 1060) is fine. The `ALTER` waits at most `lockWaitSeconds` for the table's metadata lock (the
 * session's own `lock_wait_timeout` is restored afterwards), then stops with `migration_locked`.
 */
export async function ensureResumeColumns(
  connection: Connection,
  table: string,
  options: { readonly lockWaitSeconds?: number; readonly retried?: boolean } = {},
): Promise<void> {
  const { rows } = await connection.run(
    sql`SELECT ${sql.id('COLUMN_NAME')} AS ${sql.id('name')} FROM ${sql.id('information_schema')}.${sql.id('COLUMNS')} WHERE ${sql.id('TABLE_SCHEMA')} = DATABASE() AND ${sql.id('TABLE_NAME')} = ${table}`,
  )
  const present = new Set(rows.map((row) => String(row['name'])))
  const missing = COLUMNS.filter(([name]) => !present.has(name))
  if (missing.length === 0) return
  const wait = options.lockWaitSeconds ?? RESUME_COLUMNS_LOCK_WAIT_SECONDS
  const before = await connection.run(sql`SELECT @@SESSION.lock_wait_timeout AS ${sql.id('wait')}`)
  const previous = Number(before.rows[0]?.['wait'])
  await exec(connection, `SET SESSION lock_wait_timeout = ${Math.max(1, Math.trunc(wait))}`)
  let raced = false
  try {
    const adds = missing.map(([name, definition]) => `ADD COLUMN \`${name}\` ${definition}`)
    await exec(connection, `ALTER TABLE \`${table}\` ${adds.join(', ')}`)
  } catch (error) {
    // Another process added one of them in the meantime: check again which are still missing.
    if (hasErrno(error, 1060) && options.retried !== true) raced = true
    else if (hasErrno(error, 1060)) throw error
    else if (hasErrno(error, 1205))
      throw new MigrationError(
        'migration_locked',
        `Adding the resume columns (rejected_at, statements_checksum) to the ${table} table waited ${wait} s for another session that is using the table.`,
        `Finish or close the other session (an open transaction that read ${table}, a GUI client, another app's migrator), then run the command again. The columns are added once; after that this step does nothing.`,
        { cause: error },
      )
    else throw error
  } finally {
    if (Number.isInteger(previous) && previous > 0)
      await exec(connection, `SET SESSION lock_wait_timeout = ${previous}`)
  }
  if (raced) await ensureResumeColumns(connection, table, { ...options, retried: true })
}

/** Does this error, or one in its `cause` chain, carry this MySQL errno? */
function hasErrno(error: unknown, errno: number): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (Reflect.get(current, 'errno') === errno) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

/** Which run a stored checksum belongs to. */
export type RunDirection = 'up' | 'down'

/**
 * The value stored in `statements_checksum`: the direction and the list's checksum.
 *
 * @example
 * runChecksum('down', ['DROP INDEX `a_b_index` ON `a`']).startsWith('down:') // true
 */
export function runChecksum(direction: RunDirection, statements: readonly string[]): string {
  return `${direction}:${statementsChecksum(statements)}`
}

/**
 * Compare a stored checksum with the statements compiled now. `absent` when nothing was stored
 * or it belongs to the other direction (an `up` checksum seen by a rollback resume); an
 * unprefixed value (written by an earlier build) is compared as it is.
 *
 * @example
 * compareRunChecksum(null, 'up', ['…']) // 'absent'
 */
export function compareRunChecksum(
  stored: string | null,
  direction: RunDirection,
  statements: readonly string[],
): 'match' | 'mismatch' | 'absent' {
  if (stored === null) return 'absent'
  const prefixed = /^(up|down):(.*)$/s.exec(stored)
  if (prefixed !== null && prefixed[1] !== direction) return 'absent'
  const value = prefixed === null ? stored : (prefixed[2] ?? '')
  return value === statementsChecksum(statements) ? 'match' : 'mismatch'
}

/**
 * A SHA-256 of a statement list, order and boundaries included.
 *
 * @example
 * statementsChecksum(['ALTER TABLE `a` ADD COLUMN `b` INT NULL']).length // 64
 */
export function statementsChecksum(statements: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(statements)).digest('hex')
}

/** Read one row's resume marks (`null`s when the row is gone). */
export async function readResumeMarks(
  connection: Connection,
  table: string,
  migration: string,
): Promise<ResumeMarks> {
  const { rows } = await connection.run(
    sql`SELECT ${sql.id('rejected_at')}, ${sql.id('statements_checksum')} FROM ${sql.id(table)} WHERE ${sql.id('migration')} = ${migration}`,
  )
  const row = rows[0]
  const rejected = row?.['rejected_at']
  const checksum = row?.['statements_checksum']
  return {
    rejectedAt: rejected === null || rejected === undefined ? null : Number(rejected),
    statementsChecksum: typeof checksum === 'string' ? checksum : null,
  }
}

/**
 * Remember that the server refused statement `index`, when `error` says so for certain. Best
 * effort: it runs while the statement's own error is being reported, which matters more. If it
 * can't be written, a resume falls back to the shape check alone (as before 0.5.5).
 */
export async function noteRejection(
  connection: Connection,
  table: string,
  migration: string,
  index: number,
  error: unknown,
): Promise<void> {
  if (!isDefiniteRejection(error)) return
  try {
    await connection.run(
      sql`UPDATE ${sql.id(table)} SET ${sql.id('rejected_at')} = ${index} WHERE ${sql.id('migration')} = ${migration}`,
    )
  } catch {
    // Keep the statement's own error: see above.
  }
}

/**
 * Forget a refusal mark before a statement runs again (its cause is gone: the database is as
 * before the statement). Without this, a run killed right after that statement succeeded, but
 * before its progress was recorded, would look like "refused, yet its change is there" and stop.
 */
export async function clearRejection(
  connection: Connection,
  table: string,
  migration: string,
): Promise<void> {
  await connection.run(
    sql`UPDATE ${sql.id(table)} SET ${sql.id('rejected_at')} = ${null} WHERE ${sql.id('migration')} = ${migration}`,
  )
}

/**
 * Record a run's progress after a statement succeeded, and drop any earlier refusal mark (the
 * database moved past it).
 */
export async function recordStatementDone(
  connection: Connection,
  table: string,
  migration: string,
  column: 'progress' | 'undo_progress',
  value: number | null,
): Promise<void> {
  await connection.run(
    sql`UPDATE ${sql.id(table)} SET ${sql.id(column)} = ${value}, ${sql.id('rejected_at')} = ${null} WHERE ${sql.id('migration')} = ${migration}`,
  )
}

/**
 * Mark a rollback as started, before its first statement: `undo_progress = 0` (as `up` inserts
 * its row with `progress = 0`), the `down` list's checksum, no refusal mark. One statement, so a
 * kill can't leave half of it.
 */
export async function startRollbackMarks(
  connection: Connection,
  table: string,
  migration: string,
  checksum: string,
): Promise<void> {
  await connection.run(
    sql`UPDATE ${sql.id(table)} SET ${sql.id('undo_progress')} = ${0}, ${sql.id('statements_checksum')} = ${checksum}, ${sql.id('rejected_at')} = ${null} WHERE ${sql.id('migration')} = ${migration}`,
  )
}

/**
 * Mark a migration's `up` as complete: no progress, no refusal mark and no checksum, so a later
 * rollback (even one an older version starts, which doesn't write a checksum) is never compared
 * with the `up` list.
 */
export async function endRunMarks(
  connection: Connection,
  table: string,
  migration: string,
): Promise<void> {
  await connection.run(
    sql`UPDATE ${sql.id(table)} SET ${sql.id('progress')} = ${null}, ${sql.id('rejected_at')} = ${null}, ${sql.id('statements_checksum')} = ${null} WHERE ${sql.id('migration')} = ${migration}`,
  )
}
