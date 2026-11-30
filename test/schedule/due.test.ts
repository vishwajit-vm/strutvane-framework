/**
 * The due-check and the next run across time zones and DST transitions.
 *
 * Fixed facts used below (IANA tzdata, 2026):
 * - Europe/Berlin: clocks jump 02:00 → 03:00 on 29 March (01:00 UTC), fall back 03:00 → 02:00 on
 *   25 October (01:00 UTC).
 * - America/New_York: 02:00 → 03:00 on 8 March (07:00 UTC), 02:00 → 01:00 on 1 November (06:00 UTC).
 * - Australia/Lord_Howe: a 30-minute shift; 02:00 → 01:30 on 5 April (15:00 UTC on the 4th),
 *   02:00 → 02:30 on 4 October (15:30 UTC on the 3rd).
 * - Asia/Kolkata: +05:30 all year. Pacific/Apia skipped 30 December 2011 entirely.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseCron } from '../../src/schedule/cron.ts'
import { isDue, nextRun } from '../../src/schedule/due.ts'
import {
  assertTimeZone,
  instantsFor,
  isTimeZone,
  offsetAt,
  wallTime,
} from '../../src/schedule/zoned.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const utc = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi)

/** Every minute in [from, to) at which the expression is due. */
function dueMinutes(expression: string, zone: string, from: number, to: number): number[] {
  const expr = parseCron(expression)
  const out: number[] = []
  for (let t = from; t < to; t += MINUTE) if (isDue(expr, zone, t)) out.push(t)
  return out
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16)

describe('zoned time', () => {
  it('knows real zones and refuses made-up ones', () => {
    expect(isTimeZone('Europe/Berlin')).toBe(true)
    expect(isTimeZone('UTC')).toBe(true)
    expect(isTimeZone('Mars/Olympus')).toBe(false)
    expect(isTimeZone('')).toBe(false)
    expect(isTimeZone('x'.repeat(65))).toBe(false)
    expect(() => assertTimeZone('Mars/Olympus', 'schedule.command(x)')).toThrow(
      /schedule.command\(x\) uses the time zone "Mars\/Olympus"/,
    )
  })

  it('reads wall clocks with offsets and weekdays', () => {
    expect(wallTime(utc(2026, 1, 1, 12), 'Asia/Kolkata')).toEqual({
      year: 2026,
      month: 1,
      day: 1,
      hour: 17,
      minute: 30,
      dayOfWeek: 4,
    })
    expect(wallTime(utc(2026, 1, 1, 0, 30), 'America/New_York').day).toBe(31)
    expect(offsetAt(utc(2026, 7, 1), 'Europe/Berlin')).toBe(2 * HOUR)
    expect(offsetAt(utc(2026, 1, 1), 'Europe/Berlin')).toBe(HOUR)
  })

  it('maps a wall time to zero, one or two instants', () => {
    const at = (h: number, mi: number, d: number, mo: number) => ({
      year: 2026,
      month: mo,
      day: d,
      hour: h,
      minute: mi,
    })
    expect(instantsFor(at(2, 30, 29, 3), 'Europe/Berlin')).toEqual([])
    expect(instantsFor(at(2, 30, 25, 10), 'Europe/Berlin')).toEqual([
      utc(2026, 10, 25, 0, 30),
      utc(2026, 10, 25, 1, 30),
    ])
    expect(instantsFor(at(12, 0, 1, 6), 'Europe/Berlin')).toEqual([utc(2026, 6, 1, 10)])
    expect(instantsFor(at(12, 0, 1, 6), 'UTC')).toEqual([utc(2026, 6, 1, 12)])
  })
})

