/**
 * The cron parser: every accepted form, every refused form (with its hint), Vixie's day rule, and
 * fuzzing (random valid expressions agree with a naive reference; random text either parses or
 * fails with `invalid_cron`, never anything else).
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { matchesDay, matchesTime, parseCron } from '../../src/schedule/cron.ts'
import { isScheduleError } from '../../src/schedule/errors.ts'

const range = (from: number, to: number, step = 1): number[] => {
  const out: number[] = []
  for (let v = from; v <= to; v += step) out.push(v)
  return out
}

function failure(expression: string): { code: string; message: string; hint: string } {
  try {
    parseCron(expression)
  } catch (error) {
    if (isScheduleError(error))
      return { code: error.code, message: error.message, hint: error.hint }
    throw error
  }
  throw new Error(`"${expression}" parsed`)
}

describe('parseCron: accepted forms', () => {
  it('reads stars, numbers, ranges, steps and lists', () => {
    const expr = parseCron('*/15 9-17 1,15 */3 1-5')
    expect(expr.minutes).toEqual([0, 15, 30, 45])
    expect(expr.hours).toEqual(range(9, 17))
    expect(expr.daysOfMonth).toEqual([1, 15])
    expect(expr.months).toEqual([1, 4, 7, 10])
    expect(expr.daysOfWeek).toEqual([1, 2, 3, 4, 5])
    expect(expr.expression).toBe('*/15 9-17 1,15 */3 1-5')
  })

  it('reads a-b/s and a/s (a to the maximum)', () => {
    expect(parseCron('10-40/10 * * * *').minutes).toEqual([10, 20, 30, 40])
    expect(parseCron('50/5 * * * *').minutes).toEqual([50, 55])
    expect(parseCron('0 1-23/2 * * *').hours).toEqual(range(1, 23, 2))
  })

  it('normalises whitespace', () => {
    expect(parseCron('  0   0\t* *  * ').expression).toBe('0 0 * * *')
  })

  it('reads month and day names in any case', () => {
    expect(parseCron('0 0 * jan-Mar *').months).toEqual([1, 2, 3])
    expect(parseCron('0 0 * * MON-fri').daysOfWeek).toEqual([1, 2, 3, 4, 5])
    expect(parseCron('0 0 * JUL,dec SUN').months).toEqual([7, 12])
  })

  it('treats 7 as Sunday, in ranges too', () => {
    expect(parseCron('0 0 * * 7').daysOfWeek).toEqual([0])
    expect(parseCron('0 0 * * 5-7').daysOfWeek).toEqual([0, 5, 6])
    expect(parseCron('0 0 * * 0-7').daysOfWeek).toEqual(range(0, 6))
    expect(parseCron('0 0 * * *').daysOfWeek).toEqual(range(0, 6))
  })

  it('expands the aliases', () => {
    expect(parseCron('@yearly').expression).toBe('0 0 1 1 *')
    expect(parseCron('@annually').expression).toBe('0 0 1 1 *')
    expect(parseCron('@monthly').expression).toBe('0 0 1 * *')
    expect(parseCron('@weekly').expression).toBe('0 0 * * 0')
    expect(parseCron('@daily').expression).toBe('0 0 * * *')
    expect(parseCron('@MIDNIGHT').expression).toBe('0 0 * * *')
    expect(parseCron('@hourly').expression).toBe('0 * * * *')
  })

  it('records which fields were restricted (Vixie: did not start with *)', () => {
    const star = parseCron('* * * * *')
    expect([star.hourRestricted, star.dayOfMonthRestricted, star.dayOfWeekRestricted]).toEqual([
      false,
      false,
      false,
    ])
    const fixed = parseCron('30 2 1 * MON')
    expect([fixed.hourRestricted, fixed.dayOfMonthRestricted, fixed.dayOfWeekRestricted]).toEqual([
      true,
      true,
      true,
    ])
    expect(parseCron('0 */2 */2 * *').hourRestricted).toBe(false)
    expect(parseCron('0 */2 */2 * *').dayOfMonthRestricted).toBe(false)
  })

  it('freezes the result', () => {
    const expr = parseCron('0 0 * * *')
    expect(Object.isFrozen(expr)).toBe(true)
    expect(Object.isFrozen(expr.minutes)).toBe(true)
  })
})

describe('parseCron: refused forms', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['* * * *', '4 field'],
    ['* * * * * * *', '7 field'],
    ['60 * * * *', 'out of range'],
    ['* 24 * * *', 'out of range'],
    ['* * 0 * *', 'out of range'],
    ['* * 32 * *', 'out of range'],
    ['* * * 13 *', 'out of range'],
    ['* * * 0 *', 'out of range'],
    ['* * * * 8', 'out of range'],
    ['5-1 * * * *', 'backwards'],
    ['*/0 * * * *', 'step 0'],
    ['*/61 * * * *', 'step 61'],
    ['*/x * * * *', 'not a number'],
    ['1,,2 * * * *', 'empty list item'],
    ['1, * * * *', 'empty list item'],
    ['1/2/3 * * * *', 'more than one'],
    ['1-2-3 * * * *', 'not a range'],
    ['- * * * *', 'empty value'],
    ['abc * * * *', 'not a valid minute'],
    ['* * * FOO *', 'not a valid month'],
    ['* * * * FUNDAY', 'not a valid day-of-week'],
    ['* * * * MON-', 'empty value'],
    ['@reboot', '@reboot'],
    ['@sometimes', 'unknown alias'],
    ['007 * * * *', 'not a valid minute'],
  ])('refuses %j (%s)', (expression, fragment) => {
    const error = failure(expression)
    expect(error.code).toBe('invalid_cron')
    expect(error.message).toContain(fragment)
    expect(error.hint.length).toBeGreaterThan(10)
  })

  it('explains six fields (seconds) with its own hint', () => {
    expect(failure('0 * * * * *').hint).toContain('Seconds are not supported')
  })

  it.each(['0 0 ? * *', '0 0 L * *', '0 0 15W * *', '0 0 * * 1#2', '0 0 * * 5L', 'H * * * *'])(
    'refuses Quartz syntax %j with a hint',
    (expression) => {
      const error = failure(expression)
      expect(error.message).toContain('Quartz')
      expect(error.hint).toContain('lastDayOfMonth')
    },
  )

  it('refuses overlong input without echoing it whole', () => {
    const error = failure(`${'1,'.repeat(200)}1 * * * *`)
    expect(error.message).toContain('longer than 256')
    expect(error.message.length).toBeLessThan(200)
  })

  it('refuses a non-string', () => {
    expect(failure(42 as unknown as string).message).toContain('not a string')
  })
})

