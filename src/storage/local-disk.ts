/**
 * The `local` disk: files under a root folder, streamed in and out.
 *
 * - **Path safety:** keys are validated ({@link assertSafeKey}) *and* the resolved path is
 *   checked to stay inside the root, so no key can reach `../` or an absolute path on any OS.
 * - **Atomic writes:** a file is written to a temp name and renamed into place, so readers never
 *   see half a file and a failed write leaves nothing behind.
 * - **Metadata** (type, sha256, visibility, time) and in-progress uploads live **next to** the
 *   root, never inside it ({@link localDiskSidecar}: `<parent>/.strutvane-disks/<root name>/`).
 *   A web server that serves the root (`storage:link` → `public/storage`) can then never hand
 *   out a metadata file or half an upload. Sidecars an older version kept inside the root
 *   (`.strutvane-meta/`, `.strutvane-tmp/`) are moved out on first use.
 * - **Overwrites** never serve the new bytes under the old metadata: the old metadata is removed
 *   before the new bytes take its place, and the new metadata is written atomically.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import { createReadStream, type Dirent } from 'node:fs'
import {
  chmod,
  cp,
  stat as fsStat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type {
  FileBody,
  FileListPage,
  FileVisibility,
  PutOptions,
  StorageDisk,
  StoredFile,
} from '../contracts/index.ts'
import { FileNotFoundError, measuring, toStream } from './body.ts'
import { assertTemporaryUrlOptions } from './disposition.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { assertSafeKey, assertSafePrefix, UnsafeKeyError } from './keys.ts'
import { listLocalKeys } from './local-list.ts'
import { assertStorableContentType } from './mime.ts'
import { signUrl } from './signing.ts'

/** Where versions before 0.2.0-next.3 kept the sidecars: inside the root (moved out on first use). */
const LEGACY_META_DIR = '.strutvane-meta'
const LEGACY_TMP_DIR = '.strutvane-tmp'
/** Folders `list()` never reports, at any level (an older version's sidecars). */
const LEGACY_DIRS: ReadonlySet<string> = new Set([LEGACY_META_DIR, LEGACY_TMP_DIR])
/** The folder, next to a disk's root, that holds the sidecars of every root in that parent. */
export const SIDECAR_DIR = '.strutvane-disks'

/**
 * Where a local disk keeps its metadata and in-progress uploads: beside the root, in
 * `<parent>/.strutvane-disks/<root name>/{meta,tmp}`, on the same file system (so the final
 * rename is atomic) and outside every served folder. Throws for a root with no parent (`/`).
 *
 * @example
 * localDiskSidecar('/srv/app/storage/app/public')
 * // { meta: '/srv/app/storage/app/.strutvane-disks/public/meta', tmp: '…/public/tmp' }
 */
export function localDiskSidecar(root: string): { readonly meta: string; readonly tmp: string } {
  const full = resolve(root)
  const parent = dirname(full)
  if (parent === full)
    throw new Error(
      `A local disk can't use the file system root (${full}) as its root: its metadata would sit inside it. Use a folder such as storage/app/private.`,
    )
  const base = join(parent, SIDECAR_DIR, basename(full))
  return { meta: join(base, 'meta'), tmp: join(base, 'tmp') }
}

/**
 * File and folder modes per visibility (Laravel's local `permissions`, RFC-0048 §7). Every mode
 * left out keeps its default ({@link DEFAULT_LOCAL_PERMISSIONS}).
 *
 * @example
 * const permissions: LocalPermissions = { file: { public: 0o664 } } // the other three stay default
 */
export interface LocalPermissions {
  readonly file?: { readonly public?: number; readonly private?: number }
  readonly dir?: { readonly public?: number; readonly private?: number }
}

/**
 * Laravel's default modes, applied to every local disk (decision #178, framework 0.8): private
 * files `0o600` and folders `0o700` (only the app's account can read them), public files `0o644`
 * and folders `0o755` (a web server running as another account can serve them).
 *
 * Why on by default: without it the process umask decides, and a common umask (`022`) leaves
 * private files readable by every account on the machine.
 *
 * @example
 * DEFAULT_LOCAL_PERMISSIONS.file.private // 0o600
 */
