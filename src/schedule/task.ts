/**
 * One scheduled task and its fluent API: Laravel's `Event` (`->daily()->at('02:00')->onOneServer()`).
 *
 * A task is built in two phases. While the schedule definition runs, every method changes it and
 * validates at once (a bad time or cron expression fails naming the task). Then
 * {@link ScheduledTask.freeze} fixes the time zone, parses the expression and computes the lock
 * identity; after that the task is read-only, so nothing can change a task between the due-check
 * and the run.
 *
 * Frequency helpers edit single fields of a five-field cron expression, as Laravel's do, so they
 * compose: `.weekdays().at('08:00')` is `0 8 * * 1-5`.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { LogFields, Logger } from '../contracts/logger.ts'
import type { Container } from '../core/container.ts'
import { scheduleText } from './catalog.ts'
import { type CronExpression, parseCron } from './cron.ts'
import { ScheduleError } from './errors.ts'
import { assertTimeZone, daysInMonth, type WallTime } from './zoned.ts'

/**
 * What the scheduler needs from the application (`Application` has all of it).
 *
 * @example
 * const app: ScheduleApp = await loadApplication(root)
 */
export interface ScheduleApp {
  readonly basePath: string
  readonly container: Container
  /** `app.env` from config (after boot). */
  readonly environment: string
  /** A config value by dotted path. */
  config(path: string): unknown
  /** Run `work` as this app (facades, helpers and models find it). */
  run<TResult>(work: () => TResult): TResult
}

/**
 * What a `call()` task receives.
 *
 * @example
 * schedule.call('prune-temp', async ({ signal, log }) => { log.info('pruning'); … })
 */
export interface TaskContext {
  readonly app: ScheduleApp
  /** Aborted when the task's `.timeout()` passes: stop work and return. */
  readonly signal: AbortSignal
  /** The scheduler's logger, with the task's name (and, per tenant, the tenant id) bound. */
  readonly log: Logger
  /**
   * The tenant this run works in: set for {@link ScheduledTask.eachTenant} tasks in a tenancy
   * app (the run is already inside `runWithTenant(tenant, …)`), absent otherwise.
   */
  readonly tenant?: string
}

/** The body of a `call()` task. Its return value is ignored. */
export type TaskCallback = (context: TaskContext) => unknown

/**
 * Anything that can queue itself: the queue's `JobCall` (`PruneTokens.with({})`) fits, without the
 * scheduler importing queue code.
 *
 * @example
 * const job: DispatchableJob = { job: { name: 'prune-tokens' }, dispatch: async () => 'id' }
 */
export interface DispatchableJob {
  /** Push the job; resolves once it is queued (the job runs later, in a worker). */
  dispatch(): Promise<unknown>
  /** The job definition; its name labels the task. */
  readonly job?: { readonly name: string }
}

/** A `when()` / `skip()` condition. */
export type TaskCondition = boolean | ((app: ScheduleApp) => boolean | Promise<boolean>)

/** The kinds of task. */
export type TaskKind = 'command' | 'exec' | 'call' | 'job'

/**
 * How one run of a task ended.
 *
 * @example
 * const outcome: TaskOutcome = { status: 'success', durationMs: 120, exitCode: 0 }
 */
export interface TaskOutcome {
  readonly status: 'success' | 'failed'
  readonly durationMs: number
  /** Child processes: the exit code (`null` when killed by a signal). */
  readonly exitCode?: number | null
  /** Failures: a stable code (`schedule_task_timeout`, `schedule_task_failed`, an error's own code). */
  readonly code?: string
  /** Failures: what went wrong. */
  readonly message?: string
  /** Child processes: the last few KB of stdout and stderr together. */
  readonly output?: string
  /** {@link ScheduledTask.eachTenant} tasks in a tenancy app: what happened per tenant. */
  readonly tenants?: TenantSweepSummary
}

/**
 * One failed tenant run of an `eachTenant()` sweep.
 *
 * @example
 * const failure: TenantRunFailure = { tenant: '0193…', code: 'schedule_task_failed', message: 'The process exited with code 1.' }
 */
export interface TenantRunFailure {
  readonly tenant: string
  readonly code: string
  readonly message: string
}

