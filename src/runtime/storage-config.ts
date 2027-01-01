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
 * - Disks from packages (`s3`, `azure-blob`, `gcs`, …) come from the storage driver registry
 *   (`StorageDriverRegistryToken`, framework#204); `scoped` and `read-through` disks are built on
 *   other disks by name, when first used (RFC-0048 §3); `readOnly: true` works on any disk.
 *
 * Failure scenarios (each throws at boot, naming the setting):
 * - a `driver` nobody registered (the message names `node strut add storage`);
 * - a `default` that names no configured disk;
 * - a signing secret shorter than 32 bytes (a weak key would make links forgeable);
 * - two local disks whose roots are the same folder or nested;
 * - bad `permissions` (world-writable, or private files readable by other accounts);
 * - a `scoped` / `read-through` disk with a bad prefix, a missing name, or a cycle;
 * - a driver factory that throws, or a driver disk claiming to be private when its settings
 *   make it public.
 *
 * @module
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { StorageDisk } from '../contracts/index.ts'
import type { StorageDriverFactory } from '../storage/drivers.ts'
import {
  assertLocalPermissions,
  createLocalDisk,
  type LocalPermissions,
} from '../storage/local-disk.ts'
import type { DerivedDiskFactory, OnDemandDiskBuilder } from '../storage/manager.ts'
import { createMemoryDisk } from '../storage/memory-disk.ts'
import { readOnlyDisk } from '../storage/read-only-disk.ts'
import { readThroughDisk } from '../storage/read-through-disk.ts'
import { normalizePrefix, scopedDisk } from '../storage/scoped-disk.ts'
import type { SignedFileOptions } from '../storage/serve-signed.ts'

/**
 * One disk in `config/filesystems.ts`. `driver` is a built-in (`local`, `memory`, `scoped`,
 * `read-through`) or one a package registered; a package driver reads its own keys (unchecked
 * here, validated by the driver).
 *
 * @example
 * const disk: AppDiskConfig = { driver: 'scoped', disk: 's3', prefix: 'path/to/videos' }
 */
export interface AppDiskConfig {
  readonly driver: string
  /**
   * Folder for `local` disks (relative to the project root). Default `storage/app/private` for
   * `local`, `storage/app/public` for `public`, else `storage/<disk name>`.
   */
  readonly root?: string
  readonly visibility?: 'private' | 'public'
  /** Base URL for public files. */
  readonly url?: string
  /** Refuse every write (`storage_read_only`, RFC-0048 §3.2). Any driver. */
  readonly readOnly?: boolean
  /** `local` only: file and folder modes per visibility (RFC-0048 §7). */
  readonly permissions?: LocalPermissions
  /** `scoped`: the disk the prefix applies to. */
  readonly disk?: string
  /** `scoped`: the key prefix, such as `path/to/videos`. */
  readonly prefix?: string
  /** `read-through`: the disk reads and writes go to. */
  readonly primary?: string
  /** `read-through`: the disk files are promoted from. */
  readonly fallback?: string
  /** `read-through`: fail a read when promotion fails (default false). */
  readonly throwOnPromotionFailure?: boolean
  /** Settings of package drivers (`bucket`, `region`, …). */
  readonly [setting: string]: unknown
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
  /** Disks built at boot (`local`, `memory`, package drivers). */
  readonly disks: readonly StorageDisk[]
  /** Disks built on other disks, when first used. */
  readonly derived: Readonly<Record<string, DerivedDiskFactory>>
  /** Disks whose signed links the HTTP app serves. */
  readonly signedFiles: readonly SignedFileOptions[]
  /** `Storage.build()`. */
  readonly build: OnDemandDiskBuilder
}

/** Everything {@link buildConfiguredDisk} needs besides the entry. */
interface BuildContext {
  readonly root: string
  readonly secret: string | undefined
  readonly served: readonly string[]
  readonly drivers: ReadonlyMap<string, StorageDriverFactory>
  /** Local roots already taken (boot adds to it; on-demand disks only compare). */
  readonly roots: { readonly name: string; readonly root: string }[]
}

/** Options for {@link storageFromConfig}. */
export interface StorageFromConfigOptions {
  /** The project root. */
  readonly root: string
  readonly appKey?: string | undefined
  /** Package drivers (`StorageDriverRegistry.factories`). */
  readonly drivers?: ReadonlyMap<string, StorageDriverFactory> | undefined
}

/**
 * Build the app's disks from `config/filesystems.ts`.
 *
 * @example
 * const storage = storageFromConfig(config, { root: '/srv/blog', appKey, drivers: registry.factories })
 */
export function storageFromConfig(
  config: AppFilesystemsConfig | undefined,
  options: StorageFromConfigOptions,
): AppStorage {
  const secret = config?.signingSecret || options.appKey || undefined
  if (secret !== undefined && Buffer.byteLength(secret) < 32)
    throw new Error(
      'config/filesystems.ts: the signing secret (signingSecret, app.key or APP_KEY) must be at least 32 bytes',
    )
  const entries = Object.entries(config?.disks ?? { local: { driver: 'local' } })
  const context: BuildContext = {
    root: options.root,
    secret,
    served: webServedFolders(config, options.root),
    drivers: options.drivers ?? new Map(),
    roots: [],
  }
  const disks: StorageDisk[] = []
  const derived: Record<string, DerivedDiskFactory> = {}
  const signedFiles: SignedFileOptions[] = []
  for (const [name, disk] of entries) {
    const built = buildConfiguredDisk(name, disk, context)
    if (built.kind === 'derived') derived[name] = built.factory
    else {
      disks.push(built.disk)
      if (built.signed !== undefined) signedFiles.push(built.signed)
    }
  }
  assertNoCycle(Object.fromEntries(entries))
  const defaultDisk = config?.default ?? entries[0]?.[0] ?? 'local'
  if (!disks.some((d) => d.name === defaultDisk) && !Object.hasOwn(derived, defaultDisk))
    throw new Error(`config/filesystems.ts: default disk "${defaultDisk}" is not configured`)
  const build: OnDemandDiskBuilder = (entry, name, resolveDisk) => {
    assertOnDemandRoot(entry, name, options.root, context.served)
    // Compared with the configured local roots, never added to them: an on-demand disk is not kept.
    const built = buildConfiguredDisk(name, entry, { ...context, roots: [...context.roots] })
    return built.kind === 'derived' ? built.factory(resolveDisk) : built.disk
  }
  return { default: defaultDisk, disks, derived, signedFiles, build }
}

/**
 * `Storage.build()` local roots stay inside `<project>/storage`, outside the framework's own
 * folders (`storage/framework`, `storage/logs`), every disk's metadata folder (`.strutvane-disks`)
 * and every web-served folder. Configured disks may live anywhere (the config is the operator's);
 * an on-demand root is more likely to come from data, where `config/` or `public/` would mean
 * code execution or stored XSS (RFC-0048 §4).
 */
function assertOnDemandRoot(
  entry: AppDiskConfig,
  name: string,
  projectRoot: string,
  served: readonly string[],
): void {
  if (entry?.driver !== 'local') return
  const where = `Storage.build(): disk "${name}"`
  const folder = entry.root ?? defaultLocalRoot(name)
  if (typeof folder !== 'string' || folder === '') throw new Error(`${where} needs a root folder`)
  // Resolved like the served folders (links, short names), compared as the file system would.
  const real = (path: string): string => fold(canonicalPath(path))
  const storage = real(resolve(projectRoot, 'storage'))
  const root = real(resolve(projectRoot, folder))
  const inside = (parent: string, child: string): boolean =>
    child === parent || child.startsWith(`${parent}${sep}`)
  if (root === storage || !inside(storage, root))
    throw new Error(`${where}: root must be a folder inside storage/, such as "storage/imports"`)
  for (const blocked of ['framework', 'logs'])
    if (inside(join(storage, blocked), root))
      throw new Error(`${where}: storage/${blocked} belongs to the framework; use another folder`)
  if (root.split(sep).includes('.strutvane-disks'))
    throw new Error(`${where}: a disk's metadata folder can't be a disk`)
  for (const web of served)
    if (inside(fold(web), root) || inside(root, fold(web)))
      throw new Error(`${where}: root is served by the web server; use a private folder`)
}

/** Every string in a driver's settings worth hiding (8+ characters), a few levels deep. */
function settingStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.length >= 8) out.push(value)
  } else if (depth < 4 && typeof value === 'object' && value !== null)
    for (const item of Object.values(value)) settingStrings(item, depth + 1, out)
  return out
}

