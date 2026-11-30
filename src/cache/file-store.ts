/**
 * The file cache store: one JSON file per key in `storage/framework/cache`, shared by every process
 * of the app on one machine (Laravel's `file` driver).
 *
 * - **Safe names:** a file is named by the SHA-256 of its key, so a key like `../../.env` can never
 *   become a path, and any string is a valid key.
 * - **Atomic writes:** every write is a temporary file renamed over the target (`atomic-write.ts`),
 *   so a reader in another process sees the old entry or the new one, never half of each.
 * - **Atomic `add`, `increment` and locks across processes:** writes run under a per-key lock file
 *   (`file-lock.ts`), so two workers counting the same rate limit never lose an increment, and two
 *   processes never both take one {@link CacheLockStore} lock.
 * - **Tenants:** {@link FileCacheStore.forTenant} keeps a tenant's entries and locks in their own
 *   folder, `t-<first 32 hex of sha256(tenant id)>`. Hashed, so a tenant id never becomes a path
 *   and two ids that differ only in case don't share a folder on a case-insensitive disk.
 * - **Flush removes only cache files** (`<64 hex>.json`), never anything else that happens to be in
 *   a misconfigured folder; locks survive a flush (Laravel's rule: flushing values must not free
 *   a lock someone holds).
 * - **Corrupt or hand-edited files are a miss,** never a crash: entries are parsed with depth
 *   limits, refuse `__proto__`, and must name the key they claim to hold.
 * - **Expired files don't pile up.** Reading an expired entry deletes its file (under the key's
 *   lock, checked again there, so a value written meanwhile survives). And because keys can be
 *   chosen by callers (rate-limit keys carry the client address), writes run a lottery
 *   (`prune-lottery.ts`): about one `put`, `add` or `increment` in 100 also samples up to 400
 *   random entry files of the folder it writes to and deletes up to 100 expired ones. With a
 *   steady stream of new keys that keeps expired files to about as many as live ones, instead of
 *   growing until `cache:prune-stale` runs (which still removes everything expired, locks
 *   included; schedule it daily).
 * - Expiry uses the app's clock, so tests move time instead of sleeping.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Clock } from '../core/clock.ts'
import { parseJsonSafely } from '../security/safe-json.ts'
import { removeFile, writeFileAtomic } from '../support/atomic-write.ts'
import type {
  CacheLockStore,
  CacheStore,
  PrunableCacheStore,
  TenantScopableCacheStore,
} from './contract.ts'
import { type FileLockOptions, withFileLock } from './file-lock.ts'
import { assertStoreKey, assertTenantId } from './keys.ts'
import {
  type CachePruneLottery,
  type ResolvedPruneLottery,
  resolvePruneLottery,
  wonPruneLottery,
} from './prune-lottery.ts'
import { MAX_VALUE_DEPTH } from './serializer.ts'

/**
 * The file store's default folder, relative to the app.
 *
 * @example
 * join(basePath, FILE_CACHE_FOLDER) // '/srv/blog/storage/framework/cache'
 */
export const FILE_CACHE_FOLDER: string = join('storage', 'framework', 'cache')

const ENTRY_FILE = /^[a-f0-9]{64}\.json$/
const TENANT_FOLDER = /^t-[a-f0-9]{32}$/
const LOCK_FOLDER = 'locks'

/** What one cache file holds. */
interface Entry {
  readonly key: string
  readonly value: unknown
  /** Epoch milliseconds, or `null` for "forever". */
  readonly expiresAt: number | null
}

/** What one lock file holds. */
interface LockEntry {
  readonly name: string
  readonly owner: string
  readonly expiresAt: number
}

/**
 * Options for {@link FileCacheStore}.
 *
 * @example
 * const options: FileCacheStoreOptions = { directory: '/srv/blog/storage/framework/cache', clock }
 */
export interface FileCacheStoreOptions {
  /** The folder the entries live in (created on first write). */
  readonly directory: string
  /** The app's clock (`ClockToken`): expiry is computed from it. */
  readonly clock: Clock
  /** Lock timings for cross-process writes. */
  readonly lock?: FileLockOptions
  /** Write-time pruning of expired files. Default: one write in 100 deletes up to 100. */
  readonly pruning?: CachePruneLottery
}

