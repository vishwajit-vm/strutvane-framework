/**
 * `config/filesystems.ts` → storage disks and signed-link serving for a Strutvane app (RFC-0002 §5).
 *
 * ```ts
 * // config/filesystems.ts
 * export default defineConfig({
 *   default: 'local',
 *   disks: { local: { driver: 'local', root: 'storage/app/private' } },
 * })
 * ```
 *
 * - Without the file, the app gets one private `local` disk at `<root>/storage/app/private`
 *   (Laravel 11's layout): never the parent of the public disk's `storage/app/public`.
 * - Two local disks may not share a folder or sit inside each other: a private disk around the
 *   public one would let `storage:link` (or the public mount) reach private files.
 * - Relative roots resolve against the project root, never the working directory.
 * - Every disk signs temporary links with a key derived from `signingSecret`, else `config/app.ts`
 *   `key`, else `APP_KEY` (HKDF subkey, see storage/signing.ts). Disks with a secret are served at
 *   `/storage/<disk>/…` (signature checked on every request), so `disk.temporaryUrl(key)` links
 *   work out of the box.
 *
 * Failure scenarios (each throws at boot, naming the setting):
 * - an unknown `driver` (cloud drivers come from `@strutvane/storage` via `StorageManager.extend`);
 * - a `default` that names no configured disk;
 * - a signing secret shorter than 32 bytes (a weak key would make links forgeable);
 * - two local disks whose roots are the same folder or nested.
 *
 * @module
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { StorageDisk } from '../contracts/index.ts'
import { createLocalDisk } from '../storage/local-disk.ts'
import { createMemoryDisk } from '../storage/memory-disk.ts'
import type { SignedFileOptions } from '../storage/serve-signed.ts'

/** One disk in `config/filesystems.ts`. */
export interface AppDiskConfig {
  readonly driver: 'local' | 'memory'
  /**
   * Folder for `local` disks (relative to the project root). Default `storage/app/private` for
   * `local`, `storage/app/public` for `public`, else `storage/<disk name>`.
   */
  readonly root?: string
  readonly visibility?: 'private' | 'public'
  /** Base URL for public files. */
  readonly url?: string
}

/** `config/filesystems.ts`. */
export interface AppFilesystemsConfig {
  readonly default?: string
  readonly disks?: Readonly<Record<string, AppDiskConfig>>
  /** Secret for signed links (at least 32 bytes). Default: `config/app.ts` `key`, else `APP_KEY`. */
  readonly signingSecret?: string
  /**
   * What `node strut storage:link` links (`{ 'public/storage': 'storage/app/public' }`), so a web
   * server serving `public/` reaches the target's files. Default: `public/storage` → the
   * `public` disk's root. A disk whose folder a link reaches is reported public.
   */
  readonly links?: Readonly<Record<string, string>>
}

/** The default link, Laravel's: `public/storage` → `storage/app/public`. */
export const DEFAULT_STORAGE_LINK: Readonly<Record<string, string>> = Object.freeze({
  'public/storage': 'storage/app/public',
})

/**
 * The links `storage:link` makes, from the `filesystems` config tree (unchecked): its `links`,
 * else `public/storage` → the `public` disk's `root`, else {@link DEFAULT_STORAGE_LINK}. One
 * reading, shared by the command and by {@link diskExposure}, so both agree on what is linked.
 *
 * @example
 * storageLinks({ links: { 'public/media': 'storage/media' } }) // { 'public/media': 'storage/media' }
 */
export function storageLinks(filesystems: unknown): Readonly<Record<string, string>> {
  if (typeof filesystems !== 'object' || filesystems === null) return DEFAULT_STORAGE_LINK
  const tree = filesystems as { links?: unknown; disks?: unknown }
  if (typeof tree.links === 'object' && tree.links !== null) {
    const links: Record<string, string> = {}
    for (const [link, target] of Object.entries(tree.links))
      if (typeof target === 'string') links[link] = target
    return links
  }
  const disks = typeof tree.disks === 'object' && tree.disks !== null ? tree.disks : {}
  const root = (disks as Record<string, { root?: unknown } | undefined>)['public']?.root
  return typeof root === 'string' && root !== '' ? { 'public/storage': root } : DEFAULT_STORAGE_LINK
}

/** What {@link storageFromConfig} builds. */
export interface AppStorage {
  readonly default: string
  readonly disks: readonly StorageDisk[]
  /** Disks whose signed links the HTTP app serves. */
  readonly signedFiles: readonly SignedFileOptions[]
}

/** Build the app's disks from `config/filesystems.ts`. */
export function storageFromConfig(
  config: AppFilesystemsConfig | undefined,
  options: { readonly root: string; readonly appKey?: string | undefined },
): AppStorage {
  const secret = config?.signingSecret || options.appKey || undefined
  if (secret !== undefined && Buffer.byteLength(secret) < 32)
    throw new Error(
      'config/filesystems.ts: the signing secret (signingSecret, app.key or APP_KEY) must be at least 32 bytes',
    )
  const entries = Object.entries(config?.disks ?? { local: { driver: 'local' as const } })
  const disks: StorageDisk[] = []
  const signedFiles: SignedFileOptions[] = []
  const roots: { readonly name: string; readonly root: string }[] = []
  const served = webServedFolders(config, options.root)
  for (const [name, disk] of entries) {
    const signing = secret !== undefined ? { signingSecret: secret } : {}
    const common = {
      name,
      ...signing,
      ...(disk.url ? { url: disk.url } : {}),
    }
    if (disk.driver === 'local') {
      const folder = disk.root ?? defaultLocalRoot(name)
      const root = resolve(isAbsolute(folder) ? folder : join(options.root, folder))
      assertSeparateRoot(roots, name, root)
      roots.push({ name, root })
      disks.push(
        createLocalDisk({
          ...common,
          exposure: diskExposure(disk, { name, root, served }),
          ...(disk.visibility ? { visibility: disk.visibility } : {}),
          root,
        }),
      )
    } else if (disk.driver === 'memory') {
      disks.push(createMemoryDisk({ ...common, exposure: diskExposure(disk, { name, served }) }))
    } else {
      throw new Error(
        `config/filesystems.ts: disk "${name}" has unknown driver ${JSON.stringify((disk as { driver: unknown }).driver)} (built in: local, memory; cloud drivers come from @strutvane/storage)`,
      )
    }
    if (secret !== undefined) signedFiles.push({ disk: disks.at(-1) as StorageDisk, secret })
  }
  const defaultDisk = config?.default ?? entries[0]?.[0] ?? 'local'
  if (!disks.some((d) => d.name === defaultDisk))
    throw new Error(`config/filesystems.ts: default disk "${defaultDisk}" is not configured`)
  return { default: defaultDisk, disks, signedFiles }
}

