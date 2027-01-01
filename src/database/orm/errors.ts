/**
 * Every error the ORM throws on purpose.
 *
 * Each one carries a stable `code` (the product maps these to RFC 9457 problems and message
 * catalogs, RFC-0003) and a message written for the developer who will read it in a terminal:
 * what went wrong, then how to fix it.
 */

/**
 * The base class: an ORM error with a stable, machine-readable code.
 *
 * @example
 * try { await Post.findOrFail(9) } catch (error) { if (error instanceof OrmError) console.log(error.code) }
 */
export class OrmError extends Error {
  override readonly name: string = 'OrmError'
  /** Stable identifier, safe to switch on (messages may be reworded, codes never are). */
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * A query that had to find a row found none (`findOrFail`, `firstOrFail`, saving a deleted row).
 * The product turns it into a 404, never a 403, so it does not reveal that the row exists.
 *
 * @example
 * throw new ModelNotFoundError('posts', 42)
 */
export class ModelNotFoundError extends OrmError {
  override readonly name = 'ModelNotFoundError'

  constructor(table: string, key?: unknown) {
    const which = key === undefined ? 'matching your query' : `with key ${JSON.stringify(key)}`
    super(
      'model_not_found',
      `No row in "${table}" ${which}. It may not exist, may be soft-deleted, or may belong to another tenant.`,
    )
  }
}

/**
 * Someone tried to mass-assign a field the model does not allow (`fillable`), or a field that
 * does not exist. Strutvane throws instead of silently dropping it: a silently ignored field is
 * how "I set is_admin and nothing happened" bugs and mass-assignment holes hide.
 *
 * @example
 * throw new MassAssignmentError('users', 'is_admin', 'not-fillable')
 */
export class MassAssignmentError extends OrmError {
  override readonly name = 'MassAssignmentError'
  /** The offending field. */
  readonly field: string

  constructor(
    table: string,
    field: string,
    reason: 'not-fillable' | 'unknown' | 'system',
    suggestion?: string,
  ) {
    super('mass_assignment', massAssignmentMessage(table, field, reason, suggestion))
    this.field = field
  }
}

function massAssignmentMessage(
  table: string,
  field: string,
  reason: 'not-fillable' | 'unknown' | 'system',
  suggestion?: string,
): string {
  if (reason === 'unknown') {
    const hint = suggestion === undefined ? '' : ` Did you mean "${suggestion}"?`
    return `"${table}" has no column "${field}".${hint} Columns come from your migrations: add one with a new migration, then run \`node strut migrate\`.`
  }
  if (reason === 'system') {
    return `"${field}" on "${table}" is managed by Strutvane (keys, timestamps, soft deletes, tenant) and can't be mass-assigned. Remove it from the input.`
  }
  return (
    `"${field}" can't be mass-assigned on "${table}". If users may set it, add it to \`fillable\` in ` +
    `Model('${table}', { fillable: [...] }). If your own code sets it, assign it directly (model.${field} = value) or use forceCreate().`
  )
}

/**
 * A tenant-scoped table was used outside a tenant context. Strutvane fails closed: no tenant
 * means no rows, never all rows.
 *
 * `runWithoutTenant(reason, …)` (which console commands, migrations and seeders without
 * `--tenant` enter) only lets hand-written SQL name tenant tables; model queries on a tenant
 * table still need a tenant. When the error happens inside such a scope, `tenantFree` (its
 * reason) makes the message say so and how to give the work a tenant (acceptance B-26).
 *
 * @example
 * throw new TenantRequiredError('projects')
 * throw new TenantRequiredError('projects', 'query', 'seeders') // names db:seed --tenant
 */
export class TenantRequiredError extends OrmError {
  override readonly name = 'TenantRequiredError'
  /** The tenant-scoped table that needed a tenant. */
  readonly table: string

