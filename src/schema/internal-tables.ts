/**
 * Framework and identity tables that never get an automatic API or UI: no resource in
 * `.strutvane/resources.json` (so no sidebar entry), and no auto resource controller (security
 * review F-01). Blueprint §5: "internal tables never get an auto API or UI".
 *
 * The schema flag `{ internal: true }` is the primary rule: every migration the framework writes
 * (`queue:table`, `cache:table`, `notifications:table`, `schedule:table`) passes it, so a table
 * renamed in config is covered too. This list is the safety net for the default names of the
 * tables every Laravel-style app shares, so a migration that forgot the flag (one generated before
 * it existed, or a package's `CREATE TABLE`) still never turns sessions, tokens, users, queued
 * jobs or notifications into a generated resource. Configured framework table names are treated
 * as internal too (`foundation/framework-tables.ts`, applied with {@link withInternalTables}):
 * the names an app sets in `config/queue.ts`, `config/cache.ts` and `config/notifications.ts`,
 * which covers a renamed table whose migration predates the flag. An app that wants a screen for one of them
 * writes a purpose-built controller with explicit fields (the notification bell has its own
 * routes).
 *
 * @module
 */
import type { SchemaSnapshot, SchemaState, TableState } from './columns.ts'

/**
 * The tables on the safety-net list: the framework's ledgers (`migrations`, `seeders`,
 * `strutvane_migrations`), its 0.3 bookkeeping (cache, queue, notifications, scheduler locks, by
 * their default names) and the identity tables of `@strutvane/auth`.
 *
 * @example
 * INTERNAL_TABLES.has('sessions') // true
 */
export const INTERNAL_TABLES: ReadonlySet<string> = new Set([
  'migrations',
  'seeders',
  'users',
  'sessions',
  'cache',
  'cache_locks',
  'jobs',
  'job_batches',
  'job_batch_jobs',
  'failed_jobs',
  'queue_locks',
  'queue_outbox',
  'queue_completed',
  'notifications',
  'schedule_locks',
  'password_reset_tokens',
  'personal_access_tokens',
  'passkeys',
  'roles',
  'permissions',
  'user_roles',
  'role_permissions',
  'team_members',
  'team_invitations',
  'teams',
  'audit_events',
  'strutvane_migrations',
])

/**
 * `true` for a table on the list or a `team_*` membership table (whatever the schema says).
 *
 * @example
 * isInternalTable('team_members') // true
 * isInternalTable('posts')        // false
 */
export function isInternalTable(name: string): boolean {
  return INTERNAL_TABLES.has(name) || name.startsWith('team_')
}

/**
 * The schema with every table named in `names` flagged `{ internal: true }`. Used for the table
 * names an app configured for the framework's modules (`configuredFrameworkTables`): a migration
 * generated before the flag existed still yields an internal table. Tables not named are kept as
 * they are (the same objects), and a table that is internal already stays so.
 *
 * @example
 * withInternalTables(replay.state, new Set(['work_items'])).tables.find((t) => t.name === 'work_items')?.internal // true
 */
export function withInternalTables(state: SchemaState, names: ReadonlySet<string>): SchemaState {
  if (names.size === 0) return state
  return { ...state, tables: state.tables.map((table) => markInternal(table, names)) }
}

/**
 * {@link withInternalTables} for the runtime snapshot (`.strutvane/schema.json`, tables by name).
 *
 * @example
 * snapshotWithInternalTables(snapshot, new Set(['inbox'])).tables['inbox']?.internal // true
 */
export function snapshotWithInternalTables(
  snapshot: SchemaSnapshot,
  names: ReadonlySet<string>,
): SchemaSnapshot {
  if (names.size === 0) return snapshot
  const tables: Record<string, TableState> = {}
  for (const [key, table] of Object.entries(snapshot.tables))
    tables[key] = markInternal(table, names)
  return { ...snapshot, tables }
}

function markInternal(table: TableState, names: ReadonlySet<string>): TableState {
  return names.has(table.name) && table.internal !== true ? { ...table, internal: true } : table
}

/**
 * The shared framework tables to mark global: table name → the columns that table must have to be
 * the framework's (`queueFrameworkTables`). A table that only shares the name is not the
 * framework's and is never marked.
 */
export type FrameworkTableShapes = ReadonlyMap<string, readonly string[]>

