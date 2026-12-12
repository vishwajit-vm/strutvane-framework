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
 * @module
 */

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
  readonly #waiting: (() => void)[] = []

  constructor(size: number) {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`A pool needs at least one connection; got ${String(size)}.`)
    this.#free = size
  }

  /** Permits not taken right now (for tests). */
  get free(): number {
    return this.#free
  }

  /**
   * Wait for a permit. Returns the function that gives it back; calling it more than once gives
   * back one permit only.
   */
  async take(): Promise<() => void> {
    if (this.#free > 0) this.#free--
    else
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve)
      })
    let given = false
    return () => {
      if (given) return
      given = true
      const next = this.#waiting.shift()
      // Hand the permit straight to the next waiter, so it can't be taken in between.
      if (next !== undefined) next()
      else this.#free++
    }
  }
}
