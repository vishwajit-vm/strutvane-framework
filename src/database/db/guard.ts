/**
 * The statement guard: one function every SQL statement passes through before it is rendered.
 *
 * The connection knows nothing about tenancy; the ORM installs a guard here (see
 * `orm/tenant-scope.ts`) that refuses unchecked SQL touching tenant tables. Keeping the hook in
 * the db layer means even `connection.run(sql\`…\`)` written by hand cannot skip it.
 */
import type { SqlFragment } from '../sql/fragment.ts'

/**
 * What the guard asks of the connection for a statement it let through: the statement means to
 * reach rows of every tenant, so the connection must confirm the database will not silently
 * hide them. On PostgreSQL, row-level security limits a role without `BYPASSRLS` to the tenant in
 * `app.tenant_id` (ADR-0007), and with none set it sees no rows at all (framework#188).
 *
 * @example
 * const check: RowSecurityCheck = { tables: ['projects'], blocked: (tables) => new Error(tables.join()) }
 */
export interface RowSecurityCheck {
  /** The tables the statement reads or writes across tenants. */
  readonly tables: readonly string[]
  /** The error to throw when row-level security would limit the role on `limited` of them. */
  readonly blocked: (limited: readonly string[]) => Error
}

/**
 * A check that throws when a statement must not run, or returns a {@link RowSecurityCheck} when
 * the statement may run only if the database will not silently narrow it.
 */
export type StatementGuard = (fragment: SqlFragment) => RowSecurityCheck | undefined

let guard: StatementGuard | undefined

/**
 * Install the guard (the ORM does this when it loads).
 *
 * @example
 * setStatementGuard((fragment) => { … })
 */
export function setStatementGuard(next: StatementGuard): void {
  guard = next
}

/**
 * Run the guard on a statement, if one is installed.
 *
 * @example
 * const check = guardStatement(fragment) // throws when the statement is not allowed
 */
export function guardStatement(fragment: SqlFragment): RowSecurityCheck | undefined {
  return guard?.(fragment)
}
