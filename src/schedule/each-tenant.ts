/**
 * One `eachTenant()` sweep (RFC-0049): read the `TenantDirectory` a page at a time and run the
 * task once per tenant, one after another.
 *
 * The rules, and why:
 *
 * - **A tenant that fails doesn't stop the sweep.** Retention work for 99 tenants must not wait
 *   for one broken tenant; the failure is recorded and the sweep as a whole fails afterwards.
 * - **A directory that fails stops it** (RFC-0029 §8.3): a `list()` that throws, a page that
 *   isn't one, an id that isn't a tenant id (ADR-0007 rule 5), or a cursor it returned before.
 *   Skipping ahead would silently leave tenants out; a repeating cursor would never end.
 * - **An id already visited is not run again**: the paging promise is "exactly once", and a
 *   directory that breaks it must not double the work.
 *
 * The runner never throws: a thrown `runOne` counts as that tenant's failure.
 *
 * @module
 */
import type { TenantDirectory } from '../contracts/tenant-directory.ts'
import { isTenantId } from '../database/orm/tenancy.ts'
import { scheduleText } from './catalog.ts'
import type { TenantRunFailure, TenantSweepSummary } from './task.ts'

/** How many ids the sweep asks the directory for at a time. */
export const TENANT_PAGE_SIZE = 100

/**
 * How one tenant's run ended.
 *
 * @example
 * const result: TenantRunResult = { status: 'failed', code: 'schedule_task_timeout', message: '…' }
 */
export type TenantRunResult =
  | { readonly status: 'success' }
  | { readonly status: 'skipped' }
  | { readonly status: 'failed'; readonly code: string; readonly message: string }

/** What {@link sweepTenants} returns: the summary, and the directory's failure if it had one. */
export interface TenantSweep {
  readonly summary: TenantSweepSummary
  /** Set when the directory stopped the sweep; the text says what went wrong (no raw values). */
  readonly directoryError?: string
}

/**
 * Visit every tenant of `directory` with `runOne`, in the directory's order.
 *
 * @example
 * const { summary } = await sweepTenants(directory, (tenant) => runFor(tenant))
 */
export async function sweepTenants(
  directory: TenantDirectory,
  runOne: (tenant: string) => Promise<TenantRunResult>,
  pageSize: number = TENANT_PAGE_SIZE,
): Promise<TenantSweep> {
  const visited = new Set<string>()
  const cursors = new Set<string>()
  const failed: TenantRunFailure[] = []
  const skipped: string[] = []
  let succeeded = 0
  let cursor: string | undefined
  let pageNumber = 0
  const summary = (complete: boolean): TenantSweepSummary => ({
    visited: visited.size,
    succeeded,
    failed,
    skipped,
    complete,
  })
  const stop = (detail: string): TenantSweep => ({
    summary: summary(false),
    directoryError: detail,
  })
  do {
    pageNumber++
    let page: unknown
    try {
      page = await directory.list(
        cursor === undefined ? { limit: pageSize } : { cursor, limit: pageSize },
      )
    } catch (error) {
      return stop(scheduleText('schedule.detail.directory_threw', { message: messageOf(error) }))
    }
    const checked = checkPage(page)
    if (checked === undefined) return stop(scheduleText('schedule.detail.malformed_page'))
    const invalid = checked.ids.findIndex((id) => !isTenantId(id))
    if (invalid !== -1)
      // Validate the whole page before running any of it: a broken page is never half-used.
      return stop(
        scheduleText('schedule.detail.invalid_id', { position: invalid + 1, page: pageNumber }),
      )
    for (const id of checked.ids) {
      const tenant = id.toLowerCase()
      if (visited.has(tenant)) continue
      visited.add(tenant)
      let result: TenantRunResult
      try {
        result = await runOne(tenant)
      } catch (error) {
        result = { status: 'failed', code: 'schedule_task_failed', message: messageOf(error) }
      }
      if (result.status === 'success') succeeded++
      else if (result.status === 'skipped') skipped.push(tenant)
      else failed.push({ tenant, code: result.code, message: result.message })
    }
    cursor = checked.nextCursor
    if (cursor !== undefined) {
      if (cursors.has(cursor)) return stop(scheduleText('schedule.detail.repeated_cursor'))
      cursors.add(cursor)
    }
  } while (cursor !== undefined)
  return { summary: summary(true) }
}

/** A page as the contract promises it, or `undefined` for anything else. */
function checkPage(
  page: unknown,
): { readonly ids: readonly string[]; readonly nextCursor: string | undefined } | undefined {
  if (typeof page !== 'object' || page === null) return undefined
  const { ids, nextCursor } = page as { ids?: unknown; nextCursor?: unknown }
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string'))
    return undefined
  if (nextCursor !== undefined && (typeof nextCursor !== 'string' || nextCursor === ''))
    return undefined
  return { ids, nextCursor }
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}
