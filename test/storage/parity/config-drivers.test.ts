/**
 * RFC-0048 §3–§4 and framework#204: `config/filesystems.ts` with scoped / read-through / readOnly /
 * permissions entries, package drivers through `StorageDriverRegistryToken`, `Storage.build()`,
 * and the manager's derived disks.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StorageDisk } from '../../../src/contracts/index.ts'
import { createTestClock } from '../../../src/core/clock.ts'
import { ClockToken, LoggerToken } from '../../../src/core/tokens.ts'
import { Application } from '../../../src/foundation/application.ts'
import { isBootError } from '../../../src/foundation/boot-error.ts'
import { type ConfigFiles, defineConfig } from '../../../src/foundation/config.ts'
import { ServiceProvider } from '../../../src/foundation/provider.ts'
import { storageFromConfig } from '../../../src/runtime/storage-config.ts'
import {
  type StorageDriverFactory,
  StorageDriverRegistry,
  StorageDriverRegistryToken,
} from '../../../src/storage/drivers.ts'
import { createStorageManager } from '../../../src/storage/manager.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'
import { StorageManagerToken } from '../../../src/tokens.ts'
import { MemoryLogger, NOW, testEnv } from '../../app/helpers.ts'
import { cleanup, SECRET, tempFolder, text } from './helpers.ts'

afterEach(cleanup)

const gcsFactory: StorageDriverFactory = (settings, context) => {
  if (typeof settings['bucket'] !== 'string') throw new Error('gcs needs a bucket')
  return createMemoryDisk({ name: context.name, exposure: context.exposure })
}

describe('StorageDriverRegistry', () => {
  it('registers drivers and refuses bad names, built-ins, duplicates and late registration', () => {
    const registry = new StorageDriverRegistry()
    registry.extend('gcs', gcsFactory)
    expect([...registry.factories.keys()]).toEqual(['gcs'])
    const codeOf = (work: () => unknown): string | undefined => {
      try {
        work()
      } catch (error) {
        return isBootError(error) ? error.code : 'not-a-boot-error'
      }
      return undefined
    }
    expect(codeOf(() => registry.extend('Bad Name', gcsFactory))).toBe(
      'invalid_storage_driver_name',
    )
    expect(codeOf(() => registry.extend('x', 'nope' as never))).toBe('invalid_storage_driver')
    for (const builtIn of ['local', 'memory', 'scoped', 'read-through'])
      expect(codeOf(() => registry.extend(builtIn, gcsFactory))).toBe('duplicate_storage_driver')
    expect(codeOf(() => registry.extend('gcs', gcsFactory))).toBe('duplicate_storage_driver')
    registry.seal()
    expect(codeOf(() => registry.extend('s3', gcsFactory))).toBe('storage_driver_after_boot')
  })
})

describe('storageFromConfig', () => {
  const root = () => tempFolder()

  it('an unknown driver fails closed, naming node strut add storage', () => {
    expect(() =>
      storageFromConfig({ disks: { s3: { driver: 's3', bucket: 'b' } } }, { root: root() }),
    ).toThrow(/unknown driver "s3".*node strut add storage/)
  })

  it('a package driver builds the disk with its name and computed exposure; default may pick it', async () => {
    const drivers = new Map([['gcs', gcsFactory]])
    const storage = storageFromConfig(
      {
        default: 'gcs',
        disks: { gcs: { driver: 'gcs', bucket: 'b' }, local: { driver: 'local' } },
      },
      { root: root(), appKey: SECRET, drivers },
    )
    expect(storage.default).toBe('gcs')
    const manager = createStorageManager(storage)
    expect(manager.disk().name).toBe('gcs')
    expect(manager.isPrivate('gcs')).toBe(true)
    // Only framework disks get a signed-link mount.
    expect(storage.signedFiles.map((s) => s.disk.name)).toEqual(['local'])
  })

  it('a throwing factory names the disk and the reason, never the settings', () => {
    const drivers = new Map([['gcs', gcsFactory]])
    let message = ''
    try {
      storageFromConfig(
        { disks: { media: { driver: 'gcs', credentials: 'TOP-SECRET-VALUE' } } }, // trufflehog:ignore
        { root: root(), drivers },
      )
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('disk "media"')
    expect(message).toContain('gcs needs a bucket')
    expect(message).not.toContain('TOP-SECRET-VALUE')
  })

  it('redacts setting values a driver echoes in its error', () => {
    const echo: StorageDriverFactory = (settings) => {
      throw new Error(`cannot connect with ${String(settings['connection'])}`)
    }
    let message = ''
    try {
      storageFromConfig(
        { disks: { media: { driver: 'echo-driver', connection: 'AccountKey=abc123SECRETxyz' } } }, // trufflehog:ignore
        { root: root(), drivers: new Map([['echo-driver', echo]]) },
      )
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('cannot connect with [redacted]')
    expect(message).toContain('driver "echo-driver"')
    expect(message).not.toContain('abc123SECRETxyz')
  })

  it('refuses a driver disk that lies about its name or claims private when public', () => {
    const wrongName: StorageDriverFactory = () => createMemoryDisk({ name: 'other' })
    expect(() =>
      storageFromConfig(
        { disks: { a: { driver: 'x' } } },
        { root: root(), drivers: new Map([['x', wrongName]]) },
      ),
    ).toThrow(/context\.name/)
    const liar: StorageDriverFactory = (_s, c) =>
      createMemoryDisk({ name: c.name, exposure: 'private' })
    expect(() =>
      storageFromConfig(
        { disks: { a: { driver: 'x', visibility: 'public' } } },
        { root: root(), drivers: new Map([['x', liar]]) },
      ),
    ).toThrow(/marked the disk private/)
    const notADisk: StorageDriverFactory = () => ({}) as StorageDisk
    expect(() =>
      storageFromConfig(
        { disks: { a: { driver: 'x' } } },
        { root: root(), drivers: new Map([['x', notADisk]]) },
      ),
    ).toThrow(/did not return a storage disk/)
  })

  it('scoped and read-through disks are built lazily on other disks, readOnly wraps any disk', async () => {
    const drivers = new Map([['gcs', gcsFactory]])
    const storage = storageFromConfig(
      {
        default: 'local',
        disks: {
          local: { driver: 'local' },
          gcs: { driver: 'gcs', bucket: 'b' },
          videos: { driver: 'scoped', disk: 'gcs', prefix: 'path/to/videos' },
          legacy: { driver: 'memory', readOnly: true },
          media: { driver: 'read-through', primary: 'gcs', fallback: 'legacy' },
        },
      },
      { root: root(), appKey: SECRET, drivers },
    )
    expect(Object.keys(storage.derived)).toEqual(['videos', 'media'])
    const manager = createStorageManager(storage)
    expect(manager.names()).toEqual(['local', 'gcs', 'legacy', 'videos', 'media'])
    await manager.disk('videos').put('a.mp4', 'x')
    expect(await manager.disk('gcs').exists('path/to/videos/a.mp4')).toBe(true)
    await expect(manager.disk('legacy').put('a', 'x')).rejects.toMatchObject({
      code: 'storage_read_only',
    })
    expect(manager.disk('media').name).toBe('media')
    expect(manager.disk('videos')).toBe(manager.disk('videos'))
  })

  it('refuses bad derived entries and cycles', () => {
    const cfg = (disks: Record<string, Record<string, unknown>>) => () =>
      storageFromConfig(
        { default: 'local', disks: { local: { driver: 'local' }, ...disks } } as never,
        {
          root: root(),
        },
      )
    expect(cfg({ v: { driver: 'scoped', disk: 'local', prefix: '../up' } })).toThrow(/prefix/)
    expect(cfg({ v: { driver: 'scoped', prefix: 'x' } })).toThrow(/needs disk/)
    expect(cfg({ v: { driver: 'scoped', disk: 'v', prefix: 'x' } })).toThrow(/needs disk/)
    expect(cfg({ v: { driver: 'scoped', disk: 'local', prefix: 'x', root: 'y' } })).toThrow(/root/)
    expect(cfg({ r: { driver: 'read-through', primary: 'local' } })).toThrow(/two different disks/)
    expect(cfg({ r: { driver: 'read-through', primary: 'local', fallback: 'r' } })).toThrow(
      /itself/,
    )
    expect(
      cfg({
        a: { driver: 'scoped', disk: 'b', prefix: 'x' },
        b: { driver: 'scoped', disk: 'a', prefix: 'y' },
      }),
    ).toThrow(/circle/)
    expect(cfg({ m: { driver: 'memory', permissions: { file: { public: 0o644 } } } })).toThrow(
      /only applies to local/,
    )
    expect(
      cfg({ l: { driver: 'local', root: 'other', permissions: { file: { private: 0o644 } } } }),
    ).toThrow(/private files/)
    expect(cfg({ m: { driver: 'memory', readOnly: 'yes' } })).toThrow(/readOnly/)
  })

  it('build() validates like the config and can not take a configured name', async () => {
    const base = root()
    const manager = createStorageManager(
      storageFromConfig({ disks: { local: { driver: 'local' } } }, { root: base, appKey: SECRET }),
    )
    const imports = manager.build({ driver: 'local', root: 'storage/imports' })
    expect(imports.name).toBe('ondemand')
    await imports.put('a.csv', 'a,b', { contentType: 'text/csv' })
    expect(imports.path('a.csv')).toContain(join('storage', 'imports'))
    expect(() => manager.build({ driver: 'local', root: 'storage/imports' }, 'local')).toThrow(
      /configured disk/,
    )
    expect(() => manager.build({ driver: 'local', root: 'storage/app/private' })).toThrow()
    expect(() => manager.build({ driver: 'nope' })).toThrow(/node strut add storage/)
    for (const bad of [
      'config',
      'public',
      'storage',
      'storage/framework/x',
      'storage/logs',
      '../elsewhere',
      'storage/app/.strutvane-disks/local',
    ])
      expect(() => manager.build({ driver: 'local', root: bad }), bad).toThrow(/Storage\.build\(\)/)
    const linked = createStorageManager(
      storageFromConfig(
        { disks: { local: { driver: 'local' } }, links: { 'public/files': 'storage/shared' } },
        { root: base, appKey: SECRET },
      ),
    )
    expect(() => linked.build({ driver: 'local', root: 'storage/shared/uploads' })).toThrow(
      /served/,
    )
    expect(() => linked.build({ driver: 'local', root: 'storage' })).toThrow(/inside storage/)
    const scoped = manager.build({ driver: 'scoped', disk: 'local', prefix: 'tmp' }, 'tmp')
    await scoped.put('x.txt', 'x')
    expect(await manager.disk('local').exists('tmp/x.txt')).toBe(true)
    expect(() =>
      createStorageManager({ default: 'm', disks: [createMemoryDisk({ name: 'm' })] }).build({
        driver: 'memory',
      }),
    ).toThrow(/without config/)
  })

  it('set() replaces a disk and rebuilds disks built on it', async () => {
    const storage = storageFromConfig(
      {
        default: 'local',
        disks: {
          local: { driver: 'memory' },
          sub: { driver: 'scoped', disk: 'local', prefix: 'p' },
        },
      },
      { root: root() },
    )
    const manager = createStorageManager(storage)
    await manager.disk('sub').put('a.txt', 'old')
    const replacement = createMemoryDisk({ name: 'local' })
    manager.set(replacement)
    expect(await manager.disk('sub').exists('a.txt')).toBe(false)
    await manager.disk('sub').put('b.txt', 'new')
    expect(await replacement.exists('p/b.txt')).toBe(true)
    expect(() => manager.set({} as StorageDisk)).toThrow(TypeError)
  })
})

describe('package drivers in a booted Application (framework#204)', () => {
  const app = (filesystems: ConfigFiles[string], drivers: boolean): Application => {
    const basePath = tempFolder()
    class GcsProvider extends ServiceProvider {
      override register(application: Application): void {
        application.make(StorageDriverRegistryToken).extend('gcs', gcsFactory)
      }
    }
    const built = Application.configure({ basePath, env: { ...testEnv, FILESYSTEM_DISK: 'gcs' } })
      .withConfig({
        app: defineConfig((env) => ({
          env: env.string('APP_ENV', 'production'),
          key: env.string('APP_KEY'),
        })),
        filesystems,
      })
      .withProviders(drivers ? [GcsProvider] : [])
      .create()
    built.container.value(LoggerToken, new MemoryLogger())
    built.container.value(ClockToken, createTestClock(NOW))
    return built
  }
  const filesystems = defineConfig((env) => ({
    default: env.string('FILESYSTEM_DISK', 'local'),
    disks: {
      local: { driver: 'local' },
      gcs: { driver: 'gcs', bucket: 'media' },
      videos: { driver: 'scoped', disk: 'gcs', prefix: 'videos' },
    },
  }))

  it('a provider registers the driver; FILESYSTEM_DISK picks it; scoped disks use it', async () => {
    const application = app(filesystems, true)
    await application.boot()
    const manager = application.make(StorageManagerToken)
    expect(manager.defaultDisk).toBe('gcs')
    await manager.disk('videos').put('a.mp4', 'clip')
    expect(await text(await manager.disk('gcs').get('videos/a.mp4'))).toBe('clip')
  })

  it('without the package, boot stops with invalid_filesystems_config naming the fix', async () => {
    const application = app(filesystems, false)
    let code: string | undefined
    let message = ''
    try {
      await application.boot()
      application.make(StorageManagerToken)
    } catch (error) {
      code = isBootError(error) ? error.code : undefined
      message = String((error as Error).message)
    }
    expect(code).toBe('invalid_filesystems_config')
    expect(message).toMatch(/unknown driver "gcs".*node strut add storage/)
  })
})