describe('isDue: ordinary days', () => {
  it('matches the wall clock of the task zone', () => {
    const expr = parseCron('0 9 * * *')
    expect(isDue(expr, 'Asia/Kolkata', utc(2026, 1, 1, 3, 30))).toBe(true)
    expect(isDue(expr, 'Asia/Kolkata', utc(2026, 1, 1, 9))).toBe(false)
    expect(isDue(expr, 'UTC', utc(2026, 1, 1, 9))).toBe(true)
    // Seconds inside the minute don't matter.
    expect(isDue(expr, 'UTC', utc(2026, 1, 1, 9) + 59_999)).toBe(true)
  })

  it('uses the zone’s calendar day for day-of-week', () => {
    // 23:30 Sunday in New York is 04:30 Monday UTC.
    const sundays = parseCron('30 23 * * SUN')
    expect(isDue(sundays, 'America/New_York', utc(2026, 11, 16, 4, 30))).toBe(true)
    expect(isDue(sundays, 'UTC', utc(2026, 11, 16, 4, 30))).toBe(false)
  })

  it('fires once a day for a daily task over a normal week', () => {
    const runs = dueMinutes('15 6 * * *', 'Europe/Berlin', utc(2026, 6, 1), utc(2026, 6, 8))
    expect(runs.map(iso)).toEqual([1, 2, 3, 4, 5, 6, 7].map((d) => iso(utc(2026, 6, d, 4, 15))))
  })
})

describe('isDue: spring forward (the gap)', () => {
  const day = [utc(2026, 3, 28, 12), utc(2026, 3, 29, 12)] as const

  it('runs a fixed time inside the gap once, at the first minute after it (Berlin)', () => {
    for (const expression of ['30 2 * * *', '0 2 * * *', '59 2 * * *']) {
      expect(dueMinutes(expression, 'Europe/Berlin', ...day).map(iso)).toEqual([
        iso(utc(2026, 3, 29, 1)),
      ])
    }
  })

  it('runs a time after the gap normally, and only once', () => {
    expect(dueMinutes('0 3 * * *', 'Europe/Berlin', ...day).map(iso)).toEqual([
      iso(utc(2026, 3, 29, 1)),
    ])
    expect(dueMinutes('30 3 * * *', 'Europe/Berlin', ...day).map(iso)).toEqual([
      iso(utc(2026, 3, 29, 1, 30)),
    ])
  })

  it('does not catch up wildcard-hour tasks (no double run after the gap)', () => {
    const hourly = dueMinutes(
      '0 * * * *',
      'Europe/Berlin',
      utc(2026, 3, 28, 23),
      utc(2026, 3, 29, 3),
    )
    // Local 00:00, 01:00, 03:00, 04:00: 02:00 never happened.
    expect(hourly.map(iso)).toEqual(
      [utc(2026, 3, 28, 23), utc(2026, 3, 29, 0), utc(2026, 3, 29, 1), utc(2026, 3, 29, 2)].map(
        iso,
      ),
    )
    const quarter = dueMinutes(
      '*/15 * * * *',
      'Europe/Berlin',
      utc(2026, 3, 28, 23),
      utc(2026, 3, 29, 23),
    )
    expect(quarter).toHaveLength(24 * 4)
  })

  it('handles New York and a 30-minute shift (Lord Howe)', () => {
    expect(
      dueMinutes('30 2 * * *', 'America/New_York', utc(2026, 3, 7, 12), utc(2026, 3, 8, 12)).map(
        iso,
      ),
    ).toEqual([iso(utc(2026, 3, 8, 7))])
    // Lord Howe jumps 02:00 → 02:30: a task at 02:10 runs at 02:30 local (15:30 UTC on the 3rd).
    expect(
      dueMinutes('10 2 * * *', 'Australia/Lord_Howe', utc(2026, 10, 3, 6), utc(2026, 10, 4, 6)).map(
        iso,
      ),
    ).toEqual([iso(utc(2026, 10, 3, 15, 30))])
  })

  it('catches up across a skipped day (Apia, 30 December 2011)', () => {
    // A task at 12:00 local on the 30th, a day that never happened, runs once after the jump.
    const runs = dueMinutes(
      '0 12 30 12 *',
      'Pacific/Apia',
      utc(2011, 12, 29),
      utc(2011, 12, 31, 12),
    )
    expect(runs).toHaveLength(1)
    expect(wallTime(runs[0] ?? 0, 'Pacific/Apia').day).toBe(31)
  })
})

