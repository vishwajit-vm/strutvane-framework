/**
 * The storage problem codes (RFC-0048 §8, RFC-0003), lowercase `snake_case`:
 *
 * - `storage_read_only` (403): a write on a disk configured `readOnly` (or wrapped with
 *   `readOnlyDisk()`).
 * - `storage_cross_tenant` (403): a copy, move or read-through between two different tenants'
 *   disks. Tenant disks confine keys to `tenants/<id>/` (ADR-0007); this keeps that true for the
 *   operations that touch two disks.
 * - `storage_operation_unsupported` (501): an operation the disk can't do, such as `path()` on a
 *   disk without local files.
 *
 * @module
 */
import { StrutvaneError } from '../core/errors/errors.ts'
import type { ErrorDefinition } from '../core/errors/registry.ts'

/**
 * The storage problem codes with their status and default title.
 *
 * @example
 * for (const definition of STORAGE_ERRORS) registry.register(definition)
 */
export const STORAGE_ERRORS: readonly ErrorDefinition[] = Object.freeze(
  (
    [
      ['storage_read_only', 403, 'Storage is read-only'],
      ['storage_cross_tenant', 403, "Files can't move between workspaces"],
      ['storage_operation_unsupported', 501, 'Not supported by this storage'],
    ] as const
  ).map(([code, status, title]) =>
    Object.freeze({ code, status, title, owner: '@strutvane/framework' }),
  ),
)

/**
 * English title and detail for {@link STORAGE_ERRORS}.
 *
 * @example
 * STORAGE_MESSAGES_EN['errors.storage_read_only.title'] // 'Storage is read-only'
 */
export const STORAGE_MESSAGES_EN: Readonly<Record<string, string>> = Object.freeze({
  'errors.storage_read_only.title': 'Storage is read-only',
  'errors.storage_read_only.detail': 'Files on this storage can be read but not changed.',
  'errors.storage_cross_tenant.title': "Files can't move between workspaces",
  'errors.storage_cross_tenant.detail':
    'A file can only be copied or moved within the same workspace.',
  'errors.storage_operation_unsupported.title': 'Not supported by this storage',
  'errors.storage_operation_unsupported.detail': 'This storage does not support {operation}.',
})

/**
 * The error a write on a read-only disk fails with (`storage_read_only`, 403).
 *
 * @example
 * throw storageReadOnlyError()
 */
export function storageReadOnlyError(): StrutvaneError {
  return new StrutvaneError('storage_read_only', { status: 403 })
}

/**
 * The error for an operation a disk can't do (`storage_operation_unsupported`, 501), naming it.
 *
 * @example
 * throw storageUnsupportedError('path()')
 */
export function storageUnsupportedError(operation: string): StrutvaneError {
  return new StrutvaneError('storage_operation_unsupported', {
    status: 501,
    params: { operation },
  })
}
