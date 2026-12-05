/**
 * The task builder and the schedule: every frequency helper's expression, validation (each error
 * names the task), freezing, identities and duplicates, wall-clock windows.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isScheduleError } from '../../src/schedule/errors.ts'
import {
  buildSchedule,
  defineSchedule,
  Schedule,
  scheduleTimeZone,
} from '../../src/schedule/schedule.ts'
import { parseTimeOfDay, type ScheduleApp, type ScheduledTask } from '../../src/schedule/task.ts'
import { wallTime } from '../../src/schedule/zoned.ts'
import { fakeApp } from './support.ts'

const BASE = join(process.cwd(), 'app-root')
const task = (): ScheduledTask => new Schedule({ basePath: BASE }).command('reports:send')

function failure(work: () => unknown): { code: string; message: string; hint: string } {
  try {
    work()
  } catch (error) {
    if (isScheduleError(error))
      return { code: error.code, message: error.message, hint: error.hint }
    throw error
  }
  throw new Error('did not throw')
}

describe('frequencies', () => {
  it.each([
    ['default', (t: ScheduledTask) => t, '* * * * *'],
    ['everyMinute', (t: ScheduledTask) => t.daily().everyMinute(), '* 0 * * *'],
    ['everyTwoMinutes', (t: ScheduledTask) => t.everyTwoMinutes(), '*/2 * * * *'],
    ['everyThreeMinutes', (t: ScheduledTask) => t.everyThreeMinutes(), '*/3 * * * *'],
    ['everyFourMinutes', (t: ScheduledTask) => t.everyFourMinutes(), '*/4 * * * *'],
    ['everyFiveMinutes', (t: ScheduledTask) => t.everyFiveMinutes(), '*/5 * * * *'],
    ['everyTenMinutes', (t: ScheduledTask) => t.everyTenMinutes(), '*/10 * * * *'],
    ['everyFifteenMinutes', (t: ScheduledTask) => t.everyFifteenMinutes(), '*/15 * * * *'],
    ['everyThirtyMinutes', (t: ScheduledTask) => t.everyThirtyMinutes(), '0,30 * * * *'],
    ['hourly', (t: ScheduledTask) => t.hourly(), '0 * * * *'],
    ['hourlyAt', (t: ScheduledTask) => t.hourlyAt(17), '17 * * * *'],
    ['hourlyAt list', (t: ScheduledTask) => t.hourlyAt([5, 35]), '5,35 * * * *'],
    ['everyOddHour', (t: ScheduledTask) => t.everyOddHour(), '0 1-23/2 * * *'],
    ['everyTwoHours', (t: ScheduledTask) => t.everyTwoHours(15), '15 */2 * * *'],
    ['everyThreeHours', (t: ScheduledTask) => t.everyThreeHours(), '0 */3 * * *'],
    ['everyFourHours', (t: ScheduledTask) => t.everyFourHours(), '0 */4 * * *'],
    ['everySixHours', (t: ScheduledTask) => t.everySixHours(), '0 */6 * * *'],
    ['daily', (t: ScheduledTask) => t.daily(), '0 0 * * *'],
    ['dailyAt', (t: ScheduledTask) => t.dailyAt('13:05'), '5 13 * * *'],
    ['at H', (t: ScheduledTask) => t.at('7'), '0 7 * * *'],
    ['twiceDaily', (t: ScheduledTask) => t.twiceDaily(), '0 1,13 * * *'],
    ['twiceDaily reversed', (t: ScheduledTask) => t.twiceDaily(20, 8), '0 8,20 * * *'],
    ['twiceDaily same hour', (t: ScheduledTask) => t.twiceDaily(8, 8), '0 8 * * *'],
    ['twiceDailyAt', (t: ScheduledTask) => t.twiceDailyAt(1, 13, 15), '15 1,13 * * *'],
    ['weekly', (t: ScheduledTask) => t.weekly(), '0 0 * * 0'],
    ['weeklyOn', (t: ScheduledTask) => t.weeklyOn(1, '8:00'), '0 8 * * 1'],
    ['monthly', (t: ScheduledTask) => t.monthly(), '0 0 1 * *'],
    ['monthlyOn', (t: ScheduledTask) => t.monthlyOn(4, '15:00'), '0 15 4 * *'],
    ['twiceMonthly', (t: ScheduledTask) => t.twiceMonthly(1, 16, '13:00'), '0 13 1,16 * *'],
    ['twiceMonthly same day', (t: ScheduledTask) => t.twiceMonthly(5, 5), '0 0 5 * *'],
    ['lastDayOfMonth', (t: ScheduledTask) => t.lastDayOfMonth('15:00'), '0 15 * * *'],
    ['quarterly', (t: ScheduledTask) => t.quarterly(), '0 0 1 1-12/3 *'],
    ['quarterlyOn', (t: ScheduledTask) => t.quarterlyOn(4, '14:00'), '0 14 4 1-12/3 *'],
    ['yearly', (t: ScheduledTask) => t.yearly(), '0 0 1 1 *'],
    ['yearlyOn', (t: ScheduledTask) => t.yearlyOn(6, 1, '17:00'), '0 17 1 6 *'],
    ['weekdays().at()', (t: ScheduledTask) => t.weekdays().at('08:00'), '0 8 * * 1-5'],
    ['weekends', (t: ScheduledTask) => t.weekends(), '* * * * 0,6'],
    ['sundays', (t: ScheduledTask) => t.sundays(), '* * * * 0'],
    ['mondays', (t: ScheduledTask) => t.mondays(), '* * * * 1'],
    ['tuesdays', (t: ScheduledTask) => t.tuesdays(), '* * * * 2'],
    ['wednesdays', (t: ScheduledTask) => t.wednesdays(), '* * * * 3'],
    ['thursdays', (t: ScheduledTask) => t.thursdays(), '* * * * 4'],
    ['fridays', (t: ScheduledTask) => t.fridays(), '* * * * 5'],
    ['saturdays', (t: ScheduledTask) => t.saturdays(), '* * * * 6'],
    ['days', (t: ScheduledTask) => t.days([3, 0, 3]), '* * * * 0,3'],
    ['cron', (t: ScheduledTask) => t.cron('@hourly'), '0 * * * *'],
    ['cron then helper', (t: ScheduledTask) => t.cron('*/5 * * * *').at('2:00'), '0 2 * * *'],
  ])('%s', (_name, build, expression) => {
    expect(build(task()).expression).toBe(expression)
  })
})

