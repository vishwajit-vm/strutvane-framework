/**
 * Tenant-scoped disks: every key a tenant's code uses is stored under `tenants/<tenantId>/`.
 *
 * Without this, isolation between tenants' files depends on every caller remembering to put the
 * tenant in the key. A tenant disk makes it structural: callers work with short keys
 * (`invoices/0190….pdf`), the prefix is added on the way in and removed on the way out, and
 * `list('')` can only ever see that tenant's files. The tenant id must be a UUID, so it can
 * never contain `/` or `..`.
 *
 * It is a scoped disk (RFC-0048 §3.1) plus a tenant mark, which the operations that touch two
 * disks (`copyTo`, `moveTo`, read-through) compare, so one tenant's file can never be written into
 * another tenant's space through them (RFC-0048 §2.3).
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import { assertTenantId } from '../database/types.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { markTenantScope, tenantScopeOf } from './scope.ts'
import { createScopedDiskObject } from './scoped-disk.ts'

/** The key prefix of a tenant's files on a shared disk. */
export function tenantPrefix(tenantId: string): string {
  assertTenantId(tenantId)
  return `tenants/${tenantId.toLowerCase()}/`
}

/**
 * Wrap `disk` so every key is confined to the tenant's prefix. Refuses a disk that is already
 * confined to a *different* tenant (the two marks would disagree about whose files these are).
 *
 * @example
 * const files = tenantDisk(Storage.disk('local'), tenantId)
 */
export function tenantDisk(disk: StorageDisk, tenantId: string): Filesystem {
  const prefix = tenantPrefix(tenantId)
  const existing = tenantScopeOf(disk)
  if (existing !== undefined && existing !== tenantId.toLowerCase())
    throw new TypeError('This disk is already confined to another tenant.')
  const scoped = createScopedDiskObject(disk, prefix)
  // Marked before the view exists: the view copies the mark when it is created.
  markTenantScope(scoped, tenantId)
  return filesystem(scoped)
}
