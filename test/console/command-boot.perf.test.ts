/**
 * Time budget for `node strut <command>` in a skeleton-shaped app (issue #35): Node's own start,
 * loading the CLI, importing `bootstrap/app.ts` and its graph, and running a command that opens no
 * database. Runs with `npm run test:perf` (its own config), not in `npm test`: timings depend on the
 * machine's load, and the default suite must never be flaky.
 *
 * Method (as in test/schema/perf/budgets.perf.test.ts): one warm-up is discarded, then the
 * *minimum* of five runs is asserted against the budget (what the code can do) and the *median*
 * against twice the budget (tolerates a busy machine, still catches a return to eager loading).
 * The CLI runs from source here (Node strips the types of every file it loads), which costs more
 * than the built CLI an app runs; `scripts/measure-boot.mjs` measures the built one.
 *
 * The budget is generous on purpose: on a quiet Windows laptop `list` takes about <measured> ms from
 * source after the fix. It exists to catch a regression of several times, not a few percent.
 */
import { afterAll, describe, expect, test } from 'vitest'
import { cleanupFolders } from '../commands/helpers.ts'
import { skeletonApp, timedRun } from './boot-helpers.ts'

afterAll(cleanupFolders)

/** Budget for one command in a fresh process, from source, including Node's start. */
const BUDGET_MS = 5000

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

describe('node strut in a skeleton-shaped app', () => {
  test.each([['list'], ['route:list']])(
    `%s: min under ${BUDGET_MS} ms, median under ${2 * BUDGET_MS} ms`,
    (command) => {
      const base = skeletonApp()
      expect(timedRun(base, [command]).status).toBe(0)
      const samples: number[] = []
      for (let run = 0; run < 5; run++) {
        const result = timedRun(base, [command])
        expect(result.status).toBe(0)
        samples.push(result.ms)
      }
      expect(Math.min(...samples)).toBeLessThan(BUDGET_MS)
      expect(median(samples)).toBeLessThan(2 * BUDGET_MS)
    },
    120_000,
  )
})
