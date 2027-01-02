/**
 * The scheduler: decides which tasks are due in a minute, checks their conditions and locks, runs
 * them, runs their hooks, and logs what happened. `schedule:run` calls {@link Scheduler.runDue}
 * once; `schedule:work` calls it every minute; `schedule:test` calls {@link Scheduler.runNow}.
 *
 * **Order inside one minute** (Laravel's): due tasks run one after another, in declaration order;
 * a `runInBackground()` task is started and the next one begins at once. `runDue` resolves when
 * every task it started has finished, so locks are released and hooks have run before
 * `schedule:run` exits.
 *
 * **Gates, in order:** environment → maintenance mode → `when`/`skip` → the `onOneServer` minute
 * lock → the `withoutOverlapping` lock. A lock store that fails makes *that* task fail
 * (`schedule_locks_unavailable`): a task that promised a lock never runs without one.
 *
 * @module
 */
import { performance } from 'node:perf_hooks'
import type { LogFields, Logger } from '../contracts/logger.ts'
import type { TenantDirectory } from '../contracts/tenant-directory.ts'
import { type Clock, systemClock } from '../core/clock.ts'
import { TenantDirectoryToken } from '../core/tokens.ts'
import { runWithTenant } from '../database/orm/tenancy.ts'
import { tenantColumn } from '../database/orm/tenancy-reads.ts'
import { readMaintenance } from '../maintenance/state.ts'
import { scheduleText } from './catalog.ts'
import { isDue, nextRun } from './due.ts'
import { sweepTenants, type TenantRunResult } from './each-tenant.ts'
import { ScheduleError } from './errors.ts'
import { lockOwner, type ScheduleLockStore } from './locks.ts'
import {
  DEFAULT_KILL_GRACE_MS,
  type ProcessResult,
  type ProcessSpec,
  runInProcess,
  runProcess,
} from './runner.ts'
import type { Schedule } from './schedule.ts'
import {
  ONE_SERVER_SECONDS,
  type ScheduleApp,
  type ScheduledTask,
  type TaskHook,
  type TaskOutcome,
  type TenantSweepSummary,
} from './task.ts'
import { floorMinute, wallTime } from './zoned.ts'

/**
 * How `command()` tasks start `node strut <name> …`: the program and the arguments before the
 * command's name. The console passes the `node strut` it is running in.
 *
 * @example
 * const launcher: CommandLauncher = { file: process.execPath, args: ['/srv/app/strut.js'] }
 */
