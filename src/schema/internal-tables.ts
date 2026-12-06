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
