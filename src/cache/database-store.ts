/**
 * The database cache store (Laravel's `database` driver): entries in a `cache` table and locks in
 * `cache_locks`, created by `node strut cache:table`. Works on SQLite, PostgreSQL, MySQL and
 * MariaDB, so an app gets a cache shared by every process and server without running Redis.
 *
 * **Keys are digests.** The primary key is the SHA-256 (hex) of the scope and the key, never the
 * key itself:
 * - MySQL's default collations fold case and accents (`'Stats' = 'stats'`), so a raw key column
 *   would let one key read or overwrite another; lowercase hex has nothing to fold;
 * - any key (up to the 1 KiB the repository allows, any characters) fits a `VARCHAR(64)`;
 * - keys (which may hold an e-mail or a search) are not readable in the table.
 *
 * **Tenants:** {@link DatabaseCacheStore.forTenant} writes a `scope` column (the SHA-256 of the
 * tenant id, again to dodge case folding) and mixes the tenant into every digest, so tenant A's key
 * `x` and tenant B's key `x` are different rows, and a tenant's `flush()` deletes `WHERE scope = ?`
 * only.
 *
 * **Atomicity without table locks:**
 * - `add` and lock acquisition insert (`ON CONFLICT DO NOTHING` on PostgreSQL and SQLite; a plain
 *   `INSERT` whose duplicate-key error is caught on MySQL and MariaDB), then take over an *expired*
 *   row with a conditional `UPDATE … WHERE expiration <= now`. Only one writer's update can match.
 * - `increment` is compare-and-set: read, compute, `UPDATE … WHERE value = old AND expiration = old`,
 *   retry on a miss. Counts are exact under any number of concurrent writers.
 * - releasing a lock is `DELETE … WHERE owner_token = ?`: a lock that expired and was taken by
 *   someone else is never deleted by its previous owner. The column is named `*_token` so MySQL and
 *   MariaDB compare it byte for byte (the schema builder's binary collation for token columns).
 *
 * **Transactions:** statements run on the connection like any query, so inside
 * `transaction(…)` on the same connection they commit or roll back with it. Take locks before
 * opening a transaction (a lock row inserted inside one isn't visible to others until commit).
 *
 * **Expired rows are pruned while writing** (`prune-lottery.ts`): about one `put`, `add` or
 * `increment` in 100 also deletes up to 100 expired rows (entries, then locks) of the whole table,
 * so keys chosen by callers (rate limits) can't grow it without bound between two
 * `cache:prune-stale` runs. Never inside a transaction: the prune would hold row locks for the rest
 * of the caller's transaction, and a failed statement would abort a PostgreSQL transaction.
 *
 * **No row-level security.** One table holds every tenant's entries, kept apart by the `scope`
 * column and tenant-salted key digests, both applied by this class. The table has no `tenant_id`
 * column and no RLS policy (it is created `global`), so the database itself does not stop a query
 * that ignores the scope: code holding the connection (raw SQL included) can read every tenant's
 * cached values. Cache per-tenant data here only if any of the app's own code may see it, and keep
 * highly sensitive per-tenant values out of this store until a database-enforced option ships (a
 * decision is pending; see the README).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { Clock } from '../core/clock.ts'
import { StrutvaneError } from '../core/errors/errors.ts'
import type { Connection } from '../database/db/connection.ts'
import type { QueryResult } from '../database/db/driver.ts'
import { type SqlFragment, sql } from '../database/sql/fragment.ts'
import { isMysqlFamily } from '../database/sql/grammar.ts'
import type {
  CacheLockStore,
  CacheStore,
  PrunableCacheStore,
  TenantScopableCacheStore,
} from './contract.ts'
import { assertStoreKey, assertTenantId } from './keys.ts'
import {
  type CachePruneLottery,
  type ResolvedPruneLottery,
  resolvePruneLottery,
  wonPruneLottery,
} from './prune-lottery.ts'
import { decodeCacheValue } from './serializer.ts'

/**
 * The default table names (`node strut cache:table`).
 *
 * @example
 * DEFAULT_CACHE_TABLES.entries // 'cache'
 */
export const DEFAULT_CACHE_TABLES: { readonly entries: string; readonly locks: string } =
  Object.freeze({ entries: 'cache', locks: 'cache_locks' })