describe('isDue: fall back (the repeat)', () => {
  const day = [utc(2026, 10, 24, 12), utc(2026, 10, 25, 12)] as const

  it('runs a fixed time in the repeated hour once, on its first occurrence (Berlin)', () => {
    expect(dueMinutes('30 2 * * *', 'Europe/Berlin', ...day).map(iso)).toEqual([
      iso(utc(2026, 10, 25, 0, 30)),
    ])
    expect(dueMinutes('0 2 * * *', 'Europe/Berlin', ...day).map(iso)).toEqual([
      iso(utc(2026, 10, 25, 0)),
    ])
  })

  it('runs wildcard-hour tasks in both copies of the hour (real time goes on)', () => {
    const half = dueMinutes(
      '*/30 * * * *',
      'Europe/Berlin',
      utc(2026, 10, 24, 23),
      utc(2026, 10, 25, 2),
    )
    // 01:00 01:30 02:00 02:30 (CEST) 02:00 02:30 (CET) 03:00 03:30 local
    expect(half).toHaveLength(6)
    expect(half.map(iso)).toEqual(
      [
        utc(2026, 10, 24, 23),
        utc(2026, 10, 24, 23, 30),
        utc(2026, 10, 25, 0),
        utc(2026, 10, 25, 0, 30),
        utc(2026, 10, 25, 1),
        utc(2026, 10, 25, 1, 30),
      ].map(iso),
    )
  })

  it('a fixed hour with a stepped minute still runs once per wall time', () => {
    const runs = dueMinutes('*/20 2 * * *', 'Europe/Berlin', ...day)
    expect(runs.map(iso)).toEqual(
      [utc(2026, 10, 25, 0), utc(2026, 10, 25, 0, 20), utc(2026, 10, 25, 0, 40)].map(iso),
    )
  })

  it('handles New York and Lord Howe', () => {
    expect(
      dueMinutes('30 1 * * *', 'America/New_York', utc(2026, 10, 31, 12), utc(2026, 11, 1, 12)).map(
        iso,
      ),
    ).toEqual([iso(utc(2026, 11, 1, 5, 30))])
    // Lord Howe repeats 01:30–01:59 on 5 April.
    expect(
      dueMinutes('45 1 * * *', 'Australia/Lord_Howe', utc(2026, 4, 4, 6), utc(2026, 4, 5, 6)).map(
        iso,
      ),
    ).toEqual([iso(utc(2026, 4, 4, 14, 45))])
  })

  it('a zone without DST is never special (Kolkata)', () => {
    expect(
      dueMinutes('30 2 * * *', 'Asia/Kolkata', utc(2026, 3, 28), utc(2026, 3, 30)),
    ).toHaveLength(2)
  })
})