export interface CommandLauncher {
  readonly file: string
  readonly args: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

/** Why a due task didn't run. */
export type SkipReason =
  | 'environment'
  | 'maintenance'
  | 'condition'
  | 'overlapping'
  | 'other_server'

/**
 * What happened to one due task.
 *
 * @example
 * const result: TaskRunResult = { id: 'schedule:backup', task: 'node strut backup', status: 'success', outcome }
 */
export interface TaskRunResult {
  readonly id: string
  readonly task: string
  readonly status: 'success' | 'failed' | 'skipped'
  readonly reason?: SkipReason
  readonly outcome?: TaskOutcome
}

/**
 * One minute's run.
 *
 * @example
 * report.results.filter((r) => r.status === 'failed')
 */
export interface ScheduleRunReport {
  /** The minute (epoch ms, floored). */
  readonly minute: number
  readonly results: readonly TaskRunResult[]
}

/** Options for {@link Scheduler}. */
export interface SchedulerOptions {
  readonly app: ScheduleApp
  readonly schedule: Schedule
  readonly logger: Logger
  readonly clock?: Clock
  /** The lock store, resolved on first use (a throw makes lock tasks fail, not the run). */
  readonly locks?: () => ScheduleLockStore
  /** How `command()` tasks start the CLI. Without it they fail with `schedule_no_cli`. */
  readonly launcher?: CommandLauncher
  /** Whether the app is in maintenance mode (default: `storage/framework/down` exists). */
  readonly isDown?: () => boolean
  /** SIGTERM → SIGKILL grace for timed-out child processes (default 10 s). */
  readonly killGraceMs?: number
  /**
   * How long {@link Scheduler.drain} waits for a timed-out callback that ignores its signal
   * (default 10 s). Its overlap lock stays held until it settles or expires.
   */
  readonly stuckGraceMs?: number
}

/** Bytes of output a failure log record carries. */
const LOGGED_OUTPUT_BYTES = 4096

/** The longest error message kept in an outcome. */
const MAX_MESSAGE = 2000

/** Failed tenant ids named in an outcome message (the summary has them all). */
const MESSAGE_TENANTS = 20

/** Failed tenant ids carried by the "Scheduled task failed" log record. */
const LOGGED_TENANTS = 50

/**
 * Runs a built schedule.
 *
 * @example
 * const scheduler = new Scheduler({ app, schedule, logger })
 * const report = await scheduler.runDue(Date.now())
 */
export class Scheduler {
  readonly #app: ScheduleApp
  readonly #schedule: Schedule
  readonly #log: Logger
  readonly #clock: Clock
  readonly #locksFactory: (() => ScheduleLockStore) | undefined
  #locks: ScheduleLockStore | undefined
  readonly #launcher: CommandLauncher | undefined
  readonly #isDown: () => boolean
  readonly #killGraceMs: number
  readonly #stuckGraceMs: number
  /** Runs started by this scheduler that haven't finished (background tasks included). */
  readonly #running = new Set<Promise<unknown>>()
  /**
   * Timed-out callbacks still holding their overlap lock: the promise that releases it once the
   * callback settles, and the release itself (for {@link Scheduler.drain} with `abandon`).
   */
  readonly #lingering = new Map<
    Promise<void>,
    { readonly task: ScheduledTask; release(): Promise<void> }
  >()

  constructor(options: SchedulerOptions) {
    this.#app = options.app
    this.#schedule = options.schedule
    this.#log = options.logger.child({ module: 'schedule' })
    this.#clock = options.clock ?? systemClock
    this.#locksFactory = options.locks
    this.#launcher = options.launcher
    this.#isDown =
      options.isDown ?? ((): boolean => readMaintenance(options.app.basePath) !== undefined)
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.#stuckGraceMs = options.stuckGraceMs ?? 10_000
  }

  /** Every task, in declaration order. */
  get tasks(): readonly ScheduledTask[] {
    return this.#schedule.tasks
  }

  /**
   * The tasks whose frequency (and wall-clock windows) say "due" in the minute of `instant`.
   * Conditions, environments, maintenance and locks are checked when they run.
   *
   * @example
   * scheduler.dueTasks(Date.now()).map((task) => task.label)
   */
  dueTasks(instant: number): ScheduledTask[] {
    const minute = floorMinute(instant)
    return this.#schedule.tasks.filter(
      (task) =>
        isDue(task.cronExpression, task.timeZone, minute) &&
        task.acceptsWall(wallTime(minute, task.timeZone)),
    )
  }

  /**
   * The next time a task is due after `after` (frequency and windows only), or `undefined`.
   *
   * @example
   * new Date(scheduler.nextRun(task, Date.now()) ?? 0).toISOString()
   */
  nextRun(task: ScheduledTask, after: number): number | undefined {
    return nextRun(task.cronExpression, task.timeZone, after, (wall) => task.acceptsWall(wall))
  }

  /**
   * Run every task due in the minute of `instant`; resolves when all of them (background ones
   * included) have finished. Never rejects for a task's failure.
   *
   * @example
   * const report = await scheduler.runDue(clock.now())
   */
  async runDue(instant: number): Promise<ScheduleRunReport> {
    const minute = floorMinute(instant)
    const due = this.dueTasks(minute)
    if (due.some((task) => task.oneServer || task.overlapMinutes !== undefined)) await this.#prune()
    const slots: Promise<TaskRunResult>[] = []
    for (const task of due) {
      const run = this.#track(this.#gateAndRun(task, minute))
      slots.push(run)
      if (!task.background) await run
    }
    const results = await Promise.all(slots)
    if (due.length === 0) this.#log.debug('No scheduled tasks are due', { minute: iso(minute) })
    return { minute, results }
  }

