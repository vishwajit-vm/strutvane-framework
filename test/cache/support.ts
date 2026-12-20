/**
 * Shared set-up for the cache suites: every store under test (memory, file, and the database
 * store on SQLite, PGlite, PostgreSQL, MySQL and MariaDB), each built the way an app builds it.
 * Database tables come from the migration `node strut cache:table` writes, applied by the v2
 * migrator, so the suites test the real schema (MEDIUMTEXT, binary token collation, indexes).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CacheLockStore, CacheStore, PrunableCacheStore } from '../../src/cache/contract.ts'
import { DatabaseCacheStore } from '../../src/cache/database-store.ts'
import { FileCacheStore } from '../../src/cache/file-store.ts'
import type { CachePruneLottery } from '../../src/cache/prune-lottery.ts'
import { cacheTablesMigration } from '../../src/cache/tables.ts'
import type { TestClock } from '../../src/core/clock.ts'
import type { Connection } from '../../src/database/db/connection.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { migrate } from '../../src/migrations/runner.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir.ts'
import { ENGINES, type OpenDatabase } from '../migrations/v2/engines.ts'

const ROOT = join(import.meta.dirname, '..', '..')

/** A store with every optional capability the built-in stores have. */
export interface FullStore extends CacheStore, CacheLockStore, PrunableCacheStore {
  forTenant(tenantId: string): FullStore
}

/** One store kind under test. */
export interface StoreKind {
  readonly name: string
  /** Why it is skipped, if it is. */
  readonly skipped: string | undefined
  /** Whether the store is shared between processes (file, database). */
  readonly shared: boolean
  /**
   * A fresh, empty store on the given clock; `close` cleans up. Write-time pruning is off unless
   * `pruning` is given, so suites that count rows or files stay deterministic.
   */
  open(clock: TestClock, options?: OpenOptions): Promise<OpenStore>
}

/** How to open a store under test. */
export interface OpenOptions {
  /** The write-time prune lottery (file and database stores). Default: off. */
  readonly pruning?: CachePruneLottery
}

const NO_PRUNING: CachePruneLottery = { odds: 0 }

/** An open store. */
export interface OpenStore {
  readonly store: FullStore
  /** A second store object on the same data (another process's view), when the kind has one. */
  readonly again: (() => FullStore) | undefined
  /** The database connection, for database stores. */
  readonly connection: Connection | undefined
  close(): Promise<void>
}

/**
 * A temporary folder, removed by `cleanup`, and in any case after the test file (a test that
 * fails before `cleanup`, or a folder Windows still holds then, no longer leaks).
 */
export function tempFolder(prefix: string): { readonly path: string; cleanup(): void } {
  const path = makeTempDir(prefix)
  return {
    path,
    cleanup: () => {
      removeTempDir(path)
    },
  }
}

/**
 * Create the cache tables with the generated migration on `connection` (its package import
 * pointed at this checkout's source).
 */
export async function createCacheTables(connection: Connection): Promise<void> {
  const folder = makeTempDir('strut-cache-migration-')
  try {
    mkdirSync(folder, { recursive: true })
    const source = cacheTablesMigration().replace(
      "'@strutvane/framework/schema'",
      `'${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'`,
    )
    writeFileSync(join(folder, '2026_11_29_000000_create_cache_tables.ts'), source)
    const replay = replayMigrations(await loadMigrations(discoverMigrations(folder)))
    await migrate(connection, replay)
  } finally {
    removeTempDir(folder)
  }
}

const memory: StoreKind = {
  name: 'memory',
  skipped: undefined,
  shared: false,
  open: async (clock) => ({
    store: new MemoryCacheStore({ clock }),
    again: undefined,
    connection: undefined,
    close: async () => undefined,
  }),
}

const file: StoreKind = {
  name: 'file',
  skipped: undefined,
  shared: true,
  open: async (clock, options) => {
    const folder = tempFolder('strut-cache-file-')
    const pruning = options?.pruning ?? NO_PRUNING
    const make = (): FileCacheStore =>
      new FileCacheStore({ directory: folder.path, clock, pruning })
    return {
      store: make(),
      again: make,
      connection: undefined,
      close: async () => folder.cleanup(),
    }
  },
}

function databaseKind(engine: (typeof ENGINES)[number]): StoreKind {
  return {
    name: `database (${engine.name})`,
    skipped: engine.skipped,
    shared: true,
    open: async (clock, options) => {
      const pruning = options?.pruning ?? NO_PRUNING
      const db: OpenDatabase = await engine.open()
      try {
        await createCacheTables(db.connection)
      } catch (error) {
        await db.close()
        throw error
      }
      const second = db.second
      return {
        store: new DatabaseCacheStore({ connection: db.connection, clock, pruning }),
        again:
          second === undefined
            ? () => new DatabaseCacheStore({ connection: db.connection, clock, pruning })
            : () => new DatabaseCacheStore({ connection: second(), clock, pruning }),
        connection: db.connection,
        close: () => db.close(),
      }
    },
  }
}

/** Every store kind: memory, file, then the database store on every engine. */
export const STORE_KINDS: readonly StoreKind[] = [memory, file, ...ENGINES.map(databaseKind)]

/** The describe title, with the skip reason when there is one. */
export function kindTitle(kind: StoreKind): string {
  return kind.skipped === undefined ? kind.name : `${kind.name} (skipped: ${kind.skipped})`
}

/** A real UUID-shaped tenant id (the ORM's `runWithTenant` wants UUIDs). */
export const TENANT_A = '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b'
/** Another tenant. */
export const TENANT_B = '0190a6c2-7f3e-7b51-9f0e-aaaaaaaaaaaa'
