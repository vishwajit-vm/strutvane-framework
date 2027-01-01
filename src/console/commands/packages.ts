/**
 * `node strut add <package>` and `node strut remove <package>` (docs/09 §2).
 *
 * `add` installs the package with the project's package manager (if needed), then runs its
 * installer through devkit: every file, `.env` entry, dependency and provider registration is
 * staged and committed as one transaction, previewable with `--dry-run --diff`. `remove` runs the
 * installer's `uninstall()` first (while the package is still present), then removes the
 * dependency. Undeclared flags are passed to the installer as answers (`--methods email`).
 *
 * First-party packages are installed from this CLI's release channel: the bare name for stable and
 * `next` releases (both on npm's `latest`, decision #131), `@strutvane/auth@canary` while the CLI
 * is a `canary` prerelease. Third-party plugins are installed by their bare name. See
 * `project/channel.ts`.
 *
 * Security: package names are validated before anything runs (no paths, URLs or `file:`
 * specs), the installer module must resolve inside the package's directory in `node_modules`,
 * and a package whose `strutvane.compat` excludes this CLI is refused (exit 7).
 *
 * @module
 */
import {
  type DevkitInstaller,
  type FileChange,
  type InstallResult,
  runInstaller,
} from '../../devkit/index.ts'
import {
  type AnyCommand,
  type CommandContext,
  type CommandOutcome,
  defineCommand,
  type Project,
} from '../framework/command.ts'
import { CliError, usageError } from '../framework/errors.ts'
import { EXIT } from '../framework/exit-codes.ts'
import { printable } from '../framework/printable.ts'
import { refreshRegistry } from '../make/apply.ts'
import { channelSpec } from '../project/channel.ts'
import {
  assertCompatible,
  importFile,
  pickExport,
  resolveContribution,
} from '../project/contributions.ts'
import type { ContributedCommand } from '../project/plugin-commands.ts'
import {
  dependencyNames,
  detectPackageManager,
  expandPackageName,
  isContributorName,
  isValidPackageName,
  loadProject,
  packageManagerCommand,
  readInstalledPackage,
  strutvaneField,
} from '../project/project.ts'
import { isStrutvanePackage } from './about.ts'
import { listCatalogue } from './catalogue.ts'

/** Validate and expand a package argument (`auth` → `@strutvane/auth`). */
export function packageArgument(input: string): string {
  const name = expandPackageName(input.trim())
  if (!isValidPackageName(name)) throw usageError('invalid_package_name', { name: input })
  return name
}

/**
 * What to pass to the package manager to install `name`: first-party packages on the release
 * channel of `cliVersion` (see `project/channel.ts`), anything else by its bare name.
 */
export function installSpec(name: string, cliVersion: string): string {
  return isStrutvanePackage(name) ? channelSpec(name, cliVersion) : name
}

/** Run the package manager; a non-zero exit is a `command_failed` error. */
export async function runPackageManager(
  ctx: CommandContext,
  project: Project,
  action: 'add' | 'remove',
  packages: readonly string[],
): Promise<void> {
  const pm = detectPackageManager(project)
  const { command, args } = packageManagerCommand(pm, action, packages)
  ctx.out.info(`$ ${command} ${args.join(' ')}`)
  const result = await ctx.services.spawn(command, args, {
    cwd: project.root,
    stdio: ctx.globals.json ? 'pipe' : 'inherit',
  })
  if (result.code !== 0) {
    throw new CliError('command_failed', {
      exitCode: EXIT.FAILURE,
      params: { command: `${command} ${args.join(' ')}`, code: result.code },
    })
  }
}

/** Load a package's installer (`strutvane.installer`), validating its shape. */
async function loadInstaller(
  ctx: CommandContext,
  project: Project,
  name: string,
): Promise<DevkitInstaller | undefined> {
  const pkg = readInstalledPackage(project.root, name)
  if (pkg === undefined) {
    throw new CliError('package_not_installed', { exitCode: EXIT.FAILURE, params: { name } })
  }
  assertCompatible(pkg, ctx.version)
  const path = resolveContribution(pkg, 'installer')
  if (path === undefined) return undefined
  const installer = pickExport(await importFile(path), 'installer')
  if (
    typeof installer !== 'object' ||
    installer === null ||
    typeof (installer as { install?: unknown }).install !== 'function' ||
    typeof (installer as { name?: unknown }).name !== 'string'
  ) {
    throw new CliError('invalid_contribution', {
      exitCode: EXIT.FAILURE,
      params: { name, key: 'installer', detail: 'expected an object with a name and install()' },
    })
  }
  return installer as DevkitInstaller
}

/** Print an installer result (files, messages, optional diff). */
function report(ctx: CommandContext, result: InstallResult): void {
  const { out } = ctx
  const verb = (c: FileChange): string => `${result.dryRun ? 'would ' : ''}${c.kind}`
  for (const change of result.changes)
    out.line(`  ${out.style.green(verb(change).padEnd(12))} ${change.path}`)
  if (ctx.globals.diff && result.diff !== '') out.raw(result.diff)
}

