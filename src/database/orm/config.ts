/**
 * Global ORM switches (Laravel's `Model::preventLazyLoading()` and friends), set once at boot.
 */
import { type Clock, systemClock } from '../../core/clock.ts'

/**
 * The ORM's global settings.
 *
 * @example
 * configureOrm({ preventLazyLoading: true })
 */
export interface OrmConfig {
  /**
   * Throw when a relation is loaded on one model that came from a list (the N+1 pattern).
   * Default: on everywhere except `NODE_ENV=production`, like Laravel's recommended setup.
   */
  readonly preventLazyLoading: boolean
  /** The largest page size `paginate()`/`cursorPaginate()` accept (protects the database). */
  readonly maxPerPage: number
  /**
   * The longest list `whereIn`, `whereNotIn` and `filter(…, 'in', …)` accept. A request-driven
   * `filter[id][in]=…` with 100,000 values would exceed SQLite's and PostgreSQL's parameter limits.
   */
  readonly maxInValues: number
  /**
   * The most related rows one parent shows in a `belongsToMany` include of a generated API
   * (RFC-0009 §7). Rows come in related primary-key order; a cut is reported (`meta.truncated` on
   * a list, the `Strutvane-Truncated-Includes` header on one record). Default: 100. The other
   * include costs stay as they are: at most 5 includes per request, at most 100 parents a page.
   */
  readonly maxIncludedPerParent: number
  /**
   * The most groups one `aggregate()` may return (RFC-0014 §3). More groups are refused with
   * `aggregate_too_many_groups`, never silently truncated. Default 10,000; range 1–1,000,000.
   */
  readonly maxAggregateGroups: number
  /**
   * RFC-0046 §5: the most relations `?include=*` may expand to (default 10). A model with more
   * allow-listed relations answers 422 `too_many_includes`, whatever the caller may see.
   */
  readonly maxWildcardIncludes: number
  /** RFC-0046 §5.2: the deepest `?include=` path, `orders.items` being 2 (default 2, at most 3). */
  readonly maxIncludeDepth: number
  /**
   * RFC-0046 §5.2: the most rows all includes of one request may load when it uses a nested path
   * or `*` (default 5,000); past it, 422 `include_too_large`.
   */
  readonly maxIncludedRows: number
  /** RFC-0046 §5.4: the most relations one `?withCount=` may name (default 5). */
  readonly maxRelationCounts: number
  /**
   * The most items one bulk request (`POST/PATCH /posts/bulk`, `POST /posts/bulk/delete`,
   * `POST /posts/bulk/restore`) may carry (RFC-0046 §4.4); more is refused with `batch_too_large`
   * before any item is read. Default 100; range 1–1,000.
   */
  readonly maxBatchSize: number
  /**
   * The most rows one export (`GET /posts/export`) may hold (RFC-0046 §4.3); more is refused
   * with `export_too_large` before the first byte. Default and maximum 10,000 (the list API's
   * page depth).
   */
  readonly maxExportRows: number
  /** The largest `page[size]` of a picker list (`GET /posts/options`). Default 50; range 1–100. */
  readonly maxOptionsPerPage: number
  /**
   * The total time one export stream may take, in seconds (RFC-0046 §4.3); a client that stops
   * reading for 30 seconds is cut off sooner. Default 120; range 1–3,600.
   */
  readonly exportTimeoutSeconds: number
  /**
   * Multi-tenancy: the one canonical tenant column for the whole app (`tenant_id`, or `team_id`
   * for "teams"), or `false` for a single-tenant app (the default; `config/tenancy.ts`'s
   * `enabled` turns it on, CONSISTENCY #90). With tenancy on, every table either has that column
   * (scoped), is marked `global` (shared data), or is refused (fail closed). With tenancy off, a
   * table whose migration declared `t.tenant()` is refused too: its rows would be unscoped.
   */
  readonly tenancy: { readonly column: string } | false
  /** Called for every deliberate tenancy bypass (`unsafeWithoutTenancy`, `unsafeRaw`): wire it to the audit log. */
  readonly onUnsafeTenancy: (event: UnsafeTenancyEvent) => void
  /**
   * Where `created_at`, `updated_at` and `deleted_at` get their time (RFC-0042 E2): on create,
   * save, soft delete and query-level updates. Default: the system clock. An `Application` sets
   * its bound `ClockToken` here at kernel boot (after every provider's `register()`, so a
   * provider that rebinds the clock is honoured), so a test clock shows one time in rows, logs
   * and events alike instead of two.
   *
   * **Process-wide:** two applications booted in one process (two test apps in one worker) share
   * the clock of the one booted last; an app puts the system clock back when it shuts down.
   *
   * **Not used for** `timeout()` deadlines (they must be real time) or UUIDv7 keys (they must stay
   * unique when a test clock stands still).
   */
  readonly clock: Clock
}

/**
 * One deliberate tenancy bypass, for the audit log.
 *
 * @example
 * configureOrm({ onUnsafeTenancy: (event) => audit.write('tenancy.bypass', event) })
 */
export interface UnsafeTenancyEvent {
  /**
   * `query`: a builder's `unsafeWithoutTenancy`; `raw`: one `unsafeRaw` statement; `scope`: a
   * `runWithoutTenant` scope (console commands, migrations and seeders enter one).
   */
  readonly kind: 'query' | 'raw' | 'scope'
  readonly tables: readonly string[]
  readonly reason: string
}

/** The upper bound of `maxAggregateGroups` (and of a per-call `maxGroups`). */
export const MAX_AGGREGATE_GROUPS = 1_000_000

