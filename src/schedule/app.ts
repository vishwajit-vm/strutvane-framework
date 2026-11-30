/**
 * The scheduler for a booted application: its schedule definitions (`withSchedule()` and
 * packages' `addSchedule()`), its logger and clock, and its lock store (a bound
 * `ScheduleLockStoreToken`, else the `schedule_locks` table on the app's database connection).
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Container } from '../core/container.ts'
import { ClockToken, LoggerToken } from '../core/tokens.ts'
import { DatabaseConnectionToken } from '../foundation/database.ts'
import {
  DatabaseScheduleLockStore,
  type ScheduleLockStore,
  ScheduleLockStoreToken,
} from './locks.ts'
import { buildSchedule, type ScheduleDefinition } from './schedule.ts'
import { type CommandLauncher, Scheduler } from './scheduler.ts'
import type { ScheduleApp } from './task.ts'

/**
 * An app the scheduler can run: a {@link ScheduleApp} that also lists its schedule definitions.
 * `Application` is one.
 */
export interface SchedulableApp extends ScheduleApp {
  readonly schedules: readonly ScheduleDefinition[]
}

/** Options for {@link createAppScheduler}. */
export interface AppSchedulerOptions {
  /** How `command()` tasks start `node strut`. */
  readonly launcher?: CommandLauncher
  /** Replace the lock store (tests). */
  readonly locks?: ScheduleLockStore
  /** Override maintenance detection (tests). */
  readonly isDown?: () => boolean
  /** SIGTERM → SIGKILL grace for timed-out child processes. */
  readonly killGraceMs?: number
  /** How long to wait for timed-out callbacks to settle when draining. */
  readonly stuckGraceMs?: number
}

/**
 * Build the app's schedule and a scheduler for it. Call after `app.boot()`.
 *
 * @example
 * await app.boot()
 * const scheduler = createAppScheduler(app, { launcher })
 */
export function createAppScheduler(
  app: SchedulableApp,
  options: AppSchedulerOptions = {},
): Scheduler {
  const container = app.container
  const schedule = buildSchedule(app, app.schedules)
  return new Scheduler({
    app,
    schedule,
    logger: container.make(LoggerToken),
    clock: container.make(ClockToken),
    locks: () => options.locks ?? defaultLockStore(container),
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    ...(options.isDown === undefined ? {} : { isDown: options.isDown }),
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
    ...(options.stuckGraceMs === undefined ? {} : { stuckGraceMs: options.stuckGraceMs }),
  })
}

/** A bound `ScheduleLockStoreToken`, else the database table on the app's connection. */
export function defaultLockStore(container: Container): ScheduleLockStore {
  if (container.has(ScheduleLockStoreToken)) return container.make(ScheduleLockStoreToken)
  return new DatabaseScheduleLockStore({
    connection: container.make(DatabaseConnectionToken),
    clock: container.make(ClockToken),
  })
}

/**
 * `true` when the app has a `routes/console.ts` but registered no schedule: the file exists and
 * was never imported into `bootstrap/app.ts`, so none of its tasks would run.
 *
 * @example
 * if (forgottenScheduleFile(app)) out.warn('…')
 */
export function forgottenScheduleFile(app: SchedulableApp): boolean {
  return (
    app.schedules.length === 0 &&
    ['console.ts', 'console.mts', 'console.js'].some((file) =>
      existsSync(join(app.basePath, 'routes', file)),
    )
  )
}
