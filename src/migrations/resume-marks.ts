/**
 * The two extra bookkeeping columns MySQL and MariaDB need to resume an interrupted migration
 * safely (framework#53). Those engines commit each schema statement on its own, so the
 * `migrations` row records progress statement by statement (`progress`, `undo_progress`); these
 * columns record what a resume must also know:
 *
 * | Column | Holds | Why |
 * |---|---|---|
 * | `rejected_at` | The index of the statement the server last **refused** (cleared by the next statement that succeeds) | A refused statement took no effect, so if its change is in the database anyway, someone else made it: a resume must not adopt it (and a rollback must not later drop it). |
 * | `statements_checksum` | A SHA-256 of the statement list of the run in progress (`up`, or `down` once a rollback starts; cleared when `up` completes) | A framework update can compile the same migration to different SQL; resuming at statement N of a different list would skip or repeat changes. |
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
  ['statements_checksum', 'VARCHAR(64) NULL'],
]

/**
 * The column definitions to append to a new MySQL/MariaDB `migrations` table.
 *
 * @example
 * resumeColumnsSql() // ', `rejected_at` INTEGER NULL, `statements_checksum` VARCHAR(64) NULL'
 */
export function resumeColumnsSql(): string {
  return COLUMNS.map(([name, definition]) => `, \`${name}\` ${definition}`).join('')
}

/**
 * Add the columns to a `migrations` table an older version created. Runs under the migration
 * lock; a column another process added in the meantime (errno 1060) is fine.
 */
export async function ensureResumeColumns(connection: Connection, table: string): Promise<void> {
  const { rows } = await connection.run(
    sql`SELECT ${sql.id('COLUMN_NAME')} AS ${sql.id('name')} FROM ${sql.id('information_schema')}.${sql.id('COLUMNS')} WHERE ${sql.id('TABLE_SCHEMA')} = DATABASE() AND ${sql.id('TABLE_NAME')} = ${table}`,
  )
  const present = new Set(rows.map((row) => String(row['name'])))
  for (const [name, definition] of COLUMNS) {
    if (present.has(name)) continue
    try {
      await exec(connection, `ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${definition}`)
    } catch (error) {
      if ((error as { errno?: unknown }).errno !== 1060 && !causeHasErrno(error, 1060)) throw error
    }
  }
}

function causeHasErrno(error: unknown, errno: number): boolean {
  const cause: unknown = error instanceof Error ? error.cause : undefined
  return typeof cause === 'object' && cause !== null && Reflect.get(cause, 'errno') === errno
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
