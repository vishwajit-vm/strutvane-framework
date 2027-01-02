/**
 * The scheduler commands (Laravel's `schedule:*`):
 *
 * | Command | Does |
 * |---|---|
 * | `schedule:run` | run the tasks due this minute (cron calls it every minute) |
 * | `schedule:work` | tick every minute until stopped (development, containers) |
 * | `schedule:list [--timezone=tz]` | every task with its next run |
 * | `schedule:test [--name=…]` | run one task now |
 * | `schedule:table [--force]` | write the `schedule_locks` migration |
 * | `schedule:clear-locks` | delete the scheduler's locks (destructive guard) |
 *
 * The tasks come from the app: `withSchedule()` in `bootstrap/app.ts` and packages'
 * `app.addSchedule()`.
 *
 * @module
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClockToken, LoggerToken } from '../../../core/tokens.ts'
import type { Application } from '../../../foundation/application.ts'
import {
  createAppScheduler,
  defaultLockStore,
  forgottenScheduleFile,
} from '../../../schedule/app.ts'
import { isScheduleError, ScheduleError } from '../../../schedule/errors.ts'
import { scheduleLocksMigration } from '../../../schedule/locks.ts'
import type {
  CommandLauncher,
  ScheduleRunReport,
  Scheduler,
  TaskRunResult,
} from '../../../schedule/scheduler.ts'
import type { ScheduledTask } from '../../../schedule/task.ts'
import { ScheduleWorker, type Sleep } from '../../../schedule/worker.ts'
import { assertTimeZone, wallTime } from '../../../schedule/zoned.ts'
import type { AnyCommand, CommandContext } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import type { Output } from '../../framework/output.ts'
import { migrationFileName } from '../../make/migration-stubs.ts'
import {
  type AppCommandDeps,
  appRoot,
  BOOT_FLAGS,
  commandError,
  defineAppCommand,
  withBootedApp,
} from './support.ts'

/**
 * What the scheduler commands need besides the app loader. Every field has a real default;
 * tests replace them to run in-process deterministically.
 *
 * @example
 * const deps: ScheduleCommandDeps = { load, launcher: () => ({ file: process.execPath, args: [bin] }) }
 */
export interface ScheduleCommandDeps extends AppCommandDeps {
  /** How `command()` tasks start `node strut` (default: the CLI this process runs). */
  readonly launcher?: () => CommandLauncher
  /** `schedule:work`: call `stop` on SIGTERM/SIGINT; returns "stop listening". */
  readonly onStopSignal?: (stop: () => void) => () => void
  /** `schedule:work`: how to wait for the next minute. */
  readonly sleep?: Sleep
  /** `schedule:work`: stop after this many ticks (tests). */
  readonly maxTicks?: number
  /** Override maintenance detection (tests). */
  readonly isDown?: () => boolean
}

/**
 * The CLI this process runs, for `command()` tasks: the same Node, its flags (minus debugger
 * ones, whose port would clash), and the same entry script (`strut.js`, or the `strutvane` bin).
 */
export function currentCliLauncher(): CommandLauncher {
  const script = process.argv[1]
  if (script === undefined || script === '')
    throw new ScheduleError(
      'schedule_no_cli',
      "This process wasn't started from a script, so scheduled commands can't start node strut.",
      'Run the scheduler with node strut schedule:run (or schedule:work).',
    )
  return {
    file: process.execPath,
    args: [...process.execArgv.filter((flag) => !flag.startsWith('--inspect')), script],
  }
}

function processSignals(stop: () => void): () => void {
  let stopping = false
  const handler = (signal: NodeJS.Signals): void => {
    // The second signal means "now": running tasks are abandoned (their locks expire).
    if (stopping) process.exit(signal === 'SIGINT' ? 130 : 143)
    stopping = true
    stop()
  }
  process.on('SIGTERM', handler)
  process.on('SIGINT', handler)
  return () => {
    process.off('SIGTERM', handler)
    process.off('SIGINT', handler)
  }
}

/** Turn a scheduler error into a CLI failure with its code and hint. */
async function friendly<TResult>(work: () => Promise<TResult>): Promise<TResult> {
  try {
    return await work()
  } catch (error) {
    if (isScheduleError(error))
      throw commandError(error.code, error.message, error.hint, EXIT.VALIDATION)
    throw error
  }
}

