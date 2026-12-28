/**
 * Built-in commands that load their implementation only when they run (issue #35).
 *
 * The runner needs a command's name, aliases, help text, arguments and flags to route a command
 * line, print help and parse options; only `run` needs the implementation. So the registry is made
 * of stand-ins built from that metadata (`manifest.ts`, generated) whose `run` imports the real
 * command from its source (`sources.ts`) and hands it the same context. Help, `list`, parsing,
 * error codes and exit codes come from the same declarations as before, so they cannot change.
 *
 * Failure scenarios:
 * - a source fails to import (a broken install): the command fails with that error, and the
 *   failed import is not cached, so an in-process caller can retry;
 * - the manifest names a source that does not exist: refused when the registry is built (fail
 *   closed at start-up rather than when someone runs that command);
 * - a source no longer provides a command the manifest lists (a stale manifest): the command fails
 *   with a message saying how to regenerate it. `test/console/command-manifest.test.ts` keeps
 *   that from ever shipping.
 *
 * @module
 */
import type { AnyCommand } from '../framework/command.ts'
import type { CommandSourceLoader } from './sources.ts'

/** Everything about a command except its implementation: what help and the parser read. */
export type CommandMetadata = Omit<AnyCommand, 'run'>

/** One built-in command in the generated manifest. */
export interface BuiltinManifestEntry {
  /** The key of `BUILTIN_SOURCES` (`sources.ts`) whose loader returns this command. */
  readonly source: string
  /** The metadata as declared on Linux and macOS. */
  readonly command: CommandMetadata
  /**
   * Fields declared differently on Windows, which replace those of {@link command} there (for
   * example `make:model`'s field syntax, where `cmd.exe` needs square brackets).
   */
  readonly win32?: Partial<CommandMetadata>
}

/** Thrown when the registry would be inconsistent; a programming error, never a user error. */
function manifestError(message: string): Error {
  return new Error(`${message} Regenerate it with: node scripts/command-manifest.mjs`)
}

/**
 * Build the lazily loaded built-in commands.
 *
 * @param manifest - The commands' metadata, in registration order (`manifest.ts`).
 * @param sources - The loaders the manifest's `source` keys refer to (`sources.ts`).
 * @param platform - Selects the Windows variant of platform-specific help text.
 * @returns One stand-in per manifest entry, in the same order; each source is imported at most
 *   once, the first time one of its commands runs.
 * @example
 * const builtins = lazyCommands(BUILTIN_MANIFEST, BUILTIN_SOURCES, process.platform)
 */
export function lazyCommands(
  manifest: readonly BuiltinManifestEntry[],
  sources: Readonly<Record<string, CommandSourceLoader>>,
  platform: NodeJS.Platform,
): readonly AnyCommand[] {
  const loaded = new Map<string, Promise<ReadonlyMap<string, AnyCommand>>>()
  const load = (source: string, loader: CommandSourceLoader) => {
    const cached = loaded.get(source)
    if (cached !== undefined) return cached
    const pending = loader().then(
      (commands) => new Map(commands.map((command) => [command.name, command])),
    )
    loaded.set(source, pending)
    // A failed import is not remembered: the next run tries again.
    pending.catch(() => {
      if (loaded.get(source) === pending) loaded.delete(source)
    })
    return pending
  }
  const commands = manifest.map((entry): AnyCommand => {
    const loader = Object.hasOwn(sources, entry.source) ? sources[entry.source] : undefined
    if (loader === undefined) {
      throw manifestError(
        `The command manifest lists "${entry.command.name}" from an unknown source "${entry.source}".`,
      )
    }
    const { name } = entry.command
    const metadata =
      platform === 'win32' && entry.win32 !== undefined
        ? { ...entry.command, ...entry.win32 }
        : entry.command
    return {
      ...metadata,
      async run(ctx) {
        const real = (await load(entry.source, loader)).get(name)
        if (real === undefined) {
          throw manifestError(
            `The command manifest lists "${name}", but its source "${entry.source}" does not provide it.`,
          )
        }
        return real.run(ctx)
      },
    }
  })
  return Object.freeze(commands)
}
