/**
 * The `schedule:*` commands in-process, through the real CLI runner: run, work (with an injected
 * stop signal and sleep), list, test, table and clear-locks; tasks registered with
 * `withSchedule()` and `app.addSchedule()`; the default database lock store; friendly errors.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAppCommands } from '../../src/console/commands/app/index.ts'
import {
  currentCliLauncher,
  findTask,
  formatWall,
  fromNow,
  type ScheduleCommandDeps,
  scheduleCommands,
} from '../../src/console/commands/app/schedule.ts'
import { BUILTIN_COMMANDS } from '../../src/console/commands/builtins.ts'
import type { AnyCommand } from '../../src/console/framework/command.ts'
import type { Prompter } from '../../src/console/framework/prompter.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { ClockToken, TenantDirectoryToken } from '../../src/core/tokens.ts'
import { configureOrm, resetTenancyForTests } from '../../src/database/orm/config.ts'
import { Application } from '../../src/foundation/application.ts'
import { DatabaseConnectionToken } from '../../src/foundation/database.ts'
import {
  createScheduleLocksTable,
  MemoryScheduleLockStore,
  ScheduleLockStoreToken,
} from '../../src/schedule/locks.ts'
import {
  buildSchedule,
  defineSchedule,
  type ScheduleDefinition,
} from '../../src/schedule/schedule.ts'
import { cli } from '../console/helpers.ts'
import { cleanup, fakeCli, tempFolder } from '../schedule/support.ts'
import { appFolder, buildApp, cleanupFolders, type MemoryLogger, NOW, testEnv } from './helpers.ts'

afterEach(cleanupFolders)
afterEach(cleanup)

const SCHEDULE_NAMES = new Set(scheduleCommands({ load: async () => fail() }).map((c) => c.name))
const APP_NAMES = new Set(createAppCommands().map((c) => c.name))

function fail(): never {
  throw new Error('unexpected')
}

interface Setup {
  readonly base: string
  /** Built fresh for every command, as a new process would. */
  readonly make: () => { app: Application; logger: MemoryLogger }
  readonly locks: MemoryScheduleLockStore
  readonly logs: MemoryLogger[]
}

/** An app folder whose app (built per command) has `definitions` and shared memory locks. */
const SQLITE_IGNORE = ['*.sqlite', ''].join('\n')

function setup(
  definitions: readonly ScheduleDefinition[],
  options: {
    readonly env?: Readonly<Record<string, string>>
    readonly locks?: 'memory' | 'database'
  } = {},
): Setup {
  const base = appFolder(
    options.env?.['DB_CONNECTION'] === 'sqlite' ? { 'database/.gitignore': SQLITE_IGNORE } : {},
  )
  const locks = new MemoryScheduleLockStore({ clock: createTestClock(NOW) })
  const logs: MemoryLogger[] = []
  return {
    base,
    locks,
    logs,
    make: () => {
      const built = buildApp(base, { ...(options.env === undefined ? {} : { env: options.env }) })
      for (const definition of definitions) built.app.addSchedule(definition)
      if (options.locks !== 'database') built.app.container.value(ScheduleLockStoreToken, locks)
      logs.push(built.logger)
      return built
    },
  }
}

function builtins(
  app: () => Application,
  deps: Partial<ScheduleCommandDeps> = {},
): readonly AnyCommand[] {
  const load = async (): Promise<Application> => app()
  return [
    ...BUILTIN_COMMANDS.filter((c) => !APP_NAMES.has(c.name)),
    ...createAppCommands({ load }).filter((c) => !SCHEDULE_NAMES.has(c.name)),
    ...scheduleCommands({ load, ...deps }),
  ]
}

function run(
  argv: readonly string[],
  s: Setup,
  deps: Partial<ScheduleCommandDeps> = {},
  extra: { readonly prompter?: Prompter; readonly env?: Readonly<Record<string, string>> } = {},
) {
  return cli(argv, {
    cwd: s.base,
    builtins: builtins(() => s.make().app, { launcher: () => fakeCli(tempFolder()), ...deps }),
    env: { APP_ENV: 'testing', ...extra.env },
    now: NOW,
    ...(extra.prompter === undefined ? {} : { prompter: extra.prompter }),
  })
}

