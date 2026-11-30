/**
 * Wall-clock time in an IANA time zone, from `Intl.DateTimeFormat` (no dependency, the zone data
 * Node ships with).
 *
 * Two directions:
 * - {@link wallTime}: instant → the clock on the wall in that zone;
 * - {@link instantsFor}: wall clock → the instants showing it. That is **zero** instants inside a
 *   spring-forward gap, **two** inside a fall-back repeat, one otherwise. The DST rules of the
 *   due-check are built on exactly this.
 *
 * Everything works at minute resolution (the scheduler's), so zones whose historic offsets had
 * seconds (local mean time before ~1900) are approximated to the minute.
 *
 * @module
 */
import { ScheduleError } from './errors.ts'

/**
 * A wall-clock time: what a clock in the zone shows.
 *
 * @example
 * const wall: WallTime = { year: 2026, month: 3, day: 29, hour: 2, minute: 30, dayOfWeek: 0 }
 */
export interface WallTime {
  readonly year: number
  /** 1–12. */
  readonly month: number
  /** 1–31. */
  readonly day: number
  /** 0–23. */
  readonly hour: number
  /** 0–59. */
  readonly minute: number
  /** 0 = Sunday … 6 = Saturday. */
  readonly dayOfWeek: number
}

/** One minute, in milliseconds. */
export const MINUTE_MS = 60_000

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone)
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
    formatters.set(timeZone, found)
  }
  return found
}

/**
 * Whether `timeZone` is a zone this runtime knows (`UTC`, `Europe/Berlin`, …).
 *
 * @example
 * isTimeZone('Asia/Kolkata') // true
 * isTimeZone('Mars/Olympus') // false
 */
export function isTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone === '' || timeZone.length > 64) return false
  try {
    formatter(timeZone)
    return true
  } catch {
    return false
  }
}

/**
 * `timeZone`, or `invalid_timezone` with a hint when the runtime doesn't know it.
 *
 * @example
 * assertTimeZone('Europe/Berlin') // 'Europe/Berlin'
 */
export function assertTimeZone(timeZone: string, where = 'The schedule'): string {
  if (isTimeZone(timeZone)) return timeZone
  throw new ScheduleError(
    'invalid_timezone',
    `${where} uses the time zone "${String(timeZone)}", which is not an IANA time zone this runtime knows.`,
    'Use a name such as UTC, Europe/Berlin or America/New_York (the TZ identifier column of the IANA list).',
  )
}

/** Floor an instant to its minute. */
export function floorMinute(instant: number): number {
  return Math.floor(instant / MINUTE_MS) * MINUTE_MS
}

/**
 * The wall clock in `timeZone` at `instant` (epoch milliseconds; seconds are dropped).
 *
 * @example
 * wallTime(Date.UTC(2026, 0, 1, 12), 'Asia/Kolkata') // { …, hour: 17, minute: 30 }
 */
export function wallTime(instant: number, timeZone: string): WallTime {
  const at = floorMinute(instant)
  if (timeZone === 'UTC') return fromUtcDate(new Date(at))
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  for (const part of formatter(timeZone).formatToParts(at)) {
    switch (part.type) {
      case 'year':
        year = Number(part.value)
        break
      case 'month':
        month = Number(part.value)
        break
      case 'day':
        day = Number(part.value)
        break
      case 'hour':
        hour = Number(part.value) % 24
        break
      case 'minute':
        minute = Number(part.value)
        break
      default:
        break
    }
  }
  return { year, month, day, hour, minute, dayOfWeek: dayOfWeek(year, month, day) }
}

function fromUtcDate(date: Date): WallTime {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    dayOfWeek: date.getUTCDay(),
  }
}

/**
 * A wall time as if it were UTC, in epoch milliseconds: a plain number to compare and step wall
 * times with (the "local time line").
 *
 * @example
 * wallMs({ year: 2026, month: 1, day: 1, hour: 0, minute: 0, dayOfWeek: 4 }) // Date.UTC(2026, 0, 1)
 */
export function wallMs(wall: Omit<WallTime, 'dayOfWeek'>): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
}

/**
 * The wall time at a point of the local time line ({@link wallMs}'s inverse).
 *
 * @example
 * fromWallMs(Date.UTC(2026, 0, 1, 9, 30)).hour // 9
 */
export function fromWallMs(ms: number): WallTime {
  return fromUtcDate(new Date(ms))
}

/** Day of the week (0 = Sunday) of a calendar date. */
export function dayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

/** Days in a month of a year (`month` 1–12). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * The zone's offset from UTC at `instant`, in milliseconds (`+05:30` = 19 800 000).
 *
 * @example
 * offsetAt(Date.UTC(2026, 6, 1), 'Europe/Berlin') // 7_200_000
 */
export function offsetAt(instant: number, timeZone: string): number {
  const at = floorMinute(instant)
  return wallMs(wallTime(at, timeZone)) - at
}

/** Probes around a wall time: offsets in force just before and after any nearby transition. */
const PROBES_MS: readonly number[] = [-36, -14, 0, 14, 36].map((hours) => hours * 3_600_000)

/**
 * Every instant (epoch ms, ascending) at which the wall clock in `timeZone` shows `wall`: none in
 * a spring-forward gap, two in a fall-back repeat, else one.
 *
 * @example
 * instantsFor({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, 'Europe/Berlin') // [] (the gap)
 */
export function instantsFor(wall: Omit<WallTime, 'dayOfWeek'>, timeZone: string): number[] {
  const local = wallMs(wall)
  if (timeZone === 'UTC') return [local]
  const found = new Set<number>()
  for (const probe of PROBES_MS) {
    const candidate = local - offsetAt(local + probe, timeZone)
    if (!found.has(candidate) && wallMs(wallTime(candidate, timeZone)) === local)
      found.add(candidate)
  }
  return [...found].sort((a, b) => a - b)
}
