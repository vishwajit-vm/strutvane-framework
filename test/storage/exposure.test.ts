/**
 * Is a disk private? (RFC-0029 §5.3.) `StorageDisk.exposure` is set where `config/filesystems.ts`
 * is read, and `StorageManager.isPrivate(name)` answers from it alone: no name rule, no second
 * reading of the config.
 *
 * - each config rule: a `url`, `visibility: 'public'` (served under `/storage`), neither;
 * - web-served placement: the disk named `public`, a folder a `storage:link` link reaches (equal,
 *   containing, inside, through a symbolic link) and a folder inside the app's `public/`;
 * - `extend()` with and without a declaration (an undeclared disk is not provably private);
 * - `forTenant()` forwards the parent's exposure;
 * - an unknown name throws, as `disk()` does;
 * - in an Application: the skeleton's `local` and `public` disks, and the `Storage` facade.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import type { StorageDisk } from '../../src/contracts/storage.ts'
import { Storage } from '../../src/facades/storage.ts'
import { Application } from '../../src/foundation/application.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import {
  diskExposure,
  storageFromConfig,
  webServedFolders,
} from '../../src/runtime/storage-config.ts'
import { createLocalDisk } from '../../src/storage/local-disk.ts'
import { createStorageManager } from '../../src/storage/manager.ts'
import { createMemoryDisk } from '../../src/storage/memory-disk.ts'
import { StorageManagerToken } from '../../src/tokens.ts'
import { testEnv } from '../app/helpers.ts'

/** A tenant id (tenant disks take UUIDs). */
const TENANT = '0193d2a4-7b1e-7c3d-9e8f-123456789abc'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})
function root(): string {
  const folder = mkdtempSync(join(tmpdir(), 'sv-exposure-'))
  folders.push(folder)
  return folder
}

describe('diskExposure: the config rules', () => {
  test.each([
    [{ driver: 'local' }, 'private'],
    [{ driver: 'local', visibility: 'private' }, 'private'],
    [{ driver: 'local', visibility: 'public' }, 'public'],
    [{ driver: 'local', url: 'https://cdn.example.test/files' }, 'public'],
    [{ driver: 'local', visibility: 'private', url: 'https://cdn.example.test/x' }, 'public'],
    [{ driver: 'local', url: '' }, 'private'],
    [{ driver: 'memory' }, 'private'],
    [{ driver: 'memory', url: '/storage' }, 'public'],
  ] as const)('%o is %s', (disk, expected) => {
    expect(diskExposure(disk, { name: 'media' })).toBe(expected)
  })

  test('storageFromConfig sets it on every disk it builds; isPrivate answers from it', () => {
    const storage = storageFromConfig(
      {
        default: 'local',
        disks: {
          local: { driver: 'local' },
          public: { driver: 'local', visibility: 'public' },
          cdn: { driver: 'local', root: 'storage/cdn', url: 'https://cdn.example.test' },
          scratch: { driver: 'memory' },
        },
      },
      { root: root() },
    )
    expect(Object.fromEntries(storage.disks.map((disk) => [disk.name, disk.exposure]))).toEqual({
      local: 'private',
      public: 'public',
      cdn: 'public',
      scratch: 'private',
    })
    const manager = createStorageManager(storage)
    expect(manager.isPrivate('local')).toBe(true)
    expect(manager.isPrivate('scratch')).toBe(true)
    expect(manager.isPrivate('public')).toBe(false)
    expect(manager.isPrivate('cdn')).toBe(false)
  })
})