function schedulerFor(app: Application, deps: ScheduleCommandDeps, out: Output): Scheduler {
  if (forgottenScheduleFile(app))
    out.warn(
      'routes/console.ts exists but bootstrap/app.ts registers no schedule: import it and add .withSchedule(schedule).',
    )
  return createAppScheduler(app, {
    launcher: (deps.launcher ?? currentCliLauncher)(),
    ...(deps.isDown === undefined ? {} : { isDown: deps.isDown }),
  })
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

const REASONS: Readonly<Record<string, string>> = {
  environment: 'not this environment',
  maintenance: 'the app is in maintenance mode',
  condition: 'a when()/skip() condition',
  overlapping: 'the previous run is still going',
  other_server: 'another server ran it',
}

function printResult(out: Output, result: TaskRunResult): void {
  const outcome = result.outcome
  if (result.status === 'success')
    out.success(`${result.task} (${seconds(outcome?.durationMs ?? 0)})`)
  else if (result.status === 'skipped')
    out.info(`Skipped ${result.task}: ${REASONS[result.reason ?? ''] ?? result.reason ?? ''}`)
  else
    out.warn(
      `Failed ${result.task}: ${outcome?.message ?? 'unknown error'}${outcome?.code ? ` [${outcome.code}]` : ''}`,
    )
}

function summary(report: ScheduleRunReport): Record<string, unknown> {
  return {
    minute: new Date(report.minute).toISOString(),
    results: report.results.map((result) => ({
      id: result.id,
      task: result.task,
      status: result.status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.outcome === undefined
        ? {}
        : {
            durationMs: result.outcome.durationMs,
            ...(result.outcome.exitCode === undefined ? {} : { exitCode: result.outcome.exitCode }),
            ...(result.outcome.code === undefined ? {} : { code: result.outcome.code }),
            ...(result.outcome.message === undefined ? {} : { message: result.outcome.message }),
            ...(result.outcome.tenants === undefined ? {} : { tenants: result.outcome.tenants }),
          }),
    })),
  }
}

