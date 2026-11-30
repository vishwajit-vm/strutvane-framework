/**
 * Cron expressions: the five-field format every Unix cron understands, parsed strictly.
 *
 * **Why our own parser?** The rules are small and the edge cases matter (a typo must fail when
 * the schedule is built, not silently never run), and the due-check needs the parsed sets plus
 * one bit of meta-data most libraries hide: whether a field was *restricted* (did not start with
 * `*`). Vixie cron uses that bit for two rules we keep:
 *
 * - when **both** day-of-month and day-of-week are restricted, a day matches if **either** does
 *   (`0 0 1 * MON` = "the 1st, and every Monday"); otherwise both must match;
 * - the DST rules in `due.ts` treat a task with a restricted hour as "fixed-time".
 *
 * Supported: `*`, `n`, `a-b`, `*\/s`, `a-b/s`, `a/s` (from `a` to the field's maximum), lists
 * (`1,15,30`), month names `JAN`–`DEC` and day names `SUN`–`SAT` (any case), day-of-week `7` as
 * Sunday, and the aliases `@yearly`/`@annually`, `@monthly`, `@weekly`, `@daily`/`@midnight` and
 * `@hourly`. Refused, with a hint: seconds fields, Quartz syntax (`?`, `L`, `W`, `#`, `H`),
 * `@reboot`, out-of-range values, reversed ranges and zero or oversized steps.
 *
 * @module
 */
import { ScheduleError } from './errors.ts'

/**
 * A parsed cron expression. Sets are sorted ascending and frozen.
 *
 * @example
 * const expr = parseCron('*\/15 9-17 * * MON-FRI')
 * expr.minutes // [0, 15, 30, 45]
 */
export interface CronExpression {
  /** The normalised expression (aliases expanded, single spaces), e.g. `0 0 * * *`. */
  readonly expression: string
  readonly minutes: readonly number[]
  readonly hours: readonly number[]
  readonly daysOfMonth: readonly number[]
  readonly months: readonly number[]
  /** 0 = Sunday … 6 = Saturday (a `7` in the source is folded into 0). */
  readonly daysOfWeek: readonly number[]
  /** The hour field didn't start with `*`: a "fixed-time" task for the DST rules. */
  readonly hourRestricted: boolean
  /** The day-of-month field didn't start with `*`. */
  readonly dayOfMonthRestricted: boolean
  /** The day-of-week field didn't start with `*`. */
  readonly dayOfWeekRestricted: boolean
}

/** The aliases, Vixie's (minus `@reboot`, which has no meaning for a scheduler). */
export const CRON_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
})

/** Longest expression accepted (a guard for the parser, far above any real expression). */
const MAX_LENGTH = 256

interface FieldSpec {
  readonly name: string
  readonly min: number
  readonly max: number
  readonly names?: readonly string[]
  readonly example: string
}

const MONTH_NAMES = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const

const FIELDS: readonly FieldSpec[] = [
  { name: 'minute', min: 0, max: 59, example: '0-59' },
  { name: 'hour', min: 0, max: 23, example: '0-23' },
  { name: 'day-of-month', min: 1, max: 31, example: '1-31' },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, example: '1-12 or JAN-DEC' },
  {
    name: 'day-of-week',
    min: 0,
    max: 7,
    names: DAY_NAMES,
    example: '0-7 or SUN-SAT (0 and 7 are Sunday)',
  },
]

const FORMAT_HINT =
  "Use five fields 'minute hour day-of-month month day-of-week', e.g. '30 2 * * 1-5' (02:30 on weekdays), or an alias such as @daily."

function invalid(source: string, problem: string, hint: string = FORMAT_HINT): ScheduleError {
  return new ScheduleError('invalid_cron', `Invalid cron expression "${source}": ${problem}.`, hint)
}

/**
 * Parse a cron expression. Throws `invalid_cron` (a {@link ScheduleError}) with a hint for
 * anything it doesn't accept.
 *
 * @example
 * parseCron('@daily').expression // '0 0 * * *'
 * parseCron('0 9 * * MON-FRI').daysOfWeek // [1, 2, 3, 4, 5]
 */
export function parseCron(source: string): CronExpression {
  if (typeof source !== 'string') throw invalid(String(source), 'it is not a string')
  if (source.length > MAX_LENGTH)
    throw invalid(`${source.slice(0, 32)}…`, `it is longer than ${MAX_LENGTH} characters`)
  const trimmed = source.trim()
  if (trimmed === '') throw invalid(source, 'it is empty')
  let text = trimmed
  if (text.startsWith('@')) {
    const alias = CRON_ALIASES[text.toLowerCase()]
    if (alias === undefined)
      throw invalid(
        source,
        text.toLowerCase() === '@reboot'
          ? '@reboot has no meaning for the scheduler'
          : `unknown alias ${text}`,
        text.toLowerCase() === '@reboot'
          ? 'Run start-up work from a service provider, or from your process manager.'
          : `Aliases are ${Object.keys(CRON_ALIASES).join(', ')}.`,
      )
    text = alias
  }
  const parts = text.split(/\s+/)
  if (parts.length === 6)
    throw invalid(
      source,
      'it has six fields',
      'Seconds are not supported: the scheduler runs once a minute. Drop the first field.',
    )
  if (parts.length !== 5) throw invalid(source, `it has ${parts.length} field(s), not 5`)
  const sets = parts.map((part, index) => {
    const spec = FIELDS[index]
    if (spec === undefined) throw invalid(source, 'too many fields')
    return parseField(source, part, spec)
  })
  const [minutes = [], hours = [], daysOfMonth = [], months = [], rawDays = []] = sets
  const daysOfWeek = [...new Set(rawDays.map((day) => (day === 7 ? 0 : day)))].sort((a, b) => a - b)
  const starts = (index: number): boolean => (parts[index] ?? '').startsWith('*')
  return Object.freeze({
    expression: parts.join(' '),
    minutes: Object.freeze(minutes),
    hours: Object.freeze(hours),
    daysOfMonth: Object.freeze(daysOfMonth),
    months: Object.freeze(months),
    daysOfWeek: Object.freeze(daysOfWeek),
    hourRestricted: !starts(1),
    dayOfMonthRestricted: !starts(2),
    dayOfWeekRestricted: !starts(4),
  })
}

