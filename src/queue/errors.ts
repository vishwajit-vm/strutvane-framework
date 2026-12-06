/**
 * The queue's error: a stable lowercase code (CONSISTENCY #68) plus a one-sentence fix-it hint,
 * like `BootError`. Queue errors are developer-facing (a bad payload at dispatch, a bad config,
 * a tampered row seen by the worker); they never render to an HTTP client as-is.
 *
 * @module
 */

/**
 * Every queue error code (RFC-0006).
 *
 * @example
 * const code: QueueErrorCode = 'queue_payload_not_plain'
 */
export type QueueErrorCode =
  | 'queue_payload_not_plain'
  | 'queue_payload_too_large'
  | 'queue_payload_sensitive'
  | 'queue_payload_tampered'
  | 'queue_payload_invalid'
  | 'queue_job_unknown'
  | 'queue_job_invalid'
  | 'queue_job_duplicate_name'
  | 'queue_job_timed_out'
  | 'queue_max_attempts_exceeded'
  | 'queue_job_expired'
  | 'queue_job_failed'
  | 'queue_invalid_name'
  | 'queue_invalid_option'
  | 'queue_connection_unknown'
  | 'queue_driver_unknown'
  | 'queue_timeout_not_below_retry_after'
  | 'queue_no_application'
  | 'queue_not_configured'
  | 'queue_tables_missing'

/**
 * A queue error with a code and a hint.
 *
 * @example
 * throw new QueueError('queue_job_unknown', 'No job is called "x".', 'Register it in app/jobs.')
 */
export class QueueError extends Error {
  /** A stable, grep-able code such as `queue_payload_not_plain`. */
  readonly code: QueueErrorCode
  /** One sentence on how to fix it. */
  readonly hint: string

  constructor(code: QueueErrorCode, message: string, hint: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'QueueError'
    this.code = code
    this.hint = hint
  }

  /**
   * The message and the hint together, ready to print.
   *
   * @example
   * error.describe() // 'No job is called "x".\n  → Register it in app/jobs.'
   */
  describe(): string {
    return `${this.message}\n  → ${this.hint}`
  }
}

/**
 * Whether a value is a {@link QueueError} (also across module copies, by name and shape).
 *
 * @example
 * if (isQueueError(error) && error.code === 'queue_payload_tampered') …
 */
export function isQueueError(value: unknown): value is QueueError {
  return (
    value instanceof QueueError ||
    (value instanceof Error &&
      value.name === 'QueueError' &&
      typeof (value as { code?: unknown }).code === 'string' &&
      typeof (value as { hint?: unknown }).hint === 'string')
  )
}

const MISSING_TABLE_MESSAGE =
  /no such table|relation "[^"]{1,128}" does not exist|table '[^']{1,192}' doesn't exist/i

/**
 * The database's "no such table" error, on SQLite (`no such table`), PostgreSQL (`42P01`,
 * `relation "…" does not exist`), MySQL and MariaDB (`ER_NO_SUCH_TABLE`, errno 1146). The
 * error and its `cause` chain are checked, because drivers and the ORM wrap the engine's error.
 * Deliberately narrow: "database does not exist" or "role does not exist" are not a missing table,
 * and must not be reported as one.
 *
 * @example
 * if (isMissingTableError(error)) throw missingQueueTables('database', error)
 */
export function isMissingTableError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const { code, errno } = current as { code?: unknown; errno?: unknown }
    if (code === '42P01' || code === 'ER_NO_SUCH_TABLE' || errno === 1146) return true
    if (MISSING_TABLE_MESSAGE.test(current.message)) return true
    current = current.cause
  }
  return false
}

/**
 * The queue error for a database without the queue tables: the fix is always the same two
 * commands, so say them instead of retrying forever (acceptance G-03: a fresh app's worker
 * looped silently on `no such table: jobs`, and `queue:failed` asked the user to report a bug).
 *
 * @example
 * throw missingQueueTables('database', error)
 */
export function missingQueueTables(connection: string | undefined, error: unknown): QueueError {
  const detail = error instanceof Error ? error.message : String(error)
  const where =
    connection === undefined ? "in the app's database" : `for the "${connection}" connection`
  return new QueueError(
    'queue_tables_missing',
    `The queue tables don't exist ${where} (${detail}).`,
    'Create them: node strut queue:table, then node strut migrate.',
    { cause: error },
  )
}
