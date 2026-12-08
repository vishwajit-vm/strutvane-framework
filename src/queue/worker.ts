/**
 * The worker loop behind `node strut queue:work` (RFC-0006 §4).
 *
 * Each turn reserves the next job from the first queue (in priority order) that has one and lets
 * the manager run it. Between jobs the worker checks its stop conditions: a stop request
 * (SIGTERM/SIGINT through {@link Worker.stop}), `queue:restart`, the memory limit, `--max-jobs`,
 * `--max-time` and `--stop-when-empty`.
 *
 * **Graceful shutdown.** `stop()` never interrupts the running job: the worker stops reserving,
 * lets the current job finish, and returns. A job that is still running when the process is
 * killed is simply not acknowledged; its reservation runs out and another worker retries it.
 *
 * **A handler that outlives its timeout** can't be killed in JavaScript. The manager keeps the
 * job reserved while it waits a short grace for the handler to stop; if it doesn't, the job is
 * abandoned (still reserved, back after `retryAfter`) and the worker stops with
 * {@link WORKER_EXIT.timedOut}, so the command can end the process and the supervisor starts a
 * clean one.
 *
 * **A worker never dies of one bad turn.** An error while reserving or processing (a database
 * failover, a failed-store write) is reported and the worker backs off and carries on. The one
 * exception is a missing queue table: that never heals by waiting, so `run()` rejects with
 * `queue_tables_missing` and its fix (`queue:table`, then `migrate`) instead of looping.
 *
 * **`--max-time` holds while idle and resting too** (Laravel checks it in the idle loop): the limit
 * is checked at the top of every turn and again right before a job is reserved, and every wait
 * (the idle sleep, the `--rest` pause, the error back-off) is cut to the time that is left, so a
 * worker stops on time and never starts a job past the limit (acceptance G-04, H-06). A job that
 * is already running is allowed to finish, as in Laravel. The limit counts from {@link Worker.run},
 * that is once the app has booted, like Laravel's daemon start time: boot time is not work time.
 *
 * @module
 */
import type { Clock } from '../core/clock.ts'
import { systemClock } from '../core/clock.ts'
import { isMissingTableError, missingQueueTables, QueueError } from './errors.ts'
import { checkQueueName } from './job.ts'
import { checkTimeoutFits, type QueueManager } from './manager.ts'

/**
 * Exit codes, Laravel's where it has one.
 *
 * @example
 * process.exitCode = (await worker.run()).code
 */
export const WORKER_EXIT: Readonly<{
  readonly ok: 0
  readonly timedOut: 2
  readonly memory: 12
}> = Object.freeze({ ok: 0, timedOut: 2, memory: 12 })

/**
 * Why a worker stopped.
 *
 * @example
 * const reason: WorkerStopReason = 'empty'
 */
export type WorkerStopReason =
  | 'stopped'
  | 'restart'
  | 'memory'
  | 'max-jobs'
  | 'max-time'
  | 'empty'
  | 'timed-out'

/**
 * Worker options (the `queue:work` flags).
 *
 * @example
 * new Worker(manager, { connection: 'database', queues: ['high', 'default'], sleep: 3 })
 */
export interface WorkerOptions {
  readonly connection?: string
  /** Queues in priority order. Default: the connection's default queue. */
  readonly queues?: readonly string[]
  /** Seconds to sleep when every queue is empty (at least 1). Default 3. */
  readonly sleep?: number
  /**
   * Override every job's timeout, in seconds: at least 1, and at most the connection's
   * retryAfter minus the reservation margin (5 s).
   */
  readonly timeout?: number
  /**
   * Stop between jobs once the resident set exceeds this many megabytes. Default 512: Laravel's
   * 128 is below what a booted Node app with its database driver already uses.
   */
  readonly memory?: number
  /** Stop after this many jobs (0: no limit). */
  readonly maxJobs?: number
  /** Stop after this many seconds (0: no limit). */
  readonly maxTime?: number
  /** Stop when every queue is empty instead of sleeping. */
  readonly stopWhenEmpty?: boolean
  /** Seconds to rest between jobs. Default 0. */
  readonly rest?: number
  /** Milliseconds a timed-out handler gets to stop before its job is abandoned. Default 5000. */
  readonly graceMs?: number
  /** Relay the outbox at least this often while busy, in milliseconds. Default 5000. */
  readonly relayEveryMs?: number
  readonly clock?: Clock
  /**
   * The `queue:restart` marker (whatever value it last wrote), or `undefined`. The worker reads it
   * when it starts and stops once it *changes*: comparing values, not clocks, works across
   * machines whose clocks disagree.
   */
  readonly restartSignal?: () => Promise<number | undefined>
  /** Resident set size in bytes (tests replace it). */
  readonly memoryUsage?: () => number
}

