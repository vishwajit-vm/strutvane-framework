/**
 * The per-parent cap on a `belongsToMany` include (RFC-0009 §7): how a generated API's include
 * tells the relation's eager load "at most `max` related rows per parent, and say so when you cut".
 *
 * **Why a side table and not a builder method:** the cap is an internal agreement between the
 * resource layer (`resource.ts`, which knows it is serving a request) and
 * `BelongsToManyRelation.eagerLoad` (which knows the pivot). App code eager-loading with
 * `with('tags')` is not capped, and the public `Builder` API does not grow a method only the
 * framework may call. The include's constraint callback marks the query it is given; the relation
 * reads the mark after running that callback.
 *
 * @module
 */

/** The cap one include asked for. */
export interface PerParentCap {
  /** At most this many related rows per parent. */
  readonly max: number
  /** Called when at least one parent had more (the include is reported as cut). */
  readonly onCut: () => void
}

const caps = new WeakMap<object, PerParentCap>()

/**
 * Mark `query` (the eager-load query an include constraint receives) with a per-parent cap.
 *
 * @example
 * capPerParent(query, { max: 100, onCut: () => truncated.add('tags') })
 */
export function capPerParent(query: object, cap: PerParentCap): void {
  caps.set(query, cap)
}

/**
 * The cap `query` was marked with, if any.
 *
 * @example
 * perParentCapOf(query)?.max // 100
 */
export function perParentCapOf(query: object): PerParentCap | undefined {
  return caps.get(query)
}