describe('validation names the task and says how to fix it', () => {
  it.each([
    ['a bad time', () => task().dailyAt('25:00'), 'invalid_time'],
    ['a time with seconds', () => task().at('10:00:00'), 'invalid_time'],
    ['a minute out of range', () => task().hourlyAt(60), 'invalid_schedule_option'],
    ['a fractional minute', () => task().hourlyAt(1.5), 'invalid_schedule_option'],
    ['a bad hour', () => task().twiceDaily(1, 24), 'invalid_schedule_option'],
    ['a bad day of month', () => task().monthlyOn(32), 'invalid_schedule_option'],
    ['a bad month', () => task().yearlyOn(13), 'invalid_schedule_option'],
    ['a bad weekday', () => task().days([7]), 'invalid_schedule_option'],
    ['no weekdays', () => task().days([]), 'invalid_schedule_option'],
    ['a bad cron', () => task().cron('61 * * * *'), 'invalid_cron'],
    ['a bad zone', () => task().timezone('Mars/Olympus'), 'invalid_timezone'],
    ['a zero lock lifetime', () => task().withoutOverlapping(0), 'invalid_schedule_option'],
    ['a zero timeout', () => task().timeout(0), 'invalid_schedule_option'],
    ['a bad name', () => task().name('has space'), 'invalid_schedule_option'],
    ['a hook that is not a function', () => task().before(42 as never), 'invalid_schedule_option'],
    ['a bad window', () => task().between('7:00', 'late'), 'invalid_time'],
  ])('%s', (_name, work, code) => {
    const error = failure(work)
    expect(error.code).toBe(code)
    expect(error.message).toContain("schedule.command('reports:send')")
    expect(error.hint.length).toBeGreaterThan(10)
  })

  it('checks what runs', () => {
    const schedule = new Schedule({ basePath: BASE })
    expect(failure(() => schedule.command('--force')).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.command('Reports:Send')).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.command('ok', ['a\0b'])).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.command('ok', 'not-an-array' as never)).code).toBe(
      'invalid_schedule_option',
    )
    expect(failure(() => schedule.exec('')).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.call('', () => undefined)).code).toBe('schedule_task_unnamed')
    expect(failure(() => schedule.call('x', 'nope' as never)).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.job({ dispatch: async () => 'id' })).code).toBe(
      'schedule_task_unnamed',
    )
    expect(failure(() => schedule.job({} as never)).code).toBe('invalid_schedule_option')
    expect(failure(() => schedule.job(null as never)).code).toBe('invalid_schedule_option')
    expect(failure(() => defineSchedule('nope' as never)).code).toBe('invalid_schedule_option')
  })

  it('takes the job name from the job, or a given one', () => {
    const schedule = new Schedule({ basePath: BASE })
    const job = { job: { name: 'prune-tokens' }, dispatch: async () => 'id' }
    expect(schedule.job(job).target).toBe('prune-tokens')
    expect(schedule.job(job, 'prune-nightly').target).toBe('prune-nightly')
  })

  it('keeps output files inside the app, and only for processes', () => {
    const schedule = new Schedule({ basePath: BASE })
    expect(schedule.command('report').sendOutputTo('storage/logs/r.log').output).toEqual({
      path: join(BASE, 'storage', 'logs', 'r.log'),
      append: false,
    })
    expect(schedule.exec('pg_dump').appendOutputTo('storage/b.log').output?.append).toBe(true)
    for (const path of ['../outside.log', '/etc/passwd', '', '.']) {
      expect(failure(() => schedule.command('report').sendOutputTo(path)).code).toBe(
        'schedule_output_outside_app',
      )
    }
    expect(failure(() => schedule.call('x', () => undefined).sendOutputTo('a.log')).code).toBe(
      'invalid_schedule_option',
    )
  })

  it('parses times of day', () => {
    expect(parseTimeOfDay('2:30', 'x')).toEqual({ hour: 2, minute: 30 })
    expect(parseTimeOfDay(' 14:05 ', 'x')).toEqual({ hour: 14, minute: 5 })
    expect(parseTimeOfDay('0', 'x')).toEqual({ hour: 0, minute: 0 })
    expect(failure(() => parseTimeOfDay('2:5', 'x')).code).toBe('invalid_time')
    expect(failure(() => parseTimeOfDay(5 as never, 'x')).code).toBe('invalid_time')
  })
})

