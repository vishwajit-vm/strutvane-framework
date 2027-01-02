/**
 * Compile recorded migration operations into SQL for SQLite, PostgreSQL and MySQL.
 *
 * The compiler walks the operations *with* the schema state, so it always knows what the table
 * looks like at that moment. It needs that for the places where engines differ:
 * - SQLite can't drop a column that is part of an index, so the indexes are dropped first;
 * - SQLite can't drop a column that is part of a foreign key at all, so the table is rebuilt;
 * - MySQL silently ignores inline `REFERENCES`, so its foreign keys are separate constraints;
 * - composite tenant keys (`(tenant_id, x)` → parent `(tenant_id, id)`, security review F-05) are
 *   table-level constraints: inside `CREATE TABLE` on SQLite (it can't add constraints later), and
 *   `ALTER TABLE … ADD CONSTRAINT` after the indexes elsewhere, so the parent's `(tenant_id, id)`
 *   key exists first even when a table references itself;
 * - InnoDB indexes every foreign key by itself, PostgreSQL and SQLite never do, so on those two the
 *   compiler adds the index (framework#192, `foreign-key-indexes.ts`).
 *
 * @module
 */

import { disableTenantRls, enableTenantRls } from '../../migrations/rls.ts'
import { applyOperation } from '../apply.ts'
import {
  type ColumnDef,
  decimalIntegerDigits,
  type ForeignKeyDef,
  findColumn,
  findTable,
  type IndexDef,
  type SchemaState,
  type TableState,
} from '../columns.ts'
import { SchemaError } from '../errors.ts'
import type { ReplayedStep, SchemaOperation, TableAction } from '../operations.ts'
import { type Dialect, isMysqlFamily, quoteIdentifier, sqlLiteral } from './dialect.ts'
import { coversColumns, foreignKeyIndexes, foreignKeyIndexName } from './foreign-key-indexes.ts'

/**
 * Compile one migration's operations, starting from the schema as it was before the migration.
 *
 * @example
 * const statements = compileOperations(step.before, step.up, 'sqlite')
 * for (const sql of statements) await db.execute(sql)
 */
export function compileOperations(
  stateBefore: SchemaState,
  operations: readonly SchemaOperation[],
  dialect: Dialect,
): string[] {
  const statements: string[] = []
  let state = stateBefore
  for (const operation of operations) {
    statements.push(...compileOperation(state, operation, dialect))
    state = applyOperation(state, operation)
  }
  return statements
}

/**
 * The SQL a migration's `up()` runs, compiled from the schema as it was right before it.
 *
 * @example
 * upSql(replay.migrations[0], 'postgres') // ['CREATE TABLE "users" (…)', …]
 */
export function upSql(step: ReplayedStep, dialect: Dialect): string[] {
  return compileOperations(step.before, step.up, dialect)
}

/**
 * The SQL a migration's `down()` runs, compiled from the schema as `up()` left it.
 *
 * @example
 * downSql(replay.migrations[0], 'sqlite') // ['DROP TABLE IF EXISTS "users"']
 */
export function downSql(step: ReplayedStep, dialect: Dialect): string[] {
  return compileOperations(step.after, step.down, dialect)
}

/**
 * The full schema as `CREATE` statements, Laravel's `schema:dump`. Tables are ordered so every
 * foreign key points at a table created earlier, which PostgreSQL and MySQL require.
 *
 * @example
 * writeFileSync('schema.postgres.sql', createSchemaSql(replay.state, 'postgres').join(';\n\n'))
 */
export function createSchemaSql(state: SchemaState, dialect: Dialect): string[] {
  return dependencyOrder(state).flatMap((table) => createTableSql(table, dialect))
}

function compileOperation(
  state: SchemaState,
  operation: SchemaOperation,
  dialect: Dialect,
): string[] {
  const q = (name: string): string => quoteIdentifier(name, dialect)
  switch (operation.type) {
    case 'createTable': {
      const after = applyOperation(state, operation)
      return createTableSql(requireTable(after, operation.table), dialect)
    }
    case 'alterTable':
      return compileAlter(state, operation.table, operation.actions, dialect)
    case 'dropTable':
      return [`DROP TABLE ${operation.ifExists ? 'IF EXISTS ' : ''}${q(operation.table)}`]
    case 'renameTable':
      return isMysqlFamily(dialect)
        ? [`RENAME TABLE ${q(operation.from)} TO ${q(operation.to)}`]
        : [`ALTER TABLE ${q(operation.from)} RENAME TO ${q(operation.to)}`]
  }
}