/**
 * What a finished run reports.
 *
 * @example
 * const { code, reason, processed } = await worker.run()
 */
export interface WorkerResult {
  readonly code: number
  readonly reason: WorkerStopReason
  /** Jobs taken from the queue (processed, released, failed, poisoned or abandoned). */
  readonly processed: number
}

function invalid(option: string, value: unknown, hint: string): QueueError {
  return new QueueError(
    'queue_invalid_option',
    `The worker's ${option} is invalid: ${String(value)}.`,
    hint,
  )
}

function wholeAtLeast(value: number | undefined, min: number, option: string): void {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value < min)
    throw invalid(option, value, `Use a whole number of at least ${min}.`)
}

/**
 * The queue worker.
 *
 * @example
 * const worker = new Worker(manager, { queues: ['default'] })
 * process.once('SIGTERM', () => worker.stop())
 * process.exitCode = (await worker.run()).code
 */
export class Worker {
  readonly #manager: QueueManager
  readonly #options: WorkerOptions
  readonly #clock: Clock
  readonly #connection: string
  readonly #queues: readonly string[]
  #stopRequested = false
  #wake: (() => void) | undefined

  constructor(manager: QueueManager, options: WorkerOptions = {}) {
    this.#manager = manager
    this.#options = options
    this.#clock = options.clock ?? systemClock
    const connection = manager.connection(options.connection)
    // Checked here, not in the loop: the loop survives errors by backing off, so a connection
    // that can never be worked would otherwise make the worker retry forever.
    if (connection.driver === undefined)
      throw new QueueError(
        'queue_invalid_option',
        `The "${connection.name}" connection runs jobs at dispatch; there is nothing to work.`,
        'Run the worker on a queued connection, such as database: node strut queue:work database.',
      )
    this.#connection = connection.name
    const queues = options.queues?.length ? options.queues : [connection.defaultQueue]
    this.#queues = Object.freeze(queues.map(checkQueueName))
    wholeAtLeast(options.sleep, 1, 'sleep')
    wholeAtLeast(options.memory, 1, 'memory')
    wholeAtLeast(options.maxJobs, 0, 'max-jobs')
    wholeAtLeast(options.maxTime, 0, 'max-time')
    wholeAtLeast(options.rest, 0, 'rest')
    wholeAtLeast(options.graceMs, 0, 'graceMs')
    wholeAtLeast(options.relayEveryMs, 0, 'relayEveryMs')
    if (options.timeout !== undefined) {
      wholeAtLeast(options.timeout, 1, 'timeout')
      checkTimeoutFits(options.timeout, connection.retryAfter, connection.name, '--timeout')
    }
  }

  /** The queues this worker reads, in priority order. */
  get queues(): readonly string[] {
    return this.#queues
  }

  /**
   * Ask the worker to stop after the current job (SIGTERM/SIGINT). Idempotent.
   *
   * @example
   * process.once('SIGTERM', () => worker.stop())
   */
  stop(): void {
    this.#stopRequested = true
    this.#wake?.()
  }

  /** Whether {@link Worker.stop} was called. */
  get stopping(): boolean {
    return this.#stopRequested
  }

