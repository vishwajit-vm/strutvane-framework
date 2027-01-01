/**
 * The StorageManager: named disks with a default (`config/filesystems.ts`, RFC-0002 §5, RFC-0048).
 * Package drivers (s3, azure-blob, gcs) come in through the storage driver registry
 * (`StorageDriverRegistryToken`) or, for disks built in code, {@link StorageManager.extend}.
 *
 * Every disk it hands out is a `Filesystem` view (RFC-0048 §2.2): the disk's own members plus
 * every operation, natives preferred. The view of a disk is the same object on every call.
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import type { AppDiskConfig } from '../runtime/storage-config.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { tenantDisk } from './tenant-disk.ts'

/**
 * A disk built on other disks by name (`scoped`, `read-through`), made when first used, so it can
 * name a disk a package adds later with `extend()`. `resolve` returns a disk by name.
 *
 * @example
 * const factory: DerivedDiskFactory = (resolve) => scopedDisk(resolve('s3'), 'videos')
 */
export type DerivedDiskFactory = (resolve: (name: string) => StorageDisk) => StorageDisk

/**
 * Builds an on-demand disk (`Storage.build()`, RFC-0048 §4) with exactly the rules of
 * `config/filesystems.ts`. `resolve` returns a configured disk by name.
 *
 * @example
 * const builder: OnDemandDiskBuilder = (config, name) => createMemoryDisk({ name })
 */
export type OnDemandDiskBuilder = (
  config: AppDiskConfig,
  name: string,
  resolve: (name: string) => StorageDisk,
) => StorageDisk

/** Named disks. */
export interface StorageManager {
  /** The default disk's name. */
  readonly defaultDisk: string
  /** A disk by name (default disk when omitted). Throws for an unknown name. */
  disk(name?: string): Filesystem
  /**
   * A disk (default disk when `name` is omitted) confined to one tenant: keys are stored under
   * `tenants/<tenantId>/` and listing cannot leave that prefix. Use it for tenant data.
   */
  forTenant(tenantId: string, name?: string): Filesystem
  /** Add a disk (a package's, or one built in code). Names are unique. */
  extend(disk: StorageDisk): void
  /**
   * Replace (or add) the disk named `disk.name` (Laravel's `Storage::set`). The fakes use it;
   * disks built on the replaced one (`scoped`, `read-through`) are rebuilt on their next use.
   *
   * @example
   * storage.set(createMemoryDisk({ name: 'reports' }))
   */
  set(disk: StorageDisk): void
  /**
   * An on-demand disk from one `config/filesystems.ts` entry, validated exactly like the config
   * (Laravel's `Storage::build`, RFC-0048 §4). Not registered. Its name (default `ondemand`) may
   * not be a configured disk's name.
   *
   * @example
   * const imports = storage.build({ driver: 'local', root: 'storage/imports/2027-01' })
   */
  build(config: AppDiskConfig, name?: string): Filesystem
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

/**
 * Options for {@link createStorageManager}. `storageFromConfig()`'s result fits as it is.
 *
 * @example
 * const options: StorageManagerOptions = { default: 'local', disks: [createMemoryDisk({ name: 'local' })] }
 */
export interface StorageManagerOptions {
  readonly default: string
  readonly disks: readonly StorageDisk[]
  /** Disks built on other disks by name, made when first used (`scoped`, `read-through`). */
  readonly derived?: Readonly<Record<string, DerivedDiskFactory>>
  /** What `build()` uses; without it (a manager made in code) `build()` is refused. */
  readonly build?: OnDemandDiskBuilder
}

/**
 * Create a manager from disks.
 *
 * @example
 * const storage = createStorageManager({ default: 'local', disks: [createMemoryDisk({ name: 'local' })] })
 */
export function createStorageManager(options: StorageManagerOptions): StorageManager {
  const disks = new Map<string, StorageDisk>()
  const derived = new Map<string, DerivedDiskFactory>(Object.entries(options.derived ?? {}))
  const built = new Map<string, StorageDisk>()
  const resolving: string[] = []

  const known = (): string[] => [...disks.keys(), ...derived.keys()]
  const resolveRaw = (name: string): StorageDisk => {
    const own = disks.get(name)
    if (own !== undefined) return own
    const cached = built.get(name)
    if (cached !== undefined) return cached
    const factory = derived.get(name)
    if (factory === undefined)
      throw new Error(
        `Unknown storage disk "${name}" (configured: ${known().join(', ') || 'none'})`,
      )
    if (resolving.includes(name))
      throw new Error(
        `The storage disks ${[...resolving, name].map((n) => `"${n}"`).join(' → ')} are built on each other in a circle`,
      )
    resolving.push(name)
    try {
      const disk = factory(resolveRaw)
      built.set(name, disk)
      return disk
    } finally {
      resolving.pop()
    }
  }

  const manager: StorageManager = {
    defaultDisk: options.default,
    disk: (name = options.default) => filesystem(resolveRaw(name)),
    forTenant: (tenantId, name) => tenantDisk(manager.disk(name), tenantId),
    extend(disk) {
      if (disks.has(disk.name) || derived.has(disk.name))
        throw new Error(`Storage disk "${disk.name}" is already registered`)
      disks.set(disk.name, disk)
    },
    set(disk) {
      if (typeof disk !== 'object' || disk === null || typeof disk.name !== 'string')
        throw new TypeError('set() needs a storage disk with a name')
      derived.delete(disk.name)
      disks.set(disk.name, disk)
      // Disks built on the replaced one must see the new one: rebuild them on next use.
      built.clear()
    },
    build(config, name = 'ondemand') {
      if (options.build === undefined)
        throw new Error(
          'This storage manager was created without config/filesystems.ts, so build() has no project root to resolve disks against. Use createLocalDisk()/createMemoryDisk() instead.',
        )
      if (disks.has(name) || derived.has(name))
        throw new Error(
          `build(): "${name}" is a configured disk; give the on-demand disk another name so its links can't be mistaken for that disk's`,
        )
      return filesystem(options.build(config, name, resolveRaw))
    },
    names: known,
    isPrivate: (name) => manager.disk(name).exposure === 'private',
  }
  for (const d of options.disks) manager.extend(d)
  if (!disks.has(options.default) && !derived.has(options.default))
    throw new Error(`Default disk "${options.default}" is not configured`)
  return manager
}