/**
 * What the foreign key indexes of one `schema.table(…)` need to know across its actions
 * (framework#192): the indexes its later actions add, so a key one of them covers gets no index of
 * its own first (`t.foreignId('x').constrained().index()` would otherwise build two), and the
 * names left out for that reason, so the later action doesn't drop an index that was never made.
 */
interface KeyIndexPlan {
  readonly later: readonly IndexDef[]
  readonly skipped: Set<string>
}

function compileAlter(
  stateBefore: SchemaState,
  tableName: string,
  actions: readonly TableAction[],
  dialect: Dialect,
): string[] {
  const statements: string[] = []
  let state = stateBefore
  const skipped = new Set<string>()
  for (const [position, action] of actions.entries()) {
    const plan: KeyIndexPlan = { later: laterIndexes(actions, position), skipped }
    const table = requireTable(state, tableName)
    const next = applyOperation(state, { type: 'alterTable', table: tableName, actions: [action] })
    const after = requireTable(next, tableName)
    // A tenant column added later gets RLS once it exists; one dropped loses it first (the
    // policies depend on the column, so PostgreSQL would refuse the drop).
    const dropsTenant =
      action.type === 'dropColumn' && findColumn(table, action.name)?.tenant === true
    const addsTenant = action.type === 'addColumn' && action.column.tenant === true
    if (dropsTenant) statements.push(...tenantRls(table, dialect, 'disable'))
    const compiled = compileTableAction(table, after, action, dialect, plan)
    statements.push(...compiled)
    // A SQLite rebuild recreates the table with every index it needs; otherwise index what this
    // action left uncovered and drop what it made redundant.
    if (!rebuildsSqliteTable(compiled))
      statements.push(...foreignKeyIndexChanges(table, after, dialect, plan))
    if (addsTenant) statements.push(...tenantRls(after, dialect, 'enable'))
    state = next
  }
  return statements
}

/** The indexes the actions after `position` add. */
function laterIndexes(actions: readonly TableAction[], position: number): IndexDef[] {
  return actions
    .slice(position + 1)
    .flatMap((action) => (action.type === 'addIndex' ? [action.index] : []))
}

/**
 * The foreign key index statements one action needs (framework#192). The indexes a table should
 * have are a function of its state alone ({@link foreignKeyIndexes}), so comparing the state
 * before and after the action says exactly what to create and what to drop, and stays right
 * through renames (the names are fixed when the key is added).
 *
 * The drop is `IF EXISTS` on purpose: a database migrated before framework#192 never got these
 * indexes, and must still accept the migration that makes one redundant. A create only happens when
 * a key becomes uncovered, which an older database never had an index for either, so old and new
 * databases end up the same.
 */
function foreignKeyIndexChanges(
  before: TableState,
  after: TableState,
  dialect: Dialect,
  plan: KeyIndexPlan,
): string[] {
  const had = new Set(foreignKeyIndexes(before, dialect).map((index) => index.name))
  const wanted = foreignKeyIndexes(after, dialect)
  const statements = createKeyIndexes(
    after,
    wanted.filter((index) => !had.has(index.name)),
    dialect,
    plan,
  )
  const wantedNames = new Set(wanted.map((index) => index.name))
  const keys = new Set(
    after.columns.flatMap((column) =>
      column.references === undefined ? [] : [foreignKeyIndexName(after.name, column)],
    ),
  )
  for (const name of had) {
    // Still needed, or the key went with its column (the engine dropped the index with it).
    if (wantedNames.has(name) || !keys.has(name)) continue
    if (plan.skipped.delete(name)) continue
    statements.push(`DROP INDEX IF EXISTS ${quoteIdentifier(name, dialect)}`)
  }
  return statements
}

/** `CREATE INDEX` for each foreign key index, except those a later action's index covers. */
function createKeyIndexes(
  table: TableState,
  indexes: readonly IndexDef[],
  dialect: Dialect,
  plan: KeyIndexPlan,
): string[] {
  return indexes.flatMap((index) => {
    if (coversColumns(plan.later, index.columns)) {
      plan.skipped.add(index.name)
      return []
    }
    return [createIndexSql(table.name, index, dialect)]
  })
}

