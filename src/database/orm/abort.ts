/**
 * Query cancellation for the builder (RFC-0014 §4): `withSignal(signal)` and `timeout(ms)`.
 *
 * This first slice implements lifecycle rules 1 and 4 on every driver: a signal that has already
 * fired (or a timeout that has already run out) throws before the statement is sent, and a
 * statement that finished is returned (the next call sees the abort). Server-side cancel of a
 * running statement (PostgreSQL CancelRequest, MySQL `KILL QUERY`) needs the driver contract
 * changes of RFC-0014 §4 and is not wired yet; until then the pool's `statement_timeout` /
 * `query_timeout` stays the outer bound.
 */
import { OrmError } from './errors.ts'

/**
 * The caller's signal fired (`query_aborted`) or `timeout(ms)` ran out (`query_timed_out`) before
 * the statement could run. Never retried. `cause` is the signal's reason.
 *
 * @example
 * try { await Post.query().withSignal(request.signal).get() }
 * catch (error) { if (error instanceof QueryAbortedError && error.timedOut) … }
 */
export class QueryAbortedError extends OrmError {
  override readonly name = 'QueryAbortedError'
  /** `true` when `timeout(ms)` fired rather than the caller's own signal. */
  readonly timedOut: boolean

  constructor(table: string, timedOut: boolean, reason: unknown) {
    super(
      timedOut ? 'query_timed_out' : 'query_aborted',
      timedOut
        ? `The query on ${table} ran out of time (timeout()). Narrow it, or raise the timeout.`
        : `The query on ${table} was cancelled by its caller (the AbortSignal fired).`,
    )
    this.timedOut = timedOut
    this.cause = reason
  }
}

/** The longest `timeout(ms)` accepted: one day (also keeps `setTimeout` far from its 2^31 limit). */
const MAX_TIMEOUT_MS = 86_400_000

/**
 * Check a `timeout(ms)` value.
 *
 * @example
 * assertTimeout(5_000) // 5000
 */
export function assertTimeout(ms: number): number {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS)
    throw new RangeError(
      `timeout() takes whole milliseconds from 1 to ${String(MAX_TIMEOUT_MS)}; got ${String(ms)}.`,
    )
  return ms
}

/**
 * The cancellation state of one query: the caller's signal and an optional deadline (set when the
 * query is configured, so the time spent building and awaiting earlier steps counts).
 *
 * @example
 * const state: AbortState = { signal: request.signal, deadline: Date.now() + 5_000 }
 */
export interface AbortState {
  readonly signal?: AbortSignal
  readonly deadline?: number
}

/**
 * Throw {@link QueryAbortedError} when the signal fired or the deadline passed (rule 1).
 *
 * @example
 * throwIfAborted({ signal: controller.signal }, 'posts')
 */
export function throwIfAborted(state: AbortState, table: string, now: number = Date.now()): void {
  if (state.signal?.aborted === true) throw new QueryAbortedError(table, false, state.signal.reason)
  if (state.deadline !== undefined && now >= state.deadline)
    throw new QueryAbortedError(table, true, undefined)
}