describe('freezing and identity', () => {
  it('fixes the zone and refuses changes afterwards', () => {
    const t = task().daily().freeze('Europe/Berlin')
    expect(t.timeZone).toBe('Europe/Berlin')
    expect(t.cronExpression.expression).toBe('0 0 * * *')
    expect(t.frozen).toBe(true)
    expect(failure(() => t.hourly()).message).toContain('after the schedule was built')
    expect(failure(() => t.timezone('UTC')).code).toBe('invalid_schedule_option')
    expect(t.freeze('UTC').timeZone).toBe('Europe/Berlin')
  })

  it('keeps an explicit zone and checks the default one', () => {
    expect(task().timezone('Asia/Kolkata').freeze('UTC').timeZone).toBe('Asia/Kolkata')
    expect(failure(() => task().freeze('Nowhere/Land')).code).toBe('invalid_timezone')
  })

  it('refuses reads before freezing', () => {
    expect(failure(() => task().id).code).toBe('invalid_schedule_option')
  })

  it('hashes kind, target, args, expression and zone into the identity', () => {
    const id = (build: (s: Schedule) => ScheduledTask): string =>
      build(new Schedule({ basePath: BASE })).freeze('UTC').id
    const base = id((s) => s.command('a', ['x']).daily())
    expect(base).toMatch(/^schedule:[0-9a-f]{40}$/)
    expect(id((s) => s.command('a', ['x']).daily())).toBe(base)
    expect(id((s) => s.command('a', ['y']).daily())).not.toBe(base)
    expect(id((s) => s.command('a', ['x']).hourly())).not.toBe(base)
    expect(id((s) => s.command('a', ['x']).daily().timezone('Asia/Kolkata'))).not.toBe(base)
    expect(id((s) => s.exec('a', ['x']).daily())).not.toBe(base)
    expect(id((s) => s.command('a').name('reports.daily'))).toBe('schedule:reports.daily')
  })

  it('labels tasks', () => {
    const schedule = new Schedule({ basePath: BASE })
    expect(schedule.command('a:b', ['--x']).label).toBe('node strut a:b --x')
    expect(schedule.exec('pg_dump', ['-f', 'x']).label).toBe('pg_dump -f x')
    expect(schedule.call('prune', () => undefined).label).toBe('call prune')
    expect(schedule.job({ job: { name: 'j' }, dispatch: async () => 1 }).label).toBe('job j')
    expect(schedule.command('a').description('Nightly report').label).toBe('Nightly report')
  })
})

