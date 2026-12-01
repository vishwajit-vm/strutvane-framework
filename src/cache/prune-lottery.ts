/**
 * Write-time pruning for stores that keep expired entries until something removes them (file and
 * database). Expired entries are otherwise only removed when the same key is read again or by
 * `node strut cache:prune-stale`, and keys can be chosen by callers (rate-limit keys carry the
 * client address), so without this a flood of distinct keys grows the cache folder or table
 * without bound between two prune runs. A lottery (Laravel's session-sweeping idea) spreads the
 * cost: about one write in `odds` also deletes a bounded batch of expired entries.
 *
 * @module
 */
/**
 * How a store that keeps expired entries (file, database) cleans up while it is written to, so
 * storage can't grow without bound between two `cache:prune-stale` runs (rate-limit keys carry the
 * caller's address, so an attacker can create as many entries as they like): about one write in
 * `odds` also deletes up to `limit` expired entries.
 *
 * @example
 * const pruning: CachePruneLottery = { odds: 100, limit: 100 }
 */
export interface CachePruneLottery {
  /** One write in `odds` prunes. Default 100; `0` turns write-time pruning off. */
  readonly odds?: number
  /** The most expired entries one prune deletes. Default 100. */
  readonly limit?: number
  /** A number in [0, 1) per write (tests pass a fixed one). Default `Math.random`. */
  readonly random?: () => number
}

/** The defaults of {@link CachePruneLottery}. */
export const DEFAULT_PRUNE_LOTTERY: Readonly<{ odds: number; limit: number }> = Object.freeze({
  odds: 100,
  limit: 100,
})

/**
 * A lottery with its defaults filled in.
 *
 * @example
 * const lottery: ResolvedPruneLottery = resolvePruneLottery(undefined)
 */
export interface ResolvedPruneLottery {
  readonly odds: number
  readonly limit: number
  readonly random: () => number
}

/**
 * Check a lottery and fill in its defaults; throws a `TypeError` that says how to fix it.
 *
 * @example
 * resolvePruneLottery({ odds: 50 }) // { odds: 50, limit: 100, random: Math.random }
 */
export function resolvePruneLottery(lottery: CachePruneLottery | undefined): ResolvedPruneLottery {
  const odds = lottery?.odds ?? DEFAULT_PRUNE_LOTTERY.odds
  const limit = lottery?.limit ?? DEFAULT_PRUNE_LOTTERY.limit
  if (!Number.isSafeInteger(odds) || odds < 0)
    throw new TypeError(
      `The prune lottery's odds must be a whole number, 0 or more (got ${String(odds)}): 100 means one write in 100, 0 turns it off.`,
    )
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000)
    throw new TypeError(
      `The prune lottery's limit must be a whole number from 1 to 10000 (got ${String(limit)}).`,
    )
  return { odds, limit, random: lottery?.random ?? Math.random }
}

/**
 * Whether this write wins the prune lottery.
 *
 * @example
 * if (wonPruneLottery(lottery)) await prune(lottery.limit)
 */
export function wonPruneLottery(lottery: ResolvedPruneLottery): boolean {
  return lottery.odds > 0 && Math.floor(lottery.random() * lottery.odds) === 0
}
