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
 * {@link probeEffect} checks it in `information_schema` of the current database.
 *
 * An object a statement creates counts as `applied` only when it is there **and** matches the
 * statement (columns with their base type, length and nullability; index columns and uniqueness;
 * foreign-key columns and target). The runner can't tell "killed right after the statement" from
 * "the statement failed because a same-named object was already there" (both leave the same
 * progress), so a same-named object made some other way (by hand, by another branch) is `unclear`
 * and is never silently adopted.
 *
 * Anything it can't read is `unknown` (the migrator runs it as before and, if it fails, says how to
 * record it by hand); a database state that fits neither "before" nor "after" is `unclear`: the
 * migrator then stops and says exactly what to check, rather than guess (fail closed).
 *
 * @module
 */
import type { Connection } from '../database/db/connection.ts'
import { type SqlFragment, sql } from '../database/sql/fragment.ts'

/**
 * A column as a statement declares it, reduced to what `information_schema` reports the same way
 * on MySQL and MariaDB: the base type (`varchar`, `bigint`, …: no display width, no `unsigned`),
 * the length of a `VARCHAR`/`CHAR`, and nullability.
 *
 * @example
 * const shape: ColumnShape = { name: 'code', type: 'varchar', length: 20, nullable: true }
 */
export interface ColumnShape {
  readonly name: string
  readonly type: string
  readonly length?: number
  readonly nullable: boolean
}

/**
 * What one DDL statement changes, as far as resuming needs to know.
 *
 * @example
 * const effect: StatementEffect = { kind: 'drop-column', table: 'posts', column: 'code' }
 */
export type StatementEffect =
  | {
      readonly kind: 'create-table'
      readonly table: string
      /** The columns the statement declares, in order. */
      readonly columns: readonly ColumnShape[]
    }
  | { readonly kind: 'drop-table'; readonly table: string }
  | { readonly kind: 'rename-table'; readonly from: string; readonly to: string }
  | {
      readonly kind: 'add-column'
      readonly table: string
      readonly column: string
      readonly shape: ColumnShape
    }
  | { readonly kind: 'drop-column'; readonly table: string; readonly column: string }
  | {
      readonly kind: 'rename-column'
      readonly table: string
      readonly from: string
      readonly to: string
    }
  | {
      readonly kind: 'add-foreign-key'
      readonly table: string
      readonly name: string
      readonly columns: readonly string[]
      readonly references: { readonly table: string; readonly columns: readonly string[] }
    }
  | { readonly kind: 'drop-foreign-key'; readonly table: string; readonly name: string }
  | {
      readonly kind: 'add-index'
      readonly table: string
      readonly name: string
      readonly columns: readonly string[]
      readonly unique: boolean
    }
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