function compileTableAction(
  before: TableState,
  after: TableState,
  action: TableAction,
  dialect: Dialect,
  plan: KeyIndexPlan,
): string[] {
  const q = (name: string): string => quoteIdentifier(name, dialect)
  const table = q(before.name)
  switch (action.type) {
    case 'addColumn': {
      const composite = action.column.references?.tenant !== undefined
      // SQLite can't add a table constraint to an existing table: rebuild it with the new key.
      if (composite && dialect === 'sqlite') return rebuildSqliteTable(before, after, plan)
      const statements = [`ALTER TABLE ${table} ADD COLUMN ${columnSql(action.column, dialect)}`]
      const named = findColumn(after, action.column.name)
      if (composite && named?.references !== undefined) {
        statements.push(
          `ALTER TABLE ${table} ADD ${foreignKeyConstraintSql(before.name, named.name, named.references, dialect)}`,
        )
      } else if (isMysqlFamily(dialect) && action.column.references !== undefined) {
        statements.push(
          `ALTER TABLE ${table} ADD ${foreignKeyConstraintSql(before.name, action.column.name, action.column.references, dialect)}`,
        )
      }
      return [...statements, ...columnCommentSql(before.name, action.column, dialect)]
    }
    case 'renameColumn': {
      // RENAME COLUMN: SQLite 3.25+, PostgreSQL, MySQL 8.0+, MariaDB 10.5.2+. MariaDB 10.4 (what XAMPP
      // 8.2 ships) only has CHANGE COLUMN, which restates the definition; it works on every MariaDB.
      const renamed = findColumn(after, action.to)
      if (dialect === 'mariadb' && renamed !== undefined)
        return [
          `ALTER TABLE ${table} CHANGE COLUMN ${q(action.from)} ${columnSql(renamed, dialect)}`,
        ]
      return [`ALTER TABLE ${table} RENAME COLUMN ${q(action.from)} TO ${q(action.to)}`]
    }
    case 'dropColumn':
      return dropColumnSql(before, after, action.name, dialect, plan)
    case 'addIndex':
      assertIndexFits(after, action.index, dialect)
      return [createIndexSql(before.name, action.index, dialect)]
    case 'dropIndex':
      return [dropIndexSql(before.name, action.name, dialect)]
  }
}

function dropColumnSql(
  before: TableState,
  after: TableState,
  name: string,
  dialect: Dialect,
  plan: KeyIndexPlan,
): string[] {
  const q = (identifier: string): string => quoteIdentifier(identifier, dialect)
  const column = findColumn(before, name)
  if (isMysqlFamily(dialect)) {
    // MySQL refuses to drop a column while a foreign key constraint still uses it.
    const dropForeignKey =
      column?.references === undefined
        ? []
        : [
            `ALTER TABLE ${q(before.name)} DROP FOREIGN KEY ${q(column.references.name ?? foreignKeyName(before.name, name))}`,
          ]
    return [...dropForeignKey, `ALTER TABLE ${q(before.name)} DROP COLUMN ${q(name)}`]
  }
  if (dialect === 'postgres') return [`ALTER TABLE ${q(before.name)} DROP COLUMN ${q(name)}`]
  // SQLite's DROP COLUMN refuses columns used by a foreign key: rebuild the table instead.
  if (column?.references !== undefined) return rebuildSqliteTable(before, after, plan)
  // It also refuses indexed columns, so drop those indexes first (PostgreSQL does this implicitly).
  const coveringIndexes = before.indexes.filter((index) => index.columns.includes(name))
  return [
    ...coveringIndexes.map((index) => dropIndexSql(before.name, index.name, dialect)),
    `ALTER TABLE ${q(before.name)} DROP COLUMN ${q(name)}`,
  ]
}

/**
 * The name prefix of the temporary table a SQLite rebuild creates. The migrator looks for it to
 * know a migration rebuilds a table ({@link rebuildsSqliteTable}).
 */
export const SQLITE_REBUILD_PREFIX = '__strutvane_rebuild_'

/**
 * `true` when these SQLite statements rebuild a table. The migrator then runs them the way
 * SQLite documents for table rebuilds (https://sqlite.org/lang_altertable.html, "Making Other
 * Kinds Of Table Schema Changes"): `PRAGMA foreign_keys = OFF` outside the transaction, the
 * statements and a `PRAGMA foreign_key_check` inside it, then foreign keys back on.
 *
 * @example
 * rebuildsSqliteTable(upSql(step, 'sqlite')) // true when a foreign key column is dropped
 */