/** How often one statement is retried after a deadlock or lock timeout. */
const TRANSIENT_ATTEMPTS = 8

/** How many compare-and-set rounds `increment` tries before giving up with a 503. */
const CAS_ATTEMPTS = 200

/**
 * Options for {@link DatabaseCacheStore}.
 *
 * @example
 * new DatabaseCacheStore({ connection: () => app.make(DatabaseConnectionToken), clock })
 */
export interface DatabaseCacheStoreOptions {
  /** The connection, or how to get it (resolved on first use, so boot opens nothing). */
  readonly connection: Connection | (() => Connection)
  /** The app's clock (expiry). */
  readonly clock: Clock
  /** The entries table. Default `cache`. */
  readonly table?: string
  /** The locks table. Default `cache_locks`. */
  readonly lockTable?: string
  /** Write-time pruning of expired rows. Default: one write in 100 deletes up to 100. */
  readonly pruning?: CachePruneLottery
}

/**
 * The database cache store.
 *
 * @example
 * const store = new DatabaseCacheStore({ connection, clock })
 * await store.put('stats', { posts: 3 }, 60)
 * await store.forTenant('acme').flush() // acme's rows only
 */
export class DatabaseCacheStore
  implements CacheStore, TenantScopableCacheStore, CacheLockStore, PrunableCacheStore
{
  readonly #connection: () => Connection
  readonly #clock: Clock
  readonly #table: string
  readonly #lockTable: string
  readonly #pruning: ResolvedPruneLottery
  /** What this store was built from (a tenant view is built from the same). */
  readonly #options: DatabaseCacheStoreOptions
  /** `''` for the global scope; the tenant id for a tenant view. */
  #tenant = ''
  /** The `scope` column: `''` globally, the SHA-256 of the tenant id for a tenant. */
  #scope = ''

  constructor(options: DatabaseCacheStoreOptions) {
    const connection = options.connection
    this.#connection = typeof connection === 'function' ? connection : () => connection
    this.#clock = options.clock
    this.#table = options.table ?? DEFAULT_CACHE_TABLES.entries
    this.#lockTable = options.lockTable ?? DEFAULT_CACHE_TABLES.locks
    this.#pruning = resolvePruneLottery(options.pruning)
    this.#options = options
    // Refuse a bad table name at construction, not on the first query.
    sql.id(this.#table)
    sql.id(this.#lockTable)
  }

  /**
   * The same tables, scoped to one tenant.
   *
   * @example
   * await store.forTenant('acme').put('dashboard', data, 60)
   */
  forTenant(tenantId: string): DatabaseCacheStore {
    assertTenantId(tenantId)
    const view = new DatabaseCacheStore({ ...this.#options, connection: this.#connection })
    view.#tenant = tenantId
    view.#scope = sha256(`tenant\n${tenantId}`)
    return view
  }

  async get(key: string): Promise<unknown> {
    const row = await this.#row(key)
    return row === undefined ? undefined : decodeCacheValue(row.value)
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  async put(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const text = encode(value)
    const db = this.#connection()
    const t = sql.id(this.#table)
    const [k, scope, v, exp] = [
      sql.id('key'),
      sql.id('scope'),
      sql.id('value'),
      sql.id('expiration'),
    ]
    const row = sql`(${this.#digest(key)}, ${this.#scope}, ${text}, ${this.#expiry(ttlSeconds)})`
    await this.#run(
      db,
      isMysqlFamily(db.grammar.dialect)
        ? sql`INSERT INTO ${t} (${k}, ${scope}, ${v}, ${exp}) VALUES ${row} ON DUPLICATE KEY UPDATE ${v} = VALUES(${v}), ${exp} = VALUES(${exp})`
        : sql`INSERT INTO ${t} (${k}, ${scope}, ${v}, ${exp}) VALUES ${row} ON CONFLICT (${k}) DO UPDATE SET ${v} = excluded.${v}, ${exp} = excluded.${exp}`,
    )
    await this.#maybePrune()
  }

  async add(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const text = encode(value)
    const expiration = this.#expiry(ttlSeconds)
    const digest = this.#digest(key)
    await this.#maybePrune()
    if (await this.#insert(this.#table, ['value', text], digest, expiration)) return true
    // Taken: only an expired row may be replaced, and only by one writer.
    const now = this.#clock.now()
    const result = await this.#run(
      this.#connection(),
      sql`UPDATE ${sql.id(this.#table)} SET ${sql.id('value')} = ${text}, ${sql.id('expiration')} = ${expiration} WHERE ${sql.id('key')} = ${digest} AND ${sql.id('expiration')} IS NOT NULL AND ${sql.id('expiration')} <= ${now}`,
    )
    return result.rowsAffected === 1
  }

  async increment(key: string, by = 1, ttlSeconds?: number): Promise<number> {
    const digest = this.#digest(key)
    const db = this.#connection()
    const t = sql.id(this.#table)
    await this.#maybePrune()
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const current = await this.#rawRow(digest)
      const now = this.#clock.now()
      const live =
        current !== undefined && (current.expiration === null || current.expiration > now)
      const value = live ? decodeCacheValue(current.value) : undefined
      if (current === undefined) {
        // Missing: start at `by` (a concurrent creator makes this insert fail; then retry).
        if (
          await this.#insert(this.#table, ['value', encode(by)], digest, this.#expiry(ttlSeconds))
        )
          return by
        continue
      }
      // An expired or non-numeric value restarts at `by` with a fresh expiry; a live counter
      // keeps its expiry (fixed windows).
      const restart = typeof value !== 'number'
      const next = restart ? by : value + by
      const expiration = restart ? this.#expiry(ttlSeconds) : current.expiration
      const result = await this.#run(
        db,
        sql`UPDATE ${t} SET ${sql.id('value')} = ${encode(next)}, ${sql.id('expiration')} = ${expiration} WHERE ${sql.id('key')} = ${digest} AND ${sql.id('value')} = ${current.value} AND ${sameExpiration(current.expiration)}`,
      )
      if (result.rowsAffected === 1) return next
      await pause(attempt)
    }
    throw new StrutvaneError('cache_unavailable', { status: 503 })
  }

  async ttl(key: string): Promise<number | undefined> {
    const row = await this.#row(key)
    if (row === undefined || row.expiration === null) return undefined
    return Math.max(0, Math.ceil((row.expiration - this.#clock.now()) / 1000))
  }

  async forget(key: string): Promise<boolean> {
    const db = this.#connection()
    const digest = this.#digest(key)
    const now = this.#clock.now()
    const t = sql.id(this.#table)
    const live = await this.#run(
      db,
      sql`DELETE FROM ${t} WHERE ${sql.id('key')} = ${digest} AND (${sql.id('expiration')} IS NULL OR ${sql.id('expiration')} > ${now})`,
    )
    if (live.rowsAffected > 0) return true
    // An expired leftover goes too, but it wasn't "there".
    await this.#run(db, sql`DELETE FROM ${t} WHERE ${sql.id('key')} = ${digest}`)
    return false
  }

  /** The global store: every row, every tenant's included. A tenant view: that tenant's rows. */
  async flush(): Promise<void> {
    const t = sql.id(this.#table)
    await this.#run(
      this.#connection(),
      this.#tenant === ''
        ? sql`DELETE FROM ${t}`
        : sql`DELETE FROM ${t} WHERE ${sql.id('scope')} = ${this.#scope}`,
    )
  }

  async pruneStale(): Promise<number> {
    const db = this.#connection()
    const now = this.#clock.now()
    // A tenant view prunes its own rows; the global store prunes every scope.
    const scoped: SqlFragment =
      this.#tenant === '' ? sql`` : sql` AND ${sql.id('scope')} = ${this.#scope}`
    const entries = await this.#run(
      db,
      sql`DELETE FROM ${sql.id(this.#table)} WHERE ${sql.id('expiration')} IS NOT NULL AND ${sql.id('expiration')} <= ${now}${scoped}`,
    )
    const locks = await this.#run(
      db,
      sql`DELETE FROM ${sql.id(this.#lockTable)} WHERE ${sql.id('expiration')} <= ${now}${scoped}`,
    )
    return entries.rowsAffected + locks.rowsAffected
  }

  async acquireLock(name: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const digest = this.#digest(name)
    const now = this.#clock.now()
    // A whole number of milliseconds (the column is BIGINT; PostgreSQL refuses a fraction), rounded
    // up so a lock never lives shorter than asked.
    const expiration = Math.ceil(now + ttlSeconds * 1000)
    if (await this.#insert(this.#lockTable, ['owner_token', owner], digest, expiration)) return true
    const result = await this.#run(
      this.#connection(),
      sql`UPDATE ${sql.id(this.#lockTable)} SET ${sql.id('owner_token')} = ${owner}, ${sql.id('expiration')} = ${expiration} WHERE ${sql.id('key')} = ${digest} AND ${sql.id('expiration')} <= ${now}`,
    )
    return result.rowsAffected === 1
  }

  async releaseLock(name: string, owner: string): Promise<boolean> {
    const result = await this.#run(
      this.#connection(),
      sql`DELETE FROM ${sql.id(this.#lockTable)} WHERE ${sql.id('key')} = ${this.#digest(name)} AND ${sql.id('owner_token')} = ${owner}`,
    )
    return result.rowsAffected === 1
  }

  async forceReleaseLock(name: string): Promise<void> {
    await this.#run(
      this.#connection(),
      sql`DELETE FROM ${sql.id(this.#lockTable)} WHERE ${sql.id('key')} = ${this.#digest(name)}`,
    )
  }

  async lockOwner(name: string): Promise<string | undefined> {
    const { rows } = await this.#run(
      this.#connection(),
      sql`SELECT ${sql.id('owner_token')}, ${sql.id('expiration')} FROM ${sql.id(this.#lockTable)} WHERE ${sql.id('key')} = ${this.#digest(name)}`,
    )
    const row = rows[0]
    if (row === undefined) return undefined
    const owner = row['owner_token']
    const expiration = toNumber(row['expiration'])
    if (typeof owner !== 'string' || expiration === null || expiration <= this.#clock.now())
      return undefined
    return owner
  }

  /**
   * Insert a fresh row; `false` when the key exists. PostgreSQL and SQLite skip the conflict in
   * SQL (an error would abort a surrounding PostgreSQL transaction); MySQL and MariaDB report a
   * duplicate key, which is caught (their errors never abort a transaction).
   */
  async #insert(
    table: string,
    [column, value]: readonly [string, string],
    digest: string,
    expiration: number | null,
  ): Promise<boolean> {
    const db = this.#connection()
    const t = sql.id(table)
    const columns = sql`${sql.id('key')}, ${sql.id('scope')}, ${sql.id(column)}, ${sql.id('expiration')}`
    const row = sql`(${digest}, ${this.#scope}, ${value}, ${expiration})`
    if (!isMysqlFamily(db.grammar.dialect)) {
      const result = await this.#run(
        db,
        sql`INSERT INTO ${t} (${columns}) VALUES ${row} ON CONFLICT (${sql.id('key')}) DO NOTHING`,
      )
      return result.rowsAffected === 1
    }
    try {
      await this.#run(db, sql`INSERT INTO ${t} (${columns}) VALUES ${row}`)
      return true
    } catch (error) {
      if (db.grammar.isUniqueViolation(error)) return false
      throw error
    }
  }

  /** The live row for `key`; an expired one is deleted on the way (only if still expired). */
  async #row(key: string): Promise<{ value: string; expiration: number | null } | undefined> {
    const digest = this.#digest(key)
    const row = await this.#rawRow(digest)
    if (row === undefined) return undefined
    const now = this.#clock.now()
    if (row.expiration !== null && row.expiration <= now) {
      await this.#run(
        this.#connection(),
        sql`DELETE FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} = ${digest} AND ${sql.id('expiration')} IS NOT NULL AND ${sql.id('expiration')} <= ${now}`,
      )
      return undefined
    }
    return row
  }

  async #rawRow(digest: string): Promise<{ value: string; expiration: number | null } | undefined> {
    const { rows } = await this.#run(
      this.#connection(),
      sql`SELECT ${sql.id('value')}, ${sql.id('expiration')} FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} = ${digest}`,
    )
    const row = rows[0]
    if (row === undefined) return undefined
    const value = row['value']
    if (typeof value !== 'string') return undefined
    return { value, expiration: toNumber(row['expiration']) }
  }

  /**
   * Run one statement, retrying a deadlock or lock-wait timeout. MySQL and MariaDB report a
   * deadlock when concurrent inserts of one key meet a delete (next-key locks); PostgreSQL can too.
   * Every statement here is a single atomic step that the engine rolled back, so running it again
   * is safe. Inside a transaction the engine rolled back the whole transaction, so the error goes
   * up unchanged.
   */
  async #run(db: Connection, fragment: SqlFragment): Promise<QueryResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.run(fragment)
      } catch (error) {
        if (attempt >= TRANSIENT_ATTEMPTS || db.inTransaction() || !isTransient(error)) throw error
        await pause(attempt)
      }
    }
  }

  /**
   * When this write wins the lottery, delete up to `limit` expired rows of the whole table (entries
   * first, then locks). Best effort: the caller's write is what matters, so a failed prune is left
   * to the next win or to `cache:prune-stale`, which reports its errors. Skipped inside a
   * transaction (it would hold row locks until the caller commits, and a failed statement would
   * abort a PostgreSQL transaction).
   */
  async #maybePrune(): Promise<void> {
    if (!wonPruneLottery(this.#pruning)) return
    const db = this.#connection()
    if (db.inTransaction()) return
    try {
      const removed = await this.#pruneSome(db, this.#table, this.#pruning.limit)
      if (removed < this.#pruning.limit)
        await this.#pruneSome(db, this.#lockTable, this.#pruning.limit - removed)
    } catch {
      // Best effort (see above): never fail a write that already succeeded.
    }
  }

  /**
   * Delete at most `limit` expired rows of `table` (served by the `expiration` index). MySQL and
   * MariaDB have `DELETE … LIMIT`; PostgreSQL and SQLite delete through a limited sub-select. The
   * outer `expiration <= now` is checked again on the row being deleted, so a row rewritten in the
   * meantime (a fresh `put`) is never removed.
   */
  async #pruneSome(db: Connection, table: string, limit: number): Promise<number> {
    const t = sql.id(table)
    const exp = sql.id('expiration')
    const expired = sql`${exp} IS NOT NULL AND ${exp} <= ${this.#clock.now()}`
    const result = await this.#run(
      db,
      isMysqlFamily(db.grammar.dialect)
        ? sql`DELETE FROM ${t} WHERE ${expired} LIMIT ${limit}`
        : sql`DELETE FROM ${t} WHERE ${expired} AND ${sql.id('key')} IN (SELECT ${sql.id('key')} FROM ${t} WHERE ${expired} LIMIT ${limit})`,
    )
    return result.rowsAffected
  }

  /** The primary key: one digest per (scope, key), never the key itself. */
  #digest(key: string): string {
    assertStoreKey(key)
    return sha256(this.#tenant === '' ? `global\n${key}` : `tenant\n${this.#tenant}\n${key}`)
  }

  #expiry(ttlSeconds: number | undefined): number | null {
    // A whole number of milliseconds (BIGINT), rounded up: an entry never lives shorter than asked.
    return ttlSeconds === undefined ? null : Math.ceil(this.#clock.now() + ttlSeconds * 1000)
  }
}

/** `expiration` equal to a value read before, `NULL` included. */
function sameExpiration(expiration: number | null): SqlFragment {
  return expiration === null
    ? sql`${sql.id('expiration')} IS NULL`
    : sql`${sql.id('expiration')} = ${expiration}`
}

function encode(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined)
    throw new TypeError(
      'Cache values must be JSON-serialisable (not undefined, a function or a symbol).',
    )
  return text
}

/** BIGINT columns come back as numbers, strings or bigints depending on the driver. */
function toNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) ? value : null
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** A deadlock or lock-wait timeout (MySQL/MariaDB 1213/1205, PostgreSQL 40P01/40001, SQLite busy). */
function isTransient(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { errno, code } = error as { errno?: unknown; code?: unknown }
  if (errno === 1213 || errno === 1205) return true
  if (code === '40P01' || code === '40001' || code === 'ER_LOCK_DEADLOCK') return true
  return error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message)
}

/** A short, growing, jittered pause between compare-and-set rounds and retries. */
function pause(attempt: number): Promise<void> {
  const ms = Math.min(2 ** Math.min(attempt, 6), 50) * Math.random()
  return new Promise((resolve) => setTimeout(resolve, ms))
}