describe('schedule:run', () => {
  it('runs the due tasks (app and package schedules) and prints each', async () => {
    const ran: string[] = []
    const s = setup([
      defineSchedule((schedule) => {
        schedule.call('every-minute', () => void ran.push('every-minute'))
        schedule.call('not-now', () => void ran.push('never')).dailyAt('3:00')
      }),
      (schedule) => void schedule.command('ok', ['--from-package']),
    ])
    const result = await run(['schedule:run', '--json'], s)
    expect(result.code, result.stderr).toBe(0)
    expect(ran).toEqual(['every-minute'])
    const data = result.json().data as {
      minute: string
      results: { task: string; status: string }[]
    }
    expect(data.minute).toBe(new Date(NOW).toISOString())
    expect(data.results.map((r) => [r.task, r.status])).toEqual([
      ['call every-minute', 'success'],
      ['node strut ok --from-package', 'success'],
    ])
    const human = await run(['schedule:run'], s)
    expect(human.stdout).toContain('call every-minute')
    expect(s.logs.at(-1)?.messages('info')).toContain('Scheduled task finished')
  })

  it('exits 1 when a task failed and prints why', async () => {
    const s = setup([
      (schedule) => {
        schedule.command('fail')
        schedule.call('fine', () => undefined)
      },
    ])
    const result = await run(['schedule:run'], s)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Failed node strut fail: The process exited with code 3.')
    expect(result.stderr).toContain('[schedule_task_failed]')
  })

  it('RFC-0049: exits 1 when one tenant of an eachTenant() sweep failed, with the summary', async () => {
    const A = '0193a0b2-0000-7000-8000-0000000000a1'
    const B = '0193a0b2-0000-7000-8000-0000000000b2'
    const ran: string[] = []
    const s = setup([
      (schedule, app) => {
        // The definition runs after boot: turn tenancy on and bind a directory, as auth would.
        configureOrm({ tenancy: { column: 'tenant_id' } })
        app.container.value(TenantDirectoryToken, { list: async () => ({ ids: [A, B] }) })
        schedule
          .call('prune', ({ tenant }) => {
            if (tenant === A) throw new Error('boom')
            ran.push(tenant ?? '')
          })
          .eachTenant()
      },
    ])
    try {
      const result = await run(['schedule:run', '--json'], s)
      expect(result.code).toBe(1)
      expect(ran).toEqual([B])
      const [entry] = (result.json().data as { results: Record<string, unknown>[] }).results
      expect(entry).toMatchObject({
        status: 'failed',
        code: 'schedule_tenant_runs_failed',
        tenants: { visited: 2, succeeded: 1, failed: [{ tenant: A, message: 'boom' }] },
      })
      const listed = await run(['schedule:list'], s)
      expect(listed.stdout).toContain('each tenant')
    } finally {
      resetTenancyForTests()
    }
  })

  it('says when nothing is due, and prints skips', async () => {
    const s = setup([(schedule) => void schedule.call('x', () => undefined).hourlyAt(30)])
    const result = await run(['schedule:run'], s)
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('No scheduled tasks are due.')
    const skipped = setup([
      (schedule) => void schedule.call('prod', () => undefined).environments('production'),
    ])
    expect((await run(['schedule:run'], skipped)).stderr).toContain(
      'Skipped call prod: not this environment',
    )
  })

  it('turns a bad schedule into a friendly validation error', async () => {
    const s = setup([(schedule) => void schedule.call('x', () => undefined).timezone('Mars/Base')])
    const result = await run(['schedule:run', '--json'], s)
    expect(result.code).toBe(3)
    expect(result.json().error?.code).toBe('invalid_timezone')
    expect(result.json().error?.message).toContain('IANA')
  })

  it('warns about a routes/console.ts that was never imported', async () => {
    const s = setup([])
    mkdirSync(join(s.base, 'routes'), { recursive: true })
    writeFileSync(join(s.base, 'routes', 'console.ts'), 'export default () => {}\n')
    const result = await run(['schedule:run', '--json'], s)
    expect(result.json().warnings.join(' ')).toContain('routes/console.ts exists')
  })

  it('uses the schedule_locks table on the app database by default', async () => {
    const env = { DB_CONNECTION: 'sqlite' }
    let runs = 0
    const s = setup([(schedule) => void schedule.call('locked', () => void runs++).onOneServer()], {
      env,
      locks: 'database',
    })
    // Without the table the task fails closed.
    const missing = await run(['schedule:run', '--json'], s)
    expect(missing.code).toBe(1)
    expect(JSON.stringify(missing.json().data)).toContain('schedule_locks_unavailable')
    expect(runs).toBe(0)
    const { app } = s.make()
    await app.boot()
    await createScheduleLocksTable(app.make(DatabaseConnectionToken))
    await app.shutdown()
    expect((await run(['schedule:run'], s)).code).toBe(0)
    expect(runs).toBe(1)
    // Same minute again (a second server): skipped.
    const again = await run(['schedule:run', '--json'], s)
    expect(JSON.stringify(again.json().data)).toContain('other_server')
    expect(runs).toBe(1)
    // clear-locks frees it.
    const cleared = await run(['schedule:clear-locks', '--json'], s)
    expect(cleared.code, cleared.stderr).toBe(0)
    expect(cleared.json().data).toEqual({ removed: 1 })
    await run(['schedule:run'], s)
    expect(runs).toBe(2)
  })

  it('reports a missing lock table on clear-locks with the fix', async () => {
    const s = setup([], { env: { DB_CONNECTION: 'sqlite' }, locks: 'database' })
    const result = await run(['schedule:clear-locks', '--json'], s)
    expect(result.code).toBe(3)
    expect(result.json().error?.code).toBe('schedule_locks_unavailable')
    expect(result.json().error?.message).toContain('schedule:table')
  })

  it('refuses clear-locks for a store that cannot list locks', async () => {
    const s = setup([])
    const make = s.make
    const custom = {
      ...s,
      make: () => {
        const built = make()
        built.app.container.value(ScheduleLockStoreToken, {
          acquire: async () => true,
          release: async () => true,
        })
        return built
      },
    }
    const result = await run(['schedule:clear-locks', '--json'], custom)
    expect(result.json().error?.code).toBe('schedule_locks_unclearable')
  })
})

