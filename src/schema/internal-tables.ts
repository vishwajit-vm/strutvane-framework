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
 * jobs or notifications into a generated resource. An app that wants a screen for one of them
 * writes a purpose-built controller with explicit fields (the notification bell has its own
 * routes).
 *
 * @module
 */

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
