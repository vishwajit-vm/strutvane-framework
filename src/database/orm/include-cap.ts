/**
 * The per-parent cap on a `belongsToMany` include (RFC-0009 §7), and on every to-many hop of a
 * nested or `*` include (RFC-0046 §5.2): how a generated API's include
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
  /**
   * RFC-0046 §5.2: the rows every include of one request may still load. A capped load never
   * asks one query for more than `remaining() + 1` rows, and reports the rows it *keeps* (at most
   * `max` per parent) with `spend()`, which throws (422 `include_too_large`) once the request is
   * past its budget. Rows read past a parent's cap only signal the cut: they are never counted,
   * so one busy parent can't make the request fail for everyone listing it.
   */
  readonly budget?: IncludeBudget
}

/**
 * The shared row budget of one request's includes (RFC-0046 §5.2, `maxIncludedRows`).
 *
 * @example
 * const budget = includeBudget(5_000, () => new StrutvaneError('include_too_large'))
 */
export interface IncludeBudget {
  /** Rows still allowed. */
  remaining(): number
  /** Count `rows` more; throws the budget's error once the total is past the maximum. */
  spend(rows: number): void
}

/**
 * A row budget of `max` rows that throws `tooLarge()` when spent past it.
 *
 * @example
 * const budget = includeBudget(5_000, () => new StrutvaneError('include_too_large', { params: { max: 5_000 } }))
 * budget.spend(10) // budget.remaining() === 4_990
 */
export function includeBudget(max: number, tooLarge: () => Error): IncludeBudget {
  let used = 0
  return {
    remaining: () => Math.max(0, max - used),
    spend(rows) {
      used += rows
      if (used > max) throw tooLarge()
    },
  }
}

/**
 * The `LIMIT` of one capped eager query: `rows` it needs for its parents, never more than the
 * request's remaining budget plus one (the extra row shows the budget would be exceeded).
 *
 * @example
 * capLimit(cap, 100 * 100 + 1)
 */
export function capLimit(cap: PerParentCap, rows: number): number {
  return cap.budget === undefined ? rows : Math.min(rows, cap.budget.remaining() + 1)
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

/** One row of a capped eager query: the related model and the parent it belongs to. */
export interface CappedRow<TModel> {
  readonly model: TModel
  /** The parent's key as text (`keyText`). */
  readonly parent: string
}

/**
 * Load a to-many relation for some parents with a per-parent cap, in a bounded number of rows
 * per query (RFC-0009 §7, RFC-0046 §5.2). Each round reads at most
 * `min(parents × max + 1, remaining budget + 1)` rows ordered by parent then primary key; a parent
 * whose rows all arrived, or that reached `max`, is done, and the next round asks only for the
 * parents still open. Every round settles at least one parent (the first one it reads), so a
 * busy parent never starves the others, and the number of rounds is bounded by the parents that
 * fill their cap, which the budget bounds in turn.
 *
 * @example
 * await loadPerParent(keys, cap, (open, limit) => fetchOrdered(open, limit), (parent, model) => add(parent, model))
 */
export async function loadPerParent<TModel>(
  keys: readonly unknown[],
  cap: PerParentCap,
  fetch: (open: readonly unknown[], limit: number) => Promise<readonly CappedRow<TModel>[]>,
  add: (parent: string, model: TModel) => void,
  keyOf: (key: unknown) => string,
): Promise<void> {
  let open = [...keys]
  while (open.length > 0) {
    const limit = capLimit(cap, open.length * cap.max + 1)
    const rows = await fetch(open, limit)
    const complete = rows.length < limit
    const seen = new Map<string, TModel[]>()
    const finished = new Set<string>()
    let previous: string | undefined
    for (const { model, parent } of rows) {
      if (previous !== undefined && parent !== previous) finished.add(previous)
      previous = parent
      const list = seen.get(parent) ?? []
      seen.set(parent, list)
      if (list.length < cap.max) list.push(model)
      else if (!finished.has(parent)) {
        cap.onCut()
        finished.add(parent)
      }
    }
    // The last parent read may have more rows past the limit: read it again next round, unless
    // nothing else settled (then the round ran out of budget, and keeping its rows lets `spend`
    // refuse the request instead of looping).
    if (complete && previous !== undefined) finished.add(previous)
    if (finished.size === 0 && previous !== undefined) finished.add(previous)
    let kept = 0
    for (const parent of finished) {
      const list = seen.get(parent) ?? []
      kept += list.length
      for (const model of list) add(parent, model)
    }
    cap.budget?.spend(kept)
    if (complete) return
    open = open.filter((key) => !finished.has(keyOf(key)))
  }
}