export function rebuildsSqliteTable(statements: readonly string[]): boolean {
  return statements.some((statement) =>
    statement.startsWith(`CREATE TABLE "${SQLITE_REBUILD_PREFIX}`),
  )
}

/**
 * SQLite's documented way to make changes ALTER TABLE can't: build the new table under a
 * temporary name, copy the rows, drop the old table, rename the new one, recreate the indexes
 * (the foreign key indexes too: they went with the old table).
 *
 * Tables that point *at* this one (and its own self references) keep their rows: the migrator
 * runs a rebuild with foreign keys off, so `DROP TABLE` runs no `ON DELETE` rule, and checks every
 * reference with `PRAGMA foreign_key_check` before it commits (fail closed: any broken reference
 * rolls the whole migration back). The rows keep their ids, so every reference still matches.
 * Refusing these rebuilds instead (as before acceptance F-05, 2026-12-01) made a Laravel-standard
 * `dropConstrainedForeignId` in `down()` break `migrate` on SQLite for good.
 */
function rebuildSqliteTable(before: TableState, after: TableState, plan: KeyIndexPlan): string[] {
  const q = (name: string): string => quoteIdentifier(name, 'sqlite')
  const temporary = `${SQLITE_REBUILD_PREFIX}${after.name}`
  const kept = after.columns
    .filter((column) => findColumn(before, column.name) !== undefined)
    .map((column) => q(column.name))
    .join(', ')
  return [
    // No indexes on the temporary table: the old table still holds their names.
    ...createTableSql({ ...after, name: temporary }, 'sqlite', false),
    `INSERT INTO ${q(temporary)} (${kept}) SELECT ${kept} FROM ${q(before.name)}`,
    `DROP TABLE ${q(before.name)}`,
    `ALTER TABLE ${q(temporary)} RENAME TO ${q(after.name)}`,
    ...after.indexes.map((index) => createIndexSql(after.name, index, 'sqlite')),
    ...createKeyIndexes(after, foreignKeyIndexes(after, 'sqlite'), 'sqlite', plan),
  ]
}

/**
 * `CREATE TABLE` and what goes with it: its indexes (the foreign key indexes PostgreSQL and SQLite
 * need included, framework#192), tenant keys, comments and row-level security. `withIndexes` is
 * `false` for a SQLite rebuild's temporary table, which gets its indexes after the rename.
 */
function createTableSql(table: TableState, dialect: Dialect, withIndexes = true): string[] {
  const q = (name: string): string => quoteIdentifier(name, dialect)
  const definitions = table.columns.map((column) => columnSql(column, dialect))
  const later: string[] = []
  for (const column of table.columns) {
    const reference = column.references
    if (reference === undefined) continue
    const constraint = foreignKeyConstraintSql(table.name, column.name, reference, dialect)
    if (reference.tenant !== undefined && dialect !== 'sqlite')
      later.push(`ALTER TABLE ${q(table.name)} ADD ${constraint}`)
    else if (reference.tenant !== undefined || isMysqlFamily(dialect)) definitions.push(constraint)
  }
  const indexes = withIndexes ? [...table.indexes, ...foreignKeyIndexes(table, dialect)] : []
  for (const index of indexes) assertIndexFits(table, index, dialect)
  const create = `CREATE TABLE ${q(table.name)} (\n  ${definitions.join(',\n  ')}\n)`
  return [
    create,
    ...indexes.map((index) => createIndexSql(table.name, index, dialect)),
    ...later,
    ...table.columns.flatMap((column) => columnCommentSql(table.name, column, dialect)),
    ...tenantRls(table, dialect, 'enable'),
  ]
}

/**
 * PostgreSQL row-level security for a tenant table, exactly as v1 enables it (ADR-0007: a
 * RESTRICTIVE policy with USING and WITH CHECK, FORCE ROW LEVEL SECURITY, the tenant read with
 * `NULLIF(current_setting('app.tenant_id', true), '')::uuid`). Other engines: nothing (the ORM's
 * tenant scope is the guarantee there).
 */
function tenantRls(table: TableState, dialect: Dialect, mode: 'enable' | 'disable'): string[] {
  if (dialect !== 'postgres') return []
  const column = table.columns.find((candidate) => candidate.tenant === true)
  if (column === undefined) return []
  const statements =
    mode === 'enable' ? enableTenantRls(table.name, column.name) : disableTenantRls(table.name)
  return statements.map((statement) => statement.replace(/;$/, ''))
}

