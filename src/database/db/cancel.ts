/**
 * Server-side cancel of a running statement (RFC-0014 §4), shared by the PostgreSQL and MySQL
 * drivers.
 *
 * **What happens when a statement's signal fires mid-statement:**
 * 1. the session is marked *poisoned*: whatever happens next, it is destroyed on release, never
 *    returned to the pool (rule 3: a cancel that arrives late must not hit the next statement);
 * 2. if the pool is under its cap ({@link CancelGate}), a separate cancel connection is opened to
 *    stop the statement on the server (PostgreSQL CancelRequest, MySQL `KILL QUERY`);
 * 3. the statement's promise rejects at once with {@link StatementCancelledError}; the caller does
 *    not wait for the server to confirm. The driver's own late error is swallowed.
 *
 * **Failure scenarios, handled deliberately:**
 * - an abort storm: at most `maxCancels` cancel connections per pool at once (default 2); past the
 *   cap the cancel is skipped and the destroyed connection's statement runs until the pool's
 *   `statement_timeout`, so the storm can't exhaust the server's `max_connections`;
 * - the cancel connection can't connect, or hangs: it is bounded by {@link CANCEL_TIMEOUT_MS} and
 *   its errors are ignored (the connection is destroyed anyway);
 * - the statement finishes in the same tick the signal fires: the first to settle wins; a result
 *   that arrived first is returned (rule 4).
 *
 * @module
 */
import { connect, type Socket } from 'node:net'

/** How long a cancel connection may take (connect, send, close) before it is dropped. */
export const CANCEL_TIMEOUT_MS = 5_000

/** The default number of concurrent cancel connections per pool. */
export const DEFAULT_MAX_CANCELS = 2

/** The most concurrent cancel connections a pool may be configured to open. */
const MAX_MAX_CANCELS = 64

/**
 * A statement was cancelled because its `AbortSignal` fired; `cause` is the signal's reason. The
 * connection turns it into the ORM's `QueryAbortedError`.
 *
 * @example
 * throw new StatementCancelledError(signal.reason)
 */
export class StatementCancelledError extends Error {
  override readonly name = 'StatementCancelledError'

  constructor(reason: unknown) {
    super('The statement was cancelled: its AbortSignal fired.', { cause: reason })
  }
}

/**
 * Check a `maxCancels` setting: a whole number from 0 (never cancel on the server: destroy the
 * connection and rely on the statement timeout) to 64.
 *
 * @example
 * assertMaxCancels(2) // 2
 */
export function assertMaxCancels(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MAX_CANCELS)
    throw new RangeError(
      `maxCancels must be a whole number from 0 to ${String(MAX_MAX_CANCELS)}; got ${String(value)}.`,
    )
  return value
}

/**
 * The per-pool cap on concurrent cancel connections (rule 7).
 *
 * @example
 * const gate = new CancelGate(2)
 * gate.tryRun(() => sendCancel()) // false when two cancels are already running
 */
export class CancelGate {
  readonly #max: number
  #active = 0

  constructor(max: number = DEFAULT_MAX_CANCELS) {
    this.#max = assertMaxCancels(max)
  }

  /** How many cancel connections are open right now (for tests and the soak run). */
  get active(): number {
    return this.#active
  }

  /**
   * Start `task` unless the cap is reached. Its failure is ignored: a cancel is best effort, the
   * connection is destroyed either way.
   *
   * @returns whether the task was started.
   */
  tryRun(task: () => Promise<void>): boolean {
    if (this.#active >= this.#max) return false
    this.#active++
    let settled: Promise<void>
    try {
      settled = task()
    } catch {
      settled = Promise.resolve()
    }
    settled
      .catch(() => undefined)
      .finally(() => {
        this.#active--
      })
    return true
  }
}

/**
 * Run a statement that `signal` may cancel. Refuses to send it when the signal already fired;
 * otherwise races it against the signal and calls `onAbort` (poison the session, send the server
 * cancel) when the signal wins.
 *
 * @example
 * return cancellable(() => client.query(sql, params), signal, () => { poisoned = true })
 */
export function cancellable<T>(
  send: () => Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<T> {
  if (signal === undefined) return send()
  if (signal.aborted) return Promise.reject(new StatementCancelledError(signal.reason))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const abort = (): void => {
      if (settled) return
      settled = true
      onAbort()
      reject(new StatementCancelledError(signal.reason))
    }
    signal.addEventListener('abort', abort, { once: true })
    send().then(
      (result) => {
        signal.removeEventListener('abort', abort)
        if (settled) return
        settled = true
        resolve(result)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        if (settled) return
        settled = true
        reject(error)
      },
    )
  })
}

/**
 * The PostgreSQL CancelRequest message: length 16, the code 80877102 (1234 << 16 | 5678), the
 * backend's process id and its secret key (protocol 3.0, which node-postgres speaks).
 *
 * @example
 * pgCancelPacket(4242, 99).length // 16
 */
export function pgCancelPacket(processId: number, secretKey: number): Buffer {
  const packet = Buffer.alloc(16)
  packet.writeInt32BE(16, 0)
  packet.writeInt16BE(1234, 4)
  packet.writeInt16BE(5678, 6)
  packet.writeInt32BE(processId, 8)
  packet.writeInt32BE(secretKey, 12)
  return packet
}

/**
 * Where a PostgreSQL backend can be reached, and the keys that identify it to a CancelRequest.
 *
 * @example
 * const target: PgCancelTarget = { host: '127.0.0.1', port: 5432, processId: 4242, secretKey: 99 }
 */
export interface PgCancelTarget {
  /** A host name, an IP address, or a Unix socket directory (starting with `/`). */
  readonly host: string
  readonly port: number
  readonly processId: number
  readonly secretKey: number
}

/**
 * Send a CancelRequest on a new connection and wait until the server closes it (it answers
 * nothing). Like node-postgres' own `Client#cancel` and libpq before PostgreSQL 17, the request is
 * sent unencrypted: it carries only the backend's id and its one-time secret, which can do nothing
 * but cancel that backend's current statement. Bounded by {@link CANCEL_TIMEOUT_MS}; never rejects.
 *
 * @example
 * await sendPgCancel({ host: '127.0.0.1', port: 5432, processId, secretKey })
 */
export function sendPgCancel(
  target: PgCancelTarget,
  timeoutMs: number = CANCEL_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let socket: Socket
    try {
      socket = target.host.startsWith('/')
        ? connect({ path: `${target.host}/.s.PGSQL.${String(target.port)}` })
        : connect({ host: target.host, port: target.port })
    } catch {
      resolve()
      return
    }
    const done = (): void => {
      socket.destroy()
      resolve()
    }
    socket.setTimeout(timeoutMs, done)
    // `on`, not `once`: a second error after destroy() must never be an unhandled 'error' event.
    socket.on('error', done)
    socket.once('close', done)
    socket.once('connect', () => {
      socket.end(pgCancelPacket(target.processId, target.secretKey))
    })
  })
}