  constructor(table: string, source: 'query' | 'raw' = 'query', tenantFree?: string) {
    super(
      'tenant_required',
      `"${table}" is tenant-scoped, but no tenant is active. Wrap the work in runWithTenant(tenantId, () => …) ` +
        '(the HTTP layer does this for you per request). ' +
        (source === 'raw'
          ? 'Hand-written SQL that must see every tenant (a report, a maintenance job) uses unsafeRaw(reason, sql`…`) or runs inside runWithoutTenant(reason, () => …); both are audited. Console commands, migrations and seeders without --tenant already run inside runWithoutTenant, which covers hand-written SQL only: model queries on a tenant table still need runWithTenant.'
          : `Deliberate cross-tenant jobs use .unsafeWithoutTenancy(reason), which is audited (on PostgreSQL, where row-level security binds the app role, run them once per tenant instead).${tenantFreeHint(tenantFree)}`),
    )
    this.table = table
  }
}

/** The extra sentence for a model query inside `runWithoutTenant(reason, …)`. */
function tenantFreeHint(reason: string | undefined): string {
  if (reason === undefined) return ''
  const how =
    reason === 'seeders'
      ? 'Seed one tenant with node strut db:seed --class <SeederName> --tenant <tenant id>, or wrap the factory calls in runWithTenant(tenantId, () => …) inside the seeder.'
      : 'Run the model work inside runWithTenant(tenantId, () => …), once per tenant it is for.'
  return ` This code runs without a tenant on purpose (${reason}): that lets hand-written SQL name tenant tables, but model queries on a tenant table still need one. ${how}`
}

/**
 * A deliberate cross-tenant statement (`unsafeWithoutTenancy`, `unsafeRaw`) that PostgreSQL's
 * row-level security would silently narrow to nothing (framework#188). The runtime role is never
 * a superuser, the table owner or `BYPASSRLS` (ADR-0007 rule 4), so with no tenant set the
 * RESTRICTIVE tenant policy hides every row: the count would be 0 and the report would look true.
 * Strutvane refuses the statement instead. Tenancy is not weakened: nothing is read or written.
 *
 * The supported way to work over every tenant on PostgreSQL is one pass per tenant with
 * `runWithTenant(tenantId, …)`, summed in the app.
 *
 * @example
 * throw new TenantBypassBlockedError(['encounters'])
 */
export class TenantBypassBlockedError extends OrmError {
  override readonly name = 'TenantBypassBlockedError'
  /** The tables whose row-level security binds the current database role. */
  readonly tables: readonly string[]

  constructor(tables: readonly string[]) {
    const names = tables.map((table) => `"${table}"`).join(', ')
    super(
      'tenant_bypass_blocked_by_rls',
      `Refusing a cross-tenant query on ${names}: PostgreSQL row-level security limits this database role to the tenant in app.tenant_id, and no tenant is set, so it would return no rows at all instead of every tenant's. ` +
        'The runtime role may not bypass row-level security (ADR-0007). To read or change every tenant, run the work once per tenant: ' +
        'for (const id of tenantIds) total += await runWithTenant(id, () => Model.query().count()).',
    )
    this.tables = tables
  }
}

/**
 * `unsafeWithoutTenancy` lifts the tenant filter of the query's own table only. A relation filter,
 * count or eager load on a tenant table inside it (`whereHas`, `withCount`, `with`) is a query of
 * its own and still needs a tenant. Named here instead of a bare `tenant_required`, which would
 * suggest the bypass that is already there (framework#188).
 *
 * @example
 * throw new TenantBypassRelationError('encounters', "whereHas('labOrders')", 'lab_orders')
 */
export class TenantBypassRelationError extends OrmError {
  override readonly name = 'TenantBypassRelationError'

