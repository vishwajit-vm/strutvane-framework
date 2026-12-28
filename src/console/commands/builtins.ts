/**
 * The built-in command set.
 *
 * Registered from the generated manifest (`manifest.ts`: names, help text, arguments, flags), so
 * building the list imports no command's code: `node strut --version`, `about` and `help` stay
 * small (issue #35). A command's implementation is imported from `sources.ts` when it runs.
 *
 * @module
 */
import type { AnyCommand } from '../framework/command.ts'
import { lazyCommands } from './lazy-command.ts'
import { BUILTIN_MANIFEST } from './manifest.ts'
import { BUILTIN_SOURCES } from './sources.ts'

/**
 * Every command the CLI ships with (contributed commands are merged in at runtime). Each one's
 * metadata is what it declares; its `run` imports the real command on first use.
 */
export const BUILTIN_COMMANDS: readonly AnyCommand[] = lazyCommands(
  BUILTIN_MANIFEST,
  BUILTIN_SOURCES,
  process.platform,
)