/** How many entry files one lottery prune looks at, per expired file it may delete. */
const SAMPLE_PER_DELETE = 4

/**
 * The file cache store.
 *
 * @example
 * const store = new FileCacheStore({ directory: join(basePath, FILE_CACHE_FOLDER), clock })
 * await store.increment('throttle:login:203.0.113.7', 1, 60) // 1, even across processes
 */
export class FileCacheStore
  implements CacheStore, TenantScopableCacheStore, CacheLockStore, PrunableCacheStore
{
  /** The store's root folder (the global scope). */
  #root: string
  /** This view's folder: the root, or a tenant's sub-folder. */
  readonly #directory: string
  readonly #clock: Clock
  readonly #lock: FileLockOptions
  readonly #pruning: ResolvedPruneLottery
  readonly #pruningOptions: CachePruneLottery | undefined
  #tenant = false

  constructor(options: FileCacheStoreOptions) {
    this.#root = options.directory
    this.#directory = options.directory
    this.#clock = options.clock
    this.#lock = options.lock ?? {}
    this.#pruning = resolvePruneLottery(options.pruning)
    this.#pruningOptions = options.pruning
  }

  /** The folder this store (or tenant view) keeps its entries in. */
  get directory(): string {
    return this.#directory
  }

  /**
   * The same store, scoped to one tenant: entries and locks in the tenant's own folder. Views
   * never nest: a view's `forTenant()` starts again from the store's root.
   *
   * @example
   * await store.forTenant('acme').flush() // only acme's folder
   */
  forTenant(tenantId: string): FileCacheStore {
    assertTenantId(tenantId)
    const view = new FileCacheStore({
      directory: join(this.#root, `t-${sha256(tenantId).slice(0, 32)}`),
      clock: this.#clock,
      lock: this.#lock,
      ...(this.#pruningOptions === undefined ? {} : { pruning: this.#pruningOptions }),
    })
    view.#root = this.#root
    view.#tenant = true
    return view
  }

  async get(key: string): Promise<unknown> {
    return (await this.#read(key))?.value
  }

  async has(key: string): Promise<boolean> {
    return (await this.#read(key)) !== undefined
  }

  async put(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const text = encodeEntry(key, value, this.#expiry(ttlSeconds))
    await this.#locked(key, () => writeFileAtomic(this.#path(key), text, { mode: 0o600 }))
    await this.#maybePrune()
  }

  async add(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const text = encodeEntry(key, value, this.#expiry(ttlSeconds))
    const added = await this.#locked(key, () => {
      if (this.#live(key) !== undefined) return false
      writeFileAtomic(this.#path(key), text, { mode: 0o600 })
      return true
    })
    await this.#maybePrune()
    return added
  }

  async increment(key: string, by = 1, ttlSeconds?: number): Promise<number> {
    const counted = await this.#locked(key, () => {
      const entry = this.#live(key)
      if (entry === undefined || typeof entry.value !== 'number') {
        this.#write(key, by, this.#expiry(ttlSeconds))
        return by
      }
      // Fixed windows: an existing counter keeps its expiry.
      const next = entry.value + by
      this.#write(key, next, entry.expiresAt)
      return next
    })
    await this.#maybePrune()
    return counted
  }

  async ttl(key: string): Promise<number | undefined> {
    const expiresAt = (await this.#read(key))?.expiresAt
    if (expiresAt === undefined || expiresAt === null) return undefined
    return Math.max(0, Math.ceil((expiresAt - this.#clock.now()) / 1000))
  }

  async forget(key: string): Promise<boolean> {
    return this.#locked(key, () => {
      const existed = this.#live(key) !== undefined
      return removeFile(this.#path(key)) && existed
    })
  }

  /** The global store: every entry, every tenant's included. A tenant view: that tenant's only. */
  async flush(): Promise<void> {
    for (const folder of this.#entryFolders())
      for (const name of list(folder)) if (ENTRY_FILE.test(name)) removeFile(join(folder, name))
  }

  /**
   * Delete expired entries and expired (or unreadable) locks, each under its key's lock and
   * checked again there, so a value written meanwhile is never lost.
   *
   * @example
   * await store.pruneStale() // 3
   */
  async pruneStale(): Promise<number> {
    let removed = 0
    for (const folder of this.#entryFolders()) {
      for (const name of list(folder)) {
        if (!ENTRY_FILE.test(name)) continue
        const path = join(folder, name)
        if (!this.#isStaleEntry(path)) continue
        await withFileLock(
          `${path}.lock`,
          () => {
            if (this.#isStaleEntry(path) && removeFile(path)) removed++
          },
          this.#lock,
        )
      }
      const locks = join(folder, LOCK_FOLDER)
      for (const name of list(locks)) {
        if (!ENTRY_FILE.test(name)) continue
        const path = join(locks, name)
        await withFileLock(
          `${path}.lock`,
          () => {
            const lock = readLock(path)
            if (lock !== 'corrupt' && lock !== undefined && lock.expiresAt > this.#clock.now())
              return
            if (removeFile(path)) removed++
          },
          this.#lock,
        )
      }
    }
    return removed
  }

  async acquireLock(name: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const path = this.#lockPath(name)
    return withFileLock(
      `${path}.lock`,
      () => {
        if (this.#heldLock(path, name) !== undefined) return false
        const lock: LockEntry = { name, owner, expiresAt: this.#clock.now() + ttlSeconds * 1000 }
        writeFileAtomic(path, JSON.stringify(lock), { mode: 0o600 })
        return true
      },
      this.#lock,
    )
  }

  async releaseLock(name: string, owner: string): Promise<boolean> {
    const path = this.#lockPath(name)
    return withFileLock(
      `${path}.lock`,
      () => this.#heldLock(path, name)?.owner === owner && removeFile(path),
      this.#lock,
    )
  }

  async forceReleaseLock(name: string): Promise<void> {
    const path = this.#lockPath(name)
    await withFileLock(`${path}.lock`, () => removeFile(path), this.#lock)
  }

  async lockOwner(name: string): Promise<string | undefined> {
    return this.#heldLock(this.#lockPath(name), name)?.owner
  }

  /** The folders whose entry files this view flushes and prunes. */
  #entryFolders(): string[] {
    if (this.#tenant) return [this.#directory]
    return [
      this.#root,
      ...list(this.#root)
        .filter((name) => TENANT_FOLDER.test(name))
        .map((name) => join(this.#root, name)),
    ]
  }

  #isStaleEntry(path: string): boolean {
    if (!existsSync(path)) return false
    const entry = readEntry(path)
    // Unreadable or corrupt files are dead weight: prune them too.
    if (entry === undefined) return true
    return entry.expiresAt !== null && entry.expiresAt <= this.#clock.now()
  }

  /** The live lock at `path`, or `undefined` when free, expired or unreadable. */
  #heldLock(path: string, name: string): LockEntry | undefined {
    const lock = readLock(path)
    if (lock === undefined || lock === 'corrupt' || lock.name !== name) return undefined
    return lock.expiresAt > this.#clock.now() ? lock : undefined
  }

  /**
   * The live entry for `key` (a read outside the key lock). An expired file is deleted on the way,
   * under the key's lock and only if it is still expired there, so a value another process wrote
   * in the meantime is never lost.
   */
  async #read(key: string): Promise<Entry | undefined> {
    const path = this.#path(key)
    const entry = readEntry(path)
    if (entry === undefined || entry.key !== key) return undefined
    if (entry.expiresAt === null || entry.expiresAt > this.#clock.now()) return entry
    await this.#locked(key, () => {
      if (this.#isExpiredEntry(path)) removeFile(path)
    })
    return undefined
  }

  /**
   * When this write wins the lottery, sample random entry files of this view's folder and delete
   * up to `limit` expired ones, each under its own key lock (never the writer's: the write's lock
   * is released first, so two writers can't wait on each other). Best effort: a failure is left to
   * the next win or to `cache:prune-stale`.
   */
  async #maybePrune(): Promise<void> {
    if (!wonPruneLottery(this.#pruning)) return
    const { limit, random } = this.#pruning
    try {
      const names = list(this.#directory).filter((name) => ENTRY_FILE.test(name))
      const sample = Math.min(names.length, limit * SAMPLE_PER_DELETE)
      let removed = 0
      for (let index = 0; index < sample && removed < limit; index++) {
        // A partial Fisher-Yates shuffle: each name is looked at once, in random order, so the
        // same live files at the start of the folder aren't the only ones ever checked.
        const pick = index + Math.floor(random() * (names.length - index))
        const name = names[pick]
        const current = names[index]
        if (name === undefined || current === undefined) break
        names[pick] = current
        names[index] = name
        const path = join(this.#directory, name)
        if (!this.#isExpiredEntry(path)) continue
        const deleted = await withFileLock(
          `${path}.lock`,
          () => this.#isExpiredEntry(path) && removeFile(path),
          this.#lock,
        )
        if (deleted) removed++
      }
    } catch {
      // Best effort (see above): never fail a write that already succeeded.
    }
  }

  /** Whether `path` holds a readable entry whose expiry has passed (corrupt files: no). */
  #isExpiredEntry(path: string): boolean {
    const entry = readEntry(path)
    return entry !== undefined && entry.expiresAt !== null && entry.expiresAt <= this.#clock.now()
  }

  /** The entry for `key` when present, well-formed and not expired (no clean-up: lock holders). */
  #live(key: string): Entry | undefined {
    const entry = readEntry(this.#path(key))
    if (entry === undefined || entry.key !== key) return undefined
    if (entry.expiresAt !== null && entry.expiresAt <= this.#clock.now()) return undefined
    return entry
  }

  #write(key: string, value: unknown, expiresAt: number | null): void {
    writeFileAtomic(this.#path(key), encodeEntry(key, value, expiresAt), { mode: 0o600 })
  }

  #expiry(ttlSeconds: number | undefined): number | null {
    return ttlSeconds === undefined ? null : this.#clock.now() + ttlSeconds * 1000
  }

  #locked<TResult>(key: string, work: () => TResult): Promise<TResult> {
    return withFileLock(`${this.#path(key)}.lock`, work, this.#lock)
  }

  #path(key: string): string {
    assertStoreKey(key)
    return join(this.#directory, `${sha256(key)}.json`)
  }

  #lockPath(name: string): string {
    assertStoreKey(name)
    return join(this.#directory, LOCK_FOLDER, `${sha256(name)}.json`)
  }
}

/** Serialise an entry (outside the lock: a value that can't be stored fails before any I/O). */
function encodeEntry(key: string, value: unknown, expiresAt: number | null): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol')
    throw new TypeError(
      'Cache values must be JSON-serialisable (not undefined, a function or a symbol).',
    )
  const entry: Entry = { key, value, expiresAt }
  return JSON.stringify(entry)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The names in a folder, or none when it doesn't exist. */
function list(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/** Read and check one entry file; `undefined` when missing or not a well-formed entry. */
function readEntry(path: string): Entry | undefined {
  const value = readJson(path)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  const raw = entry['expiresAt']
  const expiresAt = typeof raw === 'number' ? raw : raw === null ? null : undefined
  const key = entry['key']
  if (typeof key !== 'string' || !('value' in entry) || expiresAt === undefined) return undefined
  return { key, value: entry['value'], expiresAt }
}

/** A lock file's content; `'corrupt'` when present but unreadable. */
function readLock(path: string): LockEntry | 'corrupt' | undefined {
  if (!existsSync(path)) return undefined
  const value = readJson(path)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'corrupt'
  const { name, owner, expiresAt } = value as Record<string, unknown>
  if (typeof name !== 'string' || typeof owner !== 'string' || typeof expiresAt !== 'number')
    return 'corrupt'
  return { name, owner, expiresAt }
}

function readJson(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    // One level more than a value may have: the entry around it.
    return parseJsonSafely(text, {
      maxDepth: MAX_VALUE_DEPTH + 1,
      maxKeys: Number.MAX_SAFE_INTEGER,
    })
  } catch {
    return undefined
  }
}