describe('matchesDay / matchesTime', () => {
  it('needs both day fields when one is a star', () => {
    const expr = parseCron('0 0 1 * *')
    expect(matchesDay(expr, 11, 1, 0)).toBe(true)
    expect(matchesDay(expr, 11, 2, 1)).toBe(false)
    const weekly = parseCron('0 0 * * MON')
    expect(matchesDay(weekly, 11, 2, 1)).toBe(true)
    expect(matchesDay(weekly, 11, 3, 2)).toBe(false)
  })

  it('takes either day field when both are restricted (Vixie)', () => {
    const expr = parseCron('0 0 1 * MON')
    expect(matchesDay(expr, 11, 1, 0)).toBe(true) // the 1st, a Sunday
    expect(matchesDay(expr, 11, 2, 1)).toBe(true) // a Monday
    expect(matchesDay(expr, 11, 3, 2)).toBe(false)
  })

  it('a stepped star still counts as a star (AND)', () => {
    const expr = parseCron('0 0 */2 * MON')
    expect(matchesDay(expr, 11, 3, 1)).toBe(true) // the 3rd and a Monday
    expect(matchesDay(expr, 11, 2, 1)).toBe(false) // a Monday, an even day
  })

  it('checks the month', () => {
    expect(matchesDay(parseCron('0 0 * FEB *'), 3, 1, 0)).toBe(false)
  })

  it('matches hour and minute', () => {
    expect(matchesTime(parseCron('30 2 * * *'), 2, 30)).toBe(true)
    expect(matchesTime(parseCron('30 2 * * *'), 2, 31)).toBe(false)
  })
})

describe('parseCron: fuzzing', () => {
  /** One field item as text, plus its values by a naive reference. */
  const item = (min: number, max: number): fc.Arbitrary<{ text: string; values: number[] }> =>
    fc.oneof(
      fc.constant({ text: '*', values: range(min, max) }),
      fc.integer({ min, max }).map((v) => ({ text: String(v), values: [v] })),
      fc
        .tuple(fc.integer({ min, max }), fc.integer({ min, max }))
        .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const)
        .map(([a, b]) => ({ text: `${a}-${b}`, values: range(a, b) })),
      fc
        .tuple(fc.integer({ min, max }), fc.integer({ min: 1, max: max - min + 1 }))
        .map(([a, s]) => ({ text: `${a}/${s}`, values: range(a, max, s) })),
      fc
        .integer({ min: 1, max: max - min + 1 })
        .map((s) => ({ text: `*/${s}`, values: range(min, max, s) })),
    )
  const field = (min: number, max: number): fc.Arbitrary<{ text: string; values: number[] }> =>
    fc.array(item(min, max), { minLength: 1, maxLength: 4 }).map((items) => ({
      text: items.map((i) => i.text).join(','),
      values: [...new Set(items.flatMap((i) => i.values))].sort((a, b) => a - b),
    }))

  it('agrees with a naive reference on random valid expressions', () => {
    fc.assert(
      fc.property(
        field(0, 59),
        field(0, 23),
        field(1, 31),
        field(1, 12),
        field(0, 6),
        (mi, h, dom, mon, dow) => {
          const expr = parseCron([mi, h, dom, mon, dow].map((f) => f.text).join(' '))
          expect(expr.minutes).toEqual(mi.values)
          expect(expr.hours).toEqual(h.values)
          expect(expr.daysOfMonth).toEqual(dom.values)
          expect(expr.months).toEqual(mon.values)
          expect(expr.daysOfWeek).toEqual(dow.values)
          // Parsing the normalised form again gives the same sets.
          expect(parseCron(expr.expression)).toEqual(expr)
        },
      ),
      { numRuns: 400 },
    )
  })

  it('either parses or fails with invalid_cron on random text', () => {
    const alphabet = fc.constantFrom(
      ...'0123456789*/-,? LW#@ABCDEFJMNOSTUYabcdefjmnostuy\t'.split(''),
    )
    fc.assert(
      fc.property(
        fc.array(alphabet, { maxLength: 40 }).map((chars) => chars.join('')),
        (text) => {
          try {
            const expr = parseCron(text)
            for (const set of [expr.minutes, expr.hours, expr.daysOfMonth, expr.months]) {
              expect(set.length).toBeGreaterThan(0)
            }
          } catch (error) {
            expect(isScheduleError(error) && error.code === 'invalid_cron').toBe(true)
          }
        },
      ),
      { numRuns: 2000 },
    )
  })

  it('either parses or fails with invalid_cron on arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (text) => {
        try {
          parseCron(text)
        } catch (error) {
          expect(isScheduleError(error) && error.code === 'invalid_cron').toBe(true)
        }
      }),
      { numRuns: 2000 },
    )
  })
})
