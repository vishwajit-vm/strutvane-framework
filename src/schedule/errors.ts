/**
 * The scheduler's error: a stable lowercase code (CONSISTENCY #68) plus a one-sentence fix-it
 * hint, like `BootError`. Scheduler errors are developer-facing (a bad cron expression, a missing
 * lock table, a task that timed out); they never render to an HTTP client.
 *
 * @module
 */

/**
 * Every scheduler error code.
 *
 * @example
 * const code: ScheduleErrorCode = 'invalid_cron'
 */
export type ScheduleErrorCode =
  | 'invalid_cron'
  | 'invalid_timezone'
  | 'invalid_time'
  | 'invalid_schedule_option'
  | 'schedule_task_unnamed'
  | 'schedule_duplicate_task'
  | 'schedule_task_timeout'
  | 'schedule_task_failed'
  | 'schedule_locks_unavailable'
  | 'schedule_output_outside_app'
  | 'schedule_no_cli'
  // eachTenant() (RFC-0049 §3.4); their texts are in ./catalog.ts.
  | 'schedule_tenant_directory_missing'
  | 'schedule_tenant_directory_failed'
  | 'schedule_tenant_runs_failed'
  // Raised by the schedule:* commands (as CLI errors with the same codes).
  | 'schedule_task_not_found'
  | 'schedule_task_ambiguous'
  | 'schedule_task_required'
  | 'schedule_empty'
  | 'schedule_locks_unclearable'

/**
 * A scheduler error with a code and a hint.
 *
 * @example
 * throw new ScheduleError('invalid_cron', 'Minute 61 is out of range.', 'Minutes are 0-59.')
 */
export class ScheduleError extends Error {
  /** A stable, grep-able code such as `invalid_cron`. */
  readonly code: ScheduleErrorCode
  /** One sentence on how to fix it. */
  readonly hint: string

  constructor(code: ScheduleErrorCode, message: string, hint: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ScheduleError'
    this.code = code
    this.hint = hint
  }

  /**
   * The message and the hint together, ready to print.
   *
   * @example
   * error.describe() // 'Minute 61 is out of range.\n  → Minutes are 0-59.'
   */
  describe(): string {
    return `${this.message}\n  → ${this.hint}`
  }
}

/**
 * Whether a value is a {@link ScheduleError} (also across module copies, by name and shape).
 *
 * @example
 * if (isScheduleError(error) && error.code === 'invalid_cron') …
 */
export function isScheduleError(value: unknown): value is ScheduleError {
  return (
    value instanceof ScheduleError ||
    (value instanceof Error &&
      value.name === 'ScheduleError' &&
      typeof (value as { code?: unknown }).code === 'string' &&
      typeof (value as { hint?: unknown }).hint === 'string')
  )
}