/** One field → its sorted set of values. */
function parseField(source: string, field: string, spec: FieldSpec): number[] {
  const quartz = /[?LWH#]/i.exec(
    field.replace(/[A-Z]{3}/gi, (word) => (isName(word, spec) ? '' : word)),
  )
  if (quartz !== null)
    throw invalid(
      source,
      `"${quartz[0]}" in the ${spec.name} field is Quartz syntax`,
      "Standard cron has no '?', 'L', 'W', '#' or 'H'. For the last day of the month use lastDayOfMonth(); for 'any' use '*'.",
    )
  const values = new Set<number>()
  for (const item of field.split(',')) {
    if (item === '') throw invalid(source, `the ${spec.name} field has an empty list item`)
    const slash = item.split('/')
    if (slash.length > 2) throw invalid(source, `"${item}" has more than one "/"`)
    const [range = '', stepText] = slash
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d{1,3}$/.test(stepText))
        throw invalid(source, `the step "${stepText}" in the ${spec.name} field is not a number`)
      step = Number(stepText)
      const span = top(spec) - spec.min + 1
      if (step < 1 || step > span)
        throw invalid(
          source,
          `the step ${step} in the ${spec.name} field must be between 1 and ${span}`,
        )
    }
    let from: number
    let to: number
    if (range === '*') {
      from = spec.min
      to = top(spec)
    } else if (range.includes('-')) {
      const bounds = range.split('-')
      if (bounds.length !== 2) throw invalid(source, `"${range}" is not a range like 1-5`)
      from = value(source, bounds[0] ?? '', spec)
      to = value(source, bounds[1] ?? '', spec)
      if (from > to)
        throw invalid(
          source,
          `the range ${range} in the ${spec.name} field runs backwards`,
          `Write ranges low to high (${spec.example}); for a range across the wrap, list two ranges, e.g. 22-23,0-2.`,
        )
    } else {
      from = value(source, range, spec)
      // `a/s` runs from a to the field's maximum; a bare `a` is just a.
      to = stepText === undefined ? from : top(spec)
    }
    for (let v = from; v <= to; v += step) values.add(v)
  }
  return [...values].sort((a, b) => a - b)
}

/**
 * The highest value `*` and `a/s` expand to. Day-of-week accepts 7 as a spelling of Sunday, but
 * `*` and `1/2` stop at Saturday (6), so a step never adds a surprise Sunday through 7.
 */
function top(spec: FieldSpec): number {
  return spec.name === 'day-of-week' ? 6 : spec.max
}

function isName(word: string, spec: FieldSpec): boolean {
  return spec.names?.includes(word.toUpperCase()) === true
}

/** One value: a number in range, or a month/day name. */
function value(source: string, text: string, spec: FieldSpec): number {
  if (/^\d{1,2}$/.test(text)) {
    const n = Number(text)
    if (n < spec.min || n > spec.max)
      throw invalid(
        source,
        `${n} is out of range for the ${spec.name} field`,
        `The ${spec.name} field takes ${spec.example}.`,
      )
    return n
  }
  if (spec.names !== undefined) {
    const index = spec.names.indexOf(text.toUpperCase())
    if (index >= 0) return spec.name === 'month' ? index + 1 : index
  }
  throw invalid(
    source,
    text === ''
      ? `the ${spec.name} field has an empty value`
      : `"${text}" is not a valid ${spec.name}`,
    `The ${spec.name} field takes ${spec.example}.`,
  )
}

/**
 * Whether a calendar day matches the expression's month, day-of-month and day-of-week fields,
 * with Vixie's "either day field" rule when both are restricted.
 *
 * @example
 * matchesDay(parseCron('0 0 1 * MON'), 11, 2, 1) // true: a Monday (and not the 1st)
 */
export function matchesDay(
  expr: CronExpression,
  month: number,
  day: number,
  dayOfWeek: number,
): boolean {
  if (!expr.months.includes(month)) return false
  const dom = expr.daysOfMonth.includes(day)
  const dow = expr.daysOfWeek.includes(dayOfWeek)
  if (expr.dayOfMonthRestricted && expr.dayOfWeekRestricted) return dom || dow
  return dom && dow
}

/**
 * Whether a wall-clock hour and minute match.
 *
 * @example
 * matchesTime(parseCron('30 2 * * *'), 2, 30) // true
 */
export function matchesTime(expr: CronExpression, hour: number, minute: number): boolean {
  return expr.hours.includes(hour) && expr.minutes.includes(minute)
}