/**
 * The schema with every table named in `shapes` flagged `{ global: true }`, for the framework
 * tables that are shared bookkeeping (the queue's, see `queueFrameworkTables`): a migration
 * written before the flag existed still yields a global table, so the tenant guard does not
 * refuse the queue's own statements inside a tenant job.
 *
 * Fail closed: a table is marked only when it is already internal (flagged, or a default name on
 * {@link INTERNAL_TABLES}), has **every column** its role has (so an app's own `jobs` table, which
 * only shares the name, stays unscopable and refused under tenancy), and has **no tenant column**
 * (one declared with `t.tenant()`, or one named `tenantColumn`): a table holding a tenant column
 * belongs to one tenant per row and is never made global (see
 * {@link frameworkTablesWithTenantColumn} for the warning). Tables not marked are kept as they are
 * (the same objects).
 *
 * @example
 * withGlobalFrameworkTables(replay.state, queueFrameworkTables(undefined), 'tenant_id')
 */
export function withGlobalFrameworkTables(
  state: SchemaState,
  shapes: FrameworkTableShapes,
  tenantColumn?: string,
): SchemaState {
  if (shapes.size === 0) return state
  return {
    ...state,
    tables: state.tables.map((table) => markGlobal(table, shapes, tenantColumn)),
  }
}

/**
 * {@link withGlobalFrameworkTables} for the runtime snapshot (`.strutvane/schema.json`, tables by
 * name). Returns the same object when nothing changes.
 *
 * @example
 * snapshotWithGlobalFrameworkTables(snapshot, queueFrameworkTables(undefined), 'tenant_id').tables['jobs']?.global // true
 */
export function snapshotWithGlobalFrameworkTables(
  snapshot: SchemaSnapshot,
  shapes: FrameworkTableShapes,
  tenantColumn?: string,
): SchemaSnapshot {
  if (shapes.size === 0) return snapshot
  let changed = false
  const tables: Record<string, TableState> = {}
  for (const [key, table] of Object.entries(snapshot.tables)) {
    const marked = markGlobal(table, shapes, tenantColumn)
    if (marked !== table) changed = true
    tables[key] = marked
  }
  return changed ? { ...snapshot, tables } : snapshot
}

/**
 * The framework tables in `shapes` (matched by name **and** columns, so an app table that only
 * shares the name is not one) that have a tenant column (one declared with `t.tenant()`, or one
 * named `tenantColumn`), with that column: shared framework bookkeeping that a migration scoped to
 * one tenant. {@link withGlobalFrameworkTables} leaves them as they are; boot warns about each.
 *
 * @example
 * frameworkTablesWithTenantColumn(snapshot, queueFrameworkTables(undefined), 'tenant_id') // [{ table: 'jobs', column: 'tenant_id' }]
 */
export function frameworkTablesWithTenantColumn(
  snapshot: SchemaSnapshot,
  shapes: FrameworkTableShapes,
  tenantColumn?: string,
): readonly { readonly table: string; readonly column: string }[] {
  const found: { table: string; column: string }[] = []
  for (const table of Object.values(snapshot.tables)) {
    if (!hasShape(table, shapes)) continue
    const column = tenantColumnOf(table, tenantColumn)
    if (column !== undefined) found.push({ table: table.name, column })
  }
  return found
}

function markGlobal(
  table: TableState,
  shapes: FrameworkTableShapes,
  tenantColumn: string | undefined,
): TableState {
  if (table.global === true || !hasShape(table, shapes)) return table
  const internal = table.internal === true || isInternalTable(table.name)
  if (!internal || tenantColumnOf(table, tenantColumn) !== undefined) return table
  return { ...table, global: true }
}

/** Whether the table is named in `shapes` and has every column listed for that name. */
function hasShape(table: TableState, shapes: FrameworkTableShapes): boolean {
  const required = shapes.get(table.name)
  if (required === undefined) return false
  const columns = new Set(table.columns.map((column) => column.name))
  return required.every((column) => columns.has(column))
}

/** The table's tenant column: one declared with `t.tenant()`, or one named `tenantColumn`. */
function tenantColumnOf(table: TableState, tenantColumn: string | undefined): string | undefined {
  return table.columns.find(
    (column) =>
      column.tenant === true || (tenantColumn !== undefined && column.name === tenantColumn),
  )?.name
}
