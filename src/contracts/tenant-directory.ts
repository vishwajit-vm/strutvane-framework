/**
 * Listing every tenant, for maintenance work that visits each tenant in turn (RFC-0029 §8).
 *
 * Why a contract: under PostgreSQL RLS the runtime role sees one tenant per transaction (ADR-0007
 * rules 3–4), so a command can't find the tenants by querying. The package that owns tenants
 * (`@strutvane/auth`, over its teams) provides the list; maintenance commands (privacy,
 * activity-log) visit each id inside `runWithTenant(id, work)`, so RLS holds for every iteration
 * and no role needs `BYPASSRLS`.
 *
 * Tenant ids are cross-tenant metadata: a directory is for console and queue work only and must
 * never be served over HTTP.
 *
 * @module
 */

/** One page of {@link TenantDirectory.list}. */
export interface TenantDirectoryPage {
  /** Tenant ids, in the directory's stable order. Each is a value `runWithTenant()` accepts. */
  readonly ids: readonly string[]
  /** Pass it back as `cursor` for the next page. Absent on the last page. */
  readonly nextCursor?: string
}

/**
 * Lists every tenant id, a page at a time, in a stable order. Ids only: no names or other data.
 *
 * Paging promise: every tenant that existed when the first page was read, and still exists, is
 * visited exactly once; tenants created during the run may or may not be included. A cursor is
 * therefore a position in the order (the last id), never an offset.
 *
 * @example
 * let cursor: string | undefined
 * do {
 *   const page = await directory.list({ cursor, limit: 100 })
 *   for (const id of page.ids) await runWithTenant(id, () => pruneOldRows())
 *   cursor = page.nextCursor
 * } while (cursor !== undefined)
 */
export interface TenantDirectory {
  list(options?: {
    readonly cursor?: string
    /** At most this many ids (the directory may cap it). */
    readonly limit?: number
  }): Promise<TenantDirectoryPage>
}
