/**
 * Which of the CLI's own commands a project can actually use (#133).
 *
 * Two kinds of built-in command must not look like real ones:
 *
 * - **planned** placeholders (`db:wipe`, `migrate:squash`, …): the name is reserved, but no
 *   framework release implements it yet. They are hidden from listings, and both running them and
 *   asking for their help answer `framework_command_planned` (exit 1).
 * - **v1-only** commands (`make:resource`, `registry:build`, `registry:watch`): they work only in a
 *   `strutvane.config.ts` project. An application (`bootstrap/app.ts` / `strut.js`, no
 *   `strutvane.config.ts`) does not list them; `help <name>` still explains them.
 *
 * The marks are kept on the command objects themselves (a `WeakSet`), not on the public
 * {@link CommandDefinition} type: only the CLI's own built-ins carry them, and a package that
 * contributes a real command with the same name replaces the marked object, so the mark goes away
 * with it. Not exported from `@strutvane/framework/console`.
 *
 * @module
 */
import type { AnyCommand } from './command.ts'
import { CliError } from './errors.ts'
import { EXIT } from './exit-codes.ts'

const planned = new WeakSet<AnyCommand>()
const v1Only = new WeakSet<AnyCommand>()

/**
 * Mark a built-in placeholder as planned (no release implements it yet). Returns the command.
 *
 * @example
 * export const wipe = markPlanned(defineCommand({ name: 'db:wipe', … }))
 */
export function markPlanned<C extends AnyCommand>(command: C): C {
  planned.add(command)
  return command
}

/** `true` when `command` is a planned placeholder (see {@link markPlanned}). */
export function isPlannedCommand(command: AnyCommand): boolean {
  return planned.has(command)
}

/**
 * The answer for a planned command, whether it is run or its help is asked for: it is planned,
 * not available in any release (exit 1). Never "upgrade", which can't help.
 *
 * @example
 * throw plannedCommandError('db:wipe')
 */
export function plannedCommandError(name: string): CliError {
  return new CliError('framework_command_planned', {
    exitCode: EXIT.FAILURE,
    params: { command: name },
  })
}

/**
 * Mark a built-in command as usable only in `strutvane.config.ts` (v1) projects. Returns the
 * command.
 *
 * @example
 * markV1Only(registryBuildCommand)
 */
export function markV1Only<C extends AnyCommand>(command: C): C {
  v1Only.add(command)
  return command
}

/** `true` when `command` works only in `strutvane.config.ts` projects (see {@link markV1Only}). */
export function isV1OnlyCommand(command: AnyCommand): boolean {
  return v1Only.has(command)
}

/**
 * The commands to list in a project: v1-only commands are left out of applications. Planned
 * placeholders are already `hidden`, so the listing code drops them itself.
 *
 * @example
 * listable(commands, isApplicationRoot(project.root))
 */
export function listable(
  commands: readonly AnyCommand[],
  application: boolean,
): readonly AnyCommand[] {
  return application ? commands.filter((c) => !isV1OnlyCommand(c)) : commands
}
