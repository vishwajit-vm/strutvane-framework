/**
 * `node strut add` with no package name: list what can be added (acceptance N-12, 2026-12-13).
 * The installer's help promises it ("Extra packages by catalogue id (node strut add lists
 * them)"), and a bare `add` was a usage error.
 *
 * **Where the list comes from:** the npm registry's `@strutvane` scope (`npm search`), so it is
 * never a stale copy in this package and a new add-on shows up the day it is published. Each
 * entry's id is what `node strut add <id>` takes. Absorbed packages (`@strutvane/core`, …) and the
 * framework itself are left out; installed ones are marked.
 *
 * **Failure:** offline, a proxy or a registry error never fails the command: it says where to look
 * instead. Text from the registry is untrusted: names must be valid `@strutvane/` package names,
 * descriptions are made printable and cut.
 *
 * @module
 */
import type { CommandContext, Project } from '../framework/command.ts'
import { printable } from '../framework/printable.ts'
import { isAbsorbedPackage } from '../project/absorbed.ts'
import { isValidPackageName, readInstalledPackage } from '../project/project.ts'
import { CLI_PACKAGE } from '../version.ts'

/** The scope every first-party add-on is published under. */
const SCOPE = '@strutvane/'

/** Where to look when the registry can't be asked. */
export const CATALOGUE_URL: string = 'https://www.npmjs.com/org/strutvane'

/** One package `node strut add` can install. */
export interface CatalogueEntry {
  /** What `node strut add` takes: the name without the scope (`charts`). */
  readonly id: string
  readonly name: string
  readonly description: string
  readonly installed: boolean
}

/**
 * The catalogue entries in an `npm search --json` answer: only valid `@strutvane/` names, never
 * the framework or an absorbed package, sorted by id. Anything else in the answer is ignored.
 *
 * @example
 * catalogueFromSearch('[{"name":"@strutvane/charts","description":"Charts"}]', () => false)
 * // [{ id: 'charts', name: '@strutvane/charts', description: 'Charts', installed: false }]
 */
export function catalogueFromSearch(
  json: string,
  isInstalled: (name: string) => boolean,
): CatalogueEntry[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const entries = new Map<string, CatalogueEntry>()
  for (const item of parsed as unknown[]) {
    if (typeof item !== 'object' || item === null) continue
    const name: unknown = Reflect.get(item, 'name')
    const description: unknown = Reflect.get(item, 'description')
    if (typeof name !== 'string' || !name.startsWith(SCOPE) || !isValidPackageName(name)) continue
    if (name === CLI_PACKAGE || isAbsorbedPackage(name)) continue
    entries.set(name, {
      id: name.slice(SCOPE.length),
      name,
      description: typeof description === 'string' ? printable(description, 100) : '',
      installed: isInstalled(name),
    })
  }
  return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Ask the npm registry for the catalogue (`npm search @strutvane`). Never throws for a registry
 * problem: offline, a proxy, a registry error, npm missing or an unreadable answer all give
 * `undefined`, so every caller decides what "could not ask" means for it (`node strut add` prints
 * where to look; `design:use` refuses, fail closed).
 *
 * @example
 * const entries = await searchCatalogue(ctx, project) // undefined when the registry can't be asked
 */
export async function searchCatalogue(
  ctx: CommandContext,
  project: Project,
): Promise<CatalogueEntry[] | undefined> {
  try {
    const result = await ctx.services.spawn(
      'npm',
      ['search', SCOPE.slice(0, -1), '--json', '--searchlimit=250'],
      { cwd: project.root, stdio: 'pipe' },
    )
    return result.code === 0
      ? catalogueFromSearch(
          result.stdout,
          (name) => readInstalledPackage(project.root, name) !== undefined,
        )
      : undefined
  } catch {
    // npm missing or not runnable: the same answer as a registry error.
    return undefined
  }
}

/**
 * Print the catalogue for `node strut add` without a name. Never throws for a registry problem.
 *
 * @example
 * return listCatalogue(ctx, project) // in addCommand.run, when no package was given
 */
export async function listCatalogue(
  ctx: CommandContext,
  project: Project,
): Promise<{ data: { packages: readonly CatalogueEntry[] } }> {
  const entries = await searchCatalogue(ctx, project)
  if (entries === undefined || entries.length === 0) {
    ctx.out.warn(
      `Could not list the catalogue from the npm registry. See ${CATALOGUE_URL}, then run node strut add <id>.`,
    )
    return { data: { packages: [] } }
  }
  ctx.out.table(
    ['id', 'description', ''],
    entries.map((entry) => [entry.id, entry.description, entry.installed ? 'installed' : '']),
  )
  ctx.out.info('Add one with node strut add <id>, e.g. node strut add charts.')
  return { data: { packages: entries } }
}