describe('schedule:work', () => {
  it('ticks every minute and stops gracefully on the stop signal', async () => {
    const ran: number[] = []
    const s = setup([
      (schedule) =>
        void schedule.call(
          'tick',
          ({ app }) => void ran.push(app.container.make(ClockToken).now()),
        ),
    ])
    let stop: () => void = () => undefined
    let unlistened = false
    const clock = createTestClock(NOW + 5000)
    const app = s.make().app
    app.container.value(ClockToken, clock)
    const result = await cli(['schedule:work', '--json'], {
      cwd: s.base,
      builtins: builtins(() => app, {
        launcher: () => fakeCli(tempFolder()),
        onStopSignal: (fn) => {
          stop = fn
          return () => {
            unlistened = true
          }
        },
        sleep: async (ms) => {
          clock.advance(ms)
          await new Promise((resolve) => setImmediate(resolve))
          if (ran.length >= 2) stop()
        },
      }),
      env: { APP_ENV: 'testing' },
      now: NOW,
    })
    expect(result.code, result.stderr).toBe(0)
    expect(result.json().data).toEqual({ ticks: 2, failed: 0 })
    expect(ran).toHaveLength(2)
    expect(unlistened).toBe(true)
  })

  it('stops after maxTicks (tests) and prints tick results', async () => {
    const s = setup([(schedule) => void schedule.call('t', () => undefined)])
    const clock = createTestClock(NOW)
    const app = s.make().app
    app.container.value(ClockToken, clock)
    const result = await cli(['schedule:work'], {
      cwd: s.base,
      builtins: builtins(() => app, {
        maxTicks: 1,
        onStopSignal: () => () => undefined,
        sleep: async (ms) => clock.advance(ms),
      }),
      env: { APP_ENV: 'testing' },
      now: NOW,
    })
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('call t')
    expect(result.stdout).toContain('Scheduler stopped after 1 minute(s).')
  })
})

