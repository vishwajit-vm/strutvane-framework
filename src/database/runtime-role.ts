/**
 * What the PostgreSQL role an application connects with is allowed to do, read from the server's
 * catalog (ADR-0007 rule 4).
 *
 * Row-level security keeps tenants apart only while the role that runs the app's queries is
 * subject to it. These role properties take a role out of it:
 *
 * - **superuser** (`rolsuper`): row-level security never applies;
 * - **`BYPASSRLS`** (`rolbypassrls`): the same, as a role attribute;
 * - **membership in such a role**: a member can `SET ROLE` to it at any time, so it counts the
 *   same as having the attribute itself;
 * - **owning a tenant table** (or being a member of its owner): the owner can turn the table's
 *   row-level security off or drop its policies. `FORCE ROW LEVEL SECURITY` applies the policies
 *   to the owner's own queries, but not to `ALTER TABLE`.
 *
 * This module only reads; deciding what to do about it (refuse in production, report elsewhere)
 * is the application's job (`foundation/database-safety.ts`).
 *
 * @module
 */
import type { QueryResult } from './db/driver.ts'

/** What {@link inspectRuntimeRole} found about the connected role. */
export interface RuntimeRole {
  /** `current_user`. */
  readonly name: string
  /** `rolsuper`: row-level security never applies to the role. */
  readonly superuser: boolean
  /** `rolbypassrls`: row-level security never applies to the role. */
  readonly bypassRls: boolean
  /**
   * Superuser or `BYPASSRLS` roles the role is a member of (directly or not), so it can
   * `SET ROLE` to them.
   */
  readonly privilegedMemberOf: readonly string[]
  /** Tenant tables (with the tenant column) in the current schema the role owns or is a member of the owner of. */
  readonly ownedTenantTables: readonly string[]
}

/** Anything that can run one statement with bound parameters (a driver session, a connection). */
export interface CatalogReader {
  run(sql: string, params: readonly unknown[]): Promise<QueryResult>
}

/**
 * The catalog query. `pg_has_role(…, 'MEMBER')` counts every role the current one can `SET ROLE`
 * to, not just the ones it inherits from: a member of the owner role can become the owner.
 */
const ROLE_QUERY = `SELECT current_user AS name,
       coalesce(r.rolsuper, false) AS superuser,
       coalesce(r.rolbypassrls, false) AS bypass_rls,
       (SELECT coalesce(json_agg(p.rolname::text ORDER BY p.rolname), '[]'::json)
           FROM pg_catalog.pg_roles p
          WHERE (p.rolsuper OR p.rolbypassrls) AND p.rolname <> current_user
            AND pg_catalog.pg_has_role(current_user, p.oid, 'MEMBER')
       ) AS privileged_member_of,
       (SELECT coalesce(json_agg(c.relname::text ORDER BY c.relname), '[]'::json)
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = c.oid AND a.attname = $1 AND NOT a.attisdropped
          WHERE c.relkind IN ('r', 'p') AND n.nspname = current_schema()
            AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
       ) AS owned
  FROM (SELECT 1) AS one
  LEFT JOIN pg_catalog.pg_roles r ON r.rolname = current_user`

/**
 * Read the connected role's superuser and `BYPASSRLS` attributes, the privileged roles it can
 * become, and the tenant tables it owns. `tenantColumn` is the app's tenant column (`tenant_id`,
 * `team_id`); without one (tenancy off) no table counts as a tenant table.
 *
 * @example
 * const role = await inspectRuntimeRole(session, 'team_id')
 * role.superuser // false
 */
export async function inspectRuntimeRole(
  reader: CatalogReader,
  tenantColumn: string | undefined,
): Promise<RuntimeRole> {
  // A column name nobody can have when tenancy is off: no table matches, one query either way.
  const result = await reader.run(ROLE_QUERY, [tenantColumn ?? ''])
  const row = result.rows[0] ?? {}
  return {
    name: typeof row['name'] === 'string' ? row['name'] : '',
    superuser: row['superuser'] === true,
    bypassRls: row['bypass_rls'] === true,
    privilegedMemberOf: names(row['privileged_member_of']),
    ownedTenantTables: names(row['owned']),
  }
}

/** A `json_agg` list of names: parsed by node-postgres and PGlite, text from other drivers. */
function names(raw: unknown): string[] {
  const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === 'string')
    : []
}

/**
 * The reasons a role is privileged, in words for messages (empty when it is not).
 *
 * @example
 * runtimeRoleReasons({ name: 'postgres', superuser: true, bypassRls: true, privilegedMemberOf: [], ownedTenantTables: [] })
 * // ['is a superuser', 'has BYPASSRLS']
 */
export function runtimeRoleReasons(role: RuntimeRole): string[] {
  const reasons: string[] = []
  if (role.superuser) reasons.push('is a superuser')
  if (role.bypassRls) reasons.push('has BYPASSRLS')
  // A superuser counts as a member of every role: listing roles and tables would be noise.
  if (role.superuser) return reasons
  if (role.privilegedMemberOf.length > 0)
    reasons.push(`can SET ROLE to ${role.privilegedMemberOf.join(', ')} (superuser or BYPASSRLS)`)
  if (role.ownedTenantTables.length > 0)
    reasons.push(
      `owns the tenant table${role.ownedTenantTables.length === 1 ? '' : 's'} ${role.ownedTenantTables.join(', ')}`,
    )
  return reasons
}
