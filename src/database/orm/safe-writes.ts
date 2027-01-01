/**
 * The rules of the builder's safe writes (RFC-0042 W1): `Builder.update(values)` and
 * `Builder.lockForUpdate()`. The builder runs the statements; this module decides which shapes
 * are refused and words the errors, so every rule and message lives in one place.
 *
 * **Why refuse instead of "doing something":** each refused shape is one where the obvious
 * reading and what an engine would do differ, or differ between engines:
 * - an update without any condition would rewrite the whole tenant (`update_without_condition`);
 * - the tenant column, the key and the time columns belong to the ORM: rows never move between
 *   tenants and timestamps have one owner (`update_forbidden_column`);
 * - `ORDER BY` / `LIMIT` / `OFFSET` / joins on an `UPDATE` aren't portable, and MySQL refuses an
 *   update whose condition reads the same table (error 1093) (`update_unsupported`);
 * - `FOR UPDATE` is refused with `GROUP BY` on PostgreSQL and would lock the joined rows too
 *   (`lock_unsupported_query`).
 *
 * The messages say what to do instead. These are programming errors (`OrmUsageError`), never
 * request errors: the HTTP layer answers them with a plain 500, so their text never reaches a
 * client.
 *
 * @module
 */
import type { WhereNode } from '../sql/ast.ts'
import { OrmUsageError } from './errors.ts'

/** The time columns the ORM fills itself (§10.2 of RFC-0042: one owner for them). */
const TIME_COLUMNS: ReadonlySet<string> = new Set(['created_at', 'updated_at', 'deleted_at'])

/**
 * Does the condition list hold a real condition? Empty groups (`where((q) => {})`) compile to
 * `1 = 1` and don't count, so they can't stand in for a missing `where`.
 *
 * @example
 * hasCondition([{ kind: 'group', conjunction: 'and', nodes: [] }]) // false
 */
export function hasCondition(nodes: readonly WhereNode[]): boolean {
  return nodes.some((node) => node.kind !== 'group' || hasCondition(node.nodes))
}

/**
 * Does any `EXISTS` subquery in the conditions (at any depth) read `table`? MySQL and MariaDB
 * refuse an `UPDATE` whose condition selects from the table being updated (error 1093), so such
 * an update is refused on every engine: one rule, whatever the engine.
 *
 * @example
 * readsTable(query.where, 'posts') // true for whereHas('comments', q => q.whereHas('post'))
 */
export function readsTable(nodes: readonly WhereNode[], table: string): boolean {
  for (const node of nodes) {
    if (node.kind === 'group' && readsTable(node.nodes, table)) return true
    if (node.kind !== 'exists') continue
    const query = node.query
    if (query.table === table || query.joins.some((join) => join.table === table)) return true
    if (readsTable(query.where, table)) return true
  }
  return false
}

/**
 * Throw `update_forbidden_column` when `column` is one the ORM owns: the tenant column, the
 * primary key, or a time column.
 *
 * @example
 * assertUpdatableColumn('posts', 'title', { primaryKey: 'id', tenantColumn: undefined })
 */
export function assertUpdatableColumn(
  table: string,
  column: string,
  owned: { readonly primaryKey: string; readonly tenantColumn: string | undefined },
): void {
  let why: string | undefined
  if (column === owned.tenantColumn)
    why =
      'it is the tenant column, and rows never move between tenants. Create the row again in the other tenant instead'
  else if (column === owned.primaryKey)
    why = 'it is the primary key, which never changes. Create a new row instead'
  else if (TIME_COLUMNS.has(column))
    why =
      'the ORM fills the time columns itself (updated_at comes from the app clock on every update; use delete() / restore() for deleted_at)'
  if (why === undefined) return
  throw new OrmUsageError(
    'update_forbidden_column',
    `update() can't set "${table}.${column}": ${why}.`,
  )
}

/**
 * `update_without_condition`: an update with no `where` of its own (the tenant scope doesn't
 * count), so a forgotten condition can't rewrite every row of a tenant.
 *
 * @example
 * throw updateWithoutCondition('posts')
 */
export function updateWithoutCondition(table: string): OrmUsageError {
  return new OrmUsageError(
    'update_without_condition',
    `update() on "${table}" needs a where(): without one it would change every row the scopes allow. Add the condition that picks the rows, e.g. .where('id', id).update({ … }).`,
  )
}

/**
 * `update_unsupported`: a builder shape an `UPDATE` can't take portably, or an empty update.
 *
 * @example
 * throw updateUnsupported('posts', 'orderBy()')
 */
export function updateUnsupported(table: string, what: string): OrmUsageError {
  return new OrmUsageError(
    'update_unsupported',
    `update() on "${table}" can't be combined with ${what}. Narrow the rows with where() conditions only (select the ids first if you need an order or a limit, then update with whereIn('id', ids)).`,
  )
}

/**
 * `update_unsupported` for an update with no column to set.
 *
 * @example
 * throw updateWithoutValues('posts')
 */
export function updateWithoutValues(table: string): OrmUsageError {
  return new OrmUsageError(
    'update_unsupported',
    `update() on "${table}" needs at least one column to set, e.g. update({ status: 'sent' }).`,
  )
}

/**
 * `lock_unsupported_query`: `lockForUpdate()` on a query whose lock would be refused by an engine
 * or would lock more than the selected rows.
 *
 * @example
 * throw lockUnsupportedQuery('posts', 'count()')
 */
export function lockUnsupportedQuery(table: string, what: string): OrmUsageError {
  return new OrmUsageError(
    'lock_unsupported_query',
    `lockForUpdate() on "${table}" can't be combined with ${what}: PostgreSQL refuses FOR UPDATE with grouping, and with a join it would lock the joined rows too. Lock the rows with get(), first() or find() inside the transaction, then count or aggregate.`,
  )
}