  /**
   * @param table - the bypassed query's own table
   * @param via - the call that reached the related table, e.g. `whereHas('labOrders')`
   * @param relatedTable - the tenant-scoped table that still needs a tenant
   */
  constructor(table: string, via: string, relatedTable: string) {
    super(
      'tenant_bypass_relation',
      `unsafeWithoutTenancy() on "${table}" covers "${table}" only: ${via} reads "${relatedTable}", which is tenant-scoped and still needs a tenant. ` +
        'Run the query once per tenant with runWithTenant(tenantId, …), or write the cross-tenant join as hand-written SQL in unsafeRaw(reason, sql`…`) (MySQL, MariaDB and SQLite; PostgreSQL refuses it, see tenant_bypass_blocked_by_rls).',
    )
  }
}

/**
 * Two different tenants met in one transaction or one write. Always a bug; never silently
 * resolved.
 *
 * @example
 * throw new TenantMismatchError('projects', 'tenant_id differs from the active tenant')
 */
export class TenantMismatchError extends OrmError {
  override readonly name = 'TenantMismatchError'

  constructor(table: string, detail: string) {
    super(
      'tenant_mismatch',
      `Refusing to touch "${table}": ${detail}. One unit of work may only ever see one tenant.`,
    )
  }
}

/**
 * A statement was refused because the database server already rolled the whole transaction back
 * (a MySQL/MariaDB deadlock, errno 1213, or lock-wait timeout, errno 1205). Code
 * `transaction_rolled_back`; `cause` is the server's original error, so the transient-error check
 * (which follows `cause`) still classifies it as "retry the whole transaction" (HTTP 503).
 *
 * **Why it exists (framework#65):** after such an error the connection is no longer in a
 * transaction. Without this refusal, code that caught the error and carried on would run its
 * later statements in autocommit mode, one by one, and the final COMMIT would be a no-op: writes
 * before the error lost, writes after it committed without atomicity.
 *
 * @example
 * try { await Post.create({ title: 'Hi' }) }
 * catch (error) { if (error instanceof OrmError && error.code === 'transaction_rolled_back') … }
 */
export class TransactionRolledBackError extends OrmError {
  override readonly name = 'TransactionRolledBackError'

  constructor(original: unknown) {
    const reason = original instanceof Error ? original.message : String(original)
    super(
      'transaction_rolled_back',
      `This statement was not run: the database already rolled the whole transaction back (${reason}). Let the error reach transaction(…) and retry the whole transaction.`,
    )
    this.cause = original
  }
}

/**
 * The developer used the ORM wrongly in a way we can name precisely (unknown relation, a
 * cursor on a nullable column, a page size out of range…). The message says how to fix it.
 *
 * @example
 * throw new OrmUsageError('unknown_relation', 'Post has no relation "autor".')
 */
export class OrmUsageError extends OrmError {
  override readonly name = 'OrmUsageError'
}

/**
 * Relations were loaded one model at a time inside a loop (the N+1 problem), while
 * `preventLazyLoading` is on (the default outside production).
 *
 * @example
 * throw new LazyLoadingError('posts', 'author')
 */
export class LazyLoadingError extends OrmError {
  override readonly name = 'LazyLoadingError'

  constructor(table: string, relation: string) {
    super(
      'lazy_loading',
      `You're loading "${relation}" one "${table}" row at a time (an N+1 query). ` +
        `Load it for the whole list instead: Model.query().with('${relation}'), or await loadMany(models, '${relation}').`,
    )
  }
}

/**
 * A value does not fit its column (an enum value that is not allowed, a malformed date…).
 *
 * @example
 * throw new CastError('posts', 'status', '"archived" is not one of draft, published')
 */
export class CastError extends OrmError {
  override readonly name = 'CastError'
  /** The table whose column refused the value. */
  readonly table: string
  /** The column that refused the value (the HTTP layer reports it as the field of a 422 issue). */
  readonly column: string

  constructor(table: string, column: string, detail: string) {
    super('invalid_value', `Can't store that value in "${table}.${column}": ${detail}.`)
    this.table = table
    this.column = column
  }
}