describe('nextRun', () => {
  it('finds the next ordinary run', () => {
    expect(nextRun(parseCron('@daily'), 'UTC', utc(2026, 1, 1, 12))).toBe(utc(2026, 1, 2))
    expect(nextRun(parseCron('@daily'), 'UTC', utc(2026, 1, 1))).toBe(utc(2026, 1, 2))
    expect(nextRun(parseCron('0 9 * * *'), 'Asia/Kolkata', utc(2026, 1, 1))).toBe(
      utc(2026, 1, 1, 3, 30),
    )
    expect(nextRun(parseCron('* * * * *'), 'UTC', utc(2026, 1, 1, 0, 0) + 5000)).toBe(
      utc(2026, 1, 1, 0, 1),
    )
  })

  it('finds rare runs (leap day; Vixie OR) and gives up on impossible ones', () => {
    expect(nextRun(parseCron('0 0 29 2 *'), 'UTC', utc(2026, 3, 1))).toBe(utc(2028, 2, 29))
    expect(nextRun(parseCron('0 0 31 2 *'), 'UTC', utc(2026, 1, 1))).toBeUndefined()
    // The 13th, or any Friday: the next Friday comes first.
    expect(nextRun(parseCron('0 0 13 * FRI'), 'UTC', utc(2026, 11, 1))).toBe(utc(2026, 11, 6))
  })

  it('follows the gap and repeat rules', () => {
    expect(nextRun(parseCron('30 2 * * *'), 'Europe/Berlin', utc(2026, 3, 28, 12))).toBe(
      utc(2026, 3, 29, 1),
    )
    expect(nextRun(parseCron('30 2 * * *'), 'Europe/Berlin', utc(2026, 10, 25, 0, 30))).toBe(
      utc(2026, 10, 26, 1, 30),
    )
    expect(nextRun(parseCron('30 * * * *'), 'Europe/Berlin', utc(2026, 10, 25, 0, 30))).toBe(
      utc(2026, 10, 25, 1, 30),
    )
  })

  it('applies a wall-clock filter', () => {
    const weekdayMornings = (wall: { hour: number }): boolean => wall.hour >= 7
    expect(nextRun(parseCron('0 * * * *'), 'UTC', utc(2026, 1, 1, 0, 30), weekdayMornings)).toBe(
      utc(2026, 1, 1, 7),
    )
  })

  /** Transitions the property test starts near. */
  const ZONES: readonly (readonly [string, readonly number[]])[] = [
    ['Europe/Berlin', [utc(2026, 3, 29, 1), utc(2026, 10, 25, 1)]],
    ['America/New_York', [utc(2026, 3, 8, 7), utc(2026, 11, 1, 6)]],
    ['Australia/Lord_Howe', [utc(2026, 4, 4, 15), utc(2026, 10, 3, 15, 30)]],
    ['America/Santiago', [utc(2026, 4, 5, 3), utc(2026, 9, 6, 4)]],
    ['Asia/Kolkata', [utc(2026, 6, 1)]],
    ['UTC', [utc(2026, 6, 1)]],
  ]

  const WINDOW_MINUTES = 2 * 24 * 60

  it('equals a minute-by-minute scan of isDue, near DST transitions (property)', () => {
    const list = (min: number, max: number, most: number) =>
      fc
        .uniqueArray(fc.integer({ min, max }), { minLength: 1, maxLength: most })
        .map((values) => values.sort((a, b) => a - b).join(','))
    const hourField = fc.oneof(fc.constant('*'), fc.constant('*/3'), list(0, 23, 4))
    const minuteField = fc.oneof(fc.constant('*/20'), fc.constant('0'), list(0, 59, 3))
    const dayField = fc.oneof(
      fc.constant('* * *'),
      fc.constant('* * 1-5'),
      fc.constant('1,15 * SUN'),
    )
    fc.assert(
      fc.property(
        minuteField,
        hourField,
        dayField,
        fc.constantFrom(...ZONES),
        fc.integer({ min: -36 * 60, max: 12 * 60 }),
        fc.integer({ min: 0, max: 59_999 }),
        (minute, hour, days, [zone, transitions], shift, ms) => {
          const expr = parseCron(`${minute} ${hour} ${days}`)
          for (const transition of transitions) {
            const after = transition + shift * MINUTE + ms
            const found = nextRun(expr, zone, after)
            let scanned: number | undefined
            const start = Math.floor(after / MINUTE) * MINUTE + MINUTE
            for (let i = 0; i < WINDOW_MINUTES; i++) {
              const t = start + i * MINUTE
              if (isDue(expr, zone, t)) {
                scanned = t
                break
              }
            }
            if (scanned !== undefined) expect(found).toBe(scanned)
            else expect(found === undefined || found >= start + WINDOW_MINUTES * MINUTE).toBe(true)
          }
        },
      ),
      { numRuns: 60 },
    )
  })
})