/**
 * One column definition. The type, nullability, default and constraints for each engine.
 *
 * @example
 * columnSql({ name: 'price', kind: 'decimal', nullable: false, precision: 12, scale: 2, default: 0 }, 'postgres')
 * // '"price" NUMERIC(12, 2) NOT NULL DEFAULT 0'
 */
export function columnSql(column: ColumnDef, dialect: Dialect): string {
  const name = quoteIdentifier(column.name, dialect)
  if (column.kind === 'id') return `${name} ${PRIMARY_KEY[dialect]}`
  const parts = [name, columnType(column, dialect), column.nullable ? 'NULL' : 'NOT NULL']
  if (column.primary === true) parts.push('PRIMARY KEY')
  if ('default' in column && column.default !== undefined)
    parts.push(`DEFAULT ${sqlLiteral(column.default, dialect)}`)
  if (column.kind === 'json' && dialect === 'mariadb') parts.push(`CHECK (JSON_VALID(${name}))`)
  // SQLite's NUMERIC has no precision: without this it stores 12345678901.00 in a decimal(12, 2)
  // that PostgreSQL and MySQL refuse. The scale is left to the API and ORM casts (PostgreSQL and
  // MySQL round extra decimals instead of refusing them).
  if (column.kind === 'decimal' && dialect === 'sqlite')
    parts.push(`CHECK (abs(${name}) < 1${'0'.repeat(decimalIntegerDigits(column))})`)
  if (column.kind === 'enum' && !isMysqlFamily(dialect)) {
    const values = (column.values ?? []).map((value) => sqlLiteral(value, dialect)).join(', ')
    parts.push(`CHECK (${name} IN (${values}))`)
  }
  // MySQL ignores an inline REFERENCES clause without a word of warning, so it gets a constraint instead.
  // Composite tenant keys are table constraints (see the module docs), never inline.
  if (
    column.references !== undefined &&
    column.references.tenant === undefined &&
    !isMysqlFamily(dialect)
  ) {
    parts.push(referencesSql(column.references, dialect))
  }
  if (column.comment !== undefined && isMysqlFamily(dialect))
    parts.push(`COMMENT ${sqlLiteral(column.comment, dialect, 'comment')}`)
  return parts.join(' ')
}

const PRIMARY_KEY: Readonly<Record<Dialect, string>> = {
  // INTEGER PRIMARY KEY makes it the rowid; AUTOINCREMENT stops ids of deleted rows being reused.
  sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL',
  postgres: 'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY',
  mysql: 'BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY',
  mariadb: 'BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY',
}

/**
 * The SQL type for a column in one engine. Also used by the drift check to compare against what
 * the database reports.
 *
 * @example
 * columnType({ name: 'title', kind: 'string', nullable: false, length: 200 }, 'sqlite') // 'VARCHAR(200)'
 */
