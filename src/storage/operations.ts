/**
 * The operations behind the `Filesystem` view (RFC-0048 §2.2): for one disk, every operation,
 * each calling the disk's native method when it has one and a streaming fallback otherwise.
 *
 * Every operation, the contract's own members included (`put`, `get`, `list`, …), first validates
 * its keys (`assertSafeKey` / `assertSafePrefix`) and, for writes, refuses a `readOnly` disk before
 * touching anything, so a disk that forgets a check is still covered.
 *
 * Internal to the storage module: the public face is `filesystem()` (filesystem.ts).
 *
 * @module
 */
import type {
  DirectoryOptions,
  FileBody,
  FileListPage,
  FileVisibility,
  PutOptions,
  StorageDisk,
  StoredFile,
  TemporaryUrlOptions,
} from '../contracts/index.ts'
import { parseJsonSafely } from '../security/safe-json.ts'
import { concatStreams, FileNotFoundError, readBytes } from './body.ts'
import { storageReadOnlyError, storageUnsupportedError } from './catalog.ts'
import { assertTemporaryUrlOptions } from './disposition.ts'
import { type FileResponseOptions, fileResponse } from './file-response.ts'
import type {
  AppendOptions,
  Filesystem,
  ListAllOptions,
  TemporaryUrlBuilder,
  TemporaryUrlRequest,
} from './filesystem.ts'
import { assertSafeKey, assertSafePrefix } from './keys.ts'
import { sameLocation } from './location.ts'
import { assertSameTenantScope } from './scope.ts'

/** The members the view adds on top of (or instead of) the disk's own. */
export type FilesystemOperationName =
  | 'put'
  | 'get'
  | 'exists'
  | 'stat'
  | 'delete'
  | 'list'
  | 'url'
  | 'copy'
  | 'move'
  | 'copyTo'
  | 'moveTo'
  | 'prepend'
  | 'append'
  | 'json'
  | 'missing'
  | 'deleteMany'
  | 'files'
  | 'allFiles'
  | 'directories'
  | 'allDirectories'
  | 'makeDirectory'
  | 'deleteDirectory'
  | 'getVisibility'
  | 'setVisibility'
  | 'path'
  | 'download'
  | 'response'
  | 'temporaryUrl'
  | 'buildTemporaryUrlsUsing'

/** The operations of one disk, as {@link createOperations} returns them. */
export type FilesystemOperations = Pick<Filesystem, FilesystemOperationName>

/** Default cap of `files()` / `directories()` fallbacks. */
const DEFAULT_MAX_KEYS = 10_000
/** Default cap of `json()`. */
const DEFAULT_JSON_BYTES = 10 * 1024 * 1024
/** Page size the fallbacks list with. */
const PAGE = 1000

/** A custom temporary-URL builder per disk (Laravel's `buildTemporaryUrlsUsing`). */
const builders = new WeakMap<StorageDisk, TemporaryUrlBuilder>()

/**
 * A folder argument: `''` or a safe key, a single trailing `/` tolerated (`'invoices/'`).
 * `required` refuses `''` (the whole disk).
 */
export function normalizeDir(dir: string, required: boolean): string {
  if (typeof dir !== 'string') throw new TypeError('A folder must be a string such as "invoices"')
  const clean = dir.endsWith('/') ? dir.slice(0, -1) : dir
  if (clean === '') {
    if (required)
      throw new TypeError(
        'This needs a folder such as "invoices"; "" would mean every file on the disk.',
      )
    return ''
  }
  assertSafeKey(clean)
  return clean
}

/** Refuse a write on a read-only disk before anything happens. */
function assertWritable(disk: StorageDisk): void {
  if (disk.readOnly === true) throw storageReadOnlyError()
}