export const DEFAULT_LOCAL_PERMISSIONS: {
  readonly file: { readonly public: number; readonly private: number }
  readonly dir: { readonly public: number; readonly private: number }
} = Object.freeze({
  file: Object.freeze({ public: 0o644, private: 0o600 }),
  dir: Object.freeze({ public: 0o755, private: 0o700 }),
})

/** The configured modes over the defaults, field by field. */
function effectivePermissions(
  permissions: LocalPermissions | undefined,
): typeof DEFAULT_LOCAL_PERMISSIONS {
  return {
    file: { ...DEFAULT_LOCAL_PERMISSIONS.file, ...permissions?.file },
    dir: { ...DEFAULT_LOCAL_PERMISSIONS.dir, ...permissions?.dir },
  }
}

/**
 * Refuse modes that would weaken the disk (thrown at boot by `config/filesystems.ts`): not a whole
 * number from 0 to 0o777, world-writable (`0o002`), or a **private** mode that grants anything to
 * "other" accounts (`0o007`), which would make private files readable by every account.
 *
 * @example
 * assertLocalPermissions({ file: { private: 0o644 } }) // throws: private files readable by others
 */
export function assertLocalPermissions(permissions: LocalPermissions | undefined): void {
  if (permissions === undefined) return
  if (typeof permissions !== 'object' || permissions === null)
    throw new TypeError('permissions must be an object such as { file: { private: 0o600 } }')
  for (const kind of ['file', 'dir'] as const) {
    const modes: unknown = permissions[kind]
    if (modes === undefined) continue
    if (typeof modes !== 'object' || modes === null)
      throw new TypeError(`permissions.${kind} must be an object such as { private: 0o600 }`)
    for (const visibility of ['public', 'private'] as const) {
      const mode: unknown = (modes as Record<string, unknown>)[visibility]
      if (mode === undefined) continue
      const where = `permissions.${kind}.${visibility}`
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o777)
        throw new RangeError(`${where} must be a mode from 0 to 0o777, such as 0o600`)
      if ((mode & 0o002) !== 0)
        throw new RangeError(
          `${where} (0o${mode.toString(8)}) lets every account write; use a mode such as 0o644`,
        )
      if (visibility === 'private' && (mode & 0o007) !== 0)
        throw new RangeError(
          `${where} (0o${mode.toString(8)}) lets other accounts read private files; end it in 0, such as 0o600`,
        )
    }
  }
}

/** Options for {@link createLocalDisk}. */
export interface LocalDiskOptions {
  readonly name?: string
  /** Root folder (created if missing). */
  readonly root: string
  /** Default visibility. Default `private`. */
  readonly visibility?: 'private' | 'public'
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
  /**
   * File and folder modes per visibility ({@link LocalPermissions}); each mode left out keeps its
   * default ({@link DEFAULT_LOCAL_PERMISSIONS}).
   */
  readonly permissions?: LocalPermissions
  readonly now?: () => Date
}

/**
 * Create a local-folder disk, with every `Filesystem` operation (RFC-0048).
 *
 * @example
 * const disk = createLocalDisk({ root: 'storage/app/private' })
 * await disk.move('tmp/upload.pdf', 'invoices/7.pdf') // a rename
 */
export function createLocalDisk(options: LocalDiskOptions): Filesystem {
  return filesystem(createLocalDiskObject(options))
}

/**
 * The plain disk object behind {@link createLocalDisk} (the persistent fake adds assertions to it
 * before making the view). Internal to the storage module.
 */
