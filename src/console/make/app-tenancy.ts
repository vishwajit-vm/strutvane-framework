/**
 * Does the app have teams? Generators ask before they write a table, a seeder or a policy
 * (acceptance B-01, B-03, B-04, 2026-12-15): in a teams app a table without the tenant column is
 * refused by tenancy, so a generator that leaves it out writes a resource nobody can use.
 *
 * The answer comes from `config/tenancy.ts`, read as **text** and never run: generators must not
 * execute app code, and the file is plain data on purpose (`node strut migrate` and `db:seed`
 * import it the same way). The console layer may not import the framework's own config loader,
 * so this is a small reader of its own:
 *
 * - `enabled: true` (quoted or not) turns teams on; anything else, a missing file included,
 *   means off. A value computed in code (`enabled: env(...)`) can't be read as text and counts as
 *   off: `node strut migrate` still refuses a team app's table without the tenant column, so a
 *   wrong guess here is loud, never a silent leak.
 * - `column` names the tenant column (`tenant_id` by default, as `t.tenant()` does).
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The tenant column `t.tenant()` uses when `config/tenancy.ts` names none. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

/**
 * The app's tenancy, as generators need it.
 *
 * @example
 * const tenancy: AppTenancy = { column: 'tenant_id' }
 */
export interface AppTenancy {
  /** The tenant column every team table carries (`config/tenancy.ts` `column`). */
  readonly column: string
}

const ENABLED = /["'`]?enabled["'`]?\s*:\s*(true|false)\b/
const COLUMN = /["'`]?column["'`]?\s*:\s*(["'`])([a-z_][a-z0-9_]{0,62})\1/

/**
 * TypeScript source without its comments: block comments, and line comments that start a line or
 * follow whitespace (so a `//` inside a quoted URL is kept). Text readers use it so a comment that
 * mentions `enabled: true` or `{ global: true }` never counts as code.
 *
 * @example
 * withoutComments('a // note\nb') // 'a \nb'
 */
export function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

/**
 * The tenancy of the app at `root`, or `undefined` when teams are off (or the file can't say).
 *
 * @example
 * appTenancy('/srv/crm') // { column: 'tenant_id' } when config/tenancy.ts says enabled: true
 */
export function appTenancy(root: string): AppTenancy | undefined {
  const file = join(root, 'config', 'tenancy.ts')
  if (!existsSync(file)) return undefined
  return tenancyFromSource(readFileSync(file, 'utf8'))
}

/**
 * {@link appTenancy} for the text of a `config/tenancy.ts`.
 *
 * @example
 * tenancyFromSource('export default { enabled: true, column: "team_id" }') // { column: 'team_id' }
 */
export function tenancyFromSource(source: string): AppTenancy | undefined {
  const code = withoutComments(source)
  if (ENABLED.exec(code)?.[1] !== 'true') return undefined
  return { column: COLUMN.exec(code)?.[2] ?? DEFAULT_TENANT_COLUMN }
}
