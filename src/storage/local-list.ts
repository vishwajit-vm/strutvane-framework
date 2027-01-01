/**
 * Listing keys on a local disk without walking the whole disk (RFC-0029 §5.4).
 *
 * The old `list()` read every folder of the disk on every page, then filtered by prefix and sorted
 * in memory, so one page of a small folder cost as much as the whole tree. This walk:
 * - starts at the prefix's own folder (found by exact name, folder by folder, so a case-insensitive
 *   file system can't answer `Docs/` for `docs/`, and a symlinked folder is never followed);
 * - visits entries in key order, so it can stop after `limit + 1` keys past the cursor;
 * - skips whole folders whose keys all sort at or before the cursor.
 *
 * Keys, order and cursors are exactly the old ones: siblings are compared as their keys would be
 * (a folder `a` as `a/`, since every key inside it starts so), by UTF-16 code unit like
 * `Array.prototype.sort`. A property test compares it with the old implementation.
 *
 * Internal to the local driver (not exported by any entry point).
 *
 * @module
 */
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** What {@link listLocalKeys} returns: at most `limit` keys, and whether more follow. */
export interface LocalKeyPage {
  readonly keys: readonly string[]
  readonly more: boolean
}

/** Options for {@link listLocalKeys}. */
export interface LocalListOptions {
  /** Only keys after this one. Empty or absent: from the start. */
  readonly cursor?: string | undefined
  readonly limit: number
  /** Folder names skipped at every level (the legacy sidecars). */
  readonly skip: ReadonlySet<string>
}

/**
 * The keys under `prefix` (a plain string prefix of the key, as the contract says), sorted, after
 * `cursor`, at most `limit`, plus whether more follow.
 *
 * @example
 * await listLocalKeys('/srv/app/storage/app/private', 'invoices/2026-', { limit: 100, skip })
 */
export async function listLocalKeys(
  root: string,
  prefix: string,
  options: LocalListOptions,
): Promise<LocalKeyPage> {
  const cursor = options.cursor === '' ? undefined : options.cursor
  const slash = prefix.lastIndexOf('/')
  const folders = slash < 0 ? [] : prefix.slice(0, slash).split('/')
  const rest = prefix.slice(slash + 1)
  // Find the prefix's folder by exact name, one level at a time, as the full walk would have.
  let dir = root
  for (const name of folders) {
    if (options.skip.has(name)) return { keys: [], more: false }
    const entry = (await entries(dir)).find((e) => e.name === name)
    if (entry === undefined || !entry.isDirectory()) return { keys: [], more: false }
    dir = join(dir, name)
  }
  const keys: string[] = []
  const wanted = options.limit + 1
  const base = folders.length === 0 ? '' : `${folders.join('/')}/`

  const walk = async (path: string, keyPrefix: string, top: boolean): Promise<void> => {
    const sorted = (await entries(path))
      .filter((e) => (e.isDirectory() ? !options.skip.has(e.name) : e.isFile()))
      .filter((e) => !top || e.name.startsWith(rest))
      .map((e) => ({ entry: e, key: `${keyPrefix}${e.name}${e.isDirectory() ? '/' : ''}` }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const { entry, key } of sorted) {
      if (keys.length >= wanted) return
      if (entry.isDirectory()) {
        // Every key inside starts with `key`: skip the folder when all of them are ≤ the cursor.
        if (cursor !== undefined && cursor > key && !cursor.startsWith(key)) continue
        await walk(join(path, entry.name), key, false)
      } else if (cursor === undefined || key > cursor) keys.push(key)
    }
  }
  await walk(dir, base, true)
  return { keys: keys.slice(0, options.limit), more: keys.length > options.limit }
}

/** A folder's entries; a missing folder has none. */
async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}
