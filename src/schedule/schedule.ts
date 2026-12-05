/**
 * The schedule: the list of tasks an app declares (Laravel's `Schedule`), and how definitions
 * become a built, read-only schedule.
 *
 * ```ts
 * // routes/console.ts
 * export default defineSchedule((schedule) => {
 *   schedule.command('queue:prune-batches', ['--hours=48']).daily().onOneServer()
 *   schedule.call('prune-temp', async ({ signal }) => { … }).everyFifteenMinutes()
 * })
 * // bootstrap/app.ts: Application.configure({ basePath }).withSchedule(schedule).create()
 * ```
 *
 * @module
 */
import { ScheduleError } from './errors.ts'
import { type DispatchableJob, type ScheduleApp, ScheduledTask, type TaskCallback } from './task.ts'

/**
 * A schedule definition: a function that declares tasks. It runs once, after the app booted,
 * when a `schedule:*` command builds the schedule (so it may read config).
 *
 * @example
 * const definition: ScheduleDefinition = (schedule) => { schedule.command('backup').daily() }
 */
export type ScheduleDefinition = (schedule: Schedule, app: ScheduleApp) => void

/**
 * Declare a schedule with full types (the default export of `routes/console.ts`).
 *
 * @example
 * export default defineSchedule((schedule) => {
 *   schedule.command('reports:send').weekdays().at('08:00')
 * })
 */
export function defineSchedule(definition: ScheduleDefinition): ScheduleDefinition {
  if (typeof definition !== 'function')
    throw new ScheduleError(
      'invalid_schedule_option',
      'defineSchedule() needs a function that declares the tasks.',
      'Write defineSchedule((schedule) => { schedule.command(…).daily() }).',
    )
  return definition
}

/**
 * The tasks. Made by {@link buildSchedule}; definitions add tasks through its methods.
 *
 * @example
 * schedule.command('queue:prune-batches').daily()
 */
export class Schedule {
  readonly #tasks: ScheduledTask[] = []
  readonly #basePath: string
  #built = false

  constructor(options: { readonly basePath: string }) {
    this.#basePath = options.basePath
  }

  /**
   * Run a `node strut` command in a child process (cwd = the app root, no shell).
   *
   * @example
   * schedule.command('queue:prune-batches', ['--hours=48']).daily()
   */
  command(name: string, args: readonly string[] = []): ScheduledTask {
    return this.#add(
      new ScheduledTask({ kind: 'command', target: name, args, basePath: this.#basePath }),
    )
  }

  /**
   * Run any executable in a child process (cwd = the app root). No shell: pass arguments as an
   * array, so nothing in them is interpreted.
   *
   * @example
   * schedule.exec('pg_dump', ['--file', 'storage/backup.sql']).dailyAt('2:00')
   */
  exec(file: string, args: readonly string[] = []): ScheduledTask {
    return this.#add(
      new ScheduledTask({ kind: 'exec', target: file, args, basePath: this.#basePath }),
    )
  }

  /**
   * Run a function in this process, as the app (facades work). The name is required: it is the
   * task's identity for locks and `schedule:test`.
   *
   * @example
   * schedule.call('prune-temp', async ({ signal, log }) => { … }).hourly()
   */
  call(name: string, callback: TaskCallback): ScheduledTask {
    if (typeof callback !== 'function')
      throw new ScheduleError(
        'invalid_schedule_option',
        `schedule.call('${String(name)}') needs a function to run.`,
        "Pass it second: schedule.call('prune-temp', async ({ signal }) => { … }).",
      )
    return this.#add(
      new ScheduledTask({ kind: 'call', target: name, callback, basePath: this.#basePath }),
    )
  }

  /**
   * Queue a job: anything with `dispatch()` (the queue's `Job.with(data)`). The task only pushes
   * it; a queue worker runs it.
   *
   * @example
   * schedule.job(PruneTokens.with({})).daily().onOneServer()
   */
  job(job: DispatchableJob, name?: string): ScheduledTask {
    if (typeof job !== 'object' || job === null || typeof job.dispatch !== 'function')
      throw new ScheduleError(
        'invalid_schedule_option',
        'schedule.job() needs a job call with a dispatch() method.',
        'Pass a job call, e.g. schedule.job(PruneTokens.with({})).',
      )
    const target = name ?? job.job?.name ?? ''
    return this.#add(
      new ScheduledTask({ kind: 'job', target, dispatchable: job, basePath: this.#basePath }),
    )
  }

  /** Every task, in declaration order. */
  get tasks(): readonly ScheduledTask[] {
    return [...this.#tasks]
  }

  /**
   * Freeze every task and check identities are unique. Called by {@link buildSchedule}.
   */
  seal(defaultTimeZone: string): this {
    const seen = new Map<string, ScheduledTask>()
    for (const task of this.#tasks) {
      task.freeze(defaultTimeZone)
      const other = seen.get(task.id)
      if (other !== undefined)
        throw new ScheduleError(
          'schedule_duplicate_task',
          `Two scheduled tasks have the same identity (${task.id}): "${other.label}" and "${task.label}".`,
          task.givenName !== undefined
            ? 'Give each task its own .name().'
            : 'They run the same thing at the same times; remove one, or tell them apart with .name().',
        )
      seen.set(task.id, task)
    }
    this.#built = true
    return this
  }

  #add(task: ScheduledTask): ScheduledTask {
    if (this.#built)
      throw new ScheduleError(
        'invalid_schedule_option',
        `${task.label} was added after the schedule was built.`,
        'Add tasks inside a schedule definition (routes/console.ts or app.addSchedule()).',
      )
    this.#tasks.push(task)
    return task
  }
}

/**
 * The default time zone of tasks: config `app.schedule_timezone`, then `app.timezone`, then UTC.
 *
 * @example
 * scheduleTimeZone(app) // 'Europe/Berlin'
 */
export function scheduleTimeZone(app: Pick<ScheduleApp, 'config'>): string {
  for (const path of ['app.schedule_timezone', 'app.timezone']) {
    let value: unknown
    try {
      value = app.config(path)
    } catch {
      // The app's config throws for a key it doesn't have (unknown_config_key): not set.
      continue
    }
    if (typeof value === 'string' && value !== '') return value
  }
  return 'UTC'
}

/**
 * Run the definitions against a fresh {@link Schedule} and seal it. A definition that throws
 * stops the build (a broken schedule must not half-run).
 *
 * @example
 * const schedule = buildSchedule(app, app.schedules)
 */
export function buildSchedule(
  app: ScheduleApp,
  definitions: readonly ScheduleDefinition[],
  options: { readonly timeZone?: string } = {},
): Schedule {
  const schedule = new Schedule({ basePath: app.basePath })
  for (const definition of definitions) app.run(() => definition(schedule, app))
  return schedule.seal(options.timeZone ?? scheduleTimeZone(app))
}
