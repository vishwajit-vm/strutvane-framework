// Type-level tests for RFC-0048: disks from the framework are `Filesystem`s, the new contract
// members stay optional (an add-on disk without them still type-checks), and misuse fails.
import { describe, expectTypeOf, test } from 'vitest'
import type { StorageDisk, StoredFile, TemporaryUrlOptions } from '../../../src/contracts/index.ts'
import { Storage } from '../../../src/facades/storage.ts'
import type { StorageDriverFactory } from '../../../src/storage/drivers.ts'
import type { FakeDisk } from '../../../src/storage/fake.ts'
import type { Filesystem } from '../../../src/storage/filesystem.ts'
import { filesystem } from '../../../src/storage/filesystem.ts'
import { createLocalDisk } from '../../../src/storage/local-disk.ts'
import type { StorageManager } from '../../../src/storage/manager.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'

declare const manager: StorageManager

describe('Filesystem', () => {
  test('framework disks and manager disks are Filesystems', () => {
    expectTypeOf(createMemoryDisk()).toEqualTypeOf<Filesystem>()
    expectTypeOf(createLocalDisk({ root: 'x' })).toEqualTypeOf<Filesystem>()
    expectTypeOf(manager.disk('s3')).toEqualTypeOf<Filesystem>()
    expectTypeOf(manager.forTenant('t')).toEqualTypeOf<Filesystem>()
    expectTypeOf(Storage.fake()).toEqualTypeOf<FakeDisk>()
    expectTypeOf<FakeDisk>().toExtend<Filesystem>()
    expectTypeOf<Filesystem>().toExtend<StorageDisk>()
  })

  test('a disk with only the required members is still a StorageDisk', () => {
    const minimal: StorageDisk = {
      name: 'x',
      put: async () => ({}) as StoredFile,
      get: async () => new ReadableStream(),
      exists: async () => true,
      stat: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ items: [] }),
      url: async () => '',
      temporaryUrl: async () => '',
    }
    expectTypeOf(filesystem(minimal).copy).returns.toEqualTypeOf<Promise<StoredFile>>()
  })

  test('operations are typed and misuse fails to compile', async () => {
    const disk = createMemoryDisk()
    expectTypeOf(await disk.files()).toEqualTypeOf<readonly string[]>()
    expectTypeOf(await disk.json('a.json')).toEqualTypeOf<unknown>()
    expectTypeOf(disk.path('a')).toEqualTypeOf<string>()
    // @ts-expect-error visibility is public or private
    void disk.setVisibility('a', 'world')
    // @ts-expect-error copyTo needs a target disk
    void disk.copyTo('a.txt', 'b.txt')
    // @ts-expect-error there is no expiresIn option (it is expiresInSeconds)
    const bad: TemporaryUrlOptions = { expiresIn: 60 }
    void bad
  })

  test('driver factories return a disk', () => {
    const ok: StorageDriverFactory = (_settings, context) =>
      createMemoryDisk({ name: context.name })
    void ok
    // @ts-expect-error a factory must return a StorageDisk, not a promise
    const bad: StorageDriverFactory = async () => createMemoryDisk()
    void bad
  })
})
