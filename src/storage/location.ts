/**
 * Where a disk's files really are, for operations that touch two disks (RFC-0048 §2.3).
 *
 * A scoped disk, a tenant disk, a read-only disk and a `Filesystem` view all reach the files of
 * another disk. `copyTo` / `moveTo` must know when the source and the target are the **same stored
 * file** (`disk.moveTo(disk, key)`, or `local.moveTo(videos, 'videos/a.mp4', 'a.mp4')` where
 * `videos` is scoped to `videos/` on `local`): a copy-then-delete would delete the only copy.
 *
 * Wrappers register here what they sit on; {@link sameLocation} walks both sides down to the base
 * disk and the full key. Internal to the storage module.
 *
 * @module
 */
import type { StorageDisk } from '../contracts/index.ts'

/** A view → the disk it wraps. */
const viewed = new WeakMap<object, StorageDisk>()
/** A wrapper → the disk it stores on, and the prefix it adds. */
const placed = new WeakMap<object, { readonly parent: StorageDisk; readonly prefix: string }>()

/** Record that `view` is the `Filesystem` view of `disk`. */
export function registerView(view: object, disk: StorageDisk): void {
  viewed.set(view, disk)
}

/** Record that `wrapper` stores its keys on `parent`, under `prefix` (`''`: the same keys). */
export function registerPlacement(wrapper: object, parent: StorageDisk, prefix: string): void {
  placed.set(wrapper, { parent, prefix })
}

/** The disk under a view (the disk itself when it isn't one). */
export function underlyingDisk(disk: StorageDisk): StorageDisk {
  return viewed.get(disk) ?? disk
}

/** The base disk and full key `key` on `disk` is stored as. */
export function locate(
  disk: StorageDisk,
  key: string,
): { readonly disk: StorageDisk; readonly key: string } {
  let current = underlyingDisk(disk)
  let full = key
  // Bounded: wrappers are built on existing disks, so the chain is finite; the cap guards a bug.
  for (let depth = 0; depth < 64; depth += 1) {
    const place = placed.get(current)
    if (place === undefined) break
    full = `${place.prefix}${full}`
    current = underlyingDisk(place.parent)
  }
  return { disk: current, key: full }
}

/**
 * Whether `a`/`keyA` and `b`/`keyB` are the same stored file.
 *
 * @example
 * sameLocation(local, 'videos/a.mp4', scopedDisk(local, 'videos'), 'a.mp4') // true
 */
export function sameLocation(a: StorageDisk, keyA: string, b: StorageDisk, keyB: string): boolean {
  const left = locate(a, keyA)
  const right = locate(b, keyB)
  return left.disk === right.disk && left.key === right.key
}
