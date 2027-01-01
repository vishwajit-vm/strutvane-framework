/**
 * The `Storage` facade: the current app's disks (`config/filesystems.ts`), Laravel's `Storage::`.
 * `Storage.fake()` and `Storage.persistentFake()` change the disks of *this* app's manager only,
 * like `Mail.fake()` and `Http.fake()`, so a fake in one test never leaks into another app.
 *
 * @module
 */
import type {
  FileBody,
  FileVisibility,
  PutOptions,
  StoredFile,
  TemporaryUrlOptions,
} from '../contracts/storage.ts'
import { currentApplication } from '../foundation/current.ts'
import type { AppDiskConfig } from '../runtime/storage-config.ts'
import { type FakeDisk, fakeDisk, persistentFakeDisk } from '../storage/fake.ts'
import type { FileResponseOptions } from '../storage/file-response.ts'
import type { Filesystem } from '../storage/filesystem.ts'
import type { StorageManager } from '../storage/manager.ts'
import { StorageManagerToken } from '../tokens.ts'
import { type FacadeBinding, resolveFacade } from './facade.ts'

const binding: FacadeBinding<StorageManager> = {
  facade: 'Storage',
  token: StorageManagerToken,
  provides: 'the storage manager',
  install:
    'Configure config/filesystems.ts; the framework provider binds the disks when the app boots.',
}

/**
 * What the `Storage` facade offers: named disks, tenant-confined disks, on-demand disks, fakes,
 * and shortcuts to the default disk.
 *
 * @example
 * const storage: StorageFacade = Storage
 */
export interface StorageFacade {
  /** A disk by name (the default disk when omitted). */
  disk(name?: string): Filesystem
  /** A disk confined to one tenant (`tenants/<id>/`); use it for tenant data. */
  forTenant(tenantId: string, name?: string): Filesystem
  /** An on-demand disk from one `config/filesystems.ts` entry, validated like the config. */
  build(config: AppDiskConfig, name?: string): Filesystem
  /** Replace `name` (default disk when omitted) with an in-memory fake, in this app only (tests). */
  fake(name?: string): FakeDisk
  /** Replace `name` with a local fake at `storage/framework/testing/disks/<name>`, kept between runs. */
  persistentFake(name?: string): FakeDisk
  /** The configured disk names. */
  names(): readonly string[]
  /** Whether a disk declares itself private (`StorageManager.isPrivate`). */
  isPrivate(name: string): boolean
  /** Store a file on the default disk. */
  put(key: string, body: FileBody, options?: PutOptions): Promise<StoredFile>
  /** Read a file from the default disk as a stream. */
  get(key: string): Promise<ReadableStream<Uint8Array>>
  /** A JSON file from the default disk, or `undefined` when missing. */
  json(key: string): Promise<unknown>
  /** Whether a file exists on the default disk. */
  exists(key: string): Promise<boolean>
  /** Whether a file is missing from the default disk. */
  missing(key: string): Promise<boolean>
  /** Delete a file from the default disk. */
  delete(key: string): Promise<void>
  /** Delete several files from the default disk. */
  deleteMany(keys: readonly string[]): Promise<void>
  /** Copy a file on the default disk. */
  copy(from: string, to: string): Promise<StoredFile>
  /** Move a file on the default disk. */
  move(from: string, to: string): Promise<StoredFile>
  /** Prepend to a file on the default disk. */
  prepend(key: string, data: string | Uint8Array): Promise<StoredFile>
  /** Append to a file on the default disk. */
  append(key: string, data: string | Uint8Array): Promise<StoredFile>
  /** Files directly in a folder of the default disk. */
  files(dir?: string): Promise<readonly string[]>
  /** Files at every level below a folder of the default disk. */
  allFiles(dir?: string): Promise<readonly string[]>
  /** Folders directly in a folder of the default disk. */
  directories(dir?: string): Promise<readonly string[]>
  /** Folders at every level below a folder of the default disk. */
  allDirectories(dir?: string): Promise<readonly string[]>
  /** Make a folder on the default disk. */
  makeDirectory(dir: string): Promise<void>
  /** Delete a folder and everything in it on the default disk. */
  deleteDirectory(dir: string): Promise<void>
  /** A file's visibility on the default disk. */
  getVisibility(key: string): Promise<FileVisibility>
  /** Change a file's visibility on the default disk. */
  setVisibility(key: string, visibility: FileVisibility): Promise<void>
  /** The local path of a file on the default disk (local disks only). */
  path(key: string): string
  /** A public file's permanent URL on the default disk. */
  url(key: string): Promise<string>
  /** A download `Response` for a file on the default disk. */
  download(key: string, options?: FileResponseOptions): Promise<Response>
  /** A short-lived signed URL for a file on the default disk. */
  temporaryUrl(key: string, options?: TemporaryUrlOptions): Promise<string>
}