describe('buildSchedule', () => {
  it('runs every definition as the app, then seals', () => {
    const app = fakeApp({ config: { 'app.timezone': 'Europe/Berlin' } })
    const seen: ScheduleApp[] = []
    const schedule = buildSchedule(app, [
      defineSchedule((s, a) => {
        seen.push(a)
        s.command('one').daily()
      }),
      (s) => {
        s.call('two', () => undefined)
          .hourly()
          .timezone('UTC')
      },
    ])
    expect(seen).toEqual([app])
    expect(app.runs).toBe(2)
    expect(schedule.tasks.map((t) => [t.label, t.timeZone])).toEqual([
      ['node strut one', 'Europe/Berlin'],
      ['call two', 'UTC'],
    ])
    expect(failure(() => schedule.command('late')).message).toContain(
      'after the schedule was built',
    )
  })

  it('reads the default zone from app.schedule_timezone, then app.timezone, then UTC', () => {
    expect(
      scheduleTimeZone(
        fakeApp({ config: { 'app.schedule_timezone': 'Asia/Kolkata', 'app.timezone': 'UTC' } }),
      ),
    ).toBe('Asia/Kolkata')
    expect(scheduleTimeZone(fakeApp({ config: { 'app.timezone': 'Europe/Berlin' } }))).toBe(
      'Europe/Berlin',
    )
    expect(scheduleTimeZone(fakeApp({ config: { 'app.timezone': '' } }))).toBe('UTC')
    expect(scheduleTimeZone(fakeApp())).toBe('UTC')
  })

  it('refuses two tasks with one identity, naming both', () => {
    const app = fakeApp()
    const duplicate = failure(() =>
      buildSchedule(app, [
        (s) => {
          s.command('a').daily()
          s.command('a').daily()
        },
      ]),
    )
    expect(duplicate.code).toBe('schedule_duplicate_task')
    expect(duplicate.hint).toContain('remove one')
    const named = failure(() =>
      buildSchedule(app, [
        (s) => {
          s.command('a').name('x')
          s.command('b').name('x')
        },
      ]),
    )
    expect(named.hint).toContain('own .name()')
    // The same command at two times is fine.
    expect(
      buildSchedule(app, [
        (s) => {
          s.command('a').dailyAt('1:00')
          s.command('a').dailyAt('13:00')
        },
      ]).tasks,
    ).toHaveLength(2)
  })

  it('lets a definition’s error through (a broken schedule must not half-run)', () => {
    expect(() =>
      buildSchedule(fakeApp(), [
        () => {
          throw new Error('broken definition')
        },
      ]),
    ).toThrow('broken definition')
  })
})