/** The `--json` data of add/remove. */
function summary(name: string, installed: boolean, result: InstallResult | undefined): unknown {
  return {
    package: name,
    installedPackage: installed,
    installer: result?.installer ?? null,
    dryRun: result?.dryRun ?? false,
    changes: (result?.changes ?? []).map((c) => ({ path: c.path, kind: c.kind })),
    messages: result?.messages ?? [],
  }
}

/**
 * Run the installer of `name`, an installed package (shared by `add` and `install:<name>`): load
 * and validate it, run it as one devkit transaction, print the result and refresh the registry.
 */
async function runPackageInstaller(
  ctx: CommandContext,
  project: Project,
  name: string,
): Promise<CommandOutcome> {
  const installer = await loadInstaller(ctx, project, name)
  if (installer === undefined) {
    ctx.out.success(`${name} is installed (it has no installer, so there is nothing else to do).`)
    return { data: summary(name, true, undefined) }
  }
  const result = await runInstaller(installer, {
    projectRoot: project.root,
    answers: ctx.extraFlags,
    dryRun: ctx.globals.dryRun,
    installedPackages: dependencyNames(project.packageJson),
    mode: 'install',
    logger: { info: (m) => ctx.out.info(m), warn: (m) => ctx.out.warn(m) },
  })
  report(ctx, result)
  if (!result.dryRun && result.committed) refreshRegistry(ctx, project.root)
  ctx.out.success(
    result.dryRun
      ? `Dry run of ${installer.name}: ${result.changes.length} change(s), nothing written.`
      : `Added ${name} (${result.changes.length} file(s) changed).`,
  )
  return { data: summary(name, true, result) }
}

export const addCommand: AnyCommand = defineCommand({
  name: 'add',
  supportsDryRun: true,
  description: 'Install a package and run its installer (config, env, routes, migrations…)',
  details:
    'Flags the CLI does not know are passed to the installer, e.g. `node strut add auth --methods email`.',
  args: {
    package: {
      description:
        'auth, ui, @strutvane/storage, strutvane-plugin-x…; leave it out to list the catalogue',
    },
  },
  allowUnknownFlags: true,
  examples: [
    'node strut add',
    'node strut add auth',
    'node strut add auth --methods email,google --dry-run --diff',
  ],
  async run(ctx) {
    const project = ctx.requireProject()
    // No name: what can be added (N-12), as the installer's help promises.
    if (ctx.args.package === undefined || ctx.args.package.trim() === '')
      return listCatalogue(ctx, project)
    const name = packageArgument(ctx.args.package)
    const alreadyInstalled = readInstalledPackage(project.root, name) !== undefined
    if (!alreadyInstalled) {
      if (ctx.globals.dryRun) {
        ctx.out.line(`  would install ${name} and run its installer`)
        ctx.out.info('Dry run: the installer can only be previewed once the package is installed.')
        return { data: summary(name, false, undefined) }
      }
      await runPackageManager(ctx, project, 'add', [installSpec(name, ctx.version)])
    }
    return runPackageInstaller(ctx, loadProject(project.root), name)
  },
})

export const removeCommand: AnyCommand = defineCommand({
  name: 'remove',
  supportsDryRun: true,
  description: "Reverse a package's installer, then uninstall it (edited files are kept)",
  args: { package: { required: true, description: 'Package to remove' } },
  flags: {
    'keep-data': { type: 'boolean', description: 'Keep database tables and stored data' },
    'keep-package': {
      type: 'boolean',
      description: 'Only reverse the installer; keep the dependency',
    },
  },
  allowUnknownFlags: true,
  examples: ['node strut remove auth --dry-run', 'node strut remove auth --keep-data'],
  async run(ctx) {
    const project = ctx.requireProject()
    const name = packageArgument(ctx.args.package)
    if (readInstalledPackage(project.root, name) === undefined) {
      throw new CliError('package_not_installed', { exitCode: EXIT.FAILURE, params: { name } })
    }
    const installer = await loadInstaller(ctx, project, name)
    let result: InstallResult | undefined
    if (installer !== undefined) {
      result = await runInstaller(installer, {
        projectRoot: project.root,
        answers: { ...ctx.extraFlags, keepData: ctx.flags['keep-data'] === true },
        dryRun: ctx.globals.dryRun,
        installedPackages: dependencyNames(project.packageJson),
        mode: 'uninstall',
        logger: { info: (m) => ctx.out.info(m), warn: (m) => ctx.out.warn(m) },
      })
      report(ctx, result)
    }
    if (ctx.globals.dryRun) {
      if (ctx.flags['keep-package'] !== true) ctx.out.line(`  would uninstall ${name}`)
      ctx.out.info('Dry run: nothing was written.')
      return { data: summary(name, true, result) }
    }
    if (ctx.flags['keep-package'] !== true) await runPackageManager(ctx, project, 'remove', [name])
    refreshRegistry(ctx, project.root)
    ctx.out.success(`Removed ${name}.`)
    return { data: summary(name, ctx.flags['keep-package'] === true, result) }
  },
})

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
    // The installer stages every change and writes nothing on a dry run (devkit runInstaller).
    supportsDryRun: true,
    examples: [`node strut ${commandName} --dry-run --diff`],
    async run(ctx) {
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
