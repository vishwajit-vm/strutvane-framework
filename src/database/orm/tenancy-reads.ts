/**
 * The app's tenancy, read the way the ORM reads it (RFC-0029 §2): the public, fail-closed view
 * of the statement guard's own setting, for add-ons and app code.
 *
 * **Why these exist:** add-ons need the tenant column for their own tables (settings, comments,
 * privacy, tags, activity-log). Each used to read the `tenancy` config key itself, which disagrees
 * with the ORM when the app keeps its tenancy in `config/tenancy.ts` only. These functions read
 * the live ORM setting, so an add-on and the guard can never disagree.
 *
 * **Why they throw before boot:** until the kernel has read the app's tenancy setting, the ORM's
 * default (`tenancy: false`) is a placeholder. Answering "single-tenant" from a provider's
 * `register()` in a teams app would make an add-on build unscoped tables or queries, so both
 * functions throw `tenancy_unknown` instead (fail closed). The guard's internal reads
 * (`tenant-scope.ts`) are unchecked: they only run for statements, which need a booted app.
 *
 * @module
 */
import { isTenancyKnown } from './config.ts'
import { OrmUsageError } from './errors.ts'
import {
  tenantColumn as configuredTenantColumn,
  tenantMode as configuredTenantMode,
  type TenantMode,
} from './tenant-scope.ts'

/** The fix-it text of `tenancy_unknown` (one place, so the docs and tests quote the same words). */
export const TENANCY_UNKNOWN_MESSAGE =
  "Tenancy is set when the app boots. Read tenantColumn() from a provider's boot(), a request, a job or a command, or call configureOrm({ tenancy }) first in a script."

function assertTenancyKnown(): void {
  if (!isTenancyKnown()) throw new OrmUsageError('tenancy_unknown', TENANCY_UNKNOWN_MESSAGE)
}

/**
 * The app's tenant column (`'tenant_id'`, `'team_id'`), or `undefined` for a single-tenant app.
 * Exactly the value the ORM's statement guard enforces.
 *
 * Read it from a provider's `boot()`, a request, a job or a command. Before the app's tenancy is
 * known (a provider's `register()`, a script that never called `configureOrm`) it throws
 * `OrmUsageError` with code `tenancy_unknown`, never a guessed "single-tenant".
 *
 * @example
 * import { tenantColumn } from '@strutvane/framework/database'
 * const column = tenantColumn() // 'team_id' in a teams app, undefined in a single-tenant one
 * if (column !== undefined) t.uuid(column)
 */
export function tenantColumn(): string | undefined {
  assertTenancyKnown()
  return configuredTenantColumn()
}

/**
 * How the ORM treats `table`:
 * - `'scoped'`: it has the tenant column, so every statement is limited to the active tenant;
 * - `'global'`: shared data (tenancy is off, or the migration marked it `{ global: true }`);
 * - `'unscopable'`: tenancy is on, but the table has neither; the ORM refuses it, and so must you.
 *
 * Same guard, same answer. Throws `tenancy_unknown` before the app's tenancy is known, and keeps
 * the ORM's own refusal (`tenancy_not_configured`) for a table built with `t.tenant()` while
 * tenancy is off.
 *
 * @example
 * import { tenantMode } from '@strutvane/framework/database'
 * if (tenantMode('settings') === 'unscopable') throw new Error('settings needs a tenant column')
 */
export function tenantMode(table: string): TenantMode {
  assertTenancyKnown()
  return configuredTenantMode(table)
}

export type { TenantMode }
