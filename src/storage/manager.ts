/**
 * The StorageManager: named disks with a default (`config/filesystems.ts`, RFC-0002 §5).
 * `@strutvane/storage` registers cloud drivers (s3 and azure-blob; gcs planned) through {@link StorageManager.extend}.
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import { tenantDisk } from './tenant-disk.ts'

/** Named disks. */
export interface StorageManager {
  /** The default disk's name. */
  readonly defaultDisk: string
  /** A disk by name (default disk when omitted). Throws for an unknown name. */
  disk(name?: string): StorageDisk
  /**
   * A disk (default disk when `name` is omitted) confined to one tenant: keys are stored under
   * `tenants/<tenantId>/` and listing cannot leave that prefix. Use it for tenant data.
   */
  forTenant(tenantId: string, name?: string): StorageDisk
  /** Add a disk (e.g. from `@strutvane/storage`). Names are unique. */
  extend(disk: StorageDisk): void
  /** Configured disk names. */
  names(): readonly string[]
  /**
   * May private data go on this disk? True only when the disk declares `exposure: 'private'`;
   * a disk that says nothing (an older driver) is not provably private, so `false`. Throws for an
   * unknown name, as {@link StorageManager.disk} does.
   *
   * Why one method: privacy and backup used to read `config/filesystems.ts` themselves, with
   * different rules, and couldn't judge a disk added with `extend()` (RFC-0029 §5.3).
   *
   * @example
   * if (!storage.isPrivate('exports')) throw new Error('exports must go on a private disk')
   */
  isPrivate(name: string): boolean
}

/** Create a manager from disks. */
export function createStorageManager(options: {
  readonly default: string
  readonly disks: readonly StorageDisk[]
}): StorageManager {
  const disks = new Map<string, StorageDisk>()
  const manager: StorageManager = {
    defaultDisk: options.default,
    disk(name = options.default) {
      const d = disks.get(name)
      if (!d)
        throw new Error(
          `Unknown storage disk "${name}" (configured: ${[...disks.keys()].join(', ') || 'none'})`,
        )
      return d
    },
    forTenant(tenantId, name) {
      return tenantDisk(manager.disk(name), tenantId)
    },
    extend(disk) {
      if (disks.has(disk.name)) throw new Error(`Storage disk "${disk.name}" is already registered`)
      disks.set(disk.name, disk)
    },
    names: () => [...disks.keys()],
    isPrivate: (name) => manager.disk(name).exposure === 'private',
  }
  for (const d of options.disks) manager.extend(d)
  if (!disks.has(options.default))
    throw new Error(`Default disk "${options.default}" is not configured`)
  return manager
}
