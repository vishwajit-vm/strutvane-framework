/**
 * The `Filesystem` view: every disk operation Laravel's `Storage::disk()` has, on any
 * {@link StorageDisk} (RFC-0048 §2.2).
 *
 * **Why a view, and not required contract methods:** the contract's new members are optional, so
 * a disk written before they existed (an add-on's cloud disk, an app's own, a test double) keeps
 * compiling and working. {@link filesystem} puts every operation on top of any disk: it calls the
 * disk's native method when there is one (a rename, an S3 `CopyObject`) and a streaming fallback
 * otherwise (operations.ts). The framework's own factories and the storage manager return views,
 * so app code never calls `filesystem()` itself.
 *
 * **Why a forwarding `Proxy`:** the view forwards every member of the disk, bound to the disk. A
 * driver's own extra capabilities (`presignUpload` on an `@strutvane/storage` disk), its private
 * class fields and `instanceof` checks keep working through it, which a copied wrapper object
 * would break. The proxy's target is an empty object (not the disk), so a frozen disk can't
 * trip the proxy invariants, and the view itself can't be written to.
 *
 * @module
 */
import type {
  DirectoryOptions,
  FileVisibility,
  StorageDisk,
  StoredFile,
} from '../contracts/index.ts'
import type { FileResponseOptions } from './file-response.ts'
import { registerView } from './location.ts'
import { createOperations } from './operations.ts'
import { inheritTenantScope } from './scope.ts'

/**
 * What a custom temporary-URL builder receives (RFC-0048 §2.6), after the key and every option
 * have been validated.
 *
 * @example
 * const request: TemporaryUrlRequest = { disk: 'local', key: 'a.pdf', expiresInSeconds: 300, expiresAt: new Date() }
 */
export interface TemporaryUrlRequest {
  /** The disk's name. */
  readonly disk: string
  /** The key as this disk sees it (a scoped disk's builder gets the scoped key). */
  readonly key: string
  readonly expiresInSeconds: number
  readonly expiresAt: Date
  readonly contentType?: string
  readonly contentDisposition?: string
}

/**
 * A custom temporary-URL builder (Laravel's `buildTemporaryUrlsUsing`).
 *
 * @example
 * const builder: TemporaryUrlBuilder = ({ key, expiresAt }) => `/downloads/${key}?until=${expiresAt.getTime()}`
 */
export type TemporaryUrlBuilder = (request: TemporaryUrlRequest) => string | Promise<string>

/**
 * Options for {@link Filesystem.files}.
 *
 * @example
 * const options: ListAllOptions = { recursive: true, max: 50_000 }
 */
export interface ListAllOptions {
  /** Every level below `dir`, not only files directly in it. Default false. */
  readonly recursive?: boolean
  /**
   * The most keys to collect (default 10,000). Past it the call fails with a message pointing at
   * `list()` with a cursor, rather than filling memory.
   */
  readonly max?: number
}

/**
 * Options for {@link Filesystem.prepend} / {@link Filesystem.append}.
 *
 * @example
 * const options: AppendOptions = { separator: '\n' }
 */
export interface AppendOptions {
  /** Put between the old contents and the new. Default `'\n'` (Laravel's `PHP_EOL` on Linux). */
  readonly separator?: string
}

/**
 * A disk with every operation (Laravel's `Storage::disk()` surface), see the module notes. Folders
 * (`dir`) are written like keys without a trailing `/`; `''` is the disk's top level for listing
 * and is refused where it would mean "everything" (`deleteDirectory('')`).
 *
 * @example
 * const disk: Filesystem = Storage.disk('local')
 * await disk.copy('reports/q1.pdf', 'archive/2026/q1.pdf')
 */
