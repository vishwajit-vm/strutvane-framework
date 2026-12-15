/**
 * Shared setup for the scheduler suites: a small fake app (container, config, environment, `run`),
 * a memory logger, a scheduler wired to them, and a Node script that stands in for `node strut`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Clock, createTestClock, type TestClock } from '../../src/core/clock.ts'
import { type Container, createContainer } from '../../src/core/container.ts'
import { MemoryScheduleLockStore, type ScheduleLockStore } from '../../src/schedule/locks.ts'
import { buildSchedule, type ScheduleDefinition } from '../../src/schedule/schedule.ts'
import {
  type CommandLauncher,
  Scheduler,
  type SchedulerOptions,
} from '../../src/schedule/scheduler.ts'
import type { ScheduleApp } from '../../src/schedule/task.ts'
import { MemoryLogger } from '../app/helpers.ts'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir.ts'

export { MemoryLogger }

/** A fake app that counts `run()` calls. */
export interface FakeApp extends ScheduleApp {
  runs: number
  environment: string
}

/** A {@link ScheduleApp} without the framework: config from a flat map, `run` counts calls. */
export function fakeApp(
  options: {
    readonly basePath?: string
    readonly environment?: string
    readonly config?: Readonly<Record<string, unknown>>
    readonly container?: Container
  } = {},
): FakeApp {
  const app: FakeApp = {
    basePath: options.basePath ?? process.cwd(),
    container: options.container ?? createContainer(),
    environment: options.environment ?? 'testing',
    runs: 0,
    config: (path) => options.config?.[path],
    run<TResult>(work: () => TResult): TResult {
      app.runs++
      return work()
    },
  }
  return app
}

/** Everything a scheduler test needs. */
export interface Harness {
  readonly app: FakeApp
  readonly logger: MemoryLogger
  readonly clock: TestClock
  readonly locks: ScheduleLockStore
  readonly scheduler: Scheduler
}

/** A scheduler over `definitions`, with memory locks, a test clock and a memory logger. */
export function harness(
  definitions: readonly ScheduleDefinition[],
  options: Partial<Omit<SchedulerOptions, 'app' | 'schedule' | 'logger' | 'clock' | 'locks'>> & {
    readonly app?: FakeApp
    readonly clock?: TestClock
    readonly locks?: ScheduleLockStore | null
  } = {},
): Harness {
  const app = options.app ?? fakeApp()
  const clock = options.clock ?? createTestClock(Date.UTC(2026, 10, 27, 10, 0))
  const logger = new MemoryLogger()
  const locks =
    options.locks === null ? undefined : (options.locks ?? new MemoryScheduleLockStore({ clock }))
  const { locks: _locks, app: _app, clock: _clock, ...rest } = options
  const scheduler = new Scheduler({
    ...rest,
    app,
    schedule: buildSchedule(app, definitions),
    logger,
    clock,
    isDown: options.isDown ?? (() => false),
    ...(locks === undefined ? {} : { locks: () => locks }),
  })
  return {
    app,
    logger,
    clock,
    locks: locks ?? new MemoryScheduleLockStore(),
    scheduler,
  }
}

const folders: string[] = []

/**
 * A temporary folder, removed by {@link cleanup}, and in any case after the test file (a file
 * that never calls `cleanup`, or a test that fails first, no longer leaks it).
 */
export function tempFolder(prefix = 'strut-schedule-'): string {
  const folder = makeTempDir(prefix)
  folders.push(folder)
  return folder
}

/** Remove every temporary folder (call in `afterEach`). */
export function cleanup(): void {
  for (const folder of folders.splice(0)) removeTempDir(folder)
}

/**
 * A stand-in for `node strut`: a script that acts on its first argument (the command name).
 *
 * | Command | Does |
 * |---|---|
 * | `ok` | prints its arguments, exits 0 |
 * | `fail` | prints to stderr, exits 3 |
 * | `sleep <ms>` | sleeps, then exits 0 |
 * | `hang` | never exits (ignores SIGTERM on POSIX) |
 * | `noisy` | prints 10 000 lines |
 * | `env` | prints `STRUT_SCHEDULE_PROBE` |
 * | `touch <file>` | appends a line to a file |
 */
export function fakeCli(folder: string): CommandLauncher {
  const script = join(folder, 'fake-strut.mjs')
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs'
const [command, ...args] = process.argv.slice(2)
switch (command) {
  case 'ok':
    process.stdout.write('ok ' + JSON.stringify(args) + '\\n')
    break
  case 'fail':
    process.stderr.write('it broke\\n')
    process.exitCode = 3
    break
  case 'sleep':
    await new Promise((resolve) => setTimeout(resolve, Number(args[0])))
    break
  case 'hang':
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1000)
    break
  case 'noisy':
    for (let i = 0; i < 10000; i++) process.stdout.write('line ' + i + '\\n')
    break
  case 'env':
    process.stdout.write(String(process.env.STRUT_SCHEDULE_PROBE))
    break
  case 'touch':
    appendFileSync(args[0], 'ran\\n')
    break
  default:
    process.exitCode = 2
}
`,
  )
  return { file: process.execPath, args: [script] }
}

/** A clock that is a plain function of a variable (for workers that read it repeatedly). */
export function clockAt(read: () => number): Clock {
  return { now: read }
}