/** One built entry: a disk (with its signed-link mount, if any) or a factory for a derived one. */
type BuiltDisk =
  | { readonly kind: 'disk'; readonly disk: StorageDisk; readonly signed?: SignedFileOptions }
  | { readonly kind: 'derived'; readonly factory: DerivedDiskFactory }

/** Keys only `local` understands. */
const LOCAL_ONLY = ['root', 'permissions'] as const
/** Keys a derived disk takes from the disks it is built on, so it refuses them itself. */
const NOT_ON_DERIVED = ['root', 'permissions', 'url', 'visibility'] as const

/**
 * Build one `config/filesystems.ts` entry with the boot's rules (shared by boot and
 * `Storage.build()`, so both validate the same way). Throws an `Error` naming the disk and the fix.
 */
function buildConfiguredDisk(name: string, disk: AppDiskConfig, context: BuildContext): BuiltDisk {
  const where = `config/filesystems.ts: disk "${name}"`
  if (typeof disk !== 'object' || disk === null || typeof disk.driver !== 'string')
    throw new Error(`${where} needs a driver, such as { driver: 'local' }`)
  if (disk.readOnly !== undefined && typeof disk.readOnly !== 'boolean')
    throw new Error(`${where}: readOnly must be true or false`)
  const readOnly = (built: StorageDisk): StorageDisk =>
    disk.readOnly === true ? readOnlyDisk(built, { name }) : built
  if (disk.driver !== 'local')
    for (const key of LOCAL_ONLY)
      if (disk[key] !== undefined) throw new Error(`${where}: "${key}" only applies to local disks`)

  if (disk.driver === 'scoped' || disk.driver === 'read-through') {
    for (const key of NOT_ON_DERIVED)
      if (disk[key] !== undefined)
        throw new Error(
          `${where}: a ${disk.driver} disk takes "${key}" from the disks it is built on`,
        )
    if (disk.driver === 'scoped') {
      const parent = disk.disk
      if (typeof parent !== 'string' || parent === '' || parent === name)
        throw new Error(`${where}: a scoped disk needs disk: '<another disk>'`)
      try {
        normalizePrefix(typeof disk.prefix === 'string' ? disk.prefix : '')
      } catch {
        throw new Error(
          `${where}: prefix must be a safe key prefix such as "path/to/videos" (lowercase, no "..", no leading "/")`,
        )
      }
      const prefix = disk.prefix as string
      return {
        kind: 'derived',
        factory: (resolveDisk) => readOnly(scopedDisk(resolveDisk(parent), prefix, { name })),
      }
    }
    const { primary, fallback } = disk
    if (typeof primary !== 'string' || typeof fallback !== 'string' || primary === fallback)
      throw new Error(
        `${where}: a read-through disk needs two different disks: primary and fallback`,
      )
    if (primary === name || fallback === name)
      throw new Error(`${where}: a read-through disk can't read through itself`)
    if (
      disk.throwOnPromotionFailure !== undefined &&
      typeof disk.throwOnPromotionFailure !== 'boolean'
    )
      throw new Error(`${where}: throwOnPromotionFailure must be true or false`)
    const throwOnPromotionFailure = disk.throwOnPromotionFailure === true
    return {
      kind: 'derived',
      factory: (resolveDisk) =>
        readOnly(
          readThroughDisk({
            name,
            primary: resolveDisk(primary),
            fallback: resolveDisk(fallback),
            throwOnPromotionFailure,
            // A read-only read-through disk must not write to its primary on reads.
            promote: disk.readOnly !== true,
          }),
        ),
    }
  }

  const common = {
    name,
    ...(context.secret !== undefined ? { signingSecret: context.secret } : {}),
    ...(disk.url ? { url: disk.url } : {}),
  }
  let built: StorageDisk
  if (disk.driver === 'local') {
    const folder = disk.root ?? defaultLocalRoot(name)
    const root = resolve(isAbsolute(folder) ? folder : join(context.root, folder))
    assertSeparateRoot(context.roots, name, root)
    try {
      assertLocalPermissions(disk.permissions)
    } catch (error) {
      throw new Error(`${where}: ${error instanceof Error ? error.message : String(error)}`)
    }
    context.roots.push({ name, root })
    built = createLocalDisk({
      ...common,
      exposure: diskExposure(disk, { name, root, served: context.served }),
      ...(disk.visibility ? { visibility: disk.visibility } : {}),
      ...(disk.permissions ? { permissions: disk.permissions } : {}),
      root,
    })
  } else if (disk.driver === 'memory') {
    built = createMemoryDisk({
      ...common,
      exposure: diskExposure(disk, { name, served: context.served }),
    })
  } else {
    return { kind: 'disk', disk: readOnly(driverDisk(name, disk, context)) }
  }
  const disk_ = readOnly(built)
  return context.secret === undefined
    ? { kind: 'disk', disk: disk_ }
    : { kind: 'disk', disk: disk_, signed: { disk: disk_, secret: context.secret } }
}