/** Statement shapes, first match wins; each builds the effect from the captured parts. */
const SHAPES: readonly {
  readonly pattern: RegExp
  readonly effect: (parts: readonly string[], text: string) => StatementEffect | undefined
}[] = [
  {
    pattern: new RegExp(`^CREATE TABLE ${ID}\\s*\\(`),
    effect: ([table = ''], text) => {
      const columns = createTableColumns(text)
      return columns === undefined ? undefined : { kind: 'create-table', table, columns }
    },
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
    pattern: new RegExp(`^ALTER TABLE ${ID} ADD COLUMN (\`[^\`]+\` .+)$`, 's'),
    effect: ([table = '', definition = '']) => {
      const shape = columnShape(definition)
      return shape === undefined
        ? undefined
        : { kind: 'add-column', table, column: shape.name, shape }
    },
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
    pattern: new RegExp(
      `^ALTER TABLE ${ID} ADD CONSTRAINT ${ID} FOREIGN KEY \\(([^)]+)\\) REFERENCES ${ID} \\(([^)]+)\\)`,
    ),
    effect: ([table = '', name = '', columns = '', target = '', references = '']) => ({
      kind: 'add-foreign-key',
      table,
      name,
      columns: identifiers(columns),
      references: { table: target, columns: identifiers(references) },
    }),
  },
  {
    pattern: new RegExp(`^ALTER TABLE ${ID} DROP FOREIGN KEY ${ID}$`),
    effect: ([table = '', name = '']) => ({ kind: 'drop-foreign-key', table, name }),
  },
  {
    pattern: new RegExp(`^CREATE (UNIQUE )?INDEX ${ID} ON ${ID} \\(([^)]+)\\)$`),
    effect: ([unique = '', name = '', table = '', columns = '']) => ({
      kind: 'add-index',
      table,
      name,
      columns: identifiers(columns),
      unique: unique !== '',
    }),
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
 * statementEffect('ALTER TABLE `posts` ADD COLUMN `code` VARCHAR(20) NULL')
 * // { kind: 'add-column', table: 'posts', column: 'code',
 * //   shape: { name: 'code', type: 'varchar', length: 20, nullable: true } }
 */
export function statementEffect(statement: string): StatementEffect | undefined {
  const text = statement.trim()
  for (const shape of SHAPES) {
    const match = shape.pattern.exec(text)
    if (match !== null) return shape.effect(match.slice(1), text)
  }
  return undefined
}

/** `` `a`, `b` `` → `['a', 'b']`. */
function identifiers(list: string): string[] {
  return [...list.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '')
}

/**
 * One column definition (`` `code` VARCHAR(20) COLLATE … NOT NULL DEFAULT … ``) as a
 * {@link ColumnShape}, or `undefined` when it doesn't start with a quoted name and a type.
 */
function columnShape(definition: string): ColumnShape | undefined {
  const match = /^`([^`]+)`\s+([A-Za-z]+)(?:\((\d+)[^)]*\))?(.*)$/s.exec(definition.trim())
  if (match === null) return undefined
  const [, name = '', type = '', length, rest = ''] = match
  const base = type.toLowerCase()
  // A primary key is NOT NULL whatever else the definition says.
  const nullable = !/\bNOT NULL\b/i.test(rest) && !/\bPRIMARY KEY\b/i.test(rest)
  return {
    name,
    type: base,
    ...((base === 'varchar' || base === 'char') && length !== undefined
      ? { length: Number(length) }
      : {}),
    nullable,
  }
}

/**
 * The columns of a compiled `CREATE TABLE`: one definition per line between the parentheses;
 * table-level lines (`CONSTRAINT …`, `PRIMARY KEY (…)`) don't start with a quoted name and are
 * skipped. `undefined` when no column could be read.
 */
function createTableColumns(text: string): ColumnShape[] | undefined {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close <= open) return undefined
  const columns: ColumnShape[] = []
  for (const line of text.slice(open + 1, close).split('\n')) {
    const definition = line.trim().replace(/,$/, '')
    if (!definition.startsWith('`')) continue
    const shape = columnShape(definition)
    if (shape === undefined) return undefined
    columns.push(shape)
  }
  return columns.length === 0 ? undefined : columns
}

/**
 * Check one effect against the current database (`DATABASE()`), on MySQL or MariaDB.
 *
 * @example
 * await probeEffect(connection, { kind: 'drop-column', table: 'posts', column: 'code' }) // 'pending'
 */
export async function probeEffect(
  connection: Connection,
  effect: StatementEffect,
): Promise<EffectState> {
  const settle = (after: boolean, before: boolean): EffectState =>
    after && !before ? 'applied' : before && !after ? 'pending' : 'unclear'
  // A created object: absent → pending; present and as declared → applied; else unclear.
  const created = (present: boolean, matches: boolean): EffectState =>
    !present ? 'pending' : matches ? 'applied' : 'unclear'
  switch (effect.kind) {
    case 'create-table': {
      if (!(await hasTable(connection, effect.table))) return 'pending'
      const live = await liveColumns(connection, effect.table)
      return created(
        true,
        live.length === effect.columns.length &&
          effect.columns.every((column) => sameColumn(column, live)),
      )
    }
    case 'drop-table':
      return (await hasTable(connection, effect.table)) ? 'pending' : 'applied'
    case 'rename-table':
      return settle(await hasTable(connection, effect.to), await hasTable(connection, effect.from))
    case 'add-column': {
      const live = await liveColumns(connection, effect.table)
      return created(
        live.some((candidate) => candidate.name === effect.column),
        sameColumn(effect.shape, live),
      )
    }
    case 'drop-column':
      return (await hasColumn(connection, effect.table, effect.column)) ? 'pending' : 'applied'
    case 'rename-column':
      return settle(
        await hasColumn(connection, effect.table, effect.to),
        await hasColumn(connection, effect.table, effect.from),
      )
    case 'add-foreign-key': {
      const live = await liveForeignKey(connection, effect.table, effect.name)
      return created(
        live !== undefined,
        live !== undefined &&
          same(live.columns, effect.columns) &&
          live.table === effect.references.table &&
          same(live.references, effect.references.columns),
      )
    }
    case 'drop-foreign-key':
      return (await hasForeignKey(connection, effect.table, effect.name)) ? 'pending' : 'applied'
    case 'add-index': {
      const live = await liveIndex(connection, effect.table, effect.name)
      return created(
        live !== undefined,
        live !== undefined && live.unique === effect.unique && same(live.columns, effect.columns),
      )
    }
    case 'drop-index':
      return (await hasIndex(connection, effect.table, effect.name)) ? 'pending' : 'applied'
  }
}

/**
 * Does this effect create something a person or another app could also have made (a table, a
 * column, an index, a foreign key, or a new name by a rename)? Drops are absences: they can't
 * belong to anyone.
 *
 * @example
 * createsSomething({ kind: 'drop-index', table: 'posts', name: 'posts_code_index' }) // false
 */
