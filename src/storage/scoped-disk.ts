/**
 * Scoped disks: every key stored under a prefix of another disk (Laravel's `scoped` driver,
 * RFC-0048 §3.1). `forTenant()` is a scoped disk too (`tenants/<id>`), so prefix confinement has
 * one implementation.
 *
 * - The prefix is validated like a key (`assertSafePrefix`), and every key is validated **before**
 *   the prefix is added, so no key can leave the prefix (no `..`, no leading `/`, no backslash).
 * - Results (`stat`, `list`, `directories`, …) come back with the prefix removed; anything the
 *   parent returns outside the prefix is dropped rather than shown with a misleading key.
 * - Operations go to the parent's view with prefixed keys, so the parent's natives (a rename, an
 *   S3 `CopyObject`) are used, and the parent's temporary-URL builder and signed route apply.
 *
 * @module
 */
import type { FileListPage, StorageDisk, StoredFile } from '../contracts/index.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { assertSafeKey, assertSafePrefix } from './keys.ts'
import { registerPlacement } from './location.ts'
import { inheritTenantScope } from './scope.ts'

/**
 * Marks a cursor the parent made that is not a key under the prefix (an S3 continuation token):
 * it is passed back to the parent unchanged. Key-like cursors (the memory and local disks') are
 * shown without the prefix, as before. A safe key never contains `:`, so the two never collide.
 */
const OPAQUE = '~opaque:'

/**
 * Options for {@link scopedDisk}.
 *
 * @example
 * const options: ScopedDiskOptions = { name: 'videos' }
 */
export interface ScopedDiskOptions {
  /** The scoped disk's name (a `config/filesystems.ts` key). Default: the parent's name. */
  readonly name?: string
}

/**
 * The parent-side prefix: a safe key prefix, always ending in `/`. Throws `UnsafeKeyError`.
 *
 * @example
 * normalizePrefix('path/to/videos') // 'path/to/videos/'
 */
export function normalizePrefix(prefix: string): string {
  if (typeof prefix !== 'string' || prefix === '' || prefix === '/')
    throw new TypeError('A scoped disk needs a prefix such as "path/to/videos"')
  assertSafePrefix(prefix)
  return prefix.endsWith('/') ? prefix : `${prefix}/`
}

/**
 * A disk whose keys all live under `prefix` on `parent` (see the module notes).
 *
 * @example
 * const videos = scopedDisk(Storage.disk('s3'), 'path/to/videos', { name: 'videos' })
 * await videos.put('intro.mp4', stream) // stored as path/to/videos/intro.mp4
 */
export function scopedDisk(
  parent: StorageDisk,
  prefix: string,
  options: ScopedDiskOptions = {},
): Filesystem {
  return filesystem(createScopedDiskObject(parent, prefix, options))
}

/**
 * The plain disk object behind {@link scopedDisk}. Internal: `tenantDisk()` marks it with its
 * tenant before the view is made (the view copies the mark when it is created).
 */
export function createScopedDiskObject(
  parent: StorageDisk,
  prefix: string,
  options: ScopedDiskOptions = {},
): StorageDisk {
  const base = normalizePrefix(prefix)
  const inner = filesystem(parent)
  const p = (key: string): string => {
    assertSafeKey(key)
    return `${base}${key}`
  }
  const pDir = (dir: string): string => (dir === '' ? base.slice(0, -1) : p(dir))
  const strip = (key: string): string | undefined =>
    key.startsWith(base) ? key.slice(base.length) : undefined
  const outer = (file: StoredFile): StoredFile =>
    file.key.startsWith(base) ? { ...file, key: file.key.slice(base.length) } : file
  const disk: StorageDisk = {
    name: options.name ?? parent.name,
    // The files live on the parent: exactly as reachable, and exactly as writable, as its own.
    ...(parent.exposure === undefined ? {} : { exposure: parent.exposure }),
    ...(parent.readOnly === true ? { readOnly: true } : {}),
    put: async (key, body, put) => outer(await inner.put(p(key), body, put)),
    get: (key) => inner.get(p(key)),
    exists: (key) => inner.exists(p(key)),
    stat: async (key) => {
      const file = await inner.stat(p(key))
      return file ? outer(file) : undefined
    },
    delete: (key) => inner.delete(p(key)),
    async list(listPrefix, list = {}): Promise<FileListPage> {
      assertSafePrefix(listPrefix)
      // A crafted cursor can only move where the parent starts listing: items outside the prefix
      // are dropped below whatever cursor comes in.
      const cursor =
        list.cursor === undefined
          ? undefined
          : list.cursor.startsWith(OPAQUE)
            ? list.cursor.slice(OPAQUE.length)
            : `${base}${list.cursor}`
      const page = await inner.list(`${base}${listPrefix}`, {
        ...(list.limit !== undefined ? { limit: list.limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      })
      const next = page.nextCursor
      return {
        items: page.items.filter((f) => f.key.startsWith(base)).map(outer),
        ...(next === undefined
          ? {}
          : { nextCursor: next.startsWith(base) ? next.slice(base.length) : `${OPAQUE}${next}` }),
      }
    },
    url: (key) => inner.url(p(key)),
    temporaryUrl: (key, temporary) => inner.temporaryUrl(p(key), temporary),
    copy: async (from, to) => outer(await inner.copy(p(from), p(to))),
    move: async (from, to) => outer(await inner.move(p(from), p(to))),
    deleteMany: (keys) => inner.deleteMany(keys.map(p)),
    setVisibility: (key, visibility) => inner.setVisibility(p(key), visibility),
    async directories(dir, directory) {
      const found = await inner.directories(pDir(dir), directory)
      return found.flatMap((d) => {
        const rel = strip(d)
        return rel === undefined || rel === '' ? [] : [rel]
      })
    },
    makeDirectory: (dir) => inner.makeDirectory(p(dir)),
    deleteDirectory: (dir) => inner.deleteDirectory(p(dir)),
    path: (key) => inner.path(p(key)),
  }
  inheritTenantScope(disk, parent)
  registerPlacement(disk, parent, base)
  return disk
}