describe('schedule:list', () => {
  it('lists every task with its next run in its zone, or in --timezone', async () => {
    const s = setup([
      (schedule) => {
        schedule
          .command('reports:send')
          .weekdays()
          .at('8:00')
          .timezone('Asia/Kolkata')
          .withoutOverlapping()
        schedule
          .call('never', () => undefined)
          .cron('0 0 31 2 *')
          .onOneServer()
        schedule
          .exec('pg_dump')
          .daily()
          .runInBackground()
          .timeout(60)
          .environments('production')
          .when(true)
          .evenInMaintenanceMode()
      },
    ])
    const result = await run(['schedule:list', '--json'], s)
    expect(result.code, result.stderr).toBe(0)
    const tasks = (result.json().data as { tasks: Record<string, unknown>[] }).tasks
    // NOW is Saturday 2026-11-14 10:00 UTC: the next weekday 08:00 IST is Monday 02:30 UTC.
    expect(tasks[0]).toMatchObject({
      task: 'node strut reports:send',
      expression: '0 8 * * 1-5',
      timezone: 'Asia/Kolkata',
      next: '2026-11-16T02:30:00.000Z',
      nextLocal: '2026-11-16 08:00 Asia/Kolkata',
      options: 'without overlapping',
    })
    expect(tasks[1]).toMatchObject({ next: null, options: 'one server' })
    expect(tasks[2]?.['options']).toBe(
      'background, timeout 60s, env production, conditions, in maintenance',
    )
    const zoned = await run(['schedule:list', '--timezone=America/New_York', '--json'], s)
    const first = (zoned.json().data as { tasks: { nextLocal: string }[] }).tasks[0]
    expect(first?.nextLocal).toBe('2026-11-15 21:30 America/New_York')
    const human = await run(['schedule:list'], s)
    expect(human.stdout).toContain('0 8 * * 1-5')
    expect(human.stdout).toContain('never')
    const bad = await run(['schedule:list', '--timezone=Nowhere', '--json'], s)
    expect(bad.json().error?.code).toBe('invalid_timezone')
  })

  it('says when there are no tasks', async () => {
    const result = await run(['schedule:list'], setup([]))
    expect(result.stderr).toContain('The app has no scheduled tasks.')
  })
})

describe('schedule:test', () => {
  const definitions: readonly ScheduleDefinition[] = [
    (schedule) => {
      schedule
        .call('report', () => undefined)
        .yearly()
        .name('reports.yearly')
      schedule.command('ok', ['x']).yearly()
      schedule.command('ok', ['y']).yearly()
      schedule
        .call('broken', () => {
          throw new Error('nope')
        })
        .yearly()
    },
  ]

  it('runs a task by name, id, label or target', async () => {
    const s = setup(definitions)
    for (const name of [
      'reports.yearly',
      'schedule:reports.yearly',
      'call report',
      'node strut ok x',
    ]) {
      const result = await run(['schedule:test', `--name=${name}`, '--json'], s)
      expect(result.code, `${name}: ${result.stderr}`).toBe(0)
    }
    const failed = await run(['schedule:test', '--name=broken', '--json'], s)
    expect(failed.code).toBe(1)
  })

  it('refuses unknown and ambiguous names, and asks only when it can', async () => {
    const s = setup(definitions)
    const unknown = await run(['schedule:test', '--name=nope', '--json'], s)
    expect(unknown.json().error?.code).toBe('schedule_task_not_found')
    const ambiguous = await run(['schedule:test', '--name=ok', '--json'], s)
    expect(ambiguous.json().error?.code).toBe('schedule_task_ambiguous')
    const required = await run(['schedule:test', '--json'], s)
    expect(required.json().error?.code).toBe('schedule_task_required')
    const prompter: Prompter = {
      interactive: true,
      confirm: async () => true,
      text: async () => '',
      select: async (_message, choices) => choices[0]?.value ?? '',
    }
    const asked = await run(['schedule:test', '--json'], s, {}, { prompter })
    expect(asked.code, asked.stderr).toBe(0)
    const empty = await run(['schedule:test', '--json'], setup([]))
    expect(empty.json().error?.code).toBe('schedule_empty')
  })
})

