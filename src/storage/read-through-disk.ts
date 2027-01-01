/**
 * Read-through disks (RFC-0048 §3.3): for moving to a new disk without copying everything first.
 * Reads look at `primary`, and on a miss at `fallback`; a file found only on the fallback is
 * **promoted** (copied to the primary in one stream) and then served from the primary.
 *
 * - `exists`, `stat`, `getVisibility` never promote (a check should not write).
 * - Writes go to the primary only.
 * - Deletes go to **both** disks: a file deleted only from the primary would come back on the next
 *   read. A read-only fallback therefore makes deletes fail loudly, on purpose (an erasure that
 *   can't complete must not report success).
 * - Listings read the primary only.
 * - A failed promotion throws when `throwOnPromotionFailure` is true; otherwise the file is served
 *   from the fallback and the error goes to `onPromotionFailure`. Disks write atomically, so a
 *   half-written promotion is never visible.
 *
 * @module
 */
import type { StorageDisk, StoredFile } from '../contracts/index.ts'
import { FileNotFoundError } from './body.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { assertSafeKey } from './keys.ts'
import { registerPlacement, underlyingDisk } from './location.ts'
import { assertSameTenantScope, inheritTenantScope } from './scope.ts'

/** Each read-through disk → the same disk without promotion (what a read-only wrapper reads). */
const twins = new WeakMap<StorageDisk, () => StorageDisk>()

/**
 * The non-promoting twin of a read-through disk, or `undefined` for any other disk. Internal:
 * `readOnlyDisk()` uses it so reads through a read-only read-through disk never write.
 */
export function nonPromotingTwin(disk: StorageDisk): StorageDisk | undefined {
  return twins.get(disk)?.()
}

/**
 * Options for {@link readThroughDisk}.
 *
 * @example
 * const options: ReadThroughOptions = { name: 'media', primary: s3, fallback: legacy }
 */
export interface ReadThroughOptions {
  /** The disk's name (a `config/filesystems.ts` key). */
  readonly name: string
  readonly primary: StorageDisk
  readonly fallback: StorageDisk
  /** Fail the read when promotion fails (default false: serve from the fallback). */
  readonly throwOnPromotionFailure?: boolean
  /** Told about a promotion that failed while the read was still answered from the fallback. */
  readonly onPromotionFailure?: (error: unknown, key: string) => void
  /**
   * Copy fallback files to the primary on read (default true). False: serve them from the
   * fallback and write nothing (what a `readOnly` read-through disk does).
   */
  readonly promote?: boolean
}

/**
 * A primary disk that falls back to another for files it doesn't have yet (module notes).
 *
 * @example
 * const media = readThroughDisk({ name: 'media', primary: Storage.disk('s3'), fallback: Storage.disk('legacy') })
 */
export function readThroughDisk(options: ReadThroughOptions): Filesystem {
  assertSameTenantScope(options.primary, options.fallback)
  // A read-only primary can't take promoted files; trying would only fail on every read.
  const promote = options.promote !== false && options.primary.readOnly !== true
  const primary = filesystem(options.primary)
  const fallback = filesystem(options.fallback)
  const exposure =
    primary.exposure === 'private' && fallback.exposure === 'private' ? 'private' : undefined

  /**
   * Make sure `key` is on the primary. `'primary'`: it is (now); `'fallback'`: promotion failed
   * and the caller should read the fallback. Throws the not-found error when neither has it.
   */
  const ensure = async (key: string): Promise<'primary' | 'fallback'> => {
    assertSafeKey(key)
    if (await primary.exists(key)) return 'primary'
    if (!(await fallback.exists(key))) throw new FileNotFoundError(key)
    if (!promote) return 'fallback'
    try {
      await fallback.copyTo(primary, key)
      return 'primary'
    } catch (error) {
      if (options.throwOnPromotionFailure === true) throw error
      options.onPromotionFailure?.(error, key)
      return 'fallback'
    }
  }
  const from = async (key: string): Promise<Filesystem> =>
    (await ensure(key)) === 'primary' ? primary : fallback
  const onPrimary = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    if ((await ensure(key)) === 'fallback') throw new FileNotFoundError(key)
    return run()
  }

  const disk: StorageDisk = {
    name: options.name,
    ...(exposure === undefined ? {} : { exposure }),
    ...(primary.readOnly === true ? { readOnly: true } : {}),
    put: (key, body, put) => primary.put(key, body, put),
    get: async (key) => (await from(key)).get(key),
    exists: async (key) => (await primary.exists(key)) || fallback.exists(key),
    stat: async (key): Promise<StoredFile | undefined> =>
      (await primary.stat(key)) ?? fallback.stat(key),
    async delete(key) {
      await primary.delete(key)
      await fallback.delete(key)
    },
    list: (prefix, list) => primary.list(prefix, list),
    url: async (key) => (await from(key)).url(key),
    temporaryUrl: async (key, temporary) => (await from(key)).temporaryUrl(key, temporary),
    // A copy or move must happen on the primary: a failed promotion can't be papered over here.
    copy: (from_, to) => onPrimary(from_, () => primary.copy(from_, to)),
    move: (from_, to) => onPrimary(from_, () => primary.move(from_, to)),
    setVisibility: (key, visibility) =>
      onPrimary(key, () => primary.setVisibility(key, visibility)),
    async deleteMany(keys) {
      await primary.deleteMany(keys)
      await fallback.deleteMany(keys)
    },
    directories: (dir, directory) => primary.directories(dir, directory),
    makeDirectory: (dir) => primary.makeDirectory(dir),
    async deleteDirectory(dir) {
      await primary.deleteDirectory(dir)
      await fallback.deleteDirectory(dir)
    },
    path: (key) => primary.path(key),
  }
  inheritTenantScope(disk, options.primary)
  // Its files are the primary's (what moveTo/copyTo compare), the fallback being a source only.
  registerPlacement(disk, options.primary, '')
  if (promote) {
    let twin: StorageDisk | undefined
    twins.set(disk, () => {
      twin ??= underlyingDisk(readThroughDisk({ ...options, promote: false }))
      return twin
    })
  }
  return filesystem(disk)
}
