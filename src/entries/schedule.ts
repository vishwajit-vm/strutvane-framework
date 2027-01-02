/**
 * `@strutvane/framework/schedule`: the task scheduler (Laravel's task scheduling).
 *
 * ```ts
 * // routes/console.ts
 * import { defineSchedule } from '@strutvane/framework/schedule'
 *
 * export default defineSchedule((schedule) => {
 *   schedule.command('queue:prune-batches', ['--hours=48']).daily().onOneServer()
 *   schedule.call('prune-temp', async ({ signal }) => { … }).everyFifteenMinutes()
 * })
 *
 * // bootstrap/app.ts
 * Application.configure({ basePath }).withSchedule(schedule).create()
 * ```
 *
 * Then `node strut schedule:run` from cron every minute (or `node strut schedule:work`).
 *
 * @module
 */
export {
  type AppSchedulerOptions,
  createAppScheduler,
  defaultLockStore,
  forgottenScheduleFile,
  type SchedulableApp,
} from '../schedule/app.ts'
export { CRON_ALIASES, type CronExpression, parseCron } from '../schedule/cron.ts'
export { isDue, nextRun } from '../schedule/due.ts'
export { isScheduleError, ScheduleError, type ScheduleErrorCode } from '../schedule/errors.ts'
export {
  createScheduleLocksTable,
  DatabaseScheduleLockStore,
  MemoryScheduleLockStore,
  SCHEDULE_LOCKS_TABLE,
  type ScheduleLockStore,
  ScheduleLockStoreToken,
  scheduleLocksMigration,
} from '../schedule/locks.ts'
export {
  buildSchedule,
  defineSchedule,
  Schedule,
  type ScheduleDefinition,
  scheduleTimeZone,
} from '../schedule/schedule.ts'
export {
  type CommandLauncher,
  type ScheduleRunReport,
  Scheduler,
  type SchedulerOptions,
  type SkipReason,
  type TaskRunResult,
} from '../schedule/scheduler.ts'
export {
  DEFAULT_OVERLAP_MINUTES,
  type DispatchableJob,
  ONE_SERVER_SECONDS,
  type OutputTarget,
  type ScheduleApp,
  ScheduledTask,
  type TaskCallback,
  type TaskCondition,
  type TaskContext,
  type TaskHook,
  type TaskHookEvent,
  type TaskHooks,
  type TaskKind,
  type TaskOutcome,
  type TenantRunFailure,
  type TenantSweepSummary,
} from '../schedule/task.ts'
export {
  ScheduleWorker,
  type ScheduleWorkerOptions,
  type ScheduleWorkerSummary,
  type Sleep,
} from '../schedule/worker.ts'
export { isTimeZone, type WallTime } from '../schedule/zoned.ts'
