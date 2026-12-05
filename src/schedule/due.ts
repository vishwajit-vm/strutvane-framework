/**
 * The due-check and the next run: when a cron expression fires in a time zone, DST included.
 *
 * Plain cron compares the wall clock with the expression once a minute. That is wrong twice a
 * year in every zone with daylight saving time:
 *
 * - **Spring forward** (the gap): wall times such as 02:00–02:59 never happen, so a task at 02:30
 *   silently skips a day;
 * - **Fall back** (the repeat): 01:00–01:59 happens twice, so a task at 01:30 runs twice.
 *
 * We follow cronie's rules for *fixed-time* tasks (hour field restricted, `30 2 * * *`): a time in
 * the gap runs once at the first minute after the gap, and a repeated time runs only on its
 * first occurrence. *Wildcard-hour* tasks (`*\/15 * * * *`, `0 * * * *`) follow real time instead:
 * they run in both copies of a repeated hour and aren't caught up after a gap, because both would
 * double their cadence.
 *
 * {@link nextRun} applies the same rules, computed per wall-clock day (fast for rare
 * expressions), and the test suite checks it against a minute-by-minute scan of {@link isDue}.
 *
 * @module
 */
import { type CronExpression, matchesDay, matchesTime } from './cron.ts'
import {
  floorMinute,
  fromWallMs,
  instantsFor,
  MINUTE_MS,
  type WallTime,
  wallMs,
  wallTime,
} from './zoned.ts'

/** The longest stretch {@link nextRun} searches (8 years covers every leap-day combination). */
const SEARCH_DAYS = 366 * 8 + 2

/**
 * After the first candidate, how much further along the local time line {@link nextRun} keeps
 * looking for an earlier instant (a later wall time can map to an earlier instant only across a
 * fall-back, which is at most a few hours anywhere today).
 */
const ORDER_MARGIN_MS = 4 * 3_600_000

/** The longest forward jump the gap catch-up scans (Samoa skipped a whole day in 2011). */
const MAX_GAP_MINUTES = 2 * 24 * 60

/**
 * Whether a wall time matches the expression.
 *
 * @example
 * matchesWall(parseCron('30 2 * * *'), wallTime(Date.UTC(2026, 0, 1, 2, 30), 'UTC')) // true
 */
export function matchesWall(expr: CronExpression, wall: WallTime): boolean {
  return (
    matchesDay(expr, wall.month, wall.day, wall.dayOfWeek) &&
    matchesTime(expr, wall.hour, wall.minute)
  )
}

/**
 * Whether the expression is due in the minute containing `instant` (epoch ms), in `timeZone`,
 * under the DST rules above.
 *
 * @example
 * isDue(parseCron('0 9 * * *'), 'Asia/Kolkata', Date.UTC(2026, 0, 1, 3, 30)) // true (09:00 IST)
 */
export function isDue(expr: CronExpression, timeZone: string, instant: number): boolean {
  const at = floorMinute(instant)
  const wall = wallTime(at, timeZone)
  const fixed = expr.hourRestricted && timeZone !== 'UTC'
  if (matchesWall(expr, wall)) {
    if (!fixed) return true
    // The second occurrence of a repeated wall time: a fixed-time task already ran on the first.
    const first = instantsFor(wall, timeZone)[0]
    return first === undefined || first >= at
  }
  if (!fixed) return false
  // A gap just before this minute: run a fixed-time task whose time was skipped, once, now.
  const before = wallMs(wallTime(at - MINUTE_MS, timeZone))
  const now = wallMs(wall)
  if (now - before <= MINUTE_MS) return false
  const last = Math.min(now, before + MAX_GAP_MINUTES * MINUTE_MS)
  for (let skipped = before + MINUTE_MS; skipped < last; skipped += MINUTE_MS)
    if (matchesWall(expr, fromWallMs(skipped))) return true
  return false
}

/**
 * The first instant strictly after `after` at which the expression is due (and `accept` agrees,
 * when given: it sees the wall time of that instant), or `undefined` when nothing matches within
 * eight years (`0 0 31 2 *`).
 *
 * @example
 * nextRun(parseCron('@daily'), 'UTC', Date.UTC(2026, 0, 1, 12)) // Date.UTC(2026, 0, 2)
 */
export function nextRun(
  expr: CronExpression,
  timeZone: string,
  after: number,
  accept?: (wall: WallTime) => boolean,
): number | undefined {
  const start = wallTime(after, timeZone)
  const fixed = expr.hourRestricted && timeZone !== 'UTC'
  let best: number | undefined
  let bestWall = 0
  for (let offset = -1; offset <= SEARCH_DAYS; offset++) {
    const date = fromWallMs(Date.UTC(start.year, start.month - 1, start.day + offset))
    if (best !== undefined && wallMs(date) > bestWall + ORDER_MARGIN_MS) return best
    if (!matchesDay(expr, date.month, date.day, date.dayOfWeek)) continue
    for (const hour of expr.hours) {
      for (const minute of expr.minutes) {
        const wall = { year: date.year, month: date.month, day: date.day, hour, minute }
        const local = wallMs(wall)
        if (best !== undefined && local > bestWall + ORDER_MARGIN_MS) return best
        for (const run of runsFor(wall, timeZone, fixed)) {
          if (run <= after || (best !== undefined && run >= best)) continue
          if (accept !== undefined && !accept(wallTime(run, timeZone))) continue
          best = run
          bestWall = wallMs(wallTime(run, timeZone))
        }
      }
    }
  }
  return best
}

/** The instants a matching wall time runs at, under the DST rules. */
function runsFor(
  wall: Omit<WallTime, 'dayOfWeek'>,
  timeZone: string,
  fixed: boolean,
): readonly number[] {
  const instants = instantsFor(wall, timeZone)
  if (instants.length === 0) return fixed ? [gapEnd(wallMs(wall), timeZone)] : []
  if (instants.length > 1 && fixed) return instants.slice(0, 1)
  return instants
}

/**
 * The first minute whose wall time is after `local` (a wall time inside a gap): the minute the
 * clocks jumped to. A binary search over ±26 hours, where the wall clock only moves forward.
 */
function gapEnd(local: number, timeZone: string): number {
  let low = floorMinute(local - 26 * 3_600_000)
  let high = floorMinute(local + 26 * 3_600_000)
  while (high - low > MINUTE_MS) {
    const middle = floorMinute(low + (high - low) / 2)
    if (wallMs(wallTime(middle, timeZone)) > local) high = middle
    else low = middle
  }
  return high
}