/** Every key under `prefix` (a plain key prefix), in order, at most `max`. */
export async function listAllKeys(
  disk: StorageDisk,
  prefix: string,
  max: number,
): Promise<string[]> {
  assertSafePrefix(prefix)
  const keys: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await disk.list(prefix, {
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const item of page.items) {
      keys.push(item.key)
      if (keys.length > max)
        throw new RangeError(
          `More than ${max} files under "${prefix}". Raise max, or walk the folder with list(prefix, { cursor }).`,
        )
    }
    if (page.nextCursor === undefined) return keys
    // A disk whose cursor does not move would loop forever: stop instead.
    if (page.nextCursor === cursor)
      throw new Error(`Disk "${disk.name}" returned the same page cursor twice while listing.`)
    cursor = page.nextCursor
  }
}

/** Folders implied by file keys under `dir` (the object-store model, RFC-0048 §2.1). */
export function directoriesFromKeys(
  keys: readonly string[],
  dir: string,
  recursive: boolean,
): string[] {
  const base = dir === '' ? '' : `${dir}/`
  const found = new Set<string>()
  for (const key of keys) {
    if (!key.startsWith(base)) continue
    const parts = key.slice(base.length).split('/')
    parts.pop() // the file itself
    const depth = recursive ? parts.length : Math.min(parts.length, 1)
    for (let i = 1; i <= depth; i += 1) found.add(`${base}${parts.slice(0, i).join('/')}`)
  }
  return [...found].sort()
}

/** Copy one file from `source` to `target` in one stream, keeping its type and visibility. */
async function streamCopy(
  source: StorageDisk,
  from: string,
  target: StorageDisk,
  to: string,
): Promise<StoredFile> {
  const info = await source.stat(from)
  const body = await source.get(from)
  return target.put(to, body, {
    ...(info?.contentType ? { contentType: info.contentType } : {}),
    ...(info?.visibility ? { visibility: info.visibility } : {}),
  })
}

/** The stat of a file that must exist (a no-op copy or move answers with it). */
async function mustStat(disk: StorageDisk, key: string): Promise<StoredFile> {
  const info = await disk.stat(key)
  if (info === undefined) throw new FileNotFoundError(key)
  return info
}

/**
 * The operations of one disk; see the module notes. `filesystem()` exposes them on the view.
 *
 * @example
 * const ops = createOperations(disk)
 * await ops.copy('a.txt', 'b.txt')
 */