/** `2026-11-27 08:00` in `timeZone`. */
export function formatWall(instant: number, timeZone: string): string {
  const wall = wallTime(instant, timeZone)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)}`
}

/** "in 5 minutes", "in 2 hours", "in 3 days". */
export function fromNow(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? '' : 's'}`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `in ${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.round(hours / 24)
  return `in ${days} day${days === 1 ? '' : 's'}`
}

function options(task: ScheduledTask): string {
  const parts: string[] = []
  if (task.runsEachTenant) parts.push('each tenant')
  if (task.onLastDayOfMonth) parts.push('last day of month')
  if (task.overlapMinutes !== undefined) parts.push('without overlapping')
  if (task.oneServer) parts.push('one server')
  if (task.background) parts.push('background')
  if (task.timeoutSeconds !== undefined) parts.push(`timeout ${task.timeoutSeconds}s`)
  if (task.environmentNames.length > 0) parts.push(`env ${task.environmentNames.join('/')}`)
  if (task.hasConditions) parts.push('conditions')
  if (task.runsInMaintenance) parts.push('in maintenance')
  return parts.join(', ')
}

/**
 * Find a task by `--name`: its `.name()`, its id, its label or its target. Ambiguous or unknown
 * names fail with the candidates.
 */
export function findTask(tasks: readonly ScheduledTask[], name: string): ScheduledTask {
  const exact = tasks.filter(
    (task) => task.givenName === name || task.id === name || task.id === `schedule:${name}`,
  )
  const matches =
    exact.length > 0 ? exact : tasks.filter((task) => task.label === name || task.target === name)
  const [first] = matches
  if (first !== undefined && matches.length === 1) return first
  if (matches.length > 1)
    throw commandError(
      'schedule_task_ambiguous',
      `${matches.length} scheduled tasks match "${name}".`,
      `Name one with .name() in routes/console.ts and pass that, or use its id: ${matches.map((task) => task.id).join(', ')}.`,
      EXIT.USAGE,
    )
  throw commandError(
    'schedule_task_not_found',
    `No scheduled task matches "${name}".`,
    'Run node strut schedule:list to see the tasks and their names.',
    EXIT.USAGE,
  )
}

async function chooseTask(
  ctx: Pick<CommandContext, 'prompt'>,
  tasks: readonly ScheduledTask[],
  name: string | undefined,
): Promise<ScheduledTask> {
  if (tasks.length === 0)
    throw commandError(
      'schedule_empty',
      'The app has no scheduled tasks.',
      'Declare tasks in routes/console.ts (defineSchedule) and pass it to .withSchedule() in bootstrap/app.ts.',
      EXIT.USAGE,
    )
  if (name !== undefined) return findTask(tasks, name)
  if (!ctx.prompt.interactive)
    throw commandError(
      'schedule_task_required',
      'Which task? schedule:test needs --name when it cannot ask.',
      'Pass --name=<task name or id> (node strut schedule:list shows them).',
      EXIT.USAGE,
    )
  const picked = await ctx.prompt.select(
    'Which task should run now?',
    tasks.map((task) => ({ value: task.id, label: task.label, hint: task.expression })),
  )
  return findTask(tasks, picked)
}

/**
 * The scheduler commands.
 *
 * @example
 * const commands = scheduleCommands({ load: async () => app })
 */
export function scheduleCommands(deps: ScheduleCommandDeps): readonly AnyCommand[] {
  return [
    defineAppCommand({
      name: 'schedule:run',
      description: 'Run the scheduled tasks that are due now',
      details:
        'Cron calls it every minute: * * * * * cd /path/to/app && node strut schedule:run. Tasks run one after another (runInBackground() ones alongside); the command waits for all of them and exits 1 when one failed.',
      requiresProject: false,
      flags: { ...BOOT_FLAGS },
      examples: ['node strut schedule:run'],
      async run(ctx) {
        return withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const scheduler = schedulerFor(app, deps, ctx.out)
            const report = await scheduler.runDue(app.make(ClockToken).now())
            await scheduler.drain({ abandon: true })
            if (report.results.length === 0) ctx.out.info('No scheduled tasks are due.')
            for (const result of report.results) printResult(ctx.out, result)
            const failed = report.results.some((result) => result.status === 'failed')
            deps.exitIfStillAlive?.(failed ? EXIT.FAILURE : EXIT.OK)
            return failed
              ? { exitCode: EXIT.FAILURE, data: summary(report) }
              : { data: summary(report) }
          }),
        )
      },
    }),
    defineAppCommand({
      name: 'schedule:work',
      description: 'Run the scheduler every minute in this process',
      details:
        'For development and containers without cron. Each minute runs on its own, so a long task never delays the next minute. SIGTERM/SIGINT: nothing new starts, running tasks finish, then it exits 0; a second signal exits at once.',
      requiresProject: false,
      flags: { ...BOOT_FLAGS },
      examples: ['node strut schedule:work'],
      async run(ctx) {
        return withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const scheduler = schedulerFor(app, deps, ctx.out)
            const worker = new ScheduleWorker({
              scheduler,
              logger: app.make(LoggerToken),
              clock: app.make(ClockToken),
              ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
              ...(deps.maxTicks === undefined ? {} : { maxTicks: deps.maxTicks }),
              onTick: (report) => {
                for (const result of report.results) printResult(ctx.out, result)
              },
            })
            // Listen for SIGTERM/SIGINT before saying we're running: a signal that arrived between
            // the banner and the listener (a container stopped right after start) used the default
            // action and killed the process without draining (exit code null instead of 0).
            const unlisten = (deps.onStopSignal ?? processSignals)(() => worker.stop())
            let result: Awaited<ReturnType<ScheduleWorker['run']>>
            try {
              ctx.out.info(
                `Running ${scheduler.tasks.length} scheduled task(s) every minute. Press Ctrl+C to stop.`,
              )
              result = await worker.run()
            } finally {
              unlisten()
            }
            ctx.out.success(`Scheduler stopped after ${result.ticks} minute(s).`)
            deps.exitIfStillAlive?.(EXIT.OK)
            return { data: result }
          }),
        )
      },
    }),
    defineAppCommand({
      name: 'schedule:list',
      description: 'List the scheduled tasks and when they run next',
      requiresProject: false,
      flags: {
        ...BOOT_FLAGS,
        timezone: {
          type: 'string',
          valueName: '<tz>',
          description: "Show next runs in this time zone (default: each task's own)",
        },
      },
      examples: ['node strut schedule:list', 'node strut schedule:list --timezone=Asia/Kolkata'],
      async run(ctx) {
        return withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const display =
              ctx.flags.timezone === undefined
                ? undefined
                : assertTimeZone(ctx.flags.timezone, '--timezone')
            const scheduler = schedulerFor(app, deps, ctx.out)
            const now = app.make(ClockToken).now()
            const rows = scheduler.tasks.map((task) => {
              const next = scheduler.nextRun(task, now)
              const zone = display ?? task.timeZone
              return {
                id: task.id,
                task: task.label,
                expression: task.expression,
                timezone: task.timeZone,
                next: next === undefined ? null : new Date(next).toISOString(),
                nextLocal: next === undefined ? null : `${formatWall(next, zone)} ${zone}`,
                options: options(task),
                ...(next === undefined ? {} : { in: fromNow(next - now) }),
              }
            })
            if (rows.length === 0) ctx.out.info('The app has no scheduled tasks.')
            else
              ctx.out.table(
                ['Cron', 'Task', 'Next run', 'Options'],
                rows.map((row) => [
                  row.expression,
                  row.task,
                  row.nextLocal === null ? 'never' : `${row.nextLocal} (${row.in ?? ''})`,
                  row.options,
                ]),
              )
            return { data: { tasks: rows } }
          }),
        )
      },
    }),
    defineAppCommand({
      name: 'schedule:test',
      description: 'Run one scheduled task now',
      details:
        'Ignores the frequency, conditions, environments and maintenance mode; withoutOverlapping() still applies.',
      requiresProject: false,
      flags: {
        ...BOOT_FLAGS,
        name: { type: 'string', valueName: '<task>', description: 'The task (name, id or label)' },
      },
      examples: ['node strut schedule:test --name=reports.daily'],
      async run(ctx) {
        return withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const scheduler = schedulerFor(app, deps, ctx.out)
            const task = await chooseTask(ctx, scheduler.tasks, ctx.flags.name)
            ctx.out.info(`Running ${task.label}`)
            const result = await scheduler.runNow(task)
            await scheduler.drain({ abandon: true })
            printResult(ctx.out, result)
            const failed = result.status !== 'success'
            deps.exitIfStillAlive?.(failed ? EXIT.FAILURE : EXIT.OK)
            const data = summary({ minute: app.make(ClockToken).now(), results: [result] })
            return failed ? { exitCode: EXIT.FAILURE, data } : { data }
          }),
        )
      },
    }),
    defineAppCommand({
      name: 'schedule:table',
      description: 'Create the migration for the scheduler lock table',
      details:
        'Writes database/migrations/<timestamp>_create_schedule_locks_table.ts (withoutOverlapping and onOneServer keep their locks there); run migrate next.',
      requiresProject: false,
      flags: { force: { type: 'boolean', description: 'Write it even if one exists' } },
      examples: ['node strut schedule:table && node strut migrate'],
      run(ctx) {
        const root = appRoot(ctx)
        const folder = join(root, 'database', 'migrations')
        const existing = existsSync(folder)
          ? readdirSync(folder).find((file) => file.endsWith('_create_schedule_locks_table.ts'))
          : undefined
        if (existing !== undefined && ctx.flags.force !== true)
          throw commandError(
            'migration_exists',
            `database/migrations/${existing} already creates the scheduler lock table.`,
            'Run node strut migrate, or pass --force to write another one.',
            EXIT.CONFLICT,
          )
        mkdirSync(folder, { recursive: true })
        const name = migrationFileName('create_schedule_locks_table', new Date())
        writeFileSync(join(folder, name), scheduleLocksMigration(), { flag: 'wx' })
        ctx.out.success(`Created database/migrations/${name}.`)
        ctx.out.info('Run node strut migrate to create the table.')
        return { data: { file: `database/migrations/${name}` } }
      },
    }),
    defineAppCommand({
      name: 'schedule:clear-locks',
      description: "Delete the scheduler's locks (after a crash, before they expire)",
      details:
        'A run that crashed keeps its withoutOverlapping lock until it expires; this frees every scheduler lock now. Only use it when no schedule:run or schedule:work is running.',
      requiresProject: false,
      destructive: true,
      flags: { ...BOOT_FLAGS },
      examples: ['node strut schedule:clear-locks'],
      async run(ctx) {
        return withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const store = defaultLockStore(app.container)
            if (store.clear === undefined)
              throw commandError(
                'schedule_locks_unclearable',
                'The bound lock store cannot list its locks.',
                'Clear them in the store itself, or wait for them to expire.',
                EXIT.VALIDATION,
              )
            let removed: number
            try {
              removed = await store.clear('schedule:')
            } catch (error) {
              throw new ScheduleError(
                'schedule_locks_unavailable',
                `The scheduler's locks couldn't be cleared: ${error instanceof Error ? error.message : String(error)}`,
                'Run node strut schedule:table && node strut migrate if the schedule_locks table is missing.',
                { cause: error },
              )
            }
            ctx.out.success(`Removed ${removed} scheduler lock(s).`)
            return { data: { removed } }
          }),
        )
      },
    }),
  ]
}