export function createLocalDiskObject(options: LocalDiskOptions): StorageDisk {
  const name = options.name ?? 'local'
  const root = resolve(options.root)
  const now = options.now ?? (() => new Date())
  const sidecar = localDiskSidecar(root)
  assertLocalPermissions(options.permissions)
  const permissions = effectivePermissions(options.permissions)
  const defaultVisibility: FileVisibility = options.visibility ?? 'private'
  /** The mode new folders get (the disk's default visibility). */
  const dirMode = permissions.dir[defaultVisibility]
  const makeDirs = async (path: string): Promise<void> => {
    await mkdir(path, { recursive: true, mode: dirMode })
  }
  /** Apply the file mode for `visibility`. */
  const applyFileMode = async (path: string, visibility: FileVisibility): Promise<void> => {
    await chmod(path, permissions.file[visibility])
  }
  // Once per disk: move sidecars an older version kept inside the root out of it.
  let moved: Promise<void> | undefined
  const ready = (): Promise<void> => {
    moved ??= moveLegacySidecars(root, sidecar.meta)
    return moved
  }

  const pathOf = (key: string, base = root): string => {
    assertSafeKey(key)
    const full = resolve(base, ...key.split('/'))
    const rel = relative(base, full)
    if (
      rel === '' ||
      rel.startsWith('..') ||
      rel.includes(`..${sep}`) ||
      resolve(base, rel) !== full
    ) {
      throw new UnsafeKeyError(`key escapes the disk root: ${key}`)
    }
    return full
  }
  const metaOf = (key: string): string => `${pathOf(key, sidecar.meta)}.json`

  /**
   * Refuse a path that leads out of the root through a symbolic link or junction somewhere inside
   * it (placed there by hand, an unpacked archive, another tool). Used before the operations that
   * change or remove what they reach (`chmod`, recursive delete, rename) and folder listings.
   * The deepest part of the path that exists is resolved; the rest can't be a link yet.
   */
  const assertNoLinkOut = async (path: string, key: string): Promise<void> => {
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch (error) {
      // No root yet: nothing inside it can be a link.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let probe = path
    for (;;) {
      let real: string
      try {
        real = await realpath(probe)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
        const parent = dirname(probe)
        if (parent === probe) return
        probe = parent
        continue
      }
      if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`))
        throw new UnsafeKeyError(`key leads out of the disk root through a link: ${key}`)
      return
    }
  }
  /** Write metadata atomically, like the bytes: readers see the old, none, or the new. */
  const writeMeta = async (key: string, info: StoredFile): Promise<void> => {
    const meta = metaOf(key)
    await mkdir(dirname(meta), { recursive: true })
    await mkdir(sidecar.tmp, { recursive: true })
    const metaTmp = join(sidecar.tmp, `${randomUUID()}.json`)
    // Metadata names private files: it gets the private file mode.
    await writeFile(metaTmp, JSON.stringify(info), {
      encoding: 'utf8',
      mode: permissions.file.private,
    })
    await rename(metaTmp, meta)
  }
  const readMeta = async (key: string): Promise<StoredFile | undefined> => {
    await ready()
    try {
      return JSON.parse(await readFile(metaOf(key), 'utf8')) as StoredFile
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  const disk: StorageDisk = {
    name,
    ...(options.exposure === undefined ? {} : { exposure: options.exposure }),
    async put(key: string, body: FileBody, put: PutOptions = {}): Promise<StoredFile> {
      const target = pathOf(key)
      assertStorableContentType(put.contentType)
      await ready()
      await mkdir(sidecar.tmp, { recursive: true })
      const tmp = join(sidecar.tmp, `${randomUUID()}.part`)
      const meta = metaOf(key)
      const m = measuring()
      const visibility = put.visibility ?? defaultVisibility
      const mode = permissions.file[visibility]
      // Open eagerly: a lazily-opened stream could create the file *after* a failed write was
      // cleaned up. Wait for 'close' before renaming or deleting (Windows locks open files).
      // The file is created with (at most) its final mode and set to exactly
      // that before it is renamed into place: it is never readable at its path with a wider mode.
      const handle = await open(tmp, 'wx', mode)
      const out = handle.createWriteStream()
      const closed = new Promise<void>((r) => out.once('close', () => r()))
      try {
        await toStream(body).pipeThrough(m.stream).pipeTo(Writable.toWeb(out))
        await closed
        await chmod(tmp, mode)
        await makeDirs(dirname(target))
        // Overwrite: drop the old metadata first, so the new bytes are never served under the
        // old file's visibility or type (a public file replaced by a private one, for example).
        await rm(meta, { force: true })
        await rename(tmp, target)
      } catch (error) {
        out.destroy()
        await closed
        await rm(tmp, { force: true })
        throw error
      }
      const { size, sha256 } = m.result()
      const info: StoredFile = {
        disk: name,
        key,
        size,
        sha256,
        contentType: put.contentType ?? 'application/octet-stream',
        visibility,
        createdAt: now().toISOString(),
      }
      await writeMeta(key, info)
      return info
    },
    async get(key) {
      const path = pathOf(key)
      try {
        const s = await fsStat(path)
        if (!s.isFile()) throw new FileNotFoundError(key)
      } catch (error) {
        if (
          error instanceof FileNotFoundError ||
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          throw new FileNotFoundError(key)
        }
        throw error
      }
      return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>
    },
    async exists(key) {
      try {
        return (await fsStat(pathOf(key))).isFile()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    },
    async stat(key) {
      pathOf(key)
      return readMeta(key)
    },
    async delete(key) {
      await ready()
      // Metadata first: a file without metadata is never served publicly.
      await rm(metaOf(key), { force: true })
      await rm(pathOf(key), { force: true })
    },
    async list(prefix, opts = {}): Promise<FileListPage> {
      assertSafePrefix(prefix)
      await ready()
      const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000)
      // Walks only the prefix's folder, in key order, and stops after the page (local-list.ts).
      const page = await listLocalKeys(root, prefix, {
        cursor: opts.cursor,
        limit,
        skip: LEGACY_DIRS,
      })
      const items: StoredFile[] = []
      for (const k of page.keys) {
        const meta = await readMeta(k)
        if (meta) items.push(meta)
      }
      const last = page.keys.at(-1)
      return { items, ...(page.more && last ? { nextCursor: last } : {}) }
    },
    async url(key) {
      const meta = await readMeta(key)
      if (!meta) throw new FileNotFoundError(key)
      if (meta.visibility !== 'public' || !options.url)
        throw new Error(`"${key}" has no public URL`)
      return `${options.url.replace(/\/+$/, '')}/${key}`
    },
    async temporaryUrl(key, opts = {}) {
      pathOf(key)
      const seconds = assertTemporaryUrlOptions(opts)
      if (!options.signingSecret)
        throw new Error(`Disk "${name}" has no signing secret for temporary URLs`)
      return signUrl(options.url ?? `/storage/${name}`, name, key, seconds, {
        secret: options.signingSecret,
        now: () => now().getTime(),
        response: { contentType: opts.contentType, contentDisposition: opts.contentDisposition },
      })
    },
    // Natives (RFC-0048 §2.2): renames, real folders and modes.
    async move(from, to) {
      const source = pathOf(from)
      const target = pathOf(to)
      await ready()
      await assertNoLinkOut(source, from)
      await assertNoLinkOut(target, to)
      try {
        if (!(await fsStat(source)).isFile()) throw new FileNotFoundError(from)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FileNotFoundError(from)
        throw error
      }
      const info = await readMeta(from)
      await makeDirs(dirname(target))
      // Order: drop the target's metadata, rename, write the new metadata, drop the old. A crash
      // leaves at worst a file without metadata (never served publicly, not listed) or stale
      // metadata for a file that is gone; never bytes served under another file's metadata.
      await rm(metaOf(to), { force: true })
      try {
        await rename(source, target)
      } catch (error) {
        // Another device under the root (a mounted sub-folder): copy, then delete.
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        const stored = await disk.put(to, await disk.get(from), {
          ...(info?.contentType ? { contentType: info.contentType } : {}),
          ...(info?.visibility ? { visibility: info.visibility } : {}),
        })
        await disk.delete(from)
        return stored
      }
      await rm(metaOf(from), { force: true })
      if (info === undefined) {
        // A file put there by hand has no metadata: it stays private and unlisted, as before.
        const size = (await fsStat(target)).size
        return {
          disk: name,
          key: to,
          size,
          sha256: '',
          contentType: 'application/octet-stream',
          visibility: 'private',
          createdAt: now().toISOString(),
        }
      }
      const moved: StoredFile = { ...info, key: to }
      await writeMeta(to, moved)
      return moved
    },
    async setVisibility(key, visibility) {
      const path = pathOf(key)
      // chmod follows links: never change the mode of a file outside the root.
      await assertNoLinkOut(path, key)
      const info = await readMeta(key)
      if (info === undefined) throw new FileNotFoundError(key)
      // Making a file private: tighten the mode first, then record it. Making it public: record
      // it, then open the mode. Either way the file is never more open than its metadata says.
      if (visibility === 'private') await applyFileMode(path, visibility)
      await writeMeta(key, { ...info, visibility })
      if (visibility === 'public') await applyFileMode(path, visibility)
    },
    async directories(dir, opts = {}) {
      const base = dir === '' ? root : pathOf(dir)
      const found: string[] = []
      const walk = async (path: string, keyPrefix: string): Promise<void> => {
        let entries: Dirent[]
        try {
          entries = await readdir(path, { withFileTypes: true })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ENOTDIR') return
          throw error
        }
        for (const entry of entries) {
          // Symbolic links are never followed; folders a key can't name are not reported.
          if (!entry.isDirectory() || LEGACY_DIRS.has(entry.name)) continue
          const key = `${keyPrefix}${entry.name}`
          try {
            assertSafeKey(key)
          } catch {
            continue
          }
          found.push(key)
          if (opts.recursive === true) await walk(join(path, entry.name), `${key}/`)
        }
      }
      await ready()
      await assertNoLinkOut(base, dir)
      await walk(base, dir === '' ? '' : `${dir}/`)
      return found.sort()
    },
    async makeDirectory(dir) {
      await makeDirs(pathOf(dir))
    },
    async deleteDirectory(dir) {
      const path = pathOf(dir)
      await ready()
      // A recursive delete through a linked folder would delete what it points at.
      await assertNoLinkOut(path, dir)
      // Metadata first, as delete() does: a file without metadata is never served publicly.
      await rm(pathOf(dir, sidecar.meta), { recursive: true, force: true })
      await rm(path, { recursive: true, force: true })
    },
    path(key) {
      return pathOf(key)
    },
  }
  return disk
}

/**
 * Move the sidecars an older version kept inside `root` out of it (what a disk does on first
 * use), for tools that look at the folder without opening a disk (`storage:link`).
 *
 * @example
 * await moveLocalDiskSidecars('/srv/app/storage/app/public')
 */
export function moveLocalDiskSidecars(root: string): Promise<void> {
  const full = resolve(root)
  return moveLegacySidecars(full, localDiskSidecar(full).meta)
}

/**
 * Move the sidecars an older version kept inside the root to {@link localDiskSidecar}: metadata
 * is moved (merged when both exist, the newer location winning), leftover partial uploads are
 * deleted. Idempotent; a missing legacy folder is the normal case.
 */
async function moveLegacySidecars(root: string, meta: string): Promise<void> {
  const legacyMeta = join(root, LEGACY_META_DIR)
  await rm(join(root, LEGACY_TMP_DIR), { recursive: true, force: true })
  try {
    await fsStat(legacyMeta)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await mkdir(dirname(meta), { recursive: true })
  try {
    await rename(legacyMeta, meta)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Another process (a second worker on the same root) moved it first: nothing left to do.
    if (code === 'ENOENT') return
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error
  }
  try {
    await cp(legacyMeta, meta, { recursive: true, force: false, errorOnExist: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await rm(legacyMeta, { recursive: true, force: true })
}
