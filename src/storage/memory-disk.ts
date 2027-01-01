/**
 * The `memory` disk: files in a Map. For tests and ephemeral data only (contents are buffered,
 * which is fine for the small files tests use).
 *
 * @module
 */
import type {
  FileBody,
  FileListPage,
  PutOptions,
  StorageDisk,
  StoredFile,
} from '../contracts/index.ts'
import { FileNotFoundError, measuring, toStream } from './body.ts'
import { assertTemporaryUrlOptions } from './disposition.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { assertSafeKey, assertSafePrefix } from './keys.ts'
import { assertStorableContentType } from './mime.ts'
import { signUrl } from './signing.ts'

/** Options for {@link createMemoryDisk}. */
export interface MemoryDiskOptions {
  readonly name?: string
  /** Base for public URLs, e.g. `/storage`. */
  readonly url?: string
  /** Secret for `temporaryUrl` (at least 32 bytes). */
  readonly signingSecret?: string
  /**
   * Whether files are reachable without the app (RFC-0002, RFC-0029 §5.3): `'private'` only when
   * no file can be fetched except through the app (signed links included). Absent: unknown, which
   * `StorageManager.isPrivate()` treats as not private.
   */
  readonly exposure?: 'private' | 'public'
  readonly now?: () => Date
}

/**
 * Create an in-memory disk, with every `Filesystem` operation (RFC-0048).
 *
 * @example
 * const disk = createMemoryDisk({ name: 'scratch' })
 * await disk.put('a.txt', 'hello')
 * await disk.copy('a.txt', 'b.txt')
 */
export function createMemoryDisk(options: MemoryDiskOptions = {}): Filesystem {
  return filesystem(createMemoryDiskObject(options))
}

/**
 * The plain disk object behind {@link createMemoryDisk} (the fakes add assertions to it before
 * making the view). Internal to the storage module.
 */
export function createMemoryDiskObject(options: MemoryDiskOptions = {}): StorageDisk {
  const name = options.name ?? 'memory'
  const now = options.now ?? (() => new Date())
  const files = new Map<string, { info: StoredFile; bytes: Uint8Array }>()
  const mustGet = (key: string): { info: StoredFile; bytes: Uint8Array } => {
    assertSafeKey(key)
    const f = files.get(key)
    if (!f) throw new FileNotFoundError(key)
    return f
  }

  return {
    name,
    ...(options.exposure === undefined ? {} : { exposure: options.exposure }),
    async put(key: string, body: FileBody, put: PutOptions = {}): Promise<StoredFile> {
      assertSafeKey(key)
      assertStorableContentType(put.contentType)
      const m = measuring()
      const chunks: Uint8Array[] = []
      const reader = toStream(body).pipeThrough(m.stream).getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
      }
      const bytes = new Uint8Array(Buffer.concat(chunks))
      const { size, sha256 } = m.result()
      const info: StoredFile = {
        disk: name,
        key,
        size,
        sha256,
        contentType: put.contentType ?? 'application/octet-stream',
        visibility: put.visibility ?? 'private',
        createdAt: now().toISOString(),
      }
      files.set(key, { info, bytes })
      return info
    },
    async get(key) {
      assertSafeKey(key)
      const f = files.get(key)
      if (!f) throw new FileNotFoundError(key)
      return toStream(f.bytes.slice())
    },
    async exists(key) {
      assertSafeKey(key)
      return files.has(key)
    },
    async stat(key) {
      assertSafeKey(key)
      return files.get(key)?.info
    },
    async delete(key) {
      assertSafeKey(key)
      files.delete(key)
    },
    async list(prefix, opts = {}): Promise<FileListPage> {
      assertSafePrefix(prefix)
      const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000)
      const keys = [...files.keys()].filter((k) => k.startsWith(prefix)).sort()
      const start = opts.cursor ? keys.findIndex((k) => k > (opts.cursor as string)) : 0
      const slice = start < 0 ? [] : keys.slice(start, start + limit)
      const items = slice.map((k) => (files.get(k) as { info: StoredFile }).info)
      const last = slice.at(-1)
      return {
        items,
        ...(start >= 0 && start + limit < keys.length && last ? { nextCursor: last } : {}),
      }
    },
    async url(key) {
      assertSafeKey(key)
      const f = files.get(key)
      if (!f) throw new FileNotFoundError(key)
      if (f.info.visibility !== 'public' || !options.url)
        throw new Error(`"${key}" has no public URL`)
      return `${options.url.replace(/\/+$/, '')}/${key}`
    },
    async temporaryUrl(key, opts = {}) {
      assertSafeKey(key)
      const seconds = assertTemporaryUrlOptions(opts)
      if (!options.signingSecret)
        throw new Error(`Disk "${name}" has no signing secret for temporary URLs`)
      return signUrl(options.url ?? `/storage/${name}`, name, key, seconds, {
        secret: options.signingSecret,
        now: () => now().getTime(),
        response: { contentType: opts.contentType, contentDisposition: opts.contentDisposition },
      })
    },
    // Natives (RFC-0048 §2.2): cheap in memory, and they keep the stored metadata exactly.
    async copy(from, to) {
      const source = mustGet(from)
      assertSafeKey(to)
      const info: StoredFile = { ...source.info, key: to, createdAt: now().toISOString() }
      files.set(to, { info, bytes: source.bytes.slice() })
      return info
    },
    async move(from, to) {
      const source = mustGet(from)
      assertSafeKey(to)
      const info: StoredFile = { ...source.info, key: to }
      files.set(to, { info, bytes: source.bytes })
      if (from !== to) files.delete(from)
      return info
    },
    async deleteMany(keys) {
      for (const key of keys) assertSafeKey(key)
      for (const key of keys) files.delete(key)
    },
    async setVisibility(key, visibility) {
      const f = mustGet(key)
      files.set(key, { ...f, info: { ...f.info, visibility } })
    },
  }
}
