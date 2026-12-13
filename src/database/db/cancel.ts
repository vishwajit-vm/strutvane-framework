/**
 * Cancelling a running statement (RFC-0014 §4), shared by the PostgreSQL and MySQL drivers.
 *
 * **What happens when a statement's signal fires mid-statement:**
 * 1. the statement's promise rejects at once with {@link StatementCancelledError}; the caller does
 *    not wait for the server to confirm anything;
 * 2. the session is marked *poisoned*: it is destroyed on release, never returned to the pool
 *    (rule 3: a cancel that arrives late must not hit the next statement);
 * 3. **the pool slot is kept until the statement has really ended** ({@link InFlight}): the
 *    connection is destroyed only when the driver's own promise settles, after the server stopped
 *    the statement (a server cancel, the statement's backstop timeout, or its own end). Freeing
 *    the slot earlier would let the pool open a new connection while the old one still works on
 *    the server, so aborted statements could take more server connections than the pool size;
 * 4. only when server-side cancel is turned on for the pool (it is off by default, see the
 *    drivers), a separate cancel connection is opened to stop the statement on the server
 *    (PostgreSQL CancelRequest, MySQL `KILL QUERY`), through the pool's {@link CancelGate}.
 *
 * **Failure scenarios, handled deliberately:**
 * - many aborts at once: at most `maxCancels` cancel connections per pool; further cancels wait
 *   in a queue bounded by the pool size (one per held slot) and are dropped once their statement
 *   has ended. One pool therefore holds at most *pool size + `maxCancels`* server connections,
 *   however many statements are aborted;
 * - the cancel connection can't connect, or hangs: it is bounded by {@link CANCEL_TIMEOUT_MS} and
 *   its errors are ignored (the statement's backstop timeout still ends the statement);
 * - the statement finishes in the same tick the signal fires: the first to settle wins; a result
 *   that arrived first is returned (rule 4).
 *
 * @module
 */
import { connect, type Socket } from 'node:net'
import { type DriverReport, reportDriverProblem } from './report.ts'

/** How long a cancel connection may take (connect, send, close) before it is dropped. */
export const CANCEL_TIMEOUT_MS = 5_000

/** The default number of concurrent cancel connections per pool. */
export const DEFAULT_MAX_CANCELS = 2

/** The most concurrent cancel connections a pool may be configured to open. */
export const MAX_MAX_CANCELS = 64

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
 * The server-side time limit the driver gave a statement (or its client-side timeout) ended it.
 * The connection turns it into the ORM's `QueryAbortedError` with `query_timed_out`, like a
 * `timeout(ms)` that fired, so it is never retried. `cause` is the driver's own error.
 *
 * @example
 * throw new StatementTimeLimitError(driverError, true)
 */
export class StatementTimeLimitError extends Error {
  override readonly name = 'StatementTimeLimitError'
  /**
   * `true`: the server stopped the statement (the connection is free again). `false`: the driver
   * gave up waiting; the statement may still run and the connection is discarded.
   */
  readonly serverStopped: boolean

  constructor(cause: unknown, serverStopped: boolean) {
    super('The statement reached the time limit the driver gave it.', { cause })
    this.serverStopped = serverStopped
  }
}

/**
 * Check a `maxCancels` setting: a whole number from 0 (never cancel on the server: the statement
 * runs until its backstop timeout or its own end) to 64.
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

/** One cancel waiting for a free cancel slot. */
interface QueuedCancel {
  readonly task: () => Promise<void>
  readonly needed: () => boolean
}

/**
 * The per-pool cap on concurrent cancel connections (rule 7), with a bounded queue behind it.
 *
 * **Why a queue, not a skip:** a skipped cancel leaves its statement running until its backstop
 * timeout, and its pool slot taken that long too (the slot is held until the statement ends).
 * Queued, the cancel is sent as soon as a cancel slot frees up. The queue holds at most
 * `queueLimit` cancels (give it the pool size: each one belongs to a held pool slot), and a queued
 * cancel whose statement already ended is dropped instead of sent.
 *
 * @example
 * const gate = new CancelGate(2, 10)
 * gate.submit(() => sendCancel(), () => inFlight.busy)
 */
export class CancelGate {
  readonly #max: number
  readonly #queueLimit: number
  readonly #queue: QueuedCancel[] = []
  #active = 0