describe('schedule:table', () => {
  it('writes the migration once (unless --force)', async () => {
    const base = appFolder()
    const first = await cli(['schedule:table', '--json'], {
      cwd: base,
      builtins: builtins(() => buildApp(base).app),
      env: { APP_ENV: 'testing' },
      now: NOW,
    })
    expect(first.code, first.stderr).toBe(0)
    const folder = join(base, 'database', 'migrations')
    const files = readdirSync(folder)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/_create_schedule_locks_table\.ts$/)
    expect(readFileSync(join(folder, files[0] ?? ''), 'utf8')).toContain(
      "schema.create('schedule_locks'",
    )
    const again = await cli(['schedule:table', '--json'], {
      cwd: base,
      builtins: builtins(() => buildApp(base).app),
      env: { APP_ENV: 'testing' },
      now: NOW,
    })
    expect(again.json().error?.code).toBe('migration_exists')
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const forced = await cli(['schedule:table', '--force'], {
      cwd: base,
      builtins: builtins(() => buildApp(base).app),
      env: { APP_ENV: 'testing' },
      now: NOW,
    })
    expect(forced.code, forced.stderr).toBe(0)
    expect(readdirSync(folder)).toHaveLength(2)
  })
})

describe('helpers', () => {
  it('formats wall times and distances', () => {
    expect(formatWall(Date.UTC(2026, 0, 2, 3, 4), 'UTC')).toBe('2026-01-02 03:04')
    expect(fromNow(60_000)).toBe('in 1 minute')
    expect(fromNow(5 * 60_000)).toBe('in 5 minutes')
    expect(fromNow(60 * 60_000)).toBe('in 1 hour')
    expect(fromNow(30 * 3_600_000)).toBe('in 30 hours')
    expect(fromNow(24 * 3_600_000 * 3)).toBe('in 3 days')
    expect(fromNow(24 * 3_600_000 * 2)).toBe('in 2 days')
  })

  it('launches the CLI this process runs, without debugger flags', () => {
    const launcher = currentCliLauncher()
    expect(launcher.file).toBe(process.execPath)
    expect(launcher.args.at(-1)).toBe(process.argv[1])
    expect(launcher.args.some((arg) => arg.startsWith('--inspect'))).toBe(false)
    const saved = process.argv[1]
    try {
      process.argv[1] = ''
      expect(() => currentCliLauncher()).toThrow('started from a script')
    } finally {
      process.argv[1] = saved ?? ''
    }
  })

  it('finds tasks', () => {
    const app = buildApp(appFolder()).app
    const schedule = buildSchedule(
      {
        basePath: app.basePath,
        container: app.container,
        environment: 'testing',
        config: () => undefined,
        run: (w) => w(),
      },
      [(s) => void s.command('a').name('first')],
    )
    expect(findTask(schedule.tasks, 'first').target).toBe('a')
    expect(existsSync(app.basePath)).toBe(true)
  })

  it('withSchedule() and addSchedule() refuse non-functions; schedules keep their order', () => {
    const first: ScheduleDefinition = () => undefined
    const second: ScheduleDefinition = () => undefined
    const app = Application.configure({ basePath: appFolder(), env: testEnv })
      .withSchedule(first)
      .create()
    app.addSchedule(second)
    expect(app.schedules).toEqual([first, second])
    expect(() => app.addSchedule('x' as never)).toThrow(
      'addSchedule() needs a schedule definition.',
    )
    expect(() =>
      Application.configure({ basePath: appFolder() }).withSchedule(42 as never),
    ).toThrow('withSchedule() needs a schedule definition.')
  })
})
