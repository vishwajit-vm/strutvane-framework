/**
 * Read-only disks (Laravel's `'read-only' => true`, RFC-0048 §3.2): every write fails with
 * `storage_read_only` (403) before it reaches the parent.
 *
 * Enforced by the wrapper, not by convention:
 * - the wrapper is a new object with only the contract's read members and write members that
 *   throw. It does **not** forward the parent's extra capabilities (`presignUpload` would be a
 *   write) and never exposes the parent;
 * - it declares `readOnly: true`, so the `Filesystem` operations refuse early and `copyTo` refuses
 *   it as a target.
 *
 * `path()` still answers on a local parent: it is a location, not a write (as in Laravel).
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import { storageReadOnlyError } from './catalog.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { registerPlacement, underlyingDisk } from './location.ts'
import { nonPromotingTwin } from './read-through-disk.ts'
import { inheritTenantScope } from './scope.ts'

/**
 * A read-only view of `parent` (see the module notes).
 *
 * @example
 * const archive = readOnlyDisk(Storage.disk('archive'))
 * await archive.put('a.txt', 'x') // throws storage_read_only
 */
export function readOnlyDisk(
  parent: StorageDisk,
  options: { readonly name?: string } = {},
): Filesystem {
  // A read-through parent would copy files to its primary on reads: a write. Read through a twin
  // that never promotes instead (RFC-0048 §3.3).
  const inner = filesystem(nonPromotingTwin(underlyingDisk(parent)) ?? parent)
  const refuse = async (): Promise<never> => {
    throw storageReadOnlyError()
  }
  const disk: StorageDisk = {
    name: options.name ?? parent.name,
    ...(parent.exposure === undefined ? {} : { exposure: parent.exposure }),
    readOnly: true,
    put: refuse,
    delete: refuse,
    get: (key) => inner.get(key),
    exists: (key) => inner.exists(key),
    stat: (key) => inner.stat(key),
    list: (prefix, list) => inner.list(prefix, list),
    url: (key) => inner.url(key),
    temporaryUrl: (key, temporary) => inner.temporaryUrl(key, temporary),
    directories: (dir, directory) => inner.directories(dir, directory),
    path: (key) => inner.path(key),
    copy: refuse,
    move: refuse,
    deleteMany: refuse,
    setVisibility: refuse,
    makeDirectory: refuse,
    deleteDirectory: refuse,
  }
  inheritTenantScope(disk, parent)
  registerPlacement(disk, parent, '')
  return filesystem(disk)
}
