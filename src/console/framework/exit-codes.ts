/**
 * Process exit codes (docs/09 §1.4). They are part of the CLI's public contract: CI pipelines and
 * scripts branch on them, so a code never changes meaning once released.
 *
 * @module
 */

/** Every exit code the CLI uses, by meaning. */
export const EXIT: Readonly<{
  /** Success. */
  OK: 0
  /**
   * Generic failure: an unexpected error, a failed child process, and a run that failed against
   * the database (`MigrationError` `migration_*`, `SeederError`).
   */
  FAILURE: 1
  /** Invalid usage: unknown command or flag, bad or missing argument. */
  USAGE: 2
  /**
   * Validation failed: model definition, config, env, registry diagnostics, doctor failures, and
   * errors that carry their own fix in the app's files (`BootError`, `SchemaError`,
   * `SandboxError`, the ORM's `OrmUsageError` such as `invalid_model_options`).
   */
  VALIDATION: 3
  /** Conflict: merge conflicts were written, or a target file exists and is owned. */
  CONFLICT: 4
  /**
   * The database refused or could not be reached, so the command could not do its work:
   * `database_permission_denied` (a missing GRANT), `database_unreachable` (the server is down,
   * the host or port is wrong, the SQLite file can't be opened), `database_login_failed` (a
   * wrong user name or password), `database_missing` (the database itself does not exist) and
   * `database_public_key_required` (a MySQL 8 sign-in without TLS that needs the server's public
   * key). A migration or seeder that failed against the database is 1, not 5. Used by
   * framework-contributed commands (`migrate`, `migrate:*`, `db:seed`).
   */
  DATABASE: 5
  /** A pending action is required (stale registry with `--check`, unapplied migrations). */
  PENDING: 6
  /** Incompatible versions: a plugin or package's `strutvane.compat` range does not match. */
  INCOMPATIBLE: 7
  /** Interrupted (Ctrl+C), following the shell convention 128 + SIGINT(2). */
  INTERRUPTED: 130
}> = Object.freeze({
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  VALIDATION: 3,
  CONFLICT: 4,
  DATABASE: 5,
  PENDING: 6,
  INCOMPATIBLE: 7,
  INTERRUPTED: 130,
})

/** One of the documented exit codes. */
export type ExitCode = (typeof EXIT)[keyof typeof EXIT]
