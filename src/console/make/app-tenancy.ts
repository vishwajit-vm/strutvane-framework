/**
 * Does the app have teams? Generators ask before they write a table, a seeder or a policy
 * (acceptance B-01, B-03, B-04, 2026-12-15): in a teams app a table without the tenant column is
 * refused by tenancy, so a generator that leaves it out writes a resource nobody can use.
 *
 * The parsing lives in devkit (`src/devkit/tenancy.ts`), so `make:*` and every add-on installer
 * read `config/tenancy.ts` the same way (framework#151). This file only adds the synchronous,
 * folder-based entry point the generators use.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AppTenancy, TENANCY_CONFIG_FILE, tenancyFromSource } from '../../devkit/tenancy.ts'

export {
  type AppTenancy,
  tenancyFromSource,
  withoutComments,
} from '../../devkit/tenancy.ts'

/**
 * The tenancy of the app at `root`, or `undefined` when teams are off (or the file can't say).
 *
 * @example
 * appTenancy('/srv/crm') // { column: 'tenant_id' } when config/tenancy.ts says enabled: true
 */
export function appTenancy(root: string): AppTenancy | undefined {
  const file = join(root, ...TENANCY_CONFIG_FILE.split('/'))
  if (!existsSync(file)) return undefined
  return tenancyFromSource(readFileSync(file, 'utf8'))
}
