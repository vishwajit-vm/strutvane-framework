/**
 * `node strut migrate` in a teams app refuses a table that tenancy can never serve (acceptance
 * B-01, 2026-12-15). With tenancy on, the ORM classifies every table as `scoped` (it has the
 * tenant column), `global` (created with `{ global: true }`) or `unscopable` (neither), and
 * refuses every statement on an unscopable one (`tenant-scope.ts`). Migrate used to apply such a
 * table anyway and print `registered: API … · UI … · menu …` for a resource that answered every
 * request with an error; only a seeder warning hinted at the cause.
 *
 * The rule, checked on the replayed schema **before any SQL runs**, so nothing is half done:
 *
 * - a table with an app model (`app/models/*.ts`, which is what gets an API, a screen and a menu
 *   entry) that is neither internal, nor global, nor carries the tenant column is an **error**:
 *   migrate stops and says the two ways out (`t.tenant()`, or `{ global: true }` for data every
 *   team shares);
 * - the same table without a model is a **warning**: nothing is registered for it, and tables
 *   that only an add-on or hand-written SQL uses keep working as before.
 *
 * Internal tables (framework and identity tables, `{ internal: true }`) are never checked: they
 * are not team data and are never served.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ValidationError } from '../core/index.ts'
import type { SchemaState, TableState } from '../schema/columns.ts'
import { isInternalTable } from '../schema/internal-tables.ts'
import type { Replay } from '../schema/replay.ts'
import { importDefault } from './project.ts'

/** A table tenancy cannot protect in a teams app. */
export interface TenancyGap {
  readonly table: string
  /** The migration that creates it (the first one whose result has the table). */
  readonly migration: string | undefined
  /** It has an app model, so migrate would register an API, a screen and a menu entry. */
  readonly model: boolean
}

/**
 * The tenant column of the app at `root`: `config/tenancy.ts` `column` when `enabled` is
 * `true` (`tenant_id` by default), else `undefined`. The same reading `migrate` and `db:seed`
 * use for the ORM (CONSISTENCY #90): the file is plain data and is imported, not parsed.
 *
 * @example
 * await appTenantColumn('/srv/crm') // 'tenant_id'
 */
export async function appTenantColumn(root: string): Promise<string | undefined> {
  const file = join(root, 'config', 'tenancy.ts')
  if (!existsSync(file)) return undefined
  const config = (await importDefault(file)) as { enabled?: unknown; column?: unknown } | undefined
  if (config?.enabled !== true) return undefined
  return typeof config.column === 'string' && config.column !== '' ? config.column : 'tenant_id'
}

/**
 * The tables of `replay` that tenancy would refuse (see the module docs for the rule).
 *
 * @example
 * tenancyGaps(replay, 'tenant_id', new Set(['projects'])) // [{ table: 'projects', migration: '…', model: true }]
 */
export function tenancyGaps(
  replay: Replay,
  column: string,
  modelTables: ReadonlySet<string>,
): TenancyGap[] {
  return replay.state.tables
    .filter((table) => unscopable(table, column))
    .map((table) => ({
      table: table.name,
      migration: creatorOf(replay, table.name),
      model: modelTables.has(table.name),
    }))
}

function unscopable(table: TableState, column: string): boolean {
  if (table.internal === true || isInternalTable(table.name) || table.global === true) return false
  return !table.columns.some((candidate) => candidate.name === column)
}

function creatorOf(replay: Replay, table: string): string | undefined {
  const has = (state: SchemaState): boolean => state.tables.some((t) => t.name === table)
  return replay.migrations.find((step) => has(step.after) && !has(step.before))?.name
}

/**
 * What to tell the developer about one gap: why it can't work, and the two fixes.
 *
 * @example
 * tenancyGapMessage({ table: 'projects', migration: '2026_12_15_000000_create_projects_table', model: true }, 'tenant_id')
 */
export function tenancyGapMessage(gap: TenancyGap, column: string): string {
  const file =
    gap.migration === undefined ? 'its create migration' : `database/migrations/${gap.migration}.ts`
  const tenant = column === 'tenant_id' ? 't.tenant()' : `t.tenant('${column}')`
  return (
    `"${gap.table}" has no ${column} column and is not marked global, but teams are on (config/tenancy.ts), so tenancy refuses every query on it` +
    `${gap.model ? ' and its API, screen and menu entry could never work' : ''}. ` +
    `If its rows belong to one team, add ${tenant} to ${file} (if that migration has already run here: node strut migrate:rollback first, or add the column in a new migration). ` +
    `If every team may see all of it, create it with { global: true } as schema.create's third argument.`
  )
}

/**
 * Stop `migrate` (and `migrate:refresh` / `migrate:fresh`) before any SQL runs when a modelled
 * table of a teams app has no tenant column; return the warnings for the unmodelled ones.
 * Nothing happens in an app without teams.
 *
 * @example
 * for (const warning of await assertTenancyCovered(root, replay, modelTables)) out.warn(warning)
 */
export async function assertTenancyCovered(
  root: string,
  replay: Replay,
  modelTables: ReadonlySet<string>,
): Promise<string[]> {
  const column = await appTenantColumn(root)
  if (column === undefined) return []
  const gaps = tenancyGaps(replay, column, modelTables)
  const blocking = gaps.filter((gap) => gap.model)
  if (blocking.length > 0)
    throw new ValidationError(
      blocking.map((gap) => ({
        path: [gap.table],
        code: 'tenant_column_missing',
        message: `${tenancyGapMessage(gap, column)} Nothing was migrated.`,
      })),
    )
  return gaps.map((gap) => tenancyGapMessage(gap, column))
}