/**
 * Where a disk sits, for {@link diskExposure}: its config name, its resolved folder (local disks
 * only) and the folders a web server may serve ({@link webServedFolders}).
 */
export interface DiskPlacement {
  readonly name: string
  readonly root?: string | undefined
  readonly served?: readonly string[] | undefined
}

/**
 * Whether a configured disk's files are reachable without the app (RFC-0029 §5.3), decided here,
 * where `config/filesystems.ts` is read, so nobody reads it a second time with other rules. It
 * answers `'private'` only when nothing serves the files but the app:
 * - a `url` (a web server or CDN serves the files) → `'public'`;
 * - `visibility: 'public'` (the app serves it under `/storage`, see `public-files.ts`) → `'public'`;
 * - the disk named `public` (Laravel's web disk, linked by `storage:link` by default) → `'public'`;
 * - a local disk whose folder is, contains or sits inside a web-served folder (a `storage:link`
 *   target, or the app's `public/` folder; symbolic links resolved) → `'public'`;
 * - otherwise `'private'`: files leave only through the app (signed links are served by the app).
 *
 * @example
 * diskExposure({ driver: 'local' }, { name: 'local' }) // 'private'
 * diskExposure({ driver: 'local' }, { name: 'public' }) // 'public'
 * diskExposure({ driver: 'local', visibility: 'public' }, { name: 'media' }) // 'public'
 */
export function diskExposure(disk: AppDiskConfig, placement: DiskPlacement): 'private' | 'public' {
  if (typeof disk.url === 'string' && disk.url !== '') return 'public'
  if (disk.visibility === 'public') return 'public'
  if (placement.name === 'public') return 'public'
  const root = placement.root
  if (root !== undefined) {
    const real = canonicalPath(root)
    for (const folder of placement.served ?? [])
      if (within(real, folder) || within(folder, real)) return 'public'
  }
  return 'private'
}

/**
 * The folders a web server may serve directly, symbolic links resolved: the app's `public/`
 * folder and every `storage:link` target ({@link storageLinks}), each resolved against `base`.
 *
 * @example
 * webServedFolders(undefined, '/srv/blog') // ['/srv/blog/public', '/srv/blog/storage/app/public']
 */
export function webServedFolders(filesystems: unknown, base: string): string[] {
  const folders = [canonicalPath(join(base, 'public'))]
  for (const target of Object.values(storageLinks(filesystems)))
    folders.push(canonicalPath(isAbsolute(target) ? resolve(target) : resolve(base, target)))
  return folders
}

/**
 * `path` with symbolic links resolved. A part that doesn't exist yet keeps its name under its
 * nearest existing (resolved) parent, so a disk folder created later compares the same way.
 */
function canonicalPath(path: string): string {
  const full = resolve(path)
  if (existsSync(full)) {
    try {
      return realpathSync.native(full)
    } catch {
      return full
    }
  }
  const parent = dirname(full)
  return parent === full ? full : join(canonicalPath(parent), basename(full))
}

/** Windows and macOS folders are case-insensitive by default: compare as the file system would. */
function fold(path: string): string {
  return process.platform === 'linux' ? path : path.toLowerCase()
}

/** Whether `inner` is `outer` or sits inside it. */
function within(inner: string, outer: string): boolean {
  return (
    fold(inner) === fold(outer) ||
    fold(inner).startsWith(fold(outer.endsWith(sep) ? outer : outer + sep))
  )
}

/**
 * Where a `local` disk lives when its config names no `root`: `storage/app/private` for
 * `local` and `storage/app/public` for `public` (Laravel 11), `storage/<name>` otherwise.
 *
 * @example
 * defaultLocalRoot('local') // 'storage/app/private'
 */
export function defaultLocalRoot(name: string): string {
  if (name === 'local') return join('storage', 'app', 'private')
  if (name === 'public') return join('storage', 'app', 'public')
  return join('storage', name)
}

/** Throw when `root` is, contains, or sits inside the root of an earlier local disk. */
function assertSeparateRoot(
  earlier: readonly { readonly name: string; readonly root: string }[],
  name: string,
  root: string,
): void {
  for (const other of earlier) {
    if (!within(root, other.root) && !within(other.root, root)) continue
    throw new Error(
      `config/filesystems.ts: the disks "${other.name}" (${other.root}) and "${name}" (${root}) share a folder or one sits inside the other, so one disk's files (private ones included) would be reachable through the other. Give each local disk its own folder, e.g. local: storage/app/private and public: storage/app/public.`,
    )
  }
}