/**
 * What one `eachTenant()` sweep did (RFC-0049 §2.1). Operators read it in `schedule:run --json`,
 * in hooks (`outcome.tenants`) and in the "Scheduled task finished/failed" log record.
 *
 * @example
 * if (outcome.tenants && outcome.tenants.failed.length > 0) alert(outcome.tenants.failed.map((f) => f.tenant))
 */
export interface TenantSweepSummary {
  /** Tenants the sweep started a run for. */
  readonly visited: number
  readonly succeeded: number
  /** Every failed tenant, with its error code and message. */
  readonly failed: readonly TenantRunFailure[]
  /** Tenants skipped because their previous run still holds its tenant lock (RFC-0049 §3.3). */
  readonly skipped: readonly string[]
  /** `false` when the directory failed part-way, so some tenants were never visited. */
  readonly complete: boolean
}

/** What a hook receives. */
export interface TaskHookEvent {
  readonly task: ScheduledTask
  /** Missing in `before` hooks. */
  readonly outcome?: TaskOutcome
}

/** A `before` / `after` / `onSuccess` / `onFailure` hook. */
export type TaskHook = (event: TaskHookEvent) => void | Promise<void>

/** Where a child's output goes besides the logs. */
export interface OutputTarget {
  /** Absolute path, inside the app. */
  readonly path: string
  readonly append: boolean
}

/** The hooks of a task. */
export interface TaskHooks {
  readonly before: readonly TaskHook[]
  readonly after: readonly TaskHook[]
  readonly onSuccess: readonly TaskHook[]
  readonly onFailure: readonly TaskHook[]
}

/** The default overlap lock lifetime (Laravel's 1 440 minutes). */
export const DEFAULT_OVERLAP_MINUTES = 1440

/** How long an `onOneServer` minute lock lives (Laravel's one hour). */
export const ONE_SERVER_SECONDS = 3600

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const COMMAND_PATTERN = /^[a-z0-9][a-z0-9-]*(?::[a-z0-9][a-z0-9-]*)*$/

/** `H`, `H:MM` or `HH:MM` → hour and minute; `invalid_time` otherwise. */
export function parseTimeOfDay(time: string, where: string): { hour: number; minute: number } {
  const match = typeof time === 'string' ? /^(\d{1,2})(?::(\d{2}))?$/.exec(time.trim()) : null
  const hour = Number(match?.[1] ?? Number.NaN)
  const minute = Number(match?.[2] ?? 0)
  if (match === null || hour > 23 || minute > 59)
    throw new ScheduleError(
      'invalid_time',
      `${where}: "${String(time)}" is not a time of day.`,
      "Write times as 'H:MM' on a 24-hour clock, e.g. '2:30' or '14:05'.",
    )
  return { hour, minute }
}

function wholeNumber(
  value: unknown,
  min: number,
  max: number,
  what: string,
  where: string,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new ScheduleError(
      'invalid_schedule_option',
      `${where}: ${what} must be a whole number from ${min} to ${max}; got ${String(value)}.`,
      `Pass a number between ${min} and ${max}.`,
    )
  return value
}

function checkArgs(args: readonly string[], where: string): readonly string[] {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0')))
    throw new ScheduleError(
      'invalid_schedule_option',
      `${where}: arguments must be an array of strings without NUL characters.`,
      "Pass each argument as its own string, e.g. ['--hours=48']; nothing goes through a shell.",
    )
  return Object.freeze([...args])
}

/** A time window on the wall clock (`between('22:00', '2:00')` wraps midnight). */
interface Window {
  readonly from: number
  readonly to: number
  readonly inside: boolean
}

function inWindow(window: Window, wall: WallTime): boolean {
  const at = wall.hour * 60 + wall.minute
  const within =
    window.from <= window.to
      ? at >= window.from && at <= window.to
      : at >= window.from || at <= window.to
  return within === window.inside
}

/**
 * A scheduled task. Made by `schedule.command()`, `.exec()`, `.call()` or `.job()`.
 *
 * @example
 * schedule.command('reports:send').weekdays().at('08:00').timezone('Europe/Berlin')
 */
export class ScheduledTask {
  /** What kind of work it is. */
  readonly kind: TaskKind
  /** The command name, executable, call name or job name. */
  readonly target: string
  /** Command and exec arguments (never through a shell). */
  readonly args: readonly string[]
  /** The body of a `call()` task. */
  readonly callback: TaskCallback | undefined
  /** The job of a `job()` task. */
  readonly dispatchable: DispatchableJob | undefined

