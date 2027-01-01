/**
 * Does the app have teams? Generators ask before they write a table, a seeder or a policy
 * (acceptance B-01, B-03, B-04, 2026-12-15): in a teams app a table without the tenant column is
 * refused by tenancy, so a generator that leaves it out writes a resource nobody can use.
 *
 * The rules are devkit's `tenancyFromSources` (RFC-0029 §2): the one text reader installers use
 * too, which never guesses "off". This file only reads the two files from disk. A computed
 * `enabled: env(…)` throws devkit's `tenancy_unreadable`, which the CLI renders from its catalog
 * (exit 3), so a generator stops with the fix instead of writing a team app's table without its
 * tenant column.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AppTenancy, TENANCY_FILE, tenancyFromSources } from '../../devkit/app-tenancy.ts'

export type { AppTenancy }

/**
 * The tenancy of the app at `root`, or `undefined` when teams are off (or `config/tenancy.ts` is
 * missing). Throws devkit's `tenancy_unreadable` when the files can't say for certain.
 *
 * @example
 * appTenancy('/srv/crm') // { column: 'tenant_id' } when config/tenancy.ts says enabled: true
 */
export function appTenancy(root: string): AppTenancy | undefined {
  const text = (path: string): string | undefined => {
    const file = join(root, ...path.split('/'))
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  return tenancyFromSources({ tenancy: text(TENANCY_FILE), index: text('config/index.ts') })
}
