/**
 * Query cancellation for the builder (RFC-0014 §4): `withSignal(signal)` and `timeout(ms)`.
 *
 * The builder turns its cancellation state into one `AbortSignal` per statement
 * ({@link statementSignal}) and hands it to the connection, which hands it to the driver:
 *
 * 1. already aborted → thrown before a connection is borrowed;
 * 2. aborted while waiting for a pooled connection → rejected at once, a late connection goes back
 *    untouched (the connection races the wait);
 * 3. aborted while the statement runs → rejected at once; the connection is destroyed once the
 *    statement has ended on the server (its server-side time limit, or, with server-side cancel
 *    turned on, a PostgreSQL CancelRequest / MySQL/MariaDB `KILL QUERY`);
 * 4. a statement that finished before the abort is returned; the next one sees the abort;
 * 5. inside `transaction()`/`session()` the cancelled state refuses every later statement and
 *    COMMIT, and the connection is destroyed when the block ends;
 * 6. never retried: the abort error wins over the driver's "transient" cancel error;
 * 7. cancel connections are capped per pool (`maxCancels`); further cancels are queued.
 *
 * Eager loads (`with()`) run on their own relation builders; they inherit the parent query's
 * state through {@link withInheritedAbort}, so one `withSignal()` covers the whole read.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { OrmError } from './errors.ts'

/**
 * The caller's signal fired (`query_aborted`) or `timeout(ms)` ran out (`query_timed_out`). Never
 * retried. `cause` is the signal's reason.
 *
 * @example
 * try { await Post.query().withSignal(request.signal).get() }
 * catch (error) { if (error instanceof QueryAbortedError && error.timedOut) … }
 */
export class QueryAbortedError extends OrmError {
  override readonly name = 'QueryAbortedError'
  /** `true` when `timeout(ms)` fired rather than the caller's own signal. */
  readonly timedOut: boolean

  /**
   * @param table - what was being read (`posts`), for the developer's message; the connection
   *   uses `undefined` when it doesn't know.
   */
  constructor(table: string | undefined, timedOut: boolean, reason: unknown) {
    const subject = table === undefined ? 'The statement' : `The query on ${table}`
    super(
      timedOut ? 'query_timed_out' : 'query_aborted',
      timedOut
        ? `${subject} ran out of time (timeout()). Narrow it, or raise the timeout.`
        : `${subject} was cancelled by its caller (the AbortSignal fired).`,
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

/**
 * Is this abort reason a timeout? `AbortSignal.timeout()` (which `timeout(ms)` uses) aborts with a
 * `DOMException` named `TimeoutError`; a caller's own `AbortSignal.timeout()` counts too.
 *
 * @example
 * isTimeoutReason(AbortSignal.timeout(1).reason) // true once it fired
 */
export function isTimeoutReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError'
}

/**
 * The error for a signal that fired: `query_timed_out` for a timeout reason, else `query_aborted`.
 * Its `cause` is `driverError` when the driver failed with an error of its own after the signal
 * fired (kept for the server log), else the signal's reason.
 *
 * @example
 * throw abortErrorFor(signal, 'posts')
 */
export function abortErrorFor(
  signal: AbortSignal,
  table: string | undefined,
  driverError?: unknown,
): QueryAbortedError {
  return new QueryAbortedError(
    table,
    isTimeoutReason(signal.reason),
    driverError === undefined ? signal.reason : driverError,
  )
}

/**
 * What one statement is sent with: the signal that cancels it (the caller's signal and the
 * remaining time, merged) and the remaining time itself (PostgreSQL's `SET LOCAL
 * statement_timeout` and the MySQL/MariaDB per-statement backstops, RFC-0014 §3). Both are absent
 * when the query has no cancellation.
 *
 * @example
 * const { signal, timeoutMs } = statementSignal({ deadline: Date.now() + 5_000 }, 'posts')
 */
export function statementSignal(
  state: AbortState,
  table: string,
  now: number = Date.now(),
): { readonly signal?: AbortSignal; readonly timeoutMs?: number } {
  throwIfAborted(state, table, now)
  if (state.deadline === undefined)
    return state.signal === undefined ? {} : { signal: state.signal }
  const timeoutMs = state.deadline - now
  const timer = AbortSignal.timeout(timeoutMs)
  return {
    signal: state.signal === undefined ? timer : AbortSignal.any([state.signal, timer]),
    timeoutMs,
  }
}

/** The cancellation state of the query whose eager loads are running (rule: `with()` inherits). */
const inherited = new AsyncLocalStorage<AbortState>()

/**
 * Run `fn` (a query's eager loads) so that relation queries without their own cancellation use
 * `state`. A state with neither signal nor deadline changes nothing.
 *
 * @example
 * await withInheritedAbort(state, () => loadRelations(models, tree))
 */
export function withInheritedAbort<T>(state: AbortState, fn: () => Promise<T>): Promise<T> {
  if (state.signal === undefined && state.deadline === undefined) return fn()
  return inherited.run(state, fn)
}

/**
 * The cancellation state a query runs with: its own, or the one it inherited from the query whose
 * eager loads it serves.
 *
 * @example
 * const state = effectiveAbort(ownState)
 */
export function effectiveAbort(own: AbortState): AbortState {
  if (own.signal !== undefined || own.deadline !== undefined) return own
  return inherited.getStore() ?? own
}
