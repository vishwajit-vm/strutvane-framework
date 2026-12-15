/**
 * Has a MySQL/MariaDB DDL statement already taken effect? (framework#53)
 *
 * On MySQL and MariaDB every DDL statement commits on its own, and the migrator records a
 * statement's progress only after the statement committed. A process killed between the two (a
 * deploy timeout, Ctrl+C, an OOM kill) leaves the statement applied but unrecorded, and a plain
 * re-run failed on it ("Duplicate column name"). Before resuming, the migrator now asks the
 * database whether the next statement's effect is already there.
 *
 * It can answer because it only ever runs statements it compiled itself (`schema/ddl/ddl.ts`),
 * whose shapes are few and fixed: create/drop/rename a table, add/drop/rename a column, add/drop a
 * foreign key, create/drop an index. {@link statementEffect} reads which one a statement is;
 * {@link probeEffect} checks it in `information_schema` of the current database. Anything it can't
 * read is `unknown` (the migrator runs it as before and, if it fails, says how to record it by
 * hand); a database state that fits neither "before" nor "after" is `unclear`: the migrator then
 * stops and says exactly what to check, rather than guess (fail closed).
 *
 * @module
 */
import type { Connection } from '../database/db/connection.ts'
import { type SqlFragment, sql } from '../database/sql/fragment.ts'

/**
 * What one DDL statement changes, as far as resuming needs to know.
 *
 * @example
 * const effect: StatementEffect = { kind: 'add-column', table: 'posts', column: 'code' }
 */
export type StatementEffect =
  | { readonly kind: 'create-table'; readonly table: string }
  | { readonly kind: 'drop-table'; readonly table: string }
  | { readonly kind: 'rename-table'; readonly from: string; readonly to: string }
  | { readonly kind: 'add-column'; readonly table: string; readonly column: string }
  | { readonly kind: 'drop-column'; readonly table: string; readonly column: string }
  | {
      readonly kind: 'rename-column'
      readonly table: string
      readonly from: string
      readonly to: string
    }
  | { readonly kind: 'add-foreign-key'; readonly table: string; readonly name: string }
  | { readonly kind: 'drop-foreign-key'; readonly table: string; readonly name: string }
  | { readonly kind: 'add-index'; readonly table: string; readonly name: string }
  | { readonly kind: 'drop-index'; readonly table: string; readonly name: string }

/**
 * - `applied`: the effect is in the database; the statement must not run again.
 * - `pending`: the database is as it was before the statement; running it is safe.
 * - `unclear`: the database fits neither before nor after; don't guess.
 * - `unknown`: not a statement shape the migrator writes, so it can't be checked.
 *
 * @example
 * const state: EffectState = 'applied'
 */
export type EffectState = 'applied' | 'pending' | 'unclear' | 'unknown'

/** A backtick-quoted MySQL identifier (the compiler only emits snake_case names). */
const ID = '`([^`]+)`'

/** Statement shapes, first match wins; each builds the effect from the captured names. */
const SHAPES: readonly {
  readonly pattern: RegExp
  readonly effect: (names: readonly string[]) => StatementEffect
}[] = [
  {
    pattern: new RegExp(`^CREATE TABLE ${ID}\\s*\\(`),
    effect: ([table = '']) => ({ kind: 'create-table', table }),
  },
  {
    pattern: new RegExp(`^DROP TABLE (?:IF EXISTS )?${ID}$`),
    effect: ([table = '']) => ({ kind: 'drop-table', table }),
  },
  {
    pattern: new RegExp(`^RENAME TABLE ${ID} TO ${ID}$`),
    effect: ([from = '', to = '']) => ({ kind: 'rename-table', from, to }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} ADD COLUMN ${ID} `),
    effect: ([table = '', column = '']) => ({ kind: 'add-column', table, column }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} DROP COLUMN ${ID}$`),
    effect: ([table = '', column = '']) => ({ kind: 'drop-column', table, column }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} RENAME COLUMN ${ID} TO ${ID}$`),
    effect: ([table = '', from = '', to = '']) => ({ kind: 'rename-column', table, from, to }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} CHANGE COLUMN ${ID} ${ID} `),
    effect: ([table = '', from = '', to = '']) => ({ kind: 'rename-column', table, from, to }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} ADD CONSTRAINT ${ID} FOREIGN KEY `),
    effect: ([table = '', name = '']) => ({ kind: 'add-foreign-key', table, name }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} DROP FOREIGN KEY ${ID}$`),
    effect: ([table = '', name = '']) => ({ kind: 'drop-foreign-key', table, name }),
  },
  {
    pattern: new RegExp(`^CREATE (?:UNIQUE )?INDEX ${ID} ON ${ID} \\(`),
    effect: ([name = '', table = '']) => ({ kind: 'add-index', table, name }),
  },
  {
    pattern: new RegExp(`^DROP INDEX ${ID} ON ${ID}$`),
    effect: ([name = '', table = '']) => ({ kind: 'drop-index', table, name }),
  },
]

/**
 * Read what a MySQL/MariaDB statement compiled by the migrator does, or `undefined` for a shape
 * it doesn't know.
 *
 * @example
 * statementEffect('ALTER TABLE `posts` ADD COLUMN `code` VARCHAR(255) NULL')
 * // { kind: 'add-column', table: 'posts', column: 'code' }
 */