/** A disk from a package driver, checked (name, exposure) before it is used. */
function driverDisk(name: string, disk: AppDiskConfig, context: BuildContext): StorageDisk {
  const where = `config/filesystems.ts: disk "${name}"`
  const factory = context.drivers.get(disk.driver)
  if (factory === undefined) {
    const known = ['local', 'memory', 'scoped', 'read-through', ...context.drivers.keys()]
    throw new Error(
      `${where} has unknown driver ${JSON.stringify(disk.driver.slice(0, 40))} (available: ${known.join(', ')}). Cloud drivers (s3, azure-blob, gcs) come from @strutvane/storage: run node strut add storage.`,
    )
  }
  const exposure = diskExposure(disk, { name, served: context.served })
  let built: StorageDisk
  try {
    built = factory(disk, { name, root: context.root, exposure })
  } catch (error) {
    // The factory's message only: the settings (which may hold credentials) are never echoed.
    // A driver or SDK may echo its configuration in a message: hide every setting value in it.
    let reason = error instanceof Error ? error.message : 'it threw'
    for (const secret of settingStrings({ ...disk, driver: undefined }).sort(
      (a, b) => b.length - a.length,
    ))
      reason = reason.split(secret).join('[redacted]')
    reason = reason.slice(0, 300)
    throw new Error(`${where} (driver "${disk.driver}") could not be built: ${reason}`, {
      cause: error,
    })
  }
  if (typeof built !== 'object' || built === null || typeof built.put !== 'function')
    throw new Error(`${where}: the "${disk.driver}" driver did not return a storage disk`)
  if (built.name !== name)
    throw new Error(
      `${where}: the "${disk.driver}" driver returned a disk named "${String(built.name).slice(0, 40)}"; it must use the name from context.name`,
    )
  // Fail closed: a disk must never claim to be private when its settings make it public.
  if (built.exposure === 'private' && exposure === 'public')
    throw new Error(
      `${where}: the "${disk.driver}" driver marked the disk private, but its url/visibility/name make it public`,
    )
  return built
}

/** Refuse `scoped` / `read-through` entries that name each other in a circle. */
function assertNoCycle(disks: Readonly<Record<string, AppDiskConfig>>): void {
  const refs = (entry: AppDiskConfig | undefined): string[] => {
    if (entry?.driver === 'scoped' && typeof entry.disk === 'string') return [entry.disk]
    if (entry?.driver === 'read-through')
      return [entry.primary, entry.fallback].filter((n): n is string => typeof n === 'string')
    return []
  }
  const done = new Set<string>()
  const visit = (name: string, path: readonly string[]): void => {
    if (path.includes(name))
      throw new Error(
        `config/filesystems.ts: the disks ${[...path, name].map((n) => `"${n}"`).join(' → ')} are built on each other in a circle`,
      )
    if (done.has(name) || !Object.hasOwn(disks, name)) return
    for (const next of refs(disks[name])) visit(next, [...path, name])
    done.add(name)
  }
  for (const name of Object.keys(disks)) visit(name, [])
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
