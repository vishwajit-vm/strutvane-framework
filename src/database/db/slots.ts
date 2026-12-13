/**
 * A driver's own count of server connections (RFC-0014 §4): a permit per connection, given back
 * only once that connection is really gone from the server.
 *
 * **Why the driver counts for itself:** a pool library frees a connection's place the moment it
 * is told to destroy it, while the server may still be closing that connection. A pool that then
 * opens a new connection at once briefly holds one more server connection than its size, and a
 * burst of aborted statements turns that into a steady excess. With these permits a destroyed
 * connection keeps its place until its socket has closed (or a bounded time has passed).
 *
 * The permits keep the pool library's own waiting rules (mysql2's `waitForConnections` and
 * `queueLimit`), since a caller waits here before the library ever sees the request.
 *
 * @module
 */

/**
 * How {@link ConnectionSlots} waits for a permit.
 *
 * @example
 * const rules: SlotRules = { wait: true, queueLimit: 100 }
 */
export interface SlotRules {
  /** Wait for a free permit (default). `false`: refuse at once when none is free. */
  readonly wait?: boolean
  /** The most callers that may wait at once; `0` (default) = no limit. */
  readonly queueLimit?: number
}

/** One caller waiting for a permit. */
interface Waiter {
  readonly grant: () => void
}

/**
 * A counting semaphore with a FIFO queue.
 *
 * @example
 * const slots = new ConnectionSlots(10)
 * const giveBack = await slots.take()
 * try { … } finally { giveBack() }
 */
export class ConnectionSlots {
  #free: number
  readonly #waiting: Waiter[] = []
  readonly #wait: boolean
  readonly #queueLimit: number

  constructor(size: number, rules: SlotRules = {}) {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`A pool needs at least one connection; got ${String(size)}.`)
    const queueLimit = rules.queueLimit ?? 0
    if (!Number.isSafeInteger(queueLimit) || queueLimit < 0)
      throw new RangeError(`queueLimit must be a whole number from 0; got ${String(queueLimit)}.`)
    this.#free = size
    this.#wait = rules.wait ?? true
    this.#queueLimit = queueLimit
  }

  /** Permits not taken right now (for tests). */
  get free(): number {
    return this.#free
  }

  /** Callers waiting for a permit right now (for tests). */
  get waiting(): number {
    return this.#waiting.length
  }

  /**
   * Wait for a permit. Returns the function that gives it back; calling it more than once gives
   * back one permit only. Refused at once (mysql2's own messages) when none is free and waiting is
   * off, or the queue is full; a waiter whose `signal` fires leaves the queue.
   */
  async take(signal?: AbortSignal): Promise<() => void> {
    if (this.#free > 0) this.#free--
    else {
      if (!this.#wait) throw new Error('No connections available.')
      if (this.#queueLimit > 0 && this.#waiting.length >= this.#queueLimit)
        throw new Error('Queue limit reached.')
      if (signal?.aborted === true) throw abortReason(signal)
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          grant: () => {
            signal?.removeEventListener('abort', leave)
            resolve()
          },
        }
        const leave = (): void => {
          const at = this.#waiting.indexOf(waiter)
          if (at >= 0) this.#waiting.splice(at, 1)
          reject(signal === undefined ? new Error('aborted') : abortReason(signal))
        }
        signal?.addEventListener('abort', leave, { once: true })
        this.#waiting.push(waiter)
      })
    }
    let given = false
    return () => {
      if (given) return
      given = true
      const next = this.#waiting.shift()
      // Hand the permit straight to the next waiter, so it can't be taken in between.
      if (next !== undefined) next.grant()
      else this.#free++
    }
  }
}

/** The error a waiter whose signal fired leaves with. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Stopped waiting for a database connection: the signal fired.')
}