  /**
   * Run one task now (`schedule:test`): its frequency, conditions, environments and maintenance
   * mode are ignored; `withoutOverlapping` still holds (never two copies).
   *
   * @example
   * await scheduler.runNow(task)
   */
  runNow(task: ScheduledTask): Promise<TaskRunResult> {
    return this.#track(this.#run(task, floorMinute(this.#clock.now()), { oneServer: false }))
  }

  /**
   * Wait for every run this scheduler started, and (up to the stuck grace) for timed-out
   * callbacks to settle and release their locks.
   *
   * With `abandon` (the process is about to exit, so a stuck callback dies with it), the overlap
   * locks of callbacks still stuck after the grace are released and a warning is logged;
   * without it they stay held until the callback settles or the lock expires.
   *
   * @example
   * await scheduler.drain({ abandon: true }) // before exiting
   */
  async drain(options: { readonly abandon?: boolean } = {}): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running])
    if (this.#lingering.size === 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled([...this.#lingering.keys()]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.#stuckGraceMs)
      }),
    ])
    clearTimeout(timer)
    if (options.abandon !== true) return
    for (const [pending, stuck] of [...this.#lingering]) {
      this.#lingering.delete(pending)
      this.#log.warn(
        'A timed-out scheduled task ignored its signal; its lock is released as the process exits',
        { ...stuck.task.logFields() },
      )
      await stuck.release()
    }
  }

  /** How many runs are in flight. */
  get running(): number {
    return this.#running.size
  }

  // -------------------------------------------------------------------------------------------

  #track<TResult>(run: Promise<TResult>): Promise<TResult> {
    this.#running.add(run)
    void run.finally(() => this.#running.delete(run)).catch(() => undefined)
    return run
  }

  async #gateAndRun(task: ScheduledTask, minute: number): Promise<TaskRunResult> {
    if (!task.runsIn(this.#app.environment)) return this.#skipped(task, 'environment', 'debug')
    if (!task.runsInMaintenance && this.#isDown()) return this.#skipped(task, 'maintenance', 'info')
    if (task.hasConditions) {
      let allowed: boolean
      try {
        allowed = await task.conditionsAllow(this.#app)
      } catch (error) {
        return this.#failedBeforeRun(
          task,
          'schedule_task_failed',
          `A when()/skip() condition threw: ${message(error)}`,
        )
      }
      if (!allowed) return this.#skipped(task, 'condition', 'debug')
    }
    return this.#run(task, minute, { oneServer: task.oneServer })
  }

  async #run(
    task: ScheduledTask,
    minute: number,
    options: { readonly oneServer: boolean },
  ): Promise<TaskRunResult> {
    const owner = lockOwner()
    const overlap = task.overlapMinutes
    let overlapHeld = false
    try {
      if (options.oneServer) {
        const store = this.#store()
        if (!(await store.acquire(`${task.id}@${iso(minute)}`, owner, ONE_SERVER_SECONDS)))
          return this.#skipped(task, 'other_server', 'info')
      }
      if (overlap !== undefined) {
        if (!(await this.#store().acquire(task.id, owner, overlap * 60)))
          return this.#skipped(task, 'overlapping', 'info')
        overlapHeld = true
      }
    } catch (error) {
      return this.#failedBeforeRun(
        task,
        'schedule_locks_unavailable',
        `The task's lock couldn't be taken: ${message(error)}`,
      )
    }
    const release = async (): Promise<void> => {
      if (!overlapHeld) return
      try {
        await this.#store().release(task.id, owner)
      } catch (error) {
        this.#log.warn('A scheduled task lock could not be released; it expires on its own', {
          ...task.logFields(),
          error: message(error),
        })
      }
    }
    let outcome: TaskOutcome
    let lingering = false
    try {
      await this.#hooks(task, task.hooks.before, undefined)
      this.#log.info('Scheduled task started', task.logFields())
      const performed = await this.#perform(task)
      outcome = performed.outcome
      const settled = performed.settled
      if (outcome.code === 'schedule_task_timeout' && settled !== undefined) {
        // The callback ignored its signal: keep the lock until it really stops (or expires).
        lingering = true
        let released = false
        const once = async (): Promise<void> => {
          if (released) return
          released = true
          await release()
        }
        const pending: Promise<void> = settled.then(once)
        this.#lingering.set(pending, { task, release: once })
        void pending.finally(() => this.#lingering.delete(pending))
      }
    } catch (error) {
      // Nothing above should throw; if something does, the lock must not stay held for a day.
      outcome = {
        status: 'failed',
        durationMs: 0,
        code: 'schedule_task_failed',
        message: `The scheduler failed while running the task: ${message(error)}`,
      }
    } finally {
      if (!lingering) await release()
    }
    this.#report(task, outcome)
    await this.#hooks(task, task.hooks.after, outcome)
    await this.#hooks(
      task,
      outcome.status === 'success' ? task.hooks.onSuccess : task.hooks.onFailure,
      outcome,
    )
    return { id: task.id, task: task.label, status: outcome.status, outcome }
  }

  async #perform(task: ScheduledTask): Promise<Performed> {
    return task.runsEachTenant ? this.#performEachTenant(task) : this.#performOnce(task, undefined)
  }

  /**
   * An `eachTenant()` task (RFC-0049): once in a single-tenant app; otherwise one run per tenant
   * of the directory, each inside that tenant. Never throws.
   */
  async #performEachTenant(task: ScheduledTask): Promise<Performed> {
    const started = performance.now()
    const elapsed = (): number => Math.round(performance.now() - started)
    let tenancy: boolean
    try {
      tenancy = tenantColumn() !== undefined
    } catch (error) {
      // `tenancy_unknown`: never guess "single-tenant" and run unscoped (fail closed).
      return {
        outcome: failedOutcome(errorCodeOf(error) ?? 'schedule_task_failed', message(error)),
      }
    }
    if (!tenancy) {
      this.#log.debug('Single-tenant app: an eachTenant() task runs once', task.logFields())
      return this.#performOnce(task, undefined)
    }
    const container = this.#app.container
    const name = task.label
    if (!container.has(TenantDirectoryToken))
      return {
        outcome: failedOutcome(
          'schedule_tenant_directory_missing',
          withHint(
            scheduleText('schedule.error.schedule_tenant_directory_missing', { task: name }),
            scheduleText('schedule.hint.schedule_tenant_directory_missing'),
          ),
        ),
      }
    let directory: TenantDirectory
    try {
      directory = container.make(TenantDirectoryToken)
    } catch (error) {
      const unavailable = scheduleText('schedule.detail.directory_unavailable', {
        message: message(error),
      })
      const none = { visited: 0, succeeded: 0, failed: [], skipped: [], complete: false }
      return { outcome: sweepOutcome(task, none, unavailable, elapsed()) }
    }
    // sweepTenants never throws: tenant failures and directory failures come back in the result.
    const sweep = await sweepTenants(directory, (tenant) => this.#runTenant(task, tenant))
    return { outcome: sweepOutcome(task, sweep.summary, sweep.directoryError, elapsed()) }
  }

  /**
   * One tenant's run of an `eachTenant()` task: its tenant lock (with `withoutOverlapping()`),
   * the run inside the tenant, and its log line. Never throws.
   */
  async #runTenant(task: ScheduledTask, tenant: string): Promise<TenantRunResult> {
    const fields = { ...task.logFields(), tenant }
    const overlap = task.overlapMinutes
    const key = `${task.id}:tenant:${tenant}`
    const owner = lockOwner()
    if (overlap !== undefined) {
      try {
        if (!(await this.#store().acquire(key, owner, overlap * 60))) {
          // Its previous run (a timed-out callback that ignored its signal) still holds the lock.
          this.#log.warn('Scheduled tenant run skipped', { ...fields, reason: 'overlapping' })
          return { status: 'skipped' }
        }
      } catch (error) {
        const text = `The tenant's lock couldn't be taken: ${message(error)}`
        this.#log.error('Scheduled tenant run failed', {
          ...fields,
          code: 'schedule_locks_unavailable',
          message: text,
        })
        return { status: 'failed', code: 'schedule_locks_unavailable', message: text }
      }
    }
    const release = async (): Promise<void> => {
      if (overlap === undefined) return
      try {
        await this.#store().release(key, owner)
      } catch (error) {
        this.#log.warn('A scheduled tenant lock could not be released; it expires on its own', {
          ...fields,
          error: message(error),
        })
      }
    }
    const performed = await this.#performOnce(task, tenant)
    const { outcome, settled } = performed
    if (
      outcome.code === 'schedule_task_timeout' &&
      settled !== undefined &&
      overlap !== undefined
    ) {
      // Keep only this tenant's lock until the stuck callback stops (or the lock expires), so the
      // next sweep skips this tenant and runs every other one.
      let released = false
      const once = async (): Promise<void> => {
        if (released) return
        released = true
        await release()
      }
      const pending: Promise<void> = settled.then(once)
      this.#lingering.set(pending, { task, release: once })
      void pending.finally(() => this.#lingering.delete(pending))
    } else await release()
    const output = outcome.output ?? ''
    if (outcome.status === 'success') {
      this.#log.debug('Scheduled tenant run finished', {
        ...fields,
        durationMs: outcome.durationMs,
        ...(task.logsOutput && output !== '' ? { output } : {}),
      })
      return { status: 'success' }
    }
    const code = outcome.code ?? 'schedule_task_failed'
    const text = outcome.message ?? 'The run failed.'
    this.#log.error('Scheduled tenant run failed', {
      ...fields,
      durationMs: outcome.durationMs,
      code,
      message: text,
      ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      ...(task.logsOutput && output !== '' ? { output } : {}),
    })
    return { status: 'failed', code, message: text }
  }

  /** One run of the task's work, inside `tenant` when one is given. Never throws. */
  async #performOnce(task: ScheduledTask, tenant: string | undefined): Promise<Performed> {
    const started = performance.now()
    const elapsed = (): number => Math.round(performance.now() - started)
    const timeoutMs = task.timeoutSeconds === undefined ? undefined : task.timeoutSeconds * 1000
    if (task.kind === 'command' || task.kind === 'exec') {
      const spec = this.#processSpec(task, tenant)
      if (spec instanceof ScheduleError)
        return {
          outcome: { status: 'failed', durationMs: 0, code: spec.code, message: spec.message },
        }
      const result = await runProcess(spec, {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        graceMs: this.#killGraceMs,
        ...(task.output === undefined ? {} : { output: task.output }),
        captureBytes: LOGGED_OUTPUT_BYTES,
      })
      if (result.outputError !== undefined)
        this.#log.warn('Scheduled task output file not written', {
          ...task.logFields(),
          code: result.outputError.code,
          message: result.outputError.message,
        })
      return { outcome: processOutcome(result, elapsed(), task) }
    }
    const log = this.#log.child(
      tenant === undefined ? { task: task.label } : { task: task.label, tenant },
    )
    // Inside the tenant when there is one: every statement of the run is scoped (and RLS-bound),
    // and a dispatched job records the tenant, so the worker runs it there too.
    const inTenant = <TResult>(work: () => TResult): TResult =>
      tenant === undefined ? work() : runWithTenant(tenant, work)
    const result = await runInProcess((signal) => {
      if (task.kind === 'job') {
        const job = task.dispatchable
        return job === undefined ? undefined : this.#app.run(() => inTenant(() => job.dispatch()))
      }
      const callback = task.callback
      return callback === undefined
        ? undefined
        : this.#app.run(() =>
            inTenant(() =>
              callback({
                app: this.#app,
                signal,
                log,
                ...(tenant === undefined ? {} : { tenant }),
              }),
            ),
          )
    }, timeoutMs)
    if (result.ok) return { outcome: { status: 'success', durationMs: elapsed() } }
    if (result.timedOut)
      return {
        outcome: {
          status: 'failed',
          durationMs: elapsed(),
          code: 'schedule_task_timeout',
          message: `The task ran longer than its ${task.timeoutSeconds ?? 0}s timeout.`,
        },
        settled: result.settled,
      }
    return {
      outcome: {
        status: 'failed',
        durationMs: elapsed(),
        code: errorCodeOf(result.error) ?? 'schedule_task_failed',
        message: message(result.error),
      },
    }
  }

  #processSpec(task: ScheduledTask, tenant: string | undefined): ProcessSpec | ScheduleError {
    const cwd = this.#app.basePath
    if (task.kind === 'exec') return { file: task.target, args: task.args, cwd }
    const launcher = this.#launcher
    if (launcher === undefined)
      return new ScheduleError(
        'schedule_no_cli',
        `"${task.label}" can't start: this scheduler doesn't know how to run node strut.`,
        'Run the schedule through node strut schedule:run / schedule:work, which pass the CLI.',
      )
    return {
      file: launcher.file,
      // eachTenant(): the tenant as one argument (validated as a UUID by the sweep), never through
      // a shell, so it can't add flags of its own.
      args: [
        ...launcher.args,
        task.target,
        ...task.args,
        ...(tenant === undefined ? [] : [`--tenant=${tenant}`]),
      ],
      cwd,
      ...(launcher.env === undefined ? {} : { env: launcher.env }),
    }
  }

  #store(): ScheduleLockStore {
    if (this.#locks !== undefined) return this.#locks
    if (this.#locksFactory === undefined)
      throw new ScheduleError(
        'schedule_locks_unavailable',
        'No lock store is configured.',
        'Run node strut schedule:table && node strut migrate, or bind ScheduleLockStoreToken.',
      )
    this.#locks = this.#locksFactory()
    return this.#locks
  }

  async #prune(): Promise<void> {
    try {
      const store = this.#store()
      const removed = (await store.prune?.()) ?? 0
      if (removed > 0) this.#log.debug('Expired scheduler locks removed', { removed })
    } catch (error) {
      // The tasks that need the store report it; pruning is housekeeping.
      this.#log.debug('Expired scheduler locks could not be pruned', { error: message(error) })
    }
  }

  async #hooks(
    task: ScheduledTask,
    hooks: readonly TaskHook[],
    outcome: TaskOutcome | undefined,
  ): Promise<void> {
    for (const hook of hooks) {
      try {
        await this.#app.run(() => hook(outcome === undefined ? { task } : { task, outcome }))
      } catch (error) {
        this.#log.error('A scheduled task hook threw; the task outcome stands', {
          ...task.logFields(),
          error: message(error),
        })
      }
    }
  }

  /**
   * Log the outcome. A child's output is free text that core redaction (by field name) can't
   * see, and it may quote a connection URL or a token, so it reaches the logs only when the task
   * opted in with `.logOutput()`; otherwise only its size is logged.
   */
  #report(task: ScheduledTask, outcome: TaskOutcome): void {
    const output = outcome.output ?? ''
    const fields: LogFields = {
      ...task.logFields(),
      durationMs: outcome.durationMs,
      ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      ...(output === '' ? {} : { outputBytes: Buffer.byteLength(output) }),
      ...(outcome.tenants === undefined ? {} : { tenants: sweepCounts(outcome.tenants) }),
    }
    if (outcome.status === 'success') {
      this.#log.info('Scheduled task finished', fields)
      if (task.logsOutput && output !== '')
        this.#log.debug('Scheduled task output', { ...task.logFields(), output })
      return
    }
    this.#log.error('Scheduled task failed', {
      ...fields,
      code: outcome.code,
      message: outcome.message,
      ...(outcome.tenants === undefined || outcome.tenants.failed.length === 0
        ? {}
        : {
            failedTenants: outcome.tenants.failed
              .slice(0, LOGGED_TENANTS)
              .map((failure) => failure.tenant),
          }),
      ...(task.logsOutput && output !== '' ? { output } : {}),
    })
  }

  #skipped(task: ScheduledTask, reason: SkipReason, level: 'debug' | 'info'): TaskRunResult {
    this.#log[level]('Scheduled task skipped', { ...task.logFields(), reason })
    return { id: task.id, task: task.label, status: 'skipped', reason }
  }

  async #failedBeforeRun(task: ScheduledTask, code: string, text: string): Promise<TaskRunResult> {
    const outcome: TaskOutcome = { status: 'failed', durationMs: 0, code, message: text }
    this.#report(task, outcome)
    await this.#hooks(task, task.hooks.onFailure, outcome)
    return { id: task.id, task: task.label, status: 'failed', outcome }
  }
}

