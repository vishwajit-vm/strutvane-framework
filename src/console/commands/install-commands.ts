/**
 * `install:<name>` commands: one per installed package that declares an installer, the rule that
 * each such name belongs to its own package, and the error when none exists (docs/09 §2).
 *
 * Split from `packages.ts` (issue #35) because the runner needs these on every command line that
 * is not an exact built-in, while `add`/`remove` need devkit, the registry compiler and zod. This
 * module reads only package manifests; the installer itself (`runPackageInstaller` in
 * `packages.ts`) is imported when an `install:<name>` command runs.
 *
 * @module
 */
import { type AnyCommand, defineCommand, type Project } from '../framework/command.ts'
import { type CliError, usageError } from '../framework/errors.ts'
import { printable } from '../framework/printable.ts'
import type { ContributedCommand } from '../project/plugin-commands.ts'
import {
  dependencyNames,
  expandPackageName,
  isContributorName,
  isValidPackageName,
  readInstalledPackage,
  strutvaneField,
} from '../project/project.ts'

/**
 * The `install:<name>` command name for a package: `@strutvane/inspector` → `install:inspector`,
 * `strutvane-plugin-x` → `install:strutvane-plugin-x`. Scoped plugins (`@acme/strutvane-plugin-x`)
 * have no command-name form; they use `node strut add @acme/strutvane-plugin-x`.
 */
export function installCommandName(packageName: string): string | undefined {
  const short = packageName.startsWith('@strutvane/')
    ? packageName.slice('@strutvane/'.length)
    : packageName.startsWith('@')
      ? undefined
      : packageName
  return short === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(short) ? undefined : `install:${short}`
}

/** Whether an installed package declares an installer (`strutvane.installer` in its package.json). */
function declaresInstaller(project: Project, name: string): boolean {
  const pkg = readInstalledPackage(project.root, name)
  return pkg !== undefined && strutvaneField(pkg.manifest)?.['installer'] !== undefined
}

/** One `install:<name>` command: `add` for a package that is already installed. */
function installCommandFor(packageName: string, commandName: string): AnyCommand {
  return defineCommand({
    name: commandName,
    description: `Run the installer of ${packageName} (config, env, routes, migrations…)`,
    details: `The same as \`node strut add ${commandName.slice('install:'.length)}\` for a package that is already installed. Flags the CLI does not know are passed to the installer.`,
    allowUnknownFlags: true,
    exactOnly: true,
    examples: [`node strut ${commandName} --dry-run --diff`],
    async run(ctx) {
      // The installer machinery (devkit, the registry compiler) loads only when one runs.
      const { runPackageInstaller } = await import('./packages.ts')
      return runPackageInstaller(ctx, ctx.requireProject(), packageName)
    },
  })
}

/**
 * `install:<name>` for every installed Strutvane package or plugin whose package.json declares an
 * installer (ECOSYSTEM §4 rule 3: "installs itself completely with `node strut install:<name>`"),
 * found from the project's dependencies and never from a list of known names. Only manifests are
 * read here; the installer module is loaded (with the usual containment and compat checks) when
 * the command runs. A package that contributes its own `install:<name>` command keeps it: callers
 * drop the names already taken.
 */
export function installerCommands(project: Project): readonly ContributedCommand[] {
  const commands: ContributedCommand[] = []
  for (const name of dependencyNames(project.packageJson).filter(isContributorName)) {
    const commandName = installCommandName(name)
    if (commandName === undefined) continue
    try {
      if (!declaresInstaller(project, name)) continue
    } catch {
      // An unreadable package.json: `add` and `doctor` report it; it must not break other commands.
      continue
    }
    commands.push({ command: installCommandFor(name, commandName), source: name })
  }
  return commands
}

/** The `install:` namespace: every name in it belongs to one package's installer. */
const INSTALL_PREFIX = 'install:'

/** The package an `install:<short>` name belongs to (the inverse of {@link installCommandName}). */
function installNameOwner(commandName: string): string {
  return expandPackageName(commandName.slice(INSTALL_PREFIX.length))
}

/** Contributed commands after {@link ownedInstallCommands}, with a warning for each name dropped. */
export interface OwnedInstallCommands {
  readonly commands: readonly ContributedCommand[]
  readonly warnings: readonly string[]
}

/**
 * Enforce that `install:<name>` belongs to package `<name>` (ECOSYSTEM §4 rule 3), before the
 * commands are merged.
 *
 * Why: merging is first-wins by package name, so without this a package whose name sorts first
 * (`@acme/…` before `@strutvane/…`) could define `install:auth` and run instead of auth's own
 * installer, or claim the name before the owning package is even installed.
 *
 * - A command named `install:<name>` from any source other than `<name>` (another package or the
 *   app's own commands) is dropped with a warning.
 * - Aliases in the `install:` namespace are dropped from every command, with a warning: the name
 *   must be the owner command's canonical name, so that it is always exact-only.
 * - Every kept `install:<name>` command is marked `exactOnly`, so no abbreviation runs it.
 *
 * Callers pass the generated installer commands (whose source is the package itself) together
 * with every contributed command.
 */
export function ownedInstallCommands(
  contributed: readonly ContributedCommand[],
): OwnedInstallCommands {
  const isOwned = ({ command, source }: ContributedCommand): boolean =>
    installCommandName(source) === command.name
  const provided = new Set(
    contributed
      .filter((c) => c.command.name.startsWith(INSTALL_PREFIX) && isOwned(c))
      .map((c) => c.command.name),
  )
  const commands: ContributedCommand[] = []
  const warnings: string[] = []
  for (const entry of contributed) {
    const { command, source } = entry
    if (command.name.startsWith(INSTALL_PREFIX)) {
      if (!isOwned(entry)) {
        const owner = installNameOwner(command.name)
        warnings.push(
          provided.has(command.name)
            ? `${source} also defines "${command.name}"; the one from ${owner} is used.`
            : `${source} defines "${command.name}", a name reserved for ${owner}; it is ignored.`,
        )
        continue
      }
    }
    const aliases = command.aliases ?? []
    const kept = aliases.filter((alias) => !alias.startsWith(INSTALL_PREFIX))
    for (const alias of aliases.filter((a) => a.startsWith(INSTALL_PREFIX))) {
      warnings.push(
        `${source} gives "${command.name}" the alias "${alias}"; aliases cannot use the install: namespace, so it is ignored.`,
      )
    }
    const exactOnly = command.name.startsWith(INSTALL_PREFIX) && command.exactOnly !== true
    commands.push(
      kept.length === aliases.length && !exactOnly
        ? entry
        : {
            source,
            command: {
              ...command,
              ...(command.aliases === undefined ? {} : { aliases: kept }),
              ...(exactOnly ? { exactOnly: true } : {}),
            },
          },
    )
  }
  return { commands, warnings }
}

/**
 * The error for `node strut install:<name>` when no such command exists: the package is not
 * installed, has no installer, or the name is not a package name at all. Each says what to run.
 */
export function noInstallerError(project: Project | undefined, input: string): CliError {
  const short = input.slice('install:'.length)
  const name = isValidPackageName(expandPackageName(short)) ? expandPackageName(short) : undefined
  if (name === undefined || project === undefined) {
    return usageError('unknown_installer', { name: printable(short, 80) })
  }
  if (readInstalledPackage(project.root, name) === undefined) {
    return usageError('installer_package_missing', { name, short })
  }
  if (!dependencyNames(project.packageJson).includes(name)) {
    return usageError('installer_not_dependency', { name, short })
  }
  if (declaresInstaller(project, name)) return usageError('installer_use_add', { name })
  return usageError('no_installer', { name })
}