  /**
   * @param max - concurrent cancel connections, 0–64 (0: never cancel on the server).
   * @param queueLimit - how many cancels may wait for a slot (the pool size). Default 0: none.
   */
  constructor(max: number = DEFAULT_MAX_CANCELS, queueLimit = 0) {
    this.#max = assertMaxCancels(max)
    if (!Number.isSafeInteger(queueLimit) || queueLimit < 0)
      throw new RangeError(
        `The cancel queue limit must be a whole number from 0; got ${String(queueLimit)}.`,
      )
    this.#queueLimit = queueLimit
  }

  /** How many cancel connections are open right now (for tests and the soak run). */
  get active(): number {
    return this.#active
  }

  /** How many cancels wait for a free cancel slot. */
  get queued(): number {
    return this.#queue.length
  }

  /**
   * Start `task` now, or queue it until a cancel slot frees up. Its failure is ignored: a cancel
   * is best effort, and the statement's backstop timeout still ends the statement.
   *
   * @param needed - checked again before a queued task starts; `false` (the statement already
   *   ended) drops it.
   * @returns whether the task was started or queued (`false`: `max` is 0, or the queue is full).
   */
  submit(task: () => Promise<void>, needed: () => boolean = () => true): boolean {
    if (this.#max === 0) return false
    if (this.#active < this.#max) {
      this.#start(task)
      return true
    }
    if (this.#queue.length >= this.#queueLimit) return false
    this.#queue.push({ task, needed })
    return true
  }

  #start(task: () => Promise<void>): void {
    this.#active++
    let settled: Promise<void>
    try {
      settled = task()
    } catch {
      settled = Promise.resolve()
    }
    void settled
      .catch(() => undefined)
      .finally(() => {
        this.#active--
        this.#next()
      })
  }

  /** Start queued cancels whose statement still runs; drop the ones that ended meanwhile. */
  #next(): void {
    while (this.#active < this.#max) {
      const queued = this.#queue.shift()
      if (queued === undefined) return
      if (queued.needed()) this.#start(queued.task)
    }
  }
}

/**
 * How long past its own time limit (plus {@link CANCEL_TIMEOUT_MS}) a cancelled statement may
 * keep its pool place before its connection is closed by force.
 */
export const RELEASE_GRACE_MS = 1_000

/**
 * The longest millisecond setting the drivers accept (a release ceiling, a check interval): one
 * day, like `timeout(ms)`. Also the longest server limit {@link InFlight} sets a ceiling for: a
 * longer one counts as unknown (a timer can't wait past about 24.8 days in Node).
 */
export const MAX_DURATION_MS = 86_400_000

/** The longest delay a Node timer takes (2^31 - 1 ms); a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647

/** The longest accepted release ceiling: {@link MAX_DURATION_MS}. */
export const MAX_RELEASE_CEILING_MS: number = MAX_DURATION_MS

/**
 * Check a release ceiling (`DB_RELEASE_CEILING_MS`): a whole number of milliseconds from 0 (none)
 * to one day.
 *
 * @example
 * assertReleaseCeiling(30_000) // 30000
 */
export function assertReleaseCeiling(ms: number): number {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_RELEASE_CEILING_MS)
    throw new RangeError(
      `releaseCeilingMs must be a whole number of milliseconds from 0 to ${String(MAX_RELEASE_CEILING_MS)}; got ${String(ms)}.`,
    )
  return ms
}

/** Options of {@link InFlight}. */
export interface InFlightOptions {
  /**
   * The longest a release may wait for the session's statements, in milliseconds, whatever the
   * server limits are (`DB_RELEASE_CEILING_MS`); past it the connection is closed by force and
   * counted as an orphan. `undefined` or `0`: no such ceiling (the default).
   */
  readonly releaseCeilingMs?: number
}

/**
 * One statement {@link InFlight} follows: tracked once it was sent, and told its server limit
 * when the driver learns it later.
 *
 * @example
 * const running = inFlight.open()
 * return running.track(send(running)) // send() calls running.limitKnown(ms) once it knows
 */
export interface RunningStatement {
  /** Remember the statement until it settles; returns it unchanged. */
  track<T>(statement: Promise<T>): Promise<T>
  /** The server limit of this statement became known (see {@link InFlight.limitKnown}). */
  limitKnown(limitMs: number): void
}

/** What {@link InFlight} keeps per statement. */
interface Followed {
  /** The server limit, once known; `undefined` while none is known. */
  limitMs: number | undefined
  /**
   * When the limit became known: the server's limit runs from about then (the driver may have had
   * to read the session's limit before it sent the statement), so the ceiling counts from it.
   */
  knownAt: number
  tracked: boolean
}