export function createsSomething(effect: StatementEffect | undefined): boolean {
  if (effect === undefined) return false
  switch (effect.kind) {
    case 'create-table':
    case 'add-column':
    case 'add-index':
    case 'add-foreign-key':
    case 'rename-table':
    case 'rename-column':
      return true
    case 'drop-table':
    case 'drop-column':
    case 'drop-index':
    case 'drop-foreign-key':
      return false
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
 * describeCheck({ kind: 'drop-column', table: 'posts', column: 'code' }) // 'whether posts has a column code'
 */
export function describeCheck(effect: StatementEffect | undefined): string {
  if (effect === undefined) return 'whether the statement above already took effect'
  switch (effect.kind) {
    case 'create-table':
      return `whether the table ${effect.table} exists and, if it does, whether it is exactly the table the statement creates`
    case 'drop-table':
      return `whether the table ${effect.table} exists`
    case 'rename-table':
      return `which of the tables ${effect.from} and ${effect.to} exists`
    case 'add-column':
      return `whether ${effect.table} has a column ${effect.column} and, if it does, whether its type and nullability are the statement's`
    case 'drop-column':
      return `whether ${effect.table} has a column ${effect.column}`
    case 'rename-column':
      return `which of the columns ${effect.from} and ${effect.to} ${effect.table} has`
    case 'add-foreign-key':
      return `whether ${effect.table} has the foreign key ${effect.name} and, if it does, whether its columns and target are the statement's`
    case 'drop-foreign-key':
      return `whether ${effect.table} has the foreign key ${effect.name}`
    case 'add-index':
      return `whether ${effect.table} has the index ${effect.name} and, if it does, whether its columns and uniqueness are the statement's`
    case 'drop-index':
      return `whether ${effect.table} has the index ${effect.name}`
  }
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Is `wanted` in `live` with the same base type, length (strings) and nullability? */
function sameColumn(wanted: ColumnShape, live: readonly ColumnShape[]): boolean {
  const column = live.find((candidate) => candidate.name === wanted.name)
  return (
    column !== undefined &&
    column.type === wanted.type &&
    column.nullable === wanted.nullable &&
    (wanted.length === undefined || column.length === wanted.length)
  )
}

type Row = Readonly<Record<string, unknown>>

function text(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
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

/** The table's columns as {@link ColumnShape}s (empty when the table doesn't exist). */
async function liveColumns(connection: Connection, table: string): Promise<ColumnShape[]> {
  const { rows } = await connection.run(sql`
    SELECT COLUMN_NAME AS ${sql.id('name')}, DATA_TYPE AS ${sql.id('type')}, IS_NULLABLE AS ${sql.id('nullable')}, CHARACTER_MAXIMUM_LENGTH AS ${sql.id('length')}
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table}
    ORDER BY ORDINAL_POSITION`)
  return (rows as readonly Row[]).map((row) => ({
    name: text(row['name']),
    type: text(row['type']).toLowerCase(),
    ...(row['length'] === null || row['length'] === undefined
      ? {}
      : { length: Number(row['length']) }),
    nullable: text(row['nullable']).toUpperCase() === 'YES',
  }))
}

async function liveIndex(
  connection: Connection,
  table: string,
  name: string,
): Promise<{ readonly columns: readonly string[]; readonly unique: boolean } | undefined> {
  const { rows } = await connection.run(sql`
    SELECT COLUMN_NAME AS ${sql.id('column')}, NON_UNIQUE AS ${sql.id('non_unique')}
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND INDEX_NAME = ${name}
    ORDER BY SEQ_IN_INDEX`)
  const list = rows as readonly Row[]
  const first = list[0]
  if (first === undefined) return undefined
  return {
    columns: list.map((row) => text(row['column'])),
    unique: Number(first['non_unique']) === 0,
  }
}

async function liveForeignKey(
  connection: Connection,
  table: string,
  name: string,
): Promise<
  | {
      readonly columns: readonly string[]
      readonly table: string
      readonly references: readonly string[]
    }
  | undefined
> {
  const { rows } = await connection.run(sql`
    SELECT COLUMN_NAME AS ${sql.id('column')}, REFERENCED_TABLE_NAME AS ${sql.id('target')}, REFERENCED_COLUMN_NAME AS ${sql.id('reference')}
    FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND CONSTRAINT_NAME = ${name} AND REFERENCED_TABLE_NAME IS NOT NULL
    ORDER BY ORDINAL_POSITION`)
  const list = rows as readonly Row[]
  const first = list[0]
  if (first === undefined) return undefined
  return {
    columns: list.map((row) => text(row['column'])),
    table: text(first['target']),
    references: list.map((row) => text(row['reference'])),
  }
}
