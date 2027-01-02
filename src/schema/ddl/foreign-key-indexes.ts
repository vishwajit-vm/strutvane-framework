/**
 * The index behind every foreign key on PostgreSQL and SQLite (framework#192).
 *
 * MySQL and MariaDB (InnoDB) index a foreign key's columns by themselves, with an index named after
 * the constraint, unless another index already leads with them. PostgreSQL and SQLite never do, so
 * a `t.foreignId('patient_id').constrained()` there left every join, every `filter[patient_id]` and
 * every `ON DELETE` check on the parent scanning the whole child table. The compiler now does what
 * InnoDB does: one plain index per foreign key, named like the constraint (`posts_author_id_foreign`)
 * and over the constraint's columns (`(tenant_id, project_id)` for a composite tenant key), left out
 * when the table's own indexes or primary key already lead with those columns.
 *
 * Why here, in the SQL compiler, and not as recorded `addIndex` operations: a migration's checksum
 * covers its recorded operations, so recording new ones would have made every migration that
 * already ran look edited (`migrate` fails closed on that). The schema state, the generated types
 * and the checksums stay exactly as they were; only the SQL for PostgreSQL and SQLite gains the
 * index. Databases migrated before this change simply don't have these indexes: the drift check
 * accepts both ({@link isForeignKeyIndex}), and the compiler only ever creates one when the key
 * becomes uncovered and drops one (`DROP INDEX IF EXISTS`) when an index of the app's own covers
 * it, so old and new databases converge on the same result from the next migration on.
 *
 * @module
 */

import type { ColumnDef, IndexDef, TableState } from '../columns.ts'
import { type Dialect, isMysqlFamily } from './dialect.ts'

/** PostgreSQL cuts identifiers to 63 bytes (NAMEDATALEN - 1); the names here are ASCII. */
const POSTGRES_IDENTIFIER_BYTES = 63

/**
 * The columns a column's foreign key constraint covers, in constraint order: `[column]`, or
 * `[tenant column, column]` for a composite tenant key. `undefined` when it has no foreign key.
 *
 * @example
 * foreignKeyColumns(projectIdColumn) // ['tenant_id', 'project_id']
 */
export function foreignKeyColumns(column: ColumnDef): readonly string[] | undefined {
  const reference = column.references
  if (reference === undefined) return undefined
  return reference.tenant === undefined ? [column.name] : [reference.tenant.column, column.name]
}

/**
 * The name of the index behind a column's foreign key: the constraint's own name, as InnoDB names
 * its index. It is fixed when the column is added, so table and column renames don't change it.
 *
 * @example
 * foreignKeyIndexName('posts', authorIdColumn) // 'posts_author_id_foreign'
 */
export function foreignKeyIndexName(table: string, column: ColumnDef): string {
  return column.references?.name ?? `${table}_${column.name}_foreign`
}

/**
 * `true` when one of `indexes` can serve lookups by exactly these columns: its leading columns
 * are these, in any order (equality lookups, which is what joins and foreign key checks do).
 *
 * @example
 * coversColumns([{ name: 'x', columns: ['tenant_id', 'project_id', 'title'], unique: true }], ['project_id', 'tenant_id']) // true
 */
export function coversColumns(indexes: readonly IndexDef[], columns: readonly string[]): boolean {
  const wanted = new Set(columns)
  return indexes.some(
    (index) =>
      index.columns.length >= columns.length &&
      index.columns.slice(0, columns.length).every((name) => wanted.has(name)),
  )
}

/**
 * The index the compiler keeps for one column's foreign key, or `undefined` when none is needed:
 * no foreign key, MySQL or MariaDB (the engine makes it), or the table already has an index (or
 * the primary key) leading with the key's columns, or an index of its own by that name.
 *
 * @example
 * foreignKeyIndex(posts, authorIdColumn, 'postgres')
 * // { name: 'posts_author_id_foreign', columns: ['author_id'], unique: false }
 */
export function foreignKeyIndex(
  table: TableState,
  column: ColumnDef,
  dialect: Dialect,
): IndexDef | undefined {
  const columns = foreignKeyColumns(column)
  if (columns === undefined || isMysqlFamily(dialect)) return undefined
  // A foreign key on the primary key itself (a one-to-one sharing the parent's key).
  if (columns.length === 1 && column.primary === true) return undefined
  if (coversColumns(table.indexes, columns)) return undefined
  const name = foreignKeyIndexName(table.name, column)
  if (table.indexes.some((index) => index.name === name)) return undefined
  return { name, columns: [...columns], unique: false }
}

/**
 * Every foreign key index a table needs on this engine, in column order.
 *
 * @example
 * foreignKeyIndexes(encounters, 'sqlite').map((index) => index.name)
 * // ['encounters_patient_id_foreign', 'encounters_doctor_id_foreign']
 */
export function foreignKeyIndexes(table: TableState, dialect: Dialect): IndexDef[] {
  return table.columns.flatMap((column) => foreignKeyIndex(table, column, dialect) ?? [])
}

/**
 * `true` when a live index is one the compiler makes behind a foreign key of `table`: plain, named
 * like the constraint (cut to 63 bytes on PostgreSQL) and over the constraint's columns. The drift
 * check ignores these, whether they are there or not (databases migrated before framework#192
 * don't have them).
 *
 * @example
 * isForeignKeyIndex(posts, { name: 'posts_author_id_foreign', columns: ['author_id'], unique: false }, 'postgres') // true
 */
export function isForeignKeyIndex(table: TableState, live: IndexDef, dialect: Dialect): boolean {
  if (live.unique || isMysqlFamily(dialect)) return false
  return table.columns.some((column) => {
    const columns = foreignKeyColumns(column)
    if (columns === undefined) return false
    const name = foreignKeyIndexName(table.name, column)
    const sameName =
      live.name === name ||
      (dialect === 'postgres' && live.name === name.slice(0, POSTGRES_IDENTIFIER_BYTES))
    return sameName && live.columns.join(',') === columns.join(',')
  })
}
