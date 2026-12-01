/**
 * The tenant the current code runs for: the ORM's (`runWithTenant`, which the HTTP kernel sets for
 * every request of a tenancy app) or the request context's `tenant.id`. When both are set they must
 * agree; if they don't, nothing is guessed (`cache_tenant_conflict`).
 *
 * @module
 */
import { currentContext } from '../core/context.ts'
import { currentTenant as ormTenant } from '../database/orm/tenancy.ts'
import { CacheError } from './errors.ts'

/**
 * The tenant the current code runs for, or `undefined` outside any tenant.
 *
 * @example
 * await runWithTenant(acme.id, async () => activeTenant()) // acme.id
 */
export function activeTenant(): string | undefined {
  const fromOrm = ormTenant()
  const fromRequest = currentContext()?.tenant?.id
  if (fromOrm !== undefined && fromRequest !== undefined) {
    // The ORM lowercases UUIDs; the request keeps what the resolver gave.
    if (fromOrm !== fromRequest.toLowerCase())
      throw new CacheError(
        'cache_tenant_conflict',
        'The ORM tenant and the request tenant are different, so the cache cannot tell whose entry this is.',
        'Run tenant work for one tenant at a time (runWithTenant inside a request must use the request tenant), or use Cache.forTenant(id) explicitly.',
      )
    return fromOrm
  }
  return fromOrm ?? fromRequest
}