  /**
   * Run until a stop condition holds.
   */
  async run(): Promise<WorkerResult> {
    const started = this.#clock.now()
    const memoryLimit = (this.#options.memory ?? 512) * 1024 * 1024
    const readMemory = this.#options.memoryUsage ?? ((): number => process.memoryUsage().rss)
    const maxJobs = this.#options.maxJobs ?? 0
    const maxTime = (this.#options.maxTime ?? 0) * 1000
    const sleepMs = (this.#options.sleep ?? 3) * 1000
    const restMs = (this.#options.rest ?? 0) * 1000
    const relayEveryMs = this.#options.relayEveryMs ?? 5000
    const processOptions = {
      ...(this.#options.timeout === undefined ? {} : { timeoutSeconds: this.#options.timeout }),
      ...(this.#options.graceMs === undefined ? {} : { graceMs: this.#options.graceMs }),
    }
    let processed = 0
    let lastRelay = started
    let failures = 0
    let idle = false
    const restartBaseline = await this.#readRestart()
    this.#manager.emit({
      type: 'queue.worker.started',
      connection: this.#connection,
      reason: this.#queues.join(','),
    })
    const finish = (reason: WorkerStopReason, code: number): WorkerResult => {
      this.#manager.emit({ type: 'queue.worker.stopping', connection: this.#connection, reason })
      return { code, reason, processed }
    }
    /** Milliseconds left before `--max-time`, or `Infinity` without one. */
    const timeLeft = (): number =>
      maxTime > 0 ? Math.max(0, maxTime - (this.#clock.now() - started)) : Number.POSITIVE_INFINITY
    for (;;) {
      if (this.#stopRequested) return finish('stopped', WORKER_EXIT.ok)
      if (timeLeft() === 0) return finish('max-time', WORKER_EXIT.ok)
      const restartAt = await this.#readRestart()
      if (restartAt !== undefined && restartAt !== restartBaseline)
        return finish('restart', WORKER_EXIT.ok)
      // Checked again after the restart read: that read goes to the cache store (a database or
      // Redis round trip that can be slow under load), and no job may start past the limit.
      if (this.#stopRequested) return finish('stopped', WORKER_EXIT.ok)
      if (timeLeft() === 0) return finish('max-time', WORKER_EXIT.ok)
      let result: Awaited<ReturnType<QueueManager['processNext']>>
      try {
        result = await this.#manager.processNext(this.#connection, this.#queues, processOptions)
        failures = 0
      } catch (error) {
        // A missing table is a setup step not done yet, not a bad turn: retrying can't fix it.
        if (isMissingTableError(error)) {
          this.#manager.emit({
            type: 'queue.worker.stopping',
            connection: this.#connection,
            reason: 'tables-missing',
          })
          throw missingQueueTables(this.#connection, error)
        }
        // A bad turn (database failover, a failed-store write that failed) never kills the
        // worker: report it, back off (longer each time, up to a minute) and carry on.
        failures++
        this.#manager.reportWorkerError(this.#connection, error)
        await this.#sleep(
          Math.min(timeLeft(), 60_000, Math.max(1000, sleepMs) * 2 ** Math.min(failures - 1, 6)),
        )
        continue
      }
      if (result === undefined) {
        // Idle: move due outbox rows to their queues first (RFC-0006 §8).
        lastRelay = this.#clock.now()
        if ((await this.#manager.relayOutbox()) > 0) continue
        if (this.#options.stopWhenEmpty === true) return finish('empty', WORKER_EXIT.ok)
        // Once per idle stretch (not every tick), so a dashboard can show "waiting" cheaply.
        if (!idle)
          this.#manager.emit({
            type: 'queue.worker.idle',
            connection: this.#connection,
            reason: this.#queues.join(','),
          })
        idle = true
        await this.#sleep(Math.min(sleepMs, timeLeft()))
        continue
      }
      idle = false
      processed++
      // Something of this job (its handler, or its failed() hook) is still running and can't be
      // stopped from here: end the process so the supervisor starts a clean one.
      if (result.outcome === 'abandoned' || result.stuck === true)
        return finish('timed-out', WORKER_EXIT.timedOut)
      if (readMemory() > memoryLimit) return finish('memory', WORKER_EXIT.memory)
      if (maxJobs > 0 && processed >= maxJobs) return finish('max-jobs', WORKER_EXIT.ok)
      if (timeLeft() === 0) return finish('max-time', WORKER_EXIT.ok)
      // Busy queues are never empty: relay the outbox on a timer too, so its rows don't starve.
      if (this.#clock.now() - lastRelay >= relayEveryMs) {
        lastRelay = this.#clock.now()
        await this.#manager.relayOutbox()
      }
      // The rest is cut to the time left, like the idle sleep: `--rest=60 --max-time=5` must not
      // run a minute late (the top of the next turn then stops the worker).
      if (restMs > 0) await this.#sleep(Math.min(restMs, timeLeft()))
    }
  }

  async #readRestart(): Promise<number | undefined> {
    try {
      return await this.#options.restartSignal?.()
    } catch (error) {
      // The cache being down must not stop the work; the next turn reads it again.
      this.#manager.reportWorkerError(this.#connection, error)
      return undefined
    }
  }

  /**
   * Sleep, but wake up at once when {@link Worker.stop} is called. Callers pass a time already cut
   * to what `--max-time` leaves; the timer is always cleared, whichever way the sleep ends, so a
   * stopped worker leaves no handle that keeps the process alive.
   */
  async #sleep(ms: number): Promise<void> {
    if (this.#stopRequested || ms <= 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms)
      function done(): void {
        clearTimeout(timer)
        resolve()
      }
      this.#wake = done
    })
    this.#wake = undefined
  }
}