export function createOperations(disk: StorageDisk): FilesystemOperations {
  const files = async (dir = '', options: ListAllOptions = {}): Promise<readonly string[]> => {
    const clean = normalizeDir(dir, false)
    const prefix = clean === '' ? '' : `${clean}/`
    const keys = await listAllKeys(disk, prefix, options.max ?? DEFAULT_MAX_KEYS)
    return options.recursive === true
      ? keys
      : keys.filter((key) => !key.slice(prefix.length).includes('/'))
  }
  const directories = async (
    dir = '',
    options: DirectoryOptions = {},
  ): Promise<readonly string[]> => {
    const clean = normalizeDir(dir, false)
    if (disk.directories !== undefined) return disk.directories(clean, options)
    const keys = await listAllKeys(disk, clean === '' ? '' : `${clean}/`, DEFAULT_MAX_KEYS)
    return directoriesFromKeys(keys, clean, options.recursive === true)
  }
  const deleteMany = async (keys: readonly string[]): Promise<void> => {
    for (const key of keys) assertSafeKey(key)
    assertWritable(disk)
    if (disk.deleteMany !== undefined) return disk.deleteMany(keys)
    for (const key of keys) await disk.delete(key)
  }
  const copy = async (from: string, to: string): Promise<StoredFile> => {
    assertSafeKey(from)
    assertSafeKey(to)
    assertWritable(disk)
    if (from === to) return mustStat(disk, from)
    if (disk.copy !== undefined) return disk.copy(from, to)
    return streamCopy(disk, from, disk, to)
  }
  const addText = async (
    key: string,
    data: string | Uint8Array,
    options: AppendOptions,
    position: 'start' | 'end',
  ): Promise<StoredFile> => {
    assertSafeKey(key)
    assertWritable(disk)
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    const separator = new TextEncoder().encode(options.separator ?? '\n')
    const info = await disk.stat(key)
    let old: ReadableStream<Uint8Array> | undefined
    try {
      old = await disk.get(key)
    } catch (error) {
      if (!(error instanceof FileNotFoundError)) throw error
    }
    const body =
      old === undefined
        ? bytes
        : concatStreams(position === 'end' ? [old, separator, bytes] : [bytes, separator, old])
    return disk.put(key, body, {
      ...(info?.contentType ? { contentType: info.contentType } : {}),
      ...(info?.visibility ? { visibility: info.visibility } : {}),
    })
  }

  return {
    // The contract's members, checked here too (RFC-0048 §3.2): a disk that declares `readOnly`
    // or forgets key validation is still covered when it is reached through the view.
    async put(key: string, body: FileBody, options?: PutOptions): Promise<StoredFile> {
      assertSafeKey(key)
      assertWritable(disk)
      return disk.put(key, body, options)
    },
    async get(key: string): Promise<ReadableStream<Uint8Array>> {
      assertSafeKey(key)
      return disk.get(key)
    },
    async exists(key: string): Promise<boolean> {
      assertSafeKey(key)
      return disk.exists(key)
    },
    async stat(key: string): Promise<StoredFile | undefined> {
      assertSafeKey(key)
      return disk.stat(key)
    },
    async delete(key: string): Promise<void> {
      assertSafeKey(key)
      assertWritable(disk)
      return disk.delete(key)
    },
    async list(
      prefix: string,
      options?: { readonly cursor?: string; readonly limit?: number },
    ): Promise<FileListPage> {
      assertSafePrefix(prefix)
      return disk.list(prefix, options)
    },
    async url(key: string): Promise<string> {
      assertSafeKey(key)
      return disk.url(key)
    },
    copy,
    async move(from: string, to: string): Promise<StoredFile> {
      assertSafeKey(from)
      assertSafeKey(to)
      assertWritable(disk)
      if (from === to) return mustStat(disk, from)
      if (disk.move !== undefined) return disk.move(from, to)
      // Copy before delete: a crash in between leaves two copies, never none.
      const stored = await copy(from, to)
      await disk.delete(from)
      return stored
    },
    async copyTo(target: StorageDisk, key: string, targetKey = key): Promise<StoredFile> {
      assertSafeKey(key)
      assertSafeKey(targetKey)
      assertSameTenantScope(disk, target)
      if (target.readOnly === true) throw storageReadOnlyError()
      // The same stored file (the same disk, or a scoped alias of it): nothing to copy.
      if (sameLocation(disk, key, target, targetKey)) return mustStat(disk, key)
      return streamCopy(disk, key, target, targetKey)
    },
    async moveTo(target: StorageDisk, key: string, targetKey = key): Promise<StoredFile> {
      assertSafeKey(key)
      assertSafeKey(targetKey)
      assertSameTenantScope(disk, target)
      // Both checks before the copy: a move that can't delete its source must not start.
      assertWritable(disk)
      if (target.readOnly === true) throw storageReadOnlyError()
      // The same stored file: copy-then-delete would delete the only copy. A no-op instead.
      if (sameLocation(disk, key, target, targetKey)) return mustStat(disk, key)
      const stored = await streamCopy(disk, key, target, targetKey)
      await disk.delete(key)
      return stored
    },
    prepend: (key: string, data: string | Uint8Array, options: AppendOptions = {}) =>
      addText(key, data, options, 'start'),
    append: (key: string, data: string | Uint8Array, options: AppendOptions = {}) =>
      addText(key, data, options, 'end'),
    async json(key: string, options: { readonly maxBytes?: number } = {}): Promise<unknown> {
      assertSafeKey(key)
      let stream: ReadableStream<Uint8Array>
      try {
        stream = await disk.get(key)
      } catch (error) {
        if (error instanceof FileNotFoundError) return undefined
        throw error
      }
      const bytes = await readBytes(stream, options.maxBytes ?? DEFAULT_JSON_BYTES)
      return parseJsonSafely(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    },
    async missing(key: string): Promise<boolean> {
      assertSafeKey(key)
      return !(await disk.exists(key))
    },
    deleteMany,
    files,
    allFiles: (dir = '', options: Omit<ListAllOptions, 'recursive'> = {}) =>
      files(dir, { ...options, recursive: true }),
    directories,
    allDirectories: (dir = '') => directories(dir, { recursive: true }),
    async makeDirectory(dir: string): Promise<void> {
      const clean = normalizeDir(dir, true)
      assertWritable(disk)
      await disk.makeDirectory?.(clean)
    },
    async deleteDirectory(dir: string): Promise<void> {
      const clean = normalizeDir(dir, true)
      assertWritable(disk)
      if (disk.deleteDirectory !== undefined) return disk.deleteDirectory(clean)
      let previous: string | undefined
      for (;;) {
        const page = await disk.list(`${clean}/`, { limit: PAGE })
        const first = page.items[0]?.key
        if (first === undefined) return
        // A disk whose delete does nothing would loop forever: stop instead.
        if (first === previous)
          throw new Error(`Disk "${disk.name}" did not delete "${first}"; stopping.`)
        previous = first
        await deleteMany(page.items.map((item) => item.key))
      }
    },
    async getVisibility(key: string): Promise<FileVisibility> {
      assertSafeKey(key)
      return (await mustStat(disk, key)).visibility
    },
    async setVisibility(key: string, visibility: FileVisibility): Promise<void> {
      assertSafeKey(key)
      if (visibility !== 'public' && visibility !== 'private')
        throw new TypeError('visibility must be "public" or "private"')
      assertWritable(disk)
      if (disk.setVisibility !== undefined) return disk.setVisibility(key, visibility)
      const info = await mustStat(disk, key)
      if (info.visibility === visibility) return
      await disk.put(key, await disk.get(key), { contentType: info.contentType, visibility })
    },
    path(key: string): string {
      assertSafeKey(key)
      if (disk.path === undefined) throw storageUnsupportedError('path()')
      return disk.path(key)
    },
    // async: a bad key rejects the promise like every other operation, never throws synchronously.
    async download(key: string, options?: FileResponseOptions): Promise<Response> {
      assertSafeKey(key)
      return fileResponse(disk, key, 'attachment', options)
    },
    async response(key: string, options?: FileResponseOptions): Promise<Response> {
      assertSafeKey(key)
      return fileResponse(disk, key, 'inline', options)
    },
    async temporaryUrl(key: string, options: TemporaryUrlOptions = {}): Promise<string> {
      assertSafeKey(key)
      const seconds = assertTemporaryUrlOptions(options)
      const builder = builders.get(disk)
      if (builder === undefined) return disk.temporaryUrl(key, options)
      const request: TemporaryUrlRequest = {
        disk: disk.name,
        key,
        expiresInSeconds: seconds,
        expiresAt: new Date(Date.now() + seconds * 1000),
        ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
        ...(options.contentDisposition === undefined
          ? {}
          : { contentDisposition: options.contentDisposition }),
      }
      const url: unknown = await builder(request)
      if (typeof url !== 'string' || url === '')
        throw new TypeError(`The temporary URL builder of disk "${disk.name}" must return a URL`)
      return url
    },
    buildTemporaryUrlsUsing(builder: TemporaryUrlBuilder | undefined): void {
      if (builder === undefined) builders.delete(disk)
      else if (typeof builder !== 'function')
        throw new TypeError('buildTemporaryUrlsUsing needs a function (or undefined to remove it)')
      else builders.set(disk, builder)
    },
  }
}