export function columnType(column: ColumnDef, dialect: Dialect): string {
  const length = column.length ?? 255
  switch (column.kind) {
    case 'id':
      return dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
    case 'integer':
      return isMysqlFamily(dialect) ? 'INT' : 'INTEGER'
    case 'bigInteger':
      // A plain 64-bit integer is signed everywhere (Laravel's bigInteger), negative values included.
      return dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
    case 'foreignId':
      // SQLite integers are already 64-bit; MySQL keys match the unsigned id they point at.
      if (dialect === 'sqlite') return 'INTEGER'
      return isMysqlFamily(dialect) ? 'BIGINT UNSIGNED' : 'BIGINT'
    case 'string':
    case 'slug':
      return `VARCHAR(${length})${binaryCollation(column, dialect)}`
    case 'text':
      if (!isMysqlFamily(dialect) || column.textSize === undefined) return 'TEXT'
      return column.textSize === 'long' ? 'LONGTEXT' : 'MEDIUMTEXT'
    case 'uuid':
      return dialect === 'postgres'
        ? 'UUID'
        : isMysqlFamily(dialect)
          ? `CHAR(36)${binaryCollation(column, dialect)}`
          : 'VARCHAR(36)'
    case 'decimal':
      // SQLite has no exact decimal: NUMERIC stores up to ~15 significant digits as REAL.
      return dialect === 'sqlite'
        ? 'NUMERIC'
        : `${isMysqlFamily(dialect) ? 'DECIMAL' : 'NUMERIC'}(${column.precision ?? 8}, ${column.scale ?? 2})`
    case 'double':
      return dialect === 'postgres'
        ? 'DOUBLE PRECISION'
        : isMysqlFamily(dialect)
          ? 'DOUBLE'
          : 'REAL'
    case 'boolean':
      return dialect === 'postgres' ? 'BOOLEAN' : isMysqlFamily(dialect) ? 'TINYINT(1)' : 'INTEGER'
    case 'enum':
      return isMysqlFamily(dialect)
        ? `ENUM(${(column.values ?? []).map((value) => sqlLiteral(value, dialect)).join(', ')})`
        : 'VARCHAR(255)'
    case 'date':
      return 'DATE'
    case 'timestamp':
      // PostgreSQL keeps the instant (with time zone). MySQL gets DATETIME(3), holding UTC written by
      // the ORM: TIMESTAMP ends at 2038-01-19 (an expiry in 2040 is an error under strict sql_mode)
      // and converts through the session time zone.
      return dialect === 'postgres'
        ? 'TIMESTAMP(3) WITH TIME ZONE'
        : isMysqlFamily(dialect)
          ? 'DATETIME(3)'
          : 'DATETIME'
    case 'json':
      // MariaDB's JSON is only an alias of LONGTEXT; say so, with the validity check, so every
      // MariaDB version (10.4 adds the check by itself, older ones don't) stores only valid JSON.
      if (dialect === 'mariadb') return 'LONGTEXT COLLATE utf8mb4_nopad_bin'
      return dialect === 'postgres' ? 'JSONB' : isMysqlFamily(dialect) ? 'JSON' : 'TEXT'
  }
}

/** Columns whose values are identifiers: compared byte for byte, never case- or accent-folded. */
const IDENTIFIER_NAME = /^(?:email|username|token)$|_(?:email|token)$/

/**
 * ` COLLATE …` for identifier-like columns on MySQL and MariaDB (security review F-08). The server
 * defaults (utf8mb4_0900_ai_ci, utf8mb4_uca1400_ai_ci) fold case and accents, so 'JÖHN@x' found
 * 'john@x' and '/posts/RESUME' found 'resume'. MySQL's utf8mb4_0900_bin is NO PAD; MariaDB's
 * utf8mb4_bin pads ('resume ' = 'resume'), so MariaDB gets utf8mb4_nopad_bin. Other engines: none.
 *
 * @example
 * binaryCollation({ name: 'slug', kind: 'slug', nullable: false }, 'mysql') // ' COLLATE utf8mb4_0900_bin'
 */
export function binaryCollation(column: ColumnDef, dialect: Dialect): string {
  if (!isMysqlFamily(dialect)) return ''
  const identifier =
    column.kind === 'slug' ||
    column.kind === 'uuid' ||
    (column.kind === 'string' && IDENTIFIER_NAME.test(column.name))
  if (!identifier) return ''
  return dialect === 'mariadb' ? ' COLLATE utf8mb4_nopad_bin' : ' COLLATE utf8mb4_0900_bin'
}

/** InnoDB's index key limit (DYNAMIC rows), and utf8mb4's worst case per character. */
const MYSQL_MAX_KEY_BYTES = 3072
const UTF8MB4_BYTES = 4

/**
 * The offline lint for indexes MySQL and MariaDB refuse: TEXT and JSON columns (no prefix length
 * can be declared here) and keys over 3072 bytes (a VARCHAR above 768 characters). Without it the
 * error came from the server half-way through a migration, and MySQL DDL isn't transactional.
 */
function assertIndexFits(table: TableState, index: IndexDef, dialect: Dialect): void {
  if (!isMysqlFamily(dialect)) return
  let bytes = 0
  for (const name of index.columns) {
    const column = findColumn(table, name)
    if (column === undefined) continue
    if (column.kind === 'text' || column.kind === 'json') {
      throw new SchemaError(
        'index_not_portable',
        `The index "${index.name}" covers "${table.name}.${name}", a ${column.kind.toUpperCase()} column: ${dialect} can't index it without a prefix length.`,
        `Use t.string('${name}', 768) (or shorter) if the values fit, or drop the index; PostgreSQL and SQLite apps may keep it.`,
      )
    }
    bytes += keyBytes(column)
  }
  if (bytes > MYSQL_MAX_KEY_BYTES) {
    throw new SchemaError(
      'index_not_portable',
      `The index "${index.name}" on "${table.name}" needs up to ${bytes} bytes, more than ${dialect}'s ${MYSQL_MAX_KEY_BYTES}-byte key limit (utf8mb4 is 4 bytes per character).`,
      "Make the indexed strings shorter: a unique or indexed VARCHAR can hold at most 768 characters, e.g. t.string('url', 768).",
    )
  }
}

