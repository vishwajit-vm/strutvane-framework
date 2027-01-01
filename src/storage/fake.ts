/**
 * Storage fakes for tests (Laravel's `Storage::fake()` / `Storage::persistentFake()`, RFC-0048 §5):
 * a disk that replaces a configured one in **one app's** manager, with assertions.
 *
 * - `fakeDisk(manager, name)`: a fresh in-memory disk (fast; `path()` is not available).
 * - `persistentFakeDisk(manager, name, basePath)`: a local disk at
 *   `storage/framework/testing/disks/<name>` that is **not** cleared between runs.
 *
 * Both keep the replaced disk's `exposure`, so `isPrivate()` answers as in production. The
 * in-memory fake signs temporary URLs with a random per-fake secret (a link to assert on; no route
 * serves it). The `Storage` facade calls these with the current app's manager and root.
 *
 * @module
 */
import { AssertionError } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { StorageDisk } from '../contracts/index.ts'
import { type Filesystem, filesystem } from './filesystem.ts'
import { createLocalDiskObject } from './local-disk.ts'
import type { StorageManager } from './manager.ts'
import { createMemoryDiskObject } from './memory-disk.ts'

/**
 * A faked disk: a full `Filesystem` plus assertions (all async, since every disk call is).
 *
 * @example
 * const disk = Storage.fake('reports')
 * await disk.assertExists('2027/q1.pdf')
 */
export interface FakeDisk extends Filesystem {
  /** Fail unless every key exists (and, with `content`, holds exactly those bytes). */
  assertExists(keys: string | readonly string[], content?: string | Uint8Array): Promise<void>
  /** Fail if any key exists. */
  assertMissing(keys: string | readonly string[]): Promise<void>
  /** Fail unless `dir` holds exactly `count` files (`recursive`: at every level). */
  assertCount(dir: string, count: number, options?: { readonly recursive?: boolean }): Promise<void>
  /** Fail unless `dir` holds no file at any level. */
  assertDirectoryEmpty(dir: string): Promise<void>
  /** Fail unless the whole disk is empty. */
  assertEmpty(): Promise<void>
}

/** A disk name usable as a folder name (persistent fakes) and in messages. */
const DISK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i

function assertDiskName(name: string): void {
  if (typeof name !== 'string' || !DISK_NAME.test(name))
    throw new TypeError(
      `"${String(name).slice(0, 40)}" is not a disk name a fake can use (letters, digits, "_" and "-").`,
    )
}

const fail = (message: string): never => {
  throw new AssertionError({ message })
}

/** The assertions, over the disk's view. */
function assertionsFor(view: () => Filesystem): Omit<FakeDisk, keyof Filesystem> {
  const list = (keys: string | readonly string[]): readonly string[] =>
    typeof keys === 'string' ? [keys] : keys
  return {
    async assertExists(keys, content) {
      for (const key of list(keys)) {
        if (!(await view().exists(key)))
          fail(`Expected "${key}" to exist on disk "${view().name}".`)
        if (content === undefined) continue
        const want = typeof content === 'string' ? new TextEncoder().encode(content) : content
        const got = new Uint8Array(await new Response(await view().get(key)).arrayBuffer())
        if (Buffer.compare(Buffer.from(got), Buffer.from(want)) !== 0)
          fail(`"${key}" on disk "${view().name}" does not hold the expected content.`)
      }
    },
    async assertMissing(keys) {
      for (const key of list(keys))
        if (await view().exists(key))
          fail(`Expected "${key}" to be missing on disk "${view().name}".`)
    },
    async assertCount(dir, count, options = {}) {
      const found = await view().files(dir, { recursive: options.recursive === true })
      if (found.length !== count)
        fail(
          `Expected ${count} file(s) in "${dir}" on disk "${view().name}", found ${found.length}.`,
        )
    },
    async assertDirectoryEmpty(dir) {
      const found = await view().allFiles(dir)
      if (found.length > 0)
        fail(`Expected "${dir}" on disk "${view().name}" to be empty, found ${found.join(', ')}.`)
    },
    async assertEmpty() {
      const page = await view().list('', { limit: 1 })
      if (page.items.length > 0)
        fail(`Expected disk "${view().name}" to be empty, found "${page.items[0]?.key}".`)
    },
  }
}

/** Build the fake around `raw`, register it in `manager` and return its view. */
function install(manager: StorageManager, raw: StorageDisk): FakeDisk {
  let view: Filesystem | undefined
  const withAssertions: StorageDisk = Object.assign(
    raw,
    assertionsFor(() => {
      view ??= filesystem(withAssertions)
      return view
    }),
  )
  manager.set(withAssertions)
  view = filesystem(withAssertions)
  // The view forwards the assertion members it doesn't define itself.
  return view as FakeDisk
}

/** The exposure of the disk being replaced, if it exists. */
function exposureOf(manager: StorageManager, name: string): 'private' | 'public' | undefined {
  try {
    return manager.disk(name).exposure
  } catch {
    return undefined
  }
}

/**
 * Replace `name` (default: the default disk) in `manager` with a fresh in-memory fake.
 *
 * @example
 * const disk = fakeDisk(app.make(StorageManagerToken), 'reports')
 */
export function fakeDisk(manager: StorageManager, name: string = manager.defaultDisk): FakeDisk {
  assertDiskName(name)
  const exposure = exposureOf(manager, name)
  return install(
    manager,
    createMemoryDiskObject({
      name,
      // Like Laravel's fake: public files get a `/storage/<disk>/…` URL to assert on.
      url: `/storage/${name}`,
      signingSecret: randomBytes(32).toString('base64url'),
      ...(exposure === undefined ? {} : { exposure }),
    }),
  )
}

/**
 * Replace `name` in `manager` with a local fake at `<basePath>/storage/framework/testing/disks/<name>`,
 * kept between runs (Laravel's `persistentFake`).
 *
 * @example
 * const disk = persistentFakeDisk(app.make(StorageManagerToken), 'reports', app.basePath)
 */
export function persistentFakeDisk(
  manager: StorageManager,
  name: string = manager.defaultDisk,
  basePath = '.',
): FakeDisk {
  assertDiskName(name)
  const exposure = exposureOf(manager, name)
  return install(
    manager,
    createLocalDiskObject({
      name,
      root: join(basePath, 'storage', 'framework', 'testing', 'disks', name),
      url: `/storage/${name}`,
      signingSecret: randomBytes(32).toString('base64url'),
      ...(exposure === undefined ? {} : { exposure }),
    }),
  )
}