/** What one run of a task's work produced; `settled` after a callback's timeout. */
interface Performed {
  readonly outcome: TaskOutcome
  readonly settled?: Promise<void>
}

function failedOutcome(code: string, text: string): TaskOutcome {
  return { status: 'failed', durationMs: 0, code, message: text }
}

function withHint(text: string, hint: string): string {
  return `${text}\n  → ${hint}`
}

/** The counts of a sweep, for log records (ids stay in the summary and `failedTenants`). */
function sweepCounts(summary: TenantSweepSummary): Record<string, number | boolean> {
  return {
    visited: summary.visited,
    succeeded: summary.succeeded,
    failed: summary.failed.length,
    skipped: summary.skipped.length,
    complete: summary.complete,
  }
}

/**
 * The outcome of a whole sweep: success only when the directory was read to the end and no
 * tenant failed (skipped tenants don't fail it: their previous run is still going).
 */
function sweepOutcome(
  task: ScheduledTask,
  summary: TenantSweepSummary,
  directoryError: string | undefined,
  durationMs: number,
): TaskOutcome {
  const base = { durationMs, tenants: summary }
  if (directoryError !== undefined)
    return {
      ...base,
      status: 'failed',
      code: 'schedule_tenant_directory_failed',
      message: withHint(
        scheduleText('schedule.error.schedule_tenant_directory_failed', {
          task: task.label,
          visited: summary.visited,
          detail: directoryError,
        }),
        scheduleText('schedule.hint.schedule_tenant_directory_failed'),
      ),
    }
  if (summary.failed.length === 0) return { ...base, status: 'success' }
  const named = summary.failed.slice(0, MESSAGE_TENANTS).map((failure) => failure.tenant)
  const more = summary.failed.length - named.length
  return {
    ...base,
    status: 'failed',
    code: 'schedule_tenant_runs_failed',
    message: withHint(
      scheduleText('schedule.error.schedule_tenant_runs_failed', {
        failed: summary.failed.length,
        visited: summary.visited,
        task: task.label,
        tenants: more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', '),
      }),
      scheduleText('schedule.hint.schedule_tenant_runs_failed'),
    ),
  }
}

function processOutcome(
  result: ProcessResult,
  durationMs: number,
  task: ScheduledTask,
): TaskOutcome {
  const base = { durationMs, exitCode: result.exitCode, output: result.output }
  if (result.error !== undefined)
    return {
      ...base,
      status: 'failed',
      code: 'schedule_task_failed',
      message: `${task.kind === 'command' ? 'node strut' : `"${task.target}"`} could not start (${result.error.code}): ${result.error.message}`,
    }
  if (result.timedOut)
    return {
      ...base,
      status: 'failed',
      code: 'schedule_task_timeout',
      message: `The task ran longer than its ${task.timeoutSeconds ?? 0}s timeout and was stopped.`,
    }
  if (result.exitCode === 0) return { ...base, status: 'success' }
  return {
    ...base,
    status: 'failed',
    code: 'schedule_task_failed',
    message:
      result.exitCode === null
        ? `The process was ended by ${result.signal ?? 'a signal'}.`
        : `The process exited with code ${result.exitCode}.`,
  }
}

function iso(minute: number): string {
  return new Date(minute).toISOString().slice(0, 16)
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined
}
