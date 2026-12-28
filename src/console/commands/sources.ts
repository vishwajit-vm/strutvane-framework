/**
 * Where each built-in command's implementation lives, in the order `node strut` registers them.
 *
 * **Why this file exists (issue #35):** the command line used to import every command module at
 * start-up, so `node strut --version`, `about` or `help` loaded the queue, mail, scheduler, cache
 * and generator code (about 1.8 MB of framework code plus zod) only to print one line. Now the
 * registry is built from a small static manifest (`manifest.ts`, the commands' names, help text,
 * arguments and flags) and each source below is imported only when one of its commands runs.
 *
 * Every loader is a literal `import()` so the bundler (tsdown) keeps each source in its own chunk.
 * The order of the sources, and of the commands each returns, is the order of
 * `BUILTIN_COMMANDS`; `scripts/command-manifest.mjs` reads this list to write `manifest.ts`, and
 * `test/console/command-manifest.test.ts` fails when the two disagree.
 *
 * Adding a built-in command: return it from a source here (or add a source), then run
 * `node scripts/command-manifest.mjs`.
 *
 * @module
 */
import type { AnyCommand } from '../framework/command.ts'

/** Import one source of built-in commands; resolves to its commands in registration order. */
export type CommandSourceLoader = () => Promise<readonly AnyCommand[]>

/**
 * Every source of built-in commands, keyed by a stable id that `manifest.ts` refers to.
 *
 * The app commands (`app/index.ts`) are one source, not one per module: every dynamic `import()`
 * is a split point for the bundler, and modules the app's own code shares with a split-off
 * command module get cut into more, smaller chunks. Measured with `scripts/measure-boot.mjs`: one
 * source per app-command module made `node strut list` in an app load 272 modules instead of 251
 * (and `route:list` 274 instead of 260), more than running one app command saves. Running an app
 * command loads the app anyway, which already shares most of what those modules import.
 */
export const BUILTIN_SOURCES: Readonly<Record<string, CommandSourceLoader>> = Object.freeze({
  about: async () => [(await import('./about.ts')).aboutCommand],
  doctor: async () => [(await import('./doctor.ts')).doctorCommand],
  design: async () => [(await import('./design.ts')).designUseCommand],
  env: async () => {
    const m = await import('./env.ts')
    return [m.envCheckCommand, m.keyGenerateCommand]
  },
  make: async () => {
    const m = await import('./make.ts')
    return [
      m.makeModelCommand,
      m.makeResourceCommand,
      m.makePolicyCommand,
      m.makeMigrationCommand,
      m.makeSeederCommand,
      m.makeFactoryCommand,
      m.makeTestCommand,
    ]
  },
  registry: async () => {
    const m = await import('./registry.ts')
    return [m.registryBuildCommand, m.registryWatchCommand]
  },
  inspect: async () => {
    const m = await import('./inspect.ts')
    return [m.routesCommand, m.modelsCommand, m.permissionsCommand]
  },
  packages: async () => {
    const m = await import('./packages.ts')
    return [m.addCommand, m.removeCommand]
  },
  upgrade: async () => [(await import('./upgrade.ts')).upgradeCommand],
  app: async () => (await import('./app/index.ts')).APP_COMMANDS,
  framework: async () => (await import('./framework.ts')).frameworkPlaceholders,
})
