/**
 * Which tenant a disk is confined to (RFC-0048 §2.3).
 *
 * A tenant disk (`forTenant()`) confines its keys to `tenants/<id>/`. The operations that touch
 * *two* disks (`copyTo`, `moveTo`, a read-through disk) must not let that confinement be undone by
 * writing one tenant's file into another tenant's space, so every disk built on a tenant disk
 * carries the tenant here, and those operations compare it.
 *
 * A WeakMap rather than a property: a property could be set (or forged) by anyone holding the
 * object; this mark is only written by the framework's own wrappers.
 *
 * Internal to the storage module (not exported by any entry point).
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import { StrutvaneError } from '../core/errors/errors.ts'

const tenants = new WeakMap<object, string>()

/** Mark `disk` as confined to `tenantId` (lowercase). */
export function markTenantScope(disk: object, tenantId: string): void {
  tenants.set(disk, tenantId.toLowerCase())
}

/** The tenant `disk` is confined to, or `undefined` for an unscoped disk. */
export function tenantScopeOf(disk: object): string | undefined {
  return tenants.get(disk)
}

/** Give `wrapper` the tenant mark of `inner`, if it has one (wrappers built on a tenant disk). */
export function inheritTenantScope(wrapper: object, inner: object): void {
  const tenant = tenants.get(inner)
  if (tenant !== undefined) tenants.set(wrapper, tenant)
}

/**
 * Refuse an operation between two disks unless both are unscoped or both belong to the same
 * tenant. Throws `storage_cross_tenant` (403) before anything is read.
 *
 * @example
 * assertSameTenantScope(storage.forTenant(a), storage.disk()) // throws storage_cross_tenant
 */
export function assertSameTenantScope(a: StorageDisk, b: StorageDisk): void {
  const left = tenants.get(a)
  const right = tenants.get(b)
  if (left === right) return
  throw new StrutvaneError('storage_cross_tenant', { status: 403 })
}
