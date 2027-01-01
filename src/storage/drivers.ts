/**
 * Storage drivers from packages, Laravel's `Storage::extend('s3', …)` as config drivers
 * (RFC-0048 §4.1, framework#204): a package registers a driver name and a factory in its
 * provider's `register()`, and any disk in `config/filesystems.ts` can then say
 * `{ driver: 'gcs', bucket: env.string('GOOGLE_CLOUD_STORAGE_BUCKET') }`, and `FILESYSTEM_DISK`
 * can pick it as the default.
 *
 * ```ts
 * override register(app: Application): void {
 *   app.make(StorageDriverRegistryToken).extend('s3', (settings, context) => createS3Disk(settings, context))
 * }
 * ```
 *
 * **Why a registry instead of rebinding `StorageManagerToken`:** the framework's boot reads
 * `config/filesystems.ts` once: it builds the local disks, checks that they don't nest, computes
 * each disk's exposure (RFC-0029 §5.3) and mounts signed links. A package that rebinds the manager
 * has to redo all of that; a driver factory only builds one disk.
 *
 * **Sync factories:** boot stays synchronous. A driver that needs an SDK returns a disk that loads
 * it on first use, so an app that never touches the disk never loads the SDK.
 *
 * Failure scenarios (each a `BootError` that names the fix):
 * - a driver name that isn't lowercase letters, digits, `-` or `_`;
 * - a package trying to replace a built-in driver (`local`, `memory`, `scoped`, `read-through`),
 *   or two packages claiming the same name (silently swapping a disk would change where files go);
 * - a driver registered after the storage manager was built (`register()` is the place).
 *
 * A disk whose driver nobody registered still stops boot (`invalid_filesystems_config`), with a
 * message naming the driver and `node strut add storage`.
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'
import { type Token, token } from '../core/container.ts'
import { BootError } from '../foundation/boot-error.ts'

/**
 * What a storage driver factory gets besides the disk's own settings.
 *
 * @example
 * const context: StorageDriverContext = { name: 's3', root: '/srv/blog', exposure: 'private' }
 */
export interface StorageDriverContext {
  /** The disk's name in `config/filesystems.ts` (`disks.<name>`). The disk must use it. */
  readonly name: string
  /** The project root. */
  readonly root: string
  /**
   * Whether the disk's files are reachable without the app, computed by the framework from the
   * entry's `url`, `visibility` and name (RFC-0029 §5.3). Set it on the disk: `isPrivate()`
   * reads it. A disk that claims `'private'` when this says `'public'` is refused at boot.
   */
  readonly exposure: 'private' | 'public'
}

/**
 * Builds one disk from its `config/filesystems.ts` entry (every key of the entry, `driver`
 * included; unchecked: validate what you read). Called once, at boot. Never put secret values in
 * an error message: the framework shows it at boot.
 *
 * @example
 * const factory: StorageDriverFactory = (settings, { name, exposure }) => createMemoryDisk({ name, exposure })
 */
export type StorageDriverFactory = (
  settings: Readonly<Record<string, unknown>>,
  context: StorageDriverContext,
) => StorageDisk

/** The drivers the framework ships; packages can't take these names. */
export const BUILT_IN_STORAGE_DRIVERS: readonly string[] = Object.freeze([
  'local',
  'memory',
  'scoped',
  'read-through',
])

const DRIVER_NAME = /^[a-z][a-z0-9_-]{0,63}$/

/**
 * The storage drivers packages added. One per app (the container token below).
 *
 * @example
 * registry.extend('gcs', (settings, context) => createGcsDisk(settings, context))
 */
export class StorageDriverRegistry {
  readonly #factories = new Map<string, StorageDriverFactory>()
  #sealed = false

  /**
   * Add a driver. Call it in a provider's `register()`.
   *
   * @example
   * app.make(StorageDriverRegistryToken).extend('s3', factory)
   */
  extend(driver: string, factory: StorageDriverFactory): this {
    if (typeof driver !== 'string' || !DRIVER_NAME.test(driver))
      throw new BootError(
        'invalid_storage_driver_name',
        `"${String(driver).slice(0, 80)}" is not a valid storage driver name.`,
        'Use lowercase letters, digits, "-" or "_", starting with a letter (for example "s3").',
      )
    if (typeof factory !== 'function')
      throw new BootError(
        'invalid_storage_driver',
        `The storage driver "${driver}" was registered without a factory function.`,
        'Pass (settings, context) => StorageDisk as the second argument.',
      )
    if (BUILT_IN_STORAGE_DRIVERS.includes(driver) || this.#factories.has(driver))
      throw new BootError(
        'duplicate_storage_driver',
        `The storage driver "${driver}" already exists.`,
        BUILT_IN_STORAGE_DRIVERS.includes(driver)
          ? 'The local, memory, scoped and read-through drivers are built in; give your driver its own name.'
          : 'Two providers registered the same driver. Keep one of them in bootstrap/providers.ts.',
      )
    if (this.#sealed)
      throw new BootError(
        'storage_driver_after_boot',
        `The storage driver "${driver}" was registered after the storage manager was built.`,
        "Register storage drivers in a provider's register() method.",
      )
    this.#factories.set(driver, factory)
    return this
  }

  /** The registered drivers, by name. */
  get factories(): ReadonlyMap<string, StorageDriverFactory> {
    return this.#factories
  }

  /** Refuse further drivers (the app calls this when it builds the storage manager). */
  seal(): void {
    this.#sealed = true
  }
}

/**
 * The container token for the app's storage driver registry. Bound when the app is created, so
 * providers can use it in `register()`.
 *
 * @example
 * app.make(StorageDriverRegistryToken).extend('s3', factory)
 */
export const StorageDriverRegistryToken: Token<StorageDriverRegistry> =
  token<StorageDriverRegistry>('strutvane.storage.drivers')