describe('diskExposure: a folder a web server serves is public, whatever the visibility', () => {
  const exposures = (
    disks: Record<string, { driver: 'local'; root?: string }>,
    base: string,
    links?: Record<string, string>,
  ) =>
    Object.fromEntries(
      storageFromConfig({ disks, ...(links ? { links } : {}) }, { root: base }).disks.map(
        (disk) => [disk.name, disk.exposure],
      ),
    )

  test('the disk named public is public even without visibility or url', () => {
    expect(diskExposure({ driver: 'local' }, { name: 'public' })).toBe('public')
    expect(diskExposure({ driver: 'memory' }, { name: 'public' })).toBe('public')
    expect(exposures({ public: { driver: 'local' } }, root())).toEqual({ public: 'public' })
  })

  test('the default storage:link target (storage/app/public) is public under any name', () => {
    expect(exposures({ files: { driver: 'local', root: 'storage/app/public' } }, root())).toEqual({
      files: 'public',
    })
  })

  test('a configured link target: equal, inside it, or containing it', () => {
    const links = { 'public/media': 'storage/media' }
    expect(
      exposures(
        {
          same: { driver: 'local', root: 'storage/media' },
          private: { driver: 'local', root: 'storage/app/private' },
        },
        root(),
        links,
      ),
    ).toEqual({ same: 'public', private: 'private' })
    expect(
      exposures({ inner: { driver: 'local', root: 'storage/media/avatars' } }, root(), links),
    ).toEqual({ inner: 'public' })
    expect(exposures({ outer: { driver: 'local', root: 'storage' } }, root(), links)).toEqual({
      outer: 'public',
    })
  })

  test("a folder inside the app's public/ is public", () => {
    expect(exposures({ assets: { driver: 'local', root: 'public/uploads' } }, root())).toEqual({
      assets: 'public',
    })
  })

  test('symbolic links are resolved on both ends', () => {
    const base = root()
    mkdirSync(join(base, 'storage', 'real'), { recursive: true })
    // The disk's folder is a link to the linked target: same folder, so public.
    symlinkSync(
      join(base, 'storage', 'real'),
      join(base, 'storage', 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(
      exposures({ alias: { driver: 'local', root: 'storage/alias' } }, base, {
        'public/files': 'storage/real',
      }),
    ).toEqual({ alias: 'public' })
    expect(webServedFolders({ links: { 'public/files': 'storage/alias' } }, base)).toContain(
      webServedFolders({ links: { 'public/files': 'storage/real' } }, base)[1],
    )
  })

  test('private folders stay private: no link, outside public/', () => {
    expect(
      exposures(
        {
          local: { driver: 'local' },
          reports: { driver: 'local', root: 'storage/reports' },
        },
        root(),
      ),
    ).toEqual({ local: 'private', reports: 'private' })
  })
})

describe('StorageManager.isPrivate', () => {
  const manager = () =>
    createStorageManager({
      default: 'local',
      disks: [createMemoryDisk({ name: 'local', exposure: 'private' })],
    })

  test('extend(): only a declared private disk is private; undeclared is not provably so', () => {
    const storage = manager()
    storage.extend(createMemoryDisk({ name: 'vault', exposure: 'private' }))
    storage.extend(createMemoryDisk({ name: 'bucket', exposure: 'public' }))
    storage.extend(createMemoryDisk({ name: 'legacy' }))
    expect(storage.isPrivate('vault')).toBe(true)
    expect(storage.isPrivate('bucket')).toBe(false)
    expect(storage.isPrivate('legacy')).toBe(false)
    expect(storage.disk('legacy').exposure).toBeUndefined()
  })

  test('forTenant() forwards the parent disk’s exposure', () => {
    const storage = manager()
    storage.extend(createMemoryDisk({ name: 'bucket', exposure: 'public' }))
    storage.extend(createMemoryDisk({ name: 'legacy' }))
    expect(storage.forTenant(TENANT).exposure).toBe('private')
    expect(storage.forTenant(TENANT, 'bucket').exposure).toBe('public')
    expect('exposure' in storage.forTenant(TENANT, 'legacy')).toBe(false)
  })

  test('an unknown name throws, as disk() does', () => {
    expect(() => manager().isPrivate('nope')).toThrow('Unknown storage disk "nope"')
  })

  test('a local disk built by hand declares what it is told, nothing more', () => {
    const plain: StorageDisk = createLocalDisk({ root: root() })
    expect(plain.exposure).toBeUndefined()
    expect(createLocalDisk({ root: root(), exposure: 'private' }).exposure).toBe('private')
  })
})

describe('in an Application', () => {
  test('the skeleton disks: local is private, public is not; the facade answers too', async () => {
    const app = Application.configure({ basePath: root(), env: testEnv })
      .withConfig({
        filesystems: defineConfig(() => ({
          default: 'local',
          disks: {
            local: { driver: 'local' },
            public: { driver: 'local', visibility: 'public', url: 'http://localhost/storage' },
          },
        })),
      })
      .create()
    await app.boot()
    const storage = app.make(StorageManagerToken)
    expect(storage.isPrivate('local')).toBe(true)
    expect(storage.isPrivate('public')).toBe(false)
    expect(app.run(() => Storage.isPrivate('local'))).toBe(true)
    await app.shutdown()
  })

  test('without config/filesystems.ts the default local disk is private', async () => {
    const app = Application.configure({ basePath: root(), env: testEnv }).create()
    await app.boot()
    expect(app.make(StorageManagerToken).isPrivate('local')).toBe(true)
    await app.shutdown()
  })
})