/** The worst-case key size of one indexed column on MySQL. */
function keyBytes(column: ColumnDef): number {
  switch (column.kind) {
    case 'string':
    case 'slug':
      return (column.length ?? 255) * UTF8MB4_BYTES
    case 'enum':
      return 2
    case 'uuid':
      return 36 * UTF8MB4_BYTES
    default:
      return 8
  }
}

function referencesSql(reference: ForeignKeyDef, dialect: Dialect): string {
  const onDelete =
    reference.onDelete === 'no action' ? '' : ` ON DELETE ${reference.onDelete.toUpperCase()}`
  const columns =
    reference.tenant === undefined
      ? [reference.column]
      : [reference.tenant.parentColumn, reference.column]
  return `REFERENCES ${quoteIdentifier(reference.table, dialect)} (${columns.map((name) => quoteIdentifier(name, dialect)).join(', ')})${onDelete}`
}

function foreignKeyConstraintSql(
  table: string,
  column: string,
  reference: ForeignKeyDef,
  dialect: Dialect,
): string {
  const q = (name: string): string => quoteIdentifier(name, dialect)
  const columns = reference.tenant === undefined ? [column] : [reference.tenant.column, column]
  return `CONSTRAINT ${q(reference.name ?? foreignKeyName(table, column))} FOREIGN KEY (${columns.map(q).join(', ')}) ${referencesSql(reference, dialect)}`
}

/** Laravel's foreign key naming: `posts_author_id_foreign`. */
function foreignKeyName(table: string, column: string): string {
  return `${table}_${column}_foreign`
}

function createIndexSql(table: string, index: IndexDef, dialect: Dialect): string {
  const q = (name: string): string => quoteIdentifier(name, dialect)
  const columns = index.columns.map(q).join(', ')
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(table)} (${columns})`
}

function dropIndexSql(table: string, name: string, dialect: Dialect): string {
  // MySQL index names are per table, so it needs to know which table.
  return isMysqlFamily(dialect)
    ? `DROP INDEX ${quoteIdentifier(name, dialect)} ON ${quoteIdentifier(table, dialect)}`
    : `DROP INDEX ${quoteIdentifier(name, dialect)}`
}

function columnCommentSql(table: string, column: ColumnDef, dialect: Dialect): string[] {
  // SQLite has no column comments; MySQL writes them inline in the column definition.
  if (column.comment === undefined || dialect !== 'postgres') return []
  return [
    `COMMENT ON COLUMN ${quoteIdentifier(table, dialect)}.${quoteIdentifier(column.name, dialect)} IS ${sqlLiteral(column.comment, dialect)}`,
  ]
}

/** Parents before children; otherwise creation order, so the output is stable. */
function dependencyOrder(state: SchemaState): TableState[] {
  const ordered: TableState[] = []
  const placed = new Set<string>()
  const visiting = new Set<string>()
  const visit = (table: TableState): void => {
    if (placed.has(table.name)) return
    if (visiting.has(table.name)) {
      throw new SchemaError(
        'invalid_foreign_key',
        `The tables around "${table.name}" point at each other in a circle, so they can't be created one after another.`,
        'Make one of the foreign keys nullable and add it in a later migration with schema.table(…).',
      )
    }
    visiting.add(table.name)
    for (const column of table.columns) {
      const parent =
        column.references === undefined || column.references.table === table.name
          ? undefined
          : findTable(state, column.references.table)
      if (parent !== undefined) visit(parent)
    }
    visiting.delete(table.name)
    placed.add(table.name)
    ordered.push(table)
  }
  for (const table of state.tables) visit(table)
  return ordered
}

function requireTable(state: SchemaState, name: string): TableState {
  const table = findTable(state, name)
  if (table === undefined) throw new Error(`Internal: table "${name}" vanished during compilation.`)
  return table
}