const disk = (member: string): Filesystem => resolveFacade(binding, member).disk()

/**
 * Read and write files on the current app's disks.
 *
 * @example
 * await Storage.put('avatars/7.png', bytes, { contentType: 'image/png' })
 * const link = await Storage.disk('local').temporaryUrl('avatars/7.png')
 * // In a test:
 * const reports = Storage.fake('reports')
 * await reports.assertExists('2027/q1.pdf')
 */
export const Storage: StorageFacade = Object.freeze({
  disk: (name?: string): Filesystem => resolveFacade(binding, 'disk').disk(name),
  forTenant: (tenantId: string, name?: string): Filesystem =>
    resolveFacade(binding, 'forTenant').forTenant(tenantId, name),
  build: (config: AppDiskConfig, name?: string): Filesystem =>
    resolveFacade(binding, 'build').build(config, name),
  fake: (name?: string): FakeDisk => fakeDisk(resolveFacade(binding, 'fake'), name),
  persistentFake: (name?: string): FakeDisk =>
    persistentFakeDisk(
      resolveFacade(binding, 'persistentFake'),
      name,
      currentApplication('Storage.persistentFake()').basePath,
    ),
  names: (): readonly string[] => resolveFacade(binding, 'names').names(),
  isPrivate: (name: string): boolean => resolveFacade(binding, 'isPrivate').isPrivate(name),
  put: (key: string, body: FileBody, options?: PutOptions): Promise<StoredFile> =>
    disk('put').put(key, body, options),
  get: (key: string): Promise<ReadableStream<Uint8Array>> => disk('get').get(key),
  json: (key: string): Promise<unknown> => disk('json').json(key),
  exists: (key: string): Promise<boolean> => disk('exists').exists(key),
  missing: (key: string): Promise<boolean> => disk('missing').missing(key),
  delete: (key: string): Promise<void> => disk('delete').delete(key),
  deleteMany: (keys: readonly string[]): Promise<void> => disk('deleteMany').deleteMany(keys),
  copy: (from: string, to: string): Promise<StoredFile> => disk('copy').copy(from, to),
  move: (from: string, to: string): Promise<StoredFile> => disk('move').move(from, to),
  prepend: (key: string, data: string | Uint8Array): Promise<StoredFile> =>
    disk('prepend').prepend(key, data),
  append: (key: string, data: string | Uint8Array): Promise<StoredFile> =>
    disk('append').append(key, data),
  files: (dir?: string): Promise<readonly string[]> => disk('files').files(dir),
  allFiles: (dir?: string): Promise<readonly string[]> => disk('allFiles').allFiles(dir),
  directories: (dir?: string): Promise<readonly string[]> => disk('directories').directories(dir),
  allDirectories: (dir?: string): Promise<readonly string[]> =>
    disk('allDirectories').allDirectories(dir),
  makeDirectory: (dir: string): Promise<void> => disk('makeDirectory').makeDirectory(dir),
  deleteDirectory: (dir: string): Promise<void> => disk('deleteDirectory').deleteDirectory(dir),
  getVisibility: (key: string): Promise<FileVisibility> => disk('getVisibility').getVisibility(key),
  setVisibility: (key: string, visibility: FileVisibility): Promise<void> =>
    disk('setVisibility').setVisibility(key, visibility),
  path: (key: string): string => disk('path').path(key),
  url: (key: string): Promise<string> => disk('url').url(key),
  download: (key: string, options?: FileResponseOptions): Promise<Response> =>
    disk('download').download(key, options),
  temporaryUrl: (key: string, options?: TemporaryUrlOptions): Promise<string> =>
    disk('temporaryUrl').temporaryUrl(key, options),
})
