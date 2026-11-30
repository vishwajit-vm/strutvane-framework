/**
 * Deadlines for work the queue can't cancel (RFC-0006 §4): handlers, `failed()` hooks and schema
 * checks are promises, and a promise can't be killed. These helpers race one against a timer
 * and tell the caller what happened, so it can stop waiting, abort a signal, and decide whether
 * the worker must end (a promise that never settles is only stopped by ending the process).
 *
 * **The timers keep the process alive on purpose** (they are not `unref`ed): a handler waiting on
 * something that holds no handle of its own (a promise nobody resolves) would otherwise let Node
 * exit with code 0 in the middle of a job. The timer fires, the job is reported as timed out, and
 * the worker exits with its own code. Every timer is cleared as soon as the race is decided.
 *
 * @module
 */

/**
 * How a {@link withDeadline} race ended.
 *
 * @example
 * const result = await withDeadline(work(), 5000)
 * if (result.kind === 'timeout') await settledWithin(result.settled, 1000)
 */
export type DeadlineResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'error'; readonly error: Error }
  | {
      readonly kind: 'timeout'
      /** Resolves (never rejects) once the work has really stopped. */
      readonly settled: Promise<void>
    }

/**
 * Turn anything thrown into an `Error`.
 *
 * @example
 * asError('boom').message // 'boom'
 */
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Race `work` against `ms` milliseconds. `ms <= 0` times out at once (the work keeps running; its
 * `settled` promise says when it stops).
 *
 * @example
 * const result = await withDeadline(job.parse(data), 10_000)
 */
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<DeadlineResult<T>> {
  const settled = work.then(
    () => undefined,
    () => undefined,
  )
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, ms))
  })
  try {
    const result = await Promise.race([work.then((value) => ({ value })), expired])
    if (result === 'timeout') return { kind: 'timeout', settled }
    return { kind: 'ok', value: result.value }
  } catch (error) {
    return { kind: 'error', error: asError(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Wait up to `ms` for `settled`; `true` when it settled in time.
 *
 * @example
 * if (!(await settledWithin(outcome.settled, 5000))) return 'abandoned'
 */
export async function settledWithin(settled: Promise<void>, ms: number): Promise<boolean> {
  const result = await withDeadline(settled, ms)
  return result.kind === 'ok'
}