describe('wall-clock windows and conditions', () => {
  const at = (hour: number, minute = 0) => wallTime(Date.UTC(2026, 10, 27, hour, minute), 'UTC')

  it('between is inclusive and wraps midnight', () => {
    const day = task().between('7:00', '22:00')
    expect(day.acceptsWall(at(7))).toBe(true)
    expect(day.acceptsWall(at(22))).toBe(true)
    expect(day.acceptsWall(at(22, 1))).toBe(false)
    expect(day.acceptsWall(at(6, 59))).toBe(false)
    const night = task().between('22:00', '2:00')
    expect(night.acceptsWall(at(23))).toBe(true)
    expect(night.acceptsWall(at(1))).toBe(true)
    expect(night.acceptsWall(at(12))).toBe(false)
  })

  it('unlessBetween is the opposite', () => {
    const quiet = task().unlessBetween('23:00', '4:00')
    expect(quiet.acceptsWall(at(23, 30))).toBe(false)
    expect(quiet.acceptsWall(at(12))).toBe(true)
  })

  it('lastDayOfMonth().weekdays() means the last day AND a weekday; a new day clears it', () => {
    const app = fakeApp()
    const schedule = buildSchedule(app, [
      (s) => {
        s.command('a').lastDayOfMonth().weekdays()
        s.command('b').lastDayOfMonth().monthlyOn(5)
      },
    ])
    const [lastWeekday, fifth] = schedule.tasks
    const wall = (y: number, m: number, d: number) => wallTime(Date.UTC(y, m - 1, d), 'UTC')
    // 30 November 2026 is a Monday (the last day); 31 October 2026 a Saturday.
    expect(lastWeekday?.acceptsWall(wall(2026, 11, 30))).toBe(true)
    expect(lastWeekday?.acceptsWall(wall(2026, 10, 31))).toBe(true)
    expect(lastWeekday?.cronExpression.dayOfMonthRestricted).toBe(false)
    expect(lastWeekday?.expression).toBe('0 0 * * 1-5')
    expect(fifth?.onLastDayOfMonth).toBe(false)
    expect(fifth?.acceptsWall(wall(2026, 11, 5))).toBe(true)
  })

  it('accepts output names that merely start with two dots', () => {
    const schedule = new Schedule({ basePath: BASE })
    expect(schedule.command('r').sendOutputTo('..cache/x.log').output?.path).toBe(
      join(BASE, '..cache', 'x.log'),
    )
  })

  it('lastDayOfMonth only accepts the last day', () => {
    const last = task().lastDayOfMonth()
    const wall = (y: number, m: number, d: number) => wallTime(Date.UTC(y, m - 1, d), 'UTC')
    expect(last.acceptsWall(wall(2026, 2, 28))).toBe(true)
    expect(last.acceptsWall(wall(2028, 2, 28))).toBe(false)
    expect(last.acceptsWall(wall(2028, 2, 29))).toBe(true)
    expect(last.acceptsWall(wall(2026, 4, 30))).toBe(true)
    expect(last.acceptsWall(wall(2026, 5, 30))).toBe(false)
  })

  it('evaluates when/skip in order, as the app, with booleans or functions', async () => {
    const app = fakeApp()
    expect(await task().when(true).conditionsAllow(app)).toBe(true)
    expect(await task().when(false).conditionsAllow(app)).toBe(false)
    expect(await task().skip(true).conditionsAllow(app)).toBe(false)
    expect(
      await task()
        .skip(async () => false)
        .conditionsAllow(app),
    ).toBe(true)
    expect(
      await task()
        .when(() => true)
        .skip(() => true)
        .conditionsAllow(app),
    ).toBe(false)
    expect(task().hasConditions).toBe(false)
    expect(task().when(true).hasConditions).toBe(true)
  })

  it('environments', () => {
    const t = task().environments('production', 'staging')
    expect(t.runsIn('production')).toBe(true)
    expect(t.runsIn('local')).toBe(false)
    expect(task().runsIn('anything')).toBe(true)
  })
})
