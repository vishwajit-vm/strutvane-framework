/**
 * drizzle-kit, loaded on demand: only the models-first (v1) migration planner (`planner.ts`, and
 * through it `createTestApp`) needs it. Never a request, never a command's startup, never a
 * migrations-first app (`database/migrations`, the default since v2).
 *
 * **Why it is an optional peer dependency (issue #55, acceptance D-20).** drizzle-kit 0.31 pulls
 * `@esbuild-kit/esm-loader` → `esbuild@~0.18`, which `npm audit` reports (GHSA-67mh-4wv8-2f99, the
 * esbuild dev server). As a runtime dependency it showed up in every new app's audit, although
 * apps never run that code. Since 0.6 it is an optional peer (`>=0.31.11 <0.32`, the line the
 * planner's prompt guard is written against) and a dev dependency here: a models-first project
 * installs it itself, and everyone else never downloads it.
 *
 * **Failure scenarios.**
 * - drizzle-kit is not installed: a {@link MigrationError} `drizzle_kit_missing` whose hint is the
 *   exact install command (the CLI prints it like every migration error).
 * - drizzle-kit is installed but broken (one of its own dependencies is missing, a syntax error):
 *   Node's own error is rethrown unchanged, because "install drizzle-kit" would be the wrong fix.
 * - A failed load is not remembered: Node retries the import on the next call, so installing it
 *   while a process runs (a test watcher) heals without a restart.
 *
 * @module
 */
import { MigrationError } from './migration-error.ts'

/** The drizzle-kit API the planner calls (types only: nothing is loaded by this import). */
export type DrizzleKitApi = typeof import('drizzle-kit/api')

/** The version line to install: the planner's prompt guard is written against 0.31's differ. */
export const DRIZZLE_KIT_INSTALL = 'npm install --save-dev drizzle-kit@0.31.11'

/**
 * Did an import fail because the package `name` is not installed (rather than being broken)?
 * Node names the missing package in quotes (`Cannot find package 'drizzle-kit' imported from …`);
 * a missing dependency *of* drizzle-kit names that dependency instead, with drizzle-kit only in
 * the unquoted path, so it is not mistaken for a missing drizzle-kit.
 *
 * @example
 * isMissingModule(Object.assign(new Error("Cannot find package 'drizzle-kit' imported from /a.mjs"), { code: 'ERR_MODULE_NOT_FOUND' }), 'drizzle-kit') // true
 */
export function isMissingModule(error: unknown, name: string): boolean {
  if (!(error instanceof Error)) return false
  const code: unknown = Reflect.get(error, 'code')
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false
  return error.message.includes(`'${name}'`) || error.message.includes(`'${name}/`)
}

/**
 * Load drizzle-kit's API, or explain how to install it.
 *
 * @param importer - How to import it; tests pass a failing one. Defaults to `import('drizzle-kit/api')`.
 * @throws {MigrationError} `drizzle_kit_missing` when drizzle-kit is not installed.
 *
 * @example
 * const kit = await loadDrizzleKit()
 * const statements = await kit.generateSQLiteMigration(before, after)
 */
export async function loadDrizzleKit(
  importer: () => Promise<DrizzleKitApi> = () => import('drizzle-kit/api'),
): Promise<DrizzleKitApi> {
  try {
    return await importer()
  } catch (error) {
    if (!isMissingModule(error, 'drizzle-kit')) throw error
    throw new MigrationError(
      'drizzle_kit_missing',
      'Planning models-first migrations (app/models/*.model.ts, createTestApp) needs drizzle-kit, which is not installed. Since @strutvane/framework 0.6 it is an optional peer dependency, so apps that write migrations in database/migrations never download it.',
      `Install it in this project: ${DRIZZLE_KIT_INSTALL}`,
      { cause: error },
    )
  }
}
