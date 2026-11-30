/**
 * `schedule:work`: tick once a minute in this process (development, containers without cron).
 *
 * Each tick is Laravel's `schedule:run` for that minute and runs **independently**: a tick whose
 * tasks take five minutes never delays the next minutes' ticks (`withoutOverlapping()` is how a
 * task says "not two at once"). Like Laravel's `schedule:work`, the first tick is at the next
 * minute boundary, not at start-up.
 *
 * Stopping is graceful: {@link ScheduleWorker.stop} starts no new tick, and {@link ScheduleWorker.run}
 * resolves once every running tick has finished (each task bounded by its own `.timeout()`).
 *
 * @module
 */
import type { Logger } from '../contracts/logger.ts'
import { type Clock, systemClock } from '../core/clock.ts'
import type { ScheduleRunReport, Scheduler } from './scheduler.ts'
import { floorMinute, MINUTE_MS } from './zoned.ts'

/**
 * Wait `ms`, or less when `signal` aborts. The real one uses `setTimeout`; tests move a test
 * clock instead.
 */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

/** The real {@link Sleep}. */
export const realSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

/** Options for {@link ScheduleWorker}. */
export interface ScheduleWorkerOptions {
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly clock?: Clock
  readonly sleep?: Sleep
  /** Called after each tick finishes (the command prints a line). */
  readonly onTick?: (report: ScheduleRunReport) => void
  /** Stop after this many ticks (tests). */
  readonly maxTicks?: number
}

/** How a worker run ended. */
export interface ScheduleWorkerSummary {
  readonly ticks: number
  readonly failed: number
}

/**
 * Runs the scheduler every minute until stopped.
 *
 * @example
 * const worker = new ScheduleWorker({ scheduler, logger })
 * process.once('SIGTERM', () => worker.stop())
 * await worker.run()
 */
export class ScheduleWorker {
  readonly #scheduler: Scheduler
  readonly #log: Logger
  readonly #clock: Clock
  readonly #sleep: Sleep
  readonly #onTick: ((report: ScheduleRunReport) => void) | undefined
  readonly #maxTicks: number
  readonly #stop = new AbortController()
  readonly #ticks = new Set<Promise<void>>()
  #started = 0
  #failed = 0

  constructor(options: ScheduleWorkerOptions) {
    this.#scheduler = options.scheduler
    this.#log = options.logger.child({ module: 'schedule' })
    this.#clock = options.clock ?? systemClock
    this.#sleep = options.sleep ?? realSleep
    this.#onTick = options.onTick
    this.#maxTicks = options.maxTicks ?? Number.POSITIVE_INFINITY
  }

  /** Whether {@link stop} was called. */
  get stopping(): boolean {
    return this.#stop.signal.aborted
  }

  /** Start no new tick; {@link run} resolves once the running ones finish. Idempotent. */
  stop(): void {
    if (this.#stop.signal.aborted) return
    this.#log.info('Scheduler worker stopping: waiting for running tasks', {
      running: this.#scheduler.running,
    })
    this.#stop.abort()
  }

  /**
   * Tick every minute until stopped; resolves after the drain.
   *
   * @example
   * const { ticks } = await worker.run()
   */
  async run(): Promise<ScheduleWorkerSummary> {
    this.#log.info('Scheduler worker started', { tasks: this.#scheduler.tasks.length })
    let last = floorMinute(this.#clock.now())
    while (!this.#stop.signal.aborted && this.#started < this.#maxTicks) {
      const now = this.#clock.now()
      const next = floorMinute(now) + MINUTE_MS
      await this.#sleep(next - now, this.#stop.signal)
      if (this.#stop.signal.aborted) break
      const minute = floorMinute(this.#clock.now())
      // A sleep that woke early (or a clock set back) never runs a minute twice.
      if (minute <= last) continue
      if (minute > last + MINUTE_MS)
        this.#log.warn('Scheduler worker skipped minutes (the process was paused or busy)', {
          skipped: (minute - last) / MINUTE_MS - 1,
        })
      last = minute
      this.#tick(minute)
    }
    while (this.#ticks.size > 0) await Promise.allSettled([...this.#ticks])
    // The process exits after this: a stuck callback dies with it, so its lock is released.
    await this.#scheduler.drain({ abandon: true })
    this.#log.info('Scheduler worker stopped', { ticks: this.#started, failed: this.#failed })
    return { ticks: this.#started, failed: this.#failed }
  }

  #tick(minute: number): void {
    this.#started++
    const tick = this.#scheduler
      .runDue(minute)
      .then((report) => {
        this.#failed += report.results.filter((result) => result.status === 'failed').length
        this.#onTick?.(report)
      })
      .catch((error: unknown) => {
        // runDue doesn't reject for a task's failure; this is a bug or a broken store.
        this.#failed++
        this.#log.error('A scheduler tick failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    this.#ticks.add(tick)
    void tick.finally(() => this.#ticks.delete(tick))
  }
}