/** The RFC-0046 §5 caps and their upper bounds: a typo fails at boot, never opens a huge read. */
const RELATED_QUERY_LIMITS: readonly (readonly [
  'maxWildcardIncludes' | 'maxIncludeDepth' | 'maxIncludedRows' | 'maxRelationCounts',
  number,
])[] = [
  ['maxWildcardIncludes', 50],
  ['maxIncludeDepth', 3],
  ['maxIncludedRows', 50_000],
  ['maxRelationCounts', 20],
]

/** The RFC-0046 limits and their upper bounds. */
const RESOURCE_LIMITS: readonly (readonly [
  'maxBatchSize' | 'maxExportRows' | 'maxOptionsPerPage' | 'exportTimeoutSeconds',
  number,
])[] = [
  ['maxBatchSize', 1_000],
  ['maxExportRows', 10_000],
  ['maxOptionsPerPage', 100],
  ['exportTimeoutSeconds', 3_600],
]

let config: OrmConfig = {
  preventLazyLoading: process.env['NODE_ENV'] !== 'production',
  maxPerPage: 100,
  maxInValues: 1000,
  maxIncludedPerParent: 100,
  maxAggregateGroups: 10_000,
  maxWildcardIncludes: 10,
  maxIncludeDepth: 2,
  maxIncludedRows: 5_000,
  maxRelationCounts: 5,
  maxBatchSize: 100,
  maxExportRows: 10_000,
  maxOptionsPerPage: 50,
  exportTimeoutSeconds: 120,
  tenancy: false,
  onUnsafeTenancy: () => undefined,
  clock: systemClock,
}

/**
 * Whether the app's tenancy has been decided yet (RFC-0029 §2.3). Before the kernel reads the
 * app's tenancy setting, the default `tenancy: false` is a placeholder, not an answer: the public
 * `tenantColumn()` / `tenantMode()` refuse to read it (`tenancy_unknown`), so a provider's
 * `register()` can never conclude "single-tenant" in a teams app. The statement guard's own
 * reads stay unchecked.
 */
let tenancyKnown = false

/**
 * Change some settings; the others keep their values.
 *
 * @example
 * configureOrm({ maxPerPage: 500 })
 */
export function configureOrm(changes: Partial<OrmConfig>): void {
  for (const [name, max] of RELATED_QUERY_LIMITS) {
    const value = changes[name]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max))
      throw new RangeError(
        `configureOrm: ${name} must be a whole number from 1 to ${max.toLocaleString('en')}; got ${String(value)}.`,
      )
  }
  const cap = changes.maxIncludedPerParent
  if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1))
    throw new RangeError(
      `configureOrm: maxIncludedPerParent must be a whole number of at least 1; got ${String(cap)}.`,
    )
  const groups = changes.maxAggregateGroups
  if (
    groups !== undefined &&
    (!Number.isSafeInteger(groups) || groups < 1 || groups > MAX_AGGREGATE_GROUPS)
  )
    throw new RangeError(
      `configureOrm: maxAggregateGroups must be a whole number from 1 to 1,000,000; got ${String(groups)}.`,
    )
  // RFC-0046 limits: whole numbers in range, so a typo fails at boot instead of opening a route.
  for (const [name, max] of RESOURCE_LIMITS) {
    const value = changes[name]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max))
      throw new RangeError(
        `configureOrm: ${name} must be a whole number from 1 to ${max.toLocaleString('en')}; got ${String(value)}.`,
      )
  }
  const clock: unknown = changes.clock
  if (
    clock !== undefined &&
    (typeof clock !== 'object' ||
      clock === null ||
      typeof (clock as { readonly now?: unknown }).now !== 'function')
  )
    throw new TypeError(
      'configureOrm: clock must be a Clock ({ now(): number }), e.g. the bound ClockToken or createTestClock().',
    )
  config = { ...config, ...changes }
  if (changes.tenancy !== undefined) tenancyKnown = true
}

/**
 * Record that the app's tenancy is decided even though nothing changed: the app has no tenancy
 * setting at all, so the default (off) is the real answer. `configureOrm({ tenancy })` records it
 * by itself.
 *
 * @internal Called by the kernel boot and the schema commands; not exported from `/database`.
 * @example
 * markTenancyKnown()
 */
export function markTenancyKnown(): void {
  tenancyKnown = true
}

/**
 * Whether {@link markTenancyKnown} or `configureOrm({ tenancy })` ran in this process.
 *
 * @internal Read by the public tenancy readers (`tenancy-reads.ts`).
 * @example
 * isTenancyKnown() // false before the app boots
 */
export function isTenancyKnown(): boolean {
  return tenancyKnown
}

/**
 * Forget the tenancy decision and turn tenancy off again, as in a fresh process.
 *
 * @internal For tests that exercise the "before boot" state; never call it in app code.
 * @example
 * resetTenancyForTests()
 */
export function resetTenancyForTests(): void {
  tenancyKnown = false
  config = { ...config, tenancy: false }
}

/**
 * The time the ORM writes into `created_at`, `updated_at` and `deleted_at`: `configureOrm({ clock })`
 * (the app's `ClockToken`), as a `Date`. A clock that returns something other than a finite
 * number is refused (`RangeError`) rather than writing an invalid date into a row.
 *
 * @example
 * configureOrm({ clock: createTestClock(Date.UTC(2030, 0, 1)) })
 * ormNow().toISOString() // '2030-01-01T00:00:00.000Z'
 */
export function ormNow(): Date {
  const ms: unknown = config.clock.now()
  if (typeof ms !== 'number' || !Number.isFinite(ms))
    throw new RangeError(
      `The ORM clock returned ${String(ms)}, not a time in milliseconds. Bind a ClockToken whose now() returns Date.now()-style numbers.`,
    )
  return new Date(ms)
}

/**
 * The current settings.
 *
 * @example
 * ormConfig().maxPerPage // 100
 */
export function ormConfig(): OrmConfig {
  return config
}