/** A server limit {@link InFlight} can set a ceiling for, else `undefined` (unknown). */
function usableLimit(limitMs: number | undefined): number | undefined {
  return limitMs !== undefined &&
    Number.isFinite(limitMs) &&
    limitMs >= 0 &&
    limitMs <= MAX_DURATION_MS
    ? limitMs
    : undefined
}

/** A release waiting for the session's statements. */
interface Waiting {
  readonly release: () => void
  readonly onOverdue: (() => void) | undefined
  done: boolean
  ceiling: ReturnType<typeof setTimeout> | undefined
  absolute: ReturnType<typeof setTimeout> | undefined
}

/**
 * The statements a pooled session is running, so the session is given back only once **every**
 * one has really ended on the driver (point 3 of the module notes). A session usually runs one
 * statement at a time, but a caller rejected early (an abort, a client-side timeout) may send the
 * next one while the first still runs; following only the last would free the place too soon.
 *
 * **The ceiling, and when there is none.** When the server is known to stop each running
 * statement by a time limit of its own (the pool's `statement_timeout`, a hint or `SET STATEMENT`
 * the driver sent, a session limit that applies), the place is held at most until those limits
 * have run out (one after another, each from when it became known, since a session runs its
 * statements in order) plus {@link CANCEL_TIMEOUT_MS} and {@link RELEASE_GRACE_MS}: by then the
 * server has stopped the statements, and a connection that still hasn't answered is dead. Past it the driver
 * closes the connection by force (`onOverdue`, reported) and the place is given back. When no
 * server limit is known for one of them, there is **no** such ceiling: the place is held until the
 * statements end, because freeing it while the server may still be running one would let the pool
 * exceed its size. The optional absolute ceiling ({@link InFlightOptions.releaseCeilingMs}, off
 * by default) bounds every wait, counted from the release, whether a server limit is known or
 * not, and whichever comes first wins; it trades the pool bound for a bounded wait, so the driver
 * counts every connection it closes that way as an orphan.
 *
 * @example
 * const inFlight = new InFlight()
 * const result = await inFlight.track(client.query(sql, params), 5_000)
 * inFlight.whenIdle(() => client.release(error), () => socket.destroy())
 */
export class InFlight {
  readonly #running = new Set<Followed>()
  #latest: Followed | undefined
  #waiting: Waiting | undefined
  readonly #report: DriverReport
  readonly #releaseCeilingMs: number

  /**
   * @param report - where a release that throws, or a forced close, is reported.
   * @param options - see {@link InFlightOptions}.
   */
  constructor(report: DriverReport = reportDriverProblem, options: InFlightOptions = {}) {
    this.#report = report
    this.#releaseCeilingMs = assertReleaseCeiling(options.releaseCeilingMs ?? 0)
  }

  /** Is a statement still running on the driver (even if its caller was already rejected)? */
  get busy(): boolean {
    return this.#running.size > 0
  }

  /**
   * Start following a statement that is about to be sent; its server limit may be known only
   * later ({@link RunningStatement.limitKnown}).
   *
   * @param limitMs - the time limit the server is known to stop it by, when already known.
   */
  open(limitMs?: number): RunningStatement {
    const entry: Followed = { limitMs: usableLimit(limitMs), knownAt: Date.now(), tracked: false }
    return {
      track: <T>(statement: Promise<T>): Promise<T> => {
        if (entry.tracked) return statement
        entry.tracked = true
        this.#running.add(entry)
        this.#latest = entry
        void statement.then(
          () => this.#settled(entry),
          () => this.#settled(entry),
        )
        this.#arm()
        return statement
      },
      limitKnown: (known: number): void => {
        entry.limitMs = usableLimit(known)
        entry.knownAt = Date.now()
        this.#arm()
      },
    }
  }

  /**
   * Remember `statement` until it settles; returns it unchanged.
   *
   * @param limitMs - the time limit the server is known to stop this statement by; `undefined`
   *   when none is known (then the place is held until the statement ends).
   */
  track<T>(statement: Promise<T>, limitMs?: number): Promise<T> {
    return this.open(limitMs).track(statement)
  }

