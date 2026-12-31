/**
 * The one `--dry-run` guard every command goes through (acceptance 2026-12-29, A-02).
 *
 * `--dry-run` is a global flag: the parser accepts it on every command, so `node strut help`
 * can promise "Show what would happen; write nothing" once. Before this guard a command that
 * never looked at the flag simply ran: `migrate:fresh --dry-run` dropped every table and
 * `db:seed --dry-run` seeded for real. A preview flag that sometimes does the real thing is worse
 * than no flag, because people use it exactly when they are unsure.
 *
 * So the rule is opt-in and fails closed: a command receives `--dry-run` only when it declares
 * `supportsDryRun: true` (which promises that every path of its `run` checks the flag before it
 * writes anything). Every other command is refused with `dry_run_unsupported` (exit 2) before its
 * `run` is called, whoever wrote it: built-ins, the framework's database commands and commands
 * contributed by packages or the app. Placeholders are let through, because they never change
 * anything and their own error ("install @strutvane/framework") is the useful one.
 *
 * @module
 */
import type { AnyCommand, GlobalOptions } from './command.ts'
import { usageError } from './errors.ts'

/**
 * Refuse `--dry-run` for a command that does not declare `supportsDryRun: true`.
 *
 * Called by the runner after parsing and before the production guard and `run`, so nothing the
 * command does (opening a database, spawning a process, writing a file) can happen first.
 *
 * @throws CliError `dry_run_unsupported` (exit 2) when `--dry-run` was passed to such a command.
 * @example
 * guardDryRun(command, parsed.globals) // throws for migrate:fresh --dry-run
 */
export function guardDryRun(
  command: Pick<AnyCommand, 'name' | 'supportsDryRun' | 'placeholder'>,
  globals: Pick<GlobalOptions, 'dryRun'>,
): void {
  if (!globals.dryRun) return
  if (command.supportsDryRun === true || command.placeholder === true) return
  throw usageError('dry_run_unsupported', { command: command.name })
}