export interface Filesystem extends StorageDisk {
  /** Copy a file on this disk, keeping its type and visibility (overwrites `to`). */
  copy(from: string, to: string): Promise<StoredFile>
  /** Move a file on this disk (overwrites `to`). Copy before delete: a crash leaves both. */
  move(from: string, to: string): Promise<StoredFile>
  /**
   * Copy a file to another disk in one stream (`targetKey` defaults to `key`). Refused across
   * tenants (`storage_cross_tenant`) and onto a read-only disk (`storage_read_only`).
   */
  copyTo(target: StorageDisk, key: string, targetKey?: string): Promise<StoredFile>
  /** {@link Filesystem.copyTo}, then delete the source. */
  moveTo(target: StorageDisk, key: string, targetKey?: string): Promise<StoredFile>
  /** Write `data`, then the separator, then the old contents (only `data` if the file is new). */
  prepend(key: string, data: string | Uint8Array, options?: AppendOptions): Promise<StoredFile>
  /** Write the old contents, then the separator, then `data` (only `data` if the file is new). */
  append(key: string, data: string | Uint8Array, options?: AppendOptions): Promise<StoredFile>
  /**
   * The file parsed as JSON (prototype keys and depth bombs refused), or `undefined` when it
   * doesn't exist. At most `maxBytes` (default 10 MiB) are read.
   */
  json(key: string, options?: { readonly maxBytes?: number }): Promise<unknown>
  /** Whether the file does not exist. */
  missing(key: string): Promise<boolean>
  /** Delete several files; every key is validated before anything is deleted. */
  deleteMany(keys: readonly string[]): Promise<void>
  /** Keys of files directly in `dir` (`recursive`: at every level below it), sorted. */
  files(dir?: string, options?: ListAllOptions): Promise<readonly string[]>
  /** Keys of files at every level below `dir`, sorted. */
  allFiles(dir?: string, options?: Omit<ListAllOptions, 'recursive'>): Promise<readonly string[]>
  /** Folders directly in `dir` (`recursive`: at every level), full paths, sorted. */
  directories(dir?: string, options?: DirectoryOptions): Promise<readonly string[]>
  /** Folders at every level below `dir`, full paths, sorted. */
  allDirectories(dir?: string): Promise<readonly string[]>
  /** Make a folder (object stores: validates the name only; folders exist while files do). */
  makeDirectory(dir: string): Promise<void>
  /** Delete every file below `dir`, and the folder itself on a local disk. Never `''`. */
  deleteDirectory(dir: string): Promise<void>
  /** The file's stored visibility. Rejects with `FileNotFoundError` for a missing file. */
  getVisibility(key: string): Promise<FileVisibility>
  /** Change a file's visibility. Rejects with `FileNotFoundError` for a missing file. */
  setVisibility(key: string, visibility: FileVisibility): Promise<void>
  /** The absolute path of the file. Only local disks; others fail with `storage_operation_unsupported`. */
  path(key: string): string
  /** The file as a download `Response` (always an attachment, safe headers). */
  download(key: string, options?: FileResponseOptions): Promise<Response>
  /** The file as a `Response`, inline only for display-only types (images, PDF, text, media). */
  response(key: string, options?: FileResponseOptions): Promise<Response>
  /** Build this disk's temporary URLs with `builder` instead (`undefined` removes it). */
  buildTemporaryUrlsUsing(builder: TemporaryUrlBuilder | undefined): void
}

/** Every view, so `filesystem(view)` returns it instead of wrapping twice. */
const views = new WeakSet<object>()
/** The view of each disk: one per disk, so `storage.disk('x')` is stable. */
const viewOf = new WeakMap<StorageDisk, Filesystem>()

/**
 * The {@link Filesystem} view of `disk` (the same object on every call). Passing a view returns
 * it unchanged.
 *
 * @example
 * const fs = filesystem(myCustomDisk)
 * await fs.copy('a.txt', 'b.txt') // the disk's native copy if it has one, else get + put
 */
export function filesystem(disk: StorageDisk): Filesystem {
  if (views.has(disk)) return disk as Filesystem
  const existing = viewOf.get(disk)
  if (existing !== undefined) return existing
  const operations: Readonly<Record<string, unknown>> = createOperations(disk)
  const bound = new Map<PropertyKey, unknown>()
  const handler: ProxyHandler<Filesystem> = {
    get(_target, property) {
      if (typeof property === 'string' && Object.hasOwn(operations, property))
        return operations[property]
      const value: unknown = Reflect.get(disk, property, disk)
      if (typeof value !== 'function') return value
      // Bound once per member, so `view.put === view.put` and private class fields still work.
      let fn = bound.get(property)
      if (fn === undefined) {
        fn = (value as (...args: unknown[]) => unknown).bind(disk)
        bound.set(property, fn)
      }
      return fn
    },
    has(_target, property) {
      return (
        (typeof property === 'string' && Object.hasOwn(operations, property)) ||
        Reflect.has(disk, property)
      )
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(disk),
    // Never frozen or made non-extensible: the getPrototypeOf trap above would then break the
    // proxy invariants and throw for instanceof (a library that deep-freezes values would do it).
    preventExtensions: () => false,
    isExtensible: () => true,
    setPrototypeOf: () => false,
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  }
  // An empty target: the proxy invariants then never depend on the disk (a frozen disk is fine).
  const view = new Proxy(Object.create(null) as Filesystem, handler)
  views.add(view)
  viewOf.set(disk, view)
  registerView(view, disk)
  inheritTenantScope(view, disk)
  return view
}

/**
 * Whether `disk` is already a {@link Filesystem} view.
 *
 * @example
 * isFilesystem(Storage.disk()) // true
 */
export function isFilesystem(disk: StorageDisk): disk is Filesystem {
  return views.has(disk)
}