  /**
   * Run `release` now when no statement is running, else once every running one has settled, or
   * at the ceiling (see the class notes), after `onOverdue` closed the connection by force. Never
   * throws and never leaves a rejected promise: a failure in either callback is reported.
   */
  whenIdle(release: () => void, onOverdue?: () => void): void {
    // One release per session: a second call while one waits would release it twice.
    if (this.#waiting !== undefined) {
      this.#report('A database connection was released twice; the second release was ignored.')
      return
    }
    if (this.#running.size === 0) {
      this.#safely(release)
      return
    }
    const waiting: Waiting = {
      release,
      onOverdue,
      done: false,
      ceiling: undefined,
      absolute: undefined,
    }
    this.#waiting = waiting
    if (this.#releaseCeilingMs > 0) {
      waiting.absolute = setTimeout(
        () =>
          this.#overdue(
            waiting,
            'A released connection waited longer than its release ceiling for a statement; it was closed and its pool place given back.',
          ),
        this.#releaseCeilingMs,
      )
      waiting.absolute.unref()
    }
    this.#arm()
  }

  /**
   * The server limit of the most recently tracked statement became known after it was tracked
   * (the driver had to read the session's own limit first): set the ceiling now if a release is
   * waiting. A driver that may run several statements on one session should use
   * {@link open} and the statement's own {@link RunningStatement.limitKnown}.
   */
  limitKnown(limitMs: number): void {
    const latest = this.#latest
    if (latest === undefined || !this.#running.has(latest)) return
    latest.limitMs = usableLimit(limitMs)
    latest.knownAt = Date.now()
    this.#arm()
  }

  #settled(entry: Followed): void {
    this.#running.delete(entry)
    const waiting = this.#waiting
    if (waiting === undefined) return
    if (this.#running.size > 0) {
      // The statement with the latest limit may have gone: the ceiling can only come earlier.
      this.#arm()
      return
    }
    this.#finish(waiting)
    if (waiting.done) return
    waiting.done = true
    this.#safely(waiting.release)
  }

  /**
   * (Re)set the ceiling of the waiting release: the latest limit of the running statements plus
   * the cancel time and the grace. None while one of them has no known limit.
   *
   * A session runs its statements one after another, so a statement queued behind another starts
   * on the server only once that one ended: the limits are chained in the order the statements
   * were sent, each counted from when it became known at the earliest.
   */
  #arm(): void {
    const waiting = this.#waiting
    if (waiting === undefined || waiting.done) return
    if (waiting.ceiling !== undefined) clearTimeout(waiting.ceiling)
    waiting.ceiling = undefined
    let ends = 0
    for (const entry of this.#running) {
      if (entry.limitMs === undefined) return
      ends = Math.max(ends, entry.knownAt) + entry.limitMs
    }
    const deadline = ends + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS
    waiting.ceiling = setTimeout(
      () =>
        this.#overdue(
          waiting,
          'A cancelled statement did not end within its time limit; its connection was closed and its pool place given back.',
        ),
      // At most a few running statements of at most a day each: within a timer's range.
      Math.min(MAX_TIMER_MS, Math.max(0, deadline - Date.now())),
    )
    // Never keeps a process alive on its own.
    waiting.ceiling.unref()
  }

  #overdue(waiting: Waiting, message: string): void {
    if (waiting.done) return
    waiting.done = true
    this.#finish(waiting)
    this.#report(message)
    this.#safely(() => waiting.onOverdue?.())
    this.#safely(waiting.release)
  }

  #finish(waiting: Waiting): void {
    if (waiting.ceiling !== undefined) clearTimeout(waiting.ceiling)
    if (waiting.absolute !== undefined) clearTimeout(waiting.absolute)
    if (this.#waiting === waiting) this.#waiting = undefined
  }

  #safely(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      this.#report('Releasing a database connection failed.', error)
    }
  }
}

/**
 * Wait for `work` to settle, but at most `ms`; on timeout `onTimeout` runs (close what the work
 * opened) and the wait ends. Never rejects: the work's own failure is ignored too.
 *
 * @example
 * await settleWithin(killQuery(), 5_000, () => killer?.destroy())
 */
export function settleWithin(
  work: Promise<unknown>,
  ms: number,
  onTimeout: () => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        onTimeout()
      } catch (error) {
        reportDriverProblem('Closing a database connection by force failed.', error)
      } finally {
        resolve()
      }
    }, ms)
    work.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

/**
 * Run a statement that `signal` may cancel. Refuses to send it when the signal already fired;
 * otherwise races it against the signal and calls `onAbort` (poison the session, queue the server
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
 * sent unencrypted, so the PostgreSQL driver only uses it when the pool itself doesn't use TLS to
 * another machine (see `pg-driver.ts`). Bounded by {@link CANCEL_TIMEOUT_MS}; never rejects.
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