export function statementEffect(statement: string): StatementEffect | undefined {
  const text = statement.trim()
  for (const shape of SHAPES) {
    const match = shape.pattern.exec(text)
    if (match !== null) return shape.effect(match.slice(1))
  }
  return undefined
}

/**
 * Check one effect against the current database (`DATABASE()`), on MySQL or MariaDB.
 *
 * @example
 * await probeEffect(connection, { kind: 'add-column', table: 'posts', column: 'code' }) // 'applied'
 */
export async function probeEffect(
  connection: Connection,
  effect: StatementEffect,
): Promise<EffectState> {
  const settle = (after: boolean, before: boolean): EffectState =>
    after && !before ? 'applied' : before && !after ? 'pending' : 'unclear'
  switch (effect.kind) {
    case 'create-table': {
      const exists = await hasTable(connection, effect.table)
      return exists ? 'applied' : 'pending'
    }
    case 'drop-table': {
      const exists = await hasTable(connection, effect.table)
      return exists ? 'pending' : 'applied'
    }
    case 'rename-table':
      return settle(await hasTable(connection, effect.to), await hasTable(connection, effect.from))
    case 'add-column':
      return (await hasColumn(connection, effect.table, effect.column)) ? 'applied' : 'pending'
    case 'drop-column':
      return (await hasColumn(connection, effect.table, effect.column)) ? 'pending' : 'applied'
    case 'rename-column':
      return settle(
        await hasColumn(connection, effect.table, effect.to),
        await hasColumn(connection, effect.table, effect.from),
      )
    case 'add-foreign-key':
      return (await hasForeignKey(connection, effect.table, effect.name)) ? 'applied' : 'pending'
    case 'drop-foreign-key':
      return (await hasForeignKey(connection, effect.table, effect.name)) ? 'pending' : 'applied'
    case 'add-index':
      return (await hasIndex(connection, effect.table, effect.name)) ? 'applied' : 'pending'
    case 'drop-index':
      return (await hasIndex(connection, effect.table, effect.name)) ? 'pending' : 'applied'
  }
}

/**
 * Has this statement already taken effect? `unknown` for a statement whose shape it can't read.
 *
 * @example
 * await statementState(connection, 'CREATE INDEX `posts_code_index` ON `posts` (`code`)')
 */
export async function statementState(
  connection: Connection,
  statement: string,
): Promise<EffectState> {
  const effect = statementEffect(statement)
  return effect === undefined ? 'unknown' : probeEffect(connection, effect)
}

/**
 * How a person checks the effect by hand, for the error when the answer is `unclear`.
 *
 * @example
 * describeCheck({ kind: 'add-column', table: 'posts', column: 'code' }) // 'whether posts has a column code'
 */
export function describeCheck(effect: StatementEffect | undefined): string {
  if (effect === undefined) return 'whether the statement above already took effect'
  switch (effect.kind) {
    case 'create-table':
    case 'drop-table':
      return `whether the table ${effect.table} exists`
    case 'rename-table':
      return `which of the tables ${effect.from} and ${effect.to} exists`
    case 'add-column':
    case 'drop-column':
      return `whether ${effect.table} has a column ${effect.column}`
    case 'rename-column':
      return `which of the columns ${effect.from} and ${effect.to} ${effect.table} has`
    case 'add-foreign-key':
    case 'drop-foreign-key':
      return `whether ${effect.table} has the foreign key ${effect.name}`
    case 'add-index':
    case 'drop-index':
      return `whether ${effect.table} has the index ${effect.name}`
  }
}

async function exists(connection: Connection, query: SqlFragment): Promise<boolean> {
  return (await connection.run(query)).rows.length > 0
}

function hasTable(connection: Connection, table: string): Promise<boolean> {
  return exists(
    connection,
    sql`SELECT 1 AS ${sql.id('one')} FROM ${sql.id('information_schema')}.${sql.id('tables')} WHERE ${sql.id('table_schema')} = DATABASE() AND ${sql.id('table_name')} = ${table}`,
  )
}

function hasColumn(connection: Connection, table: string, column: string): Promise<boolean> {
  return exists(
    connection,
    sql`SELECT 1 AS ${sql.id('one')} FROM ${sql.id('information_schema')}.${sql.id('columns')} WHERE ${sql.id('table_schema')} = DATABASE() AND ${sql.id('table_name')} = ${table} AND ${sql.id('column_name')} = ${column}`,
  )
}

function hasForeignKey(connection: Connection, table: string, name: string): Promise<boolean> {
  return exists(
    connection,
    sql`SELECT 1 AS ${sql.id('one')} FROM ${sql.id('information_schema')}.${sql.id('table_constraints')} WHERE ${sql.id('constraint_schema')} = DATABASE() AND ${sql.id('table_name')} = ${table} AND ${sql.id('constraint_name')} = ${name} AND ${sql.id('constraint_type')} = ${'FOREIGN KEY'}`,
  )
}

function hasIndex(connection: Connection, table: string, name: string): Promise<boolean> {
  return exists(
    connection,
    sql`SELECT 1 AS ${sql.id('one')} FROM ${sql.id('information_schema')}.${sql.id('statistics')} WHERE ${sql.id('table_schema')} = DATABASE() AND ${sql.id('table_name')} = ${table} AND ${sql.id('index_name')} = ${name}`,
  )
}
