/**
 * Where the database drivers report a problem they handled themselves (a connection closed by
 * force, a release that threw): the app's log, through the framework's `Log` facade (ADR-0022).
 *
 * **Why it never throws:** a driver reports from inside its own cleanup (a release, a timer).
 * Outside a booted app (a script, a test without an app) there is no logger to resolve; the report
 * is then dropped rather than turned into an error that would interrupt the cleanup itself.
 *
 * @module
 */
import { Log } from '../../facades/log.ts'

/** A report sink: the message and, when there is one, the error behind it. */
export type DriverReport = (message: string, error?: unknown) => void

/**
 * Log a warning about something the driver handled, with the error's name and message (never
 * statement text or parameters, which may hold personal data).
 *
 * @example
 * reportDriverProblem('A cancelled statement did not end in time; its connection was closed.')
 */
export const reportDriverProblem: DriverReport = (message, error) => {
  try {
    Log.warning(
      message,
      error instanceof Error ? { error: { name: error.name, message: error.message } } : {},
    )
  } catch {
    // No app (and so no logger) in this context: nothing to report to.
  }
}