  #fields: string[] = ['*', '*', '*', '*', '*']
  #timezone: string | undefined
  #name: string | undefined
  #description: string | undefined
  #overlapMinutes: number | undefined
  #oneServer = false
  #background = false
  #maintenance = false
  #timeoutSeconds: number | undefined
  #environments: readonly string[] = []
  readonly #conditions: { readonly condition: TaskCondition; readonly when: boolean }[] = []
  readonly #windows: Window[] = []
  #lastDayOfMonth = false
  #output: OutputTarget | undefined
  #logOutput = false
  #eachTenant = false
  readonly #hooks = {
    before: [] as TaskHook[],
    after: [] as TaskHook[],
    onSuccess: [] as TaskHook[],
    onFailure: [] as TaskHook[],
  }
  #frozen:
    | { readonly cron: CronExpression; readonly timezone: string; readonly id: string }
    | undefined
  readonly #basePath: string

  constructor(options: {
    readonly kind: TaskKind
    readonly target: string
    readonly args?: readonly string[]
    readonly callback?: TaskCallback
    readonly dispatchable?: DispatchableJob
    readonly basePath: string
  }) {
    this.kind = options.kind
    this.target = options.target
    this.callback = options.callback
    this.dispatchable = options.dispatchable
    this.#basePath = options.basePath
    this.args = checkArgs(options.args ?? [], this.#where())
    if (options.kind === 'command' && !COMMAND_PATTERN.test(options.target))
      throw new ScheduleError(
        'invalid_schedule_option',
        `schedule.command("${options.target}"): that is not a command name.`,
        "Pass the command's name, e.g. 'queue:prune-batches', and its arguments as the second parameter.",
      )
    if (options.kind === 'exec' && (options.target === '' || options.target.includes('\0')))
      throw new ScheduleError(
        'invalid_schedule_option',
        'schedule.exec() needs the executable to run.',
        "Pass the program and its arguments separately, e.g. schedule.exec('pg_dump', ['--file', 'backup.sql']).",
      )
    if ((options.kind === 'call' || options.kind === 'job') && !NAME_PATTERN.test(options.target))
      throw new ScheduleError(
        'schedule_task_unnamed',
        `A scheduled ${options.kind} needs a name made of letters, digits and . _ : @ / - (got "${options.target}").`,
        options.kind === 'call'
          ? "Name it: schedule.call('prune-temp-files', async () => …). The name is its lock identity."
          : "Name it: schedule.job(job, 'prune-tokens'), or schedule a job made with defineJob({ name }).",
      )
  }

  // -------------------------------------------------------------------------------------------
  // Frequencies.

  /**
   * Run on a cron expression (`'*\/5 * * * *'`, `'@daily'`).
   *
   * @example
   * schedule.command('sync').cron('0 *\/6 * * *')
   */
  cron(expression: string): this {
    this.#mutable()
    const parsed = this.#parse(expression)
    this.#fields = parsed.expression.split(' ')
    this.#lastDayOfMonth = false
    return this
  }

  /** Every minute (the default). */
  everyMinute(): this {
    return this.#splice(0, '*')
  }
  /** Every two minutes. */
  everyTwoMinutes(): this {
    return this.#splice(0, '*/2')
  }
  /** Every three minutes. */
  everyThreeMinutes(): this {
    return this.#splice(0, '*/3')
  }
  /** Every four minutes. */
  everyFourMinutes(): this {
    return this.#splice(0, '*/4')
  }
  /** Every five minutes. */
  everyFiveMinutes(): this {
    return this.#splice(0, '*/5')
  }
  /** Every ten minutes. */
  everyTenMinutes(): this {
    return this.#splice(0, '*/10')
  }
  /** Every fifteen minutes. */
  everyFifteenMinutes(): this {
    return this.#splice(0, '*/15')
  }
  /** Every thirty minutes. */
  everyThirtyMinutes(): this {
    return this.#splice(0, '0,30')
  }

  /** At minute 0 of every hour. */
  hourly(): this {
    return this.#splice(0, '0')
  }

  /**
   * At the given minute(s) of every hour.
   *
   * @example
   * schedule.command('sync').hourlyAt(17)
   */
  hourlyAt(minutes: number | readonly number[]): this {
    const list = (typeof minutes === 'number' ? [minutes] : [...minutes]).map((m) =>
      wholeNumber(m, 0, 59, 'the minute', this.#where()),
    )
    return this.#splice(0, list.join(','))
  }

  /** Every odd hour (1, 3, … 23) at `minute`. */
  everyOddHour(minute = 0): this {
    return this.#hours('1-23/2', minute)
  }
  /** Every two hours at `minute`. */
  everyTwoHours(minute = 0): this {
    return this.#hours('*/2', minute)
  }
  /** Every three hours at `minute`. */
  everyThreeHours(minute = 0): this {
    return this.#hours('*/3', minute)
  }
  /** Every four hours at `minute`. */
  everyFourHours(minute = 0): this {
    return this.#hours('*/4', minute)
  }
  /** Every six hours at `minute`. */
  everySixHours(minute = 0): this {
    return this.#hours('*/6', minute)
  }

  /** At midnight. */
  daily(): this {
    return this.#splice(0, '0').#splice(1, '0')
  }

  /**
   * At a time of day (`'13:00'`); keeps the day fields, so `.weekdays().at('8:00')` works.
   *
   * @example
   * schedule.command('reports:send').weekdays().at('08:00')
   */
  at(time: string): this {
    const { hour, minute } = parseTimeOfDay(time, this.#where())
    return this.#splice(0, String(minute)).#splice(1, String(hour))
  }

  /** Every day at a time of day (`dailyAt('13:00')`). */
  dailyAt(time: string): this {
    return this.at(time)
  }

  /** Twice a day, at the start of two hours (default 1:00 and 13:00). */
  twiceDaily(first = 1, second = 13): this {
    return this.twiceDailyAt(first, second, 0)
  }

  /** Twice a day, at `minute` past two hours. */
  twiceDailyAt(first: number, second: number, minute = 0): this {
    const where = this.#where()
    const a = wholeNumber(first, 0, 23, 'the first hour', where)
    const b = wholeNumber(second, 0, 23, 'the second hour', where)
    const m = wholeNumber(minute, 0, 59, 'the minute', where)
    return this.#splice(0, String(m)).#splice(
      1,
      a === b ? String(a) : `${Math.min(a, b)},${Math.max(a, b)}`,
    )
  }

  /** Sunday at midnight. */
  weekly(): this {
    return this.daily().#splice(4, '0')
  }

  /**
   * On a day of the week (0 = Sunday) at a time.
   *
   * @example
   * schedule.command('digest').weeklyOn(1, '8:00')
   */
  weeklyOn(day: number, time = '0:00'): this {
    return this.at(time).days([day])
  }

  /** The first of the month at midnight. */
  monthly(): this {
    return this.daily().#splice(2, '1')
  }

  /** On a day of the month at a time. */
  monthlyOn(day = 1, time = '0:00'): this {
    const d = wholeNumber(day, 1, 31, 'the day of the month', this.#where())
    return this.at(time).#splice(2, String(d))
  }

  /** Twice a month on two days, at a time. */
  twiceMonthly(first = 1, second = 16, time = '0:00'): this {
    const where = this.#where()
    const a = wholeNumber(first, 1, 31, 'the first day', where)
    const b = wholeNumber(second, 1, 31, 'the second day', where)
    return this.at(time).#splice(2, a === b ? String(a) : `${Math.min(a, b)},${Math.max(a, b)}`)
  }

  /** The last day of every month, at a time (the 28th–31st, whichever is last). */
  lastDayOfMonth(time = '0:00'): this {
    // The day field stays `*` and a filter picks the last day, so `.weekdays()` after it still
    // means "and a weekday" (two restricted day fields would mean "or" in cron).
    this.at(time).#splice(2, '*')
    this.#lastDayOfMonth = true
    return this
  }

  /** The first day of every quarter at midnight. */
  quarterly(): this {
    return this.monthly().#splice(3, '1-12/3')
  }

  /** A day of every quarter's first month, at a time. */
  quarterlyOn(day = 1, time = '0:00'): this {
    return this.monthlyOn(day, time).#splice(3, '1-12/3')
  }

  /** January 1st at midnight. */
  yearly(): this {
    return this.monthly().#splice(3, '1')
  }

  /** A month (1–12) and day, at a time. */
  yearlyOn(month = 1, day = 1, time = '0:00'): this {
    const m = wholeNumber(month, 1, 12, 'the month', this.#where())
    return this.monthlyOn(day, time).#splice(3, String(m))
  }

  /** Monday to Friday. */
  weekdays(): this {
    return this.#splice(4, '1-5')
  }
  /** Saturday and Sunday. */
  weekends(): this {
    return this.#splice(4, '0,6')
  }
  /** Sundays. */
  sundays(): this {
    return this.days([0])
  }
  /** Mondays. */
  mondays(): this {
    return this.days([1])
  }
  /** Tuesdays. */
  tuesdays(): this {
    return this.days([2])
  }
  /** Wednesdays. */
  wednesdays(): this {
    return this.days([3])
  }
  /** Thursdays. */
  thursdays(): this {
    return this.days([4])
  }
  /** Fridays. */
  fridays(): this {
    return this.days([5])
  }
  /** Saturdays. */
  saturdays(): this {
    return this.days([6])
  }

  /**
   * On these days of the week (0 = Sunday … 6 = Saturday).
   *
   * @example
   * schedule.command('backup').days([0, 3]).at('2:00')
   */
  days(days: readonly number[]): this {
    const where = this.#where()
    if (!Array.isArray(days) || days.length === 0)
      throw new ScheduleError(
        'invalid_schedule_option',
        `${where}: days() needs at least one day.`,
        'Pass days of the week as numbers, 0 = Sunday … 6 = Saturday, e.g. days([1, 3]).',
      )
    const list = [...new Set(days.map((d) => wholeNumber(d, 0, 6, 'a day of the week', where)))]
    return this.#splice(4, list.sort((a, b) => a - b).join(','))
  }

  /**
   * Only between two times of day (inclusive; `'22:00'`–`'2:00'` wraps midnight), on the task's
   * wall clock.
   *
   * @example
   * schedule.command('sync').everyFiveMinutes().between('7:00', '22:00')
   */
  between(from: string, to: string): this {
    return this.#window(from, to, true)
  }

  /** Never between two times of day (the opposite of {@link between}). */
  unlessBetween(from: string, to: string): this {
    return this.#window(from, to, false)
  }

  // -------------------------------------------------------------------------------------------
  // Options.

  /**
   * The time zone the frequency is read in (default: config `app.schedule_timezone`, then
   * `app.timezone`, then UTC).
   *
   * @example
   * schedule.command('reports:send').dailyAt('9:00').timezone('Asia/Kolkata')
   */
  timezone(timeZone: string): this {
    this.#mutable()
    this.#timezone = assertTimeZone(timeZone, this.#where())
    return this
  }

  /**
   * Never run two copies at once: skip while the previous run still holds the lock. The lock
   * expires after `minutes` (default 1 440), so a crashed run can't block the task forever.
   *
   * @example
   * schedule.command('import:feeds').everyFiveMinutes().withoutOverlapping(30)
   */
  withoutOverlapping(minutes: number = DEFAULT_OVERLAP_MINUTES): this {
    this.#mutable()
    this.#overlapMinutes = wholeNumber(minutes, 1, 525_600, 'the lock lifetime', this.#where())
    return this
  }

  /**
   * Run on one server only: of every `schedule:run` that finds the task due in a given minute,
   * one runs it (a database lock on the task and the minute).
   *
   * @example
   * schedule.command('invoices:remind').daily().onOneServer()
   */
  onOneServer(): this {
    this.#mutable()
    this.#oneServer = true
    return this
  }

  /** Run only when the condition is true (checked each time the task is due). */
  when(condition: TaskCondition): this {
    this.#mutable()
    this.#conditions.push({ condition, when: true })
    return this
  }

  /** Skip when the condition is true. */
  skip(condition: TaskCondition): this {
    this.#mutable()
    this.#conditions.push({ condition, when: false })
    return this
  }

  /**
   * Run only in these environments (`app.env`).
   *
   * @example
   * schedule.command('backup').daily().environments('production', 'staging')
   */
  environments(...names: readonly string[]): this {
    this.#mutable()
    this.#environments = Object.freeze(names.flat())
    return this
  }

  /** Also run while the app is in maintenance mode (by default due tasks are skipped then). */
  evenInMaintenanceMode(): this {
    this.#mutable()
    this.#maintenance = true
    return this
  }

  /** Start it and go on with the next due task instead of waiting for it. */
  runInBackground(): this {
    this.#mutable()
    this.#background = true
    return this
  }

  /**
   * Stop a run after `seconds`: a child process gets SIGTERM (SIGKILL if it lingers), a
   * `call()` or `job()` sees its `signal` aborted; the run counts as failed.
   *
   * @example
   * schedule.exec('pg_dump', ['--file', 'backup.sql']).daily().timeout(600)
   */
  timeout(seconds: number): this {
    this.#mutable()
    this.#timeoutSeconds = wholeNumber(seconds, 1, 604_800, 'the timeout', this.#where())
    return this
  }

  /**
   * Run the task once per tenant, each run inside that tenant, so PostgreSQL row-level security
   * applies to every statement (RFC-0049). The tenants come from the app's `TenantDirectory`
   * (`TenantDirectoryToken`, bound by `@strutvane/auth` over its teams).
   *
   * Why: under RLS a task that runs outside any tenant sees no tenant's rows, so a prune would
   * silently do nothing. Per kind: a `command()` gets `--tenant=<id>` (the command must accept it);
   * a `call()` runs inside `runWithTenant` with `context.tenant` set; a `job()` is dispatched inside
   * the tenant, so the queue runs it there. `exec()` is refused.
   *
   * - A single-tenant app runs the task once, exactly as without this option, so a package may
   *   declare it unconditionally.
   * - A tenancy app with no directory fails the task (`schedule_tenant_directory_missing`), never a
   *   silent no-op.
   * - One tenant failing doesn't stop the others; the sweep then fails
   *   (`schedule_tenant_runs_failed`) and names them. `.timeout()` applies per tenant;
   *   `withoutOverlapping()` locks the sweep and each tenant.
   *
   * @example
   * schedule.command('activity:prune').daily().eachTenant().withoutOverlapping()
   * schedule.call('close-stale-carts', async ({ tenant, signal }) => { … }).hourly().eachTenant()
   */
  eachTenant(): this {
    this.#mutable()
    const where = this.#where()
    if (this.kind === 'exec')
      throw new ScheduleError(
        'invalid_schedule_option',
        scheduleText('schedule.error.each_tenant_exec', { where }),
        scheduleText('schedule.hint.each_tenant_exec'),
      )
    if (this.args.some((arg) => arg === '--tenant' || arg.startsWith('--tenant=')))
      throw new ScheduleError(
        'invalid_schedule_option',
        scheduleText('schedule.error.each_tenant_flag', { where }),
        scheduleText('schedule.hint.each_tenant_flag'),
      )
    this.#eachTenant = true
    return this
  }

  /** Run `hook` before each run. */
  before(hook: TaskHook): this {
    return this.#hook('before', hook)
  }
  /** Run `hook` after each run, success or failure. */
  after(hook: TaskHook): this {
    return this.#hook('after', hook)
  }
  /** Run `hook` after a successful run. */
  onSuccess(hook: TaskHook): this {
    return this.#hook('onSuccess', hook)
  }
  /** Run `hook` after a failed run. */
  onFailure(hook: TaskHook): this {
    return this.#hook('onFailure', hook)
  }

  /**
   * Write a child process's output to a file (replaced each run). The path is relative to the
   * app and must stay inside it.
   *
   * @example
   * schedule.command('report').daily().sendOutputTo('storage/logs/report.log')
   */
  sendOutputTo(path: string): this {
    return this.#outputTo(path, false)
  }

  /**
   * Put the tail of a child process's output (4 KB) into the logs: at `debug` after a success,
   * with the error after a failure. Off by default: output is free text that log redaction can't
   * see, and it may contain secrets (a connection URL, a token).
   *
   * @example
   * schedule.command('import:feeds').hourly().logOutput()
   */
  logOutput(): this {
    this.#mutable()
    this.#logOutput = true
    return this
  }

  /** Append a child process's output to a file inside the app. */
  appendOutputTo(path: string): this {
    return this.#outputTo(path, true)
  }

  /**
   * The task's identity: its lock key and what `schedule:test --name` finds. Default: a hash of
   * the kind, target, arguments, expression and time zone.
   */
  name(id: string): this {
    this.#mutable()
    if (typeof id !== 'string' || !NAME_PATTERN.test(id))
      throw new ScheduleError(
        'invalid_schedule_option',
        `${this.#where()}: "${String(id)}" is not a task name.`,
        'Use letters, digits and . _ : @ / - (at most 128 characters), e.g. "reports.daily".',
      )
    this.#name = id
    return this
  }

  /** The label shown by `schedule:list` and in the logs. */
  description(text: string): this {
    this.#mutable()
    this.#description = String(text).slice(0, 200)
    return this
  }

  // -------------------------------------------------------------------------------------------
  // Read side (after freeze()).

  /** The cron expression as currently written. */
  get expression(): string {
    return this.#fields.join(' ')
  }

  /** The parsed expression (after freeze). */
  get cronExpression(): CronExpression {
    return this.#state().cron
  }

  /** The time zone (after freeze). */
  get timeZone(): string {
    return this.#state().timezone
  }

  /** The lock identity, `schedule:<name or hash>` (after freeze). */
  get id(): string {
    return this.#state().id
  }

  /** The name given with `.name()`, if any. */
  get givenName(): string | undefined {
    return this.#name
  }

  /** The label: the description, else what runs. */
  get label(): string {
    if (this.#description !== undefined) return this.#description
    const args = this.args.length > 0 ? ` ${this.args.join(' ')}` : ''
    if (this.kind === 'command') return `node strut ${this.target}${args}`
    if (this.kind === 'exec') return `${this.target}${args}`
    return `${this.kind} ${this.target}`
  }

  /** Overlap lock lifetime in minutes, when `withoutOverlapping()` is on. */
  get overlapMinutes(): number | undefined {
    return this.#overlapMinutes
  }
  /** Whether `onOneServer()` is on. */
  get oneServer(): boolean {
    return this.#oneServer
  }
  /** Whether `runInBackground()` is on. */
  get background(): boolean {
    return this.#background
  }
  /** Whether it runs in maintenance mode too. */
  get runsInMaintenance(): boolean {
    return this.#maintenance
  }
  /** The timeout in seconds, if any. */
  get timeoutSeconds(): number | undefined {
    return this.#timeoutSeconds
  }
  /** The environments it runs in (empty: all). */
  get environmentNames(): readonly string[] {
    return this.#environments
  }
  /** Whether `when()`/`skip()` conditions decide at run time. */
  get hasConditions(): boolean {
    return this.#conditions.length > 0
  }
  /** Where a child's output is written, if anywhere. */
  get output(): OutputTarget | undefined {
    return this.#output
  }
  /** Whether `lastDayOfMonth()` is on. */
  get onLastDayOfMonth(): boolean {
    return this.#lastDayOfMonth
  }
  /** Whether `logOutput()` is on. */
  get logsOutput(): boolean {
    return this.#logOutput
  }
  /** Whether {@link eachTenant} is on. */
  get runsEachTenant(): boolean {
    return this.#eachTenant
  }
  /** The hooks. */
  get hooks(): TaskHooks {
    return this.#hooks
  }

  /** Whether the task may run in `environment`. */
  runsIn(environment: string): boolean {
    return this.#environments.length === 0 || this.#environments.includes(environment)
  }

  /**
   * The wall-clock filters (`between`, `unlessBetween`, `lastDayOfMonth`) for a wall time in the
   * task's zone. The due-check and `nextRun` both use it.
   */
  acceptsWall(wall: WallTime): boolean {
    if (this.#lastDayOfMonth && wall.day !== daysInMonth(wall.year, wall.month)) return false
    return this.#windows.every((window) => inWindow(window, wall))
  }

  /** Evaluate the `when()` / `skip()` conditions in order (all must allow the run). */
  async conditionsAllow(app: ScheduleApp): Promise<boolean> {
    for (const { condition, when } of this.#conditions) {
      const value =
        typeof condition === 'function' ? await app.run(() => condition(app)) : condition
      if (value !== when) return false
    }
    return true
  }

  /** Log fields that identify the task. */
  logFields(): LogFields {
    return {
      task: this.label,
      id: this.#frozen?.id,
      ...(this.#eachTenant ? { eachTenant: true } : {}),
    }
  }

  /**
   * Fix the time zone, parse the expression and compute the identity. Idempotent; afterwards the
   * task is read-only.
   */
  freeze(defaultTimeZone: string): this {
    if (this.#frozen !== undefined) return this
    const cron = this.#parse(this.expression)
    const timezone = this.#timezone ?? assertTimeZone(defaultTimeZone, this.#where())
    const id =
      this.#name !== undefined
        ? `schedule:${this.#name}`
        : `schedule:${createHash('sha256')
            .update(
              JSON.stringify([
                this.kind,
                this.target,
                this.args,
                cron.expression,
                timezone,
                // Only when on, so every existing task keeps its identity (and its locks).
                ...(this.#eachTenant ? ['each-tenant'] : []),
              ]),
            )
            .digest('hex')
            .slice(0, 40)}`
    this.#frozen = Object.freeze({ cron, timezone, id })
    return this
  }

  /** Whether {@link freeze} ran. */
  get frozen(): boolean {
    return this.#frozen !== undefined
  }

  // -------------------------------------------------------------------------------------------

  #where(): string {
    return `schedule.${this.kind}('${this.target}')`
  }

  #state(): { readonly cron: CronExpression; readonly timezone: string; readonly id: string } {
    if (this.#frozen === undefined)
      throw new ScheduleError(
        'invalid_schedule_option',
        `${this.#where()} was read before the schedule was built.`,
        'Build the schedule first (buildSchedule), which fixes each task’s time zone and identity.',
      )
    return this.#frozen
  }

  #mutable(): void {
    if (this.#frozen !== undefined)
      throw new ScheduleError(
        'invalid_schedule_option',
        `${this.#where()} was changed after the schedule was built.`,
        'Declare every option inside the schedule definition (routes/console.ts).',
      )
  }

  #parse(expression: string): CronExpression {
    try {
      return parseCron(expression)
    } catch (error) {
      if (error instanceof ScheduleError)
        throw new ScheduleError(error.code, `${this.#where()}: ${error.message}`, error.hint, {
          cause: error,
        })
      throw error
    }
  }

  #splice(index: number, value: string): this {
    this.#mutable()
    const fields = [...this.#fields]
    fields[index] = value
    this.#parse(fields.join(' '))
    this.#fields = fields
    // A new day-of-month replaces lastDayOfMonth()'s 28-31 (which sets the flag again after).
    if (index === 2) this.#lastDayOfMonth = false
    return this
  }

  #hours(hours: string, minute: number): this {
    const m = wholeNumber(minute, 0, 59, 'the minute', this.#where())
    return this.#splice(0, String(m)).#splice(1, hours)
  }

  #window(from: string, to: string, inside: boolean): this {
    this.#mutable()
    const start = parseTimeOfDay(from, this.#where())
    const end = parseTimeOfDay(to, this.#where())
    this.#windows.push({
      from: start.hour * 60 + start.minute,
      to: end.hour * 60 + end.minute,
      inside,
    })
    return this
  }

  #hook(kind: keyof TaskHooks, hook: TaskHook): this {
    this.#mutable()
    if (typeof hook !== 'function')
      throw new ScheduleError(
        'invalid_schedule_option',
        `${this.#where()}: ${kind}() needs a function.`,
        `Pass a function, e.g. .${kind}(({ task, outcome }) => …).`,
      )
    this.#hooks[kind].push(hook)
    return this
  }

  #outputTo(path: string, append: boolean): this {
    this.#mutable()
    if (this.kind === 'call' || this.kind === 'job')
      throw new ScheduleError(
        'invalid_schedule_option',
        `${this.#where()}: only commands and exec() tasks have output to write.`,
        'Log from the callback instead (its context has `log`).',
      )
    this.#output = { path: insideApp(this.#basePath, path, this.#where()), append }
    return this
  }
}

/** Resolve `path` against the app; `schedule_output_outside_app` when it leaves the app folder. */
function insideApp(basePath: string, path: string, where: string): string {
  const full = typeof path === 'string' ? resolve(basePath, path) : basePath
  const rel = relative(basePath, full)
  // Lexical containment (no realpath): the schedule is the developer's own code, so this guards
  // against mistakes, not against an attacker who controls the path.
  if (path === '' || rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new ScheduleError(
      'schedule_output_outside_app',
      `${where}: the output file "${String(path)}" is outside the app folder.`,
      "Write output inside the app, e.g. sendOutputTo('storage/logs/report.log').",
    )
  return full
}
