/**
 * The scheduler's locks: `withoutOverlapping()` and `onOneServer()`.
 *
 * The contract is RFC-0006's lock store (`acquire(key, owner, ttlSeconds)`, `release(key, owner)`),
 * so the queue's store, or a Redis one, can be bound as {@link ScheduleLockStoreToken} later
 * without changing the scheduler. The default is the database table `schedule_locks`:
 *
 * - `acquire` inserts the row if the key is free (`ON CONFLICT DO NOTHING` /
 *   `ON DUPLICATE KEY UPDATE key = key`), else takes over an **expired** row with a
 *   compare-and-set `UPDATE … WHERE expires_at <= now`, and then reads the owner back. Reading
 *   back, rather than trusting affected-row counts, keeps it correct on MySQL, whose driver
 *   reports *found* rows for `ON DUPLICATE KEY UPDATE`. Two processes racing on one key: the
 *   primary key lets one insert win, and the row lock makes the second `UPDATE` re-check
 *   `expires_at` after the first committed, so it finds nothing to take over.
 * - every lock expires (`expires_at`, epoch ms from the app clock), so a crashed run never
 *   blocks a task forever; `prune` deletes expired rows.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import { type Clock, systemClock } from '../core/clock.ts'
import { type Token, token } from '../core/container.ts'
import type { Connection } from '../database/db/connection.ts'
import { sql } from '../database/sql/fragment.ts'
import { isMysqlFamily } from '../database/sql/grammar.ts'

/**
 * Where the scheduler's locks live. The same shape as the queue's `QueueLockStore`.
 *
 * @example
 * if (await locks.acquire('schedule:backup', owner, 3600)) { … await locks.release('schedule:backup', owner) }
 */
export interface ScheduleLockStore {
  /** Take the lock for `ttlSeconds` unless someone holds a live one; `true` when taken. */
  acquire(key: string, owner: string, ttlSeconds: number): Promise<boolean>
  /** Release the lock, only when `owner` holds it; `true` when released. */
  release(key: string, owner: string): Promise<boolean>
  /** Delete expired locks; returns how many (optional). */
  prune?(): Promise<number>
  /** Delete every lock whose key starts with `prefix`, held or not; returns how many (optional). */
  clear?(prefix: string): Promise<number>
}

/**
 * The container token for a custom lock store (a Redis add-on, the queue's store). Unbound, the
 * scheduler uses the database table.
 *
 * @example
 * app.container.value(ScheduleLockStoreToken, new MemoryScheduleLockStore())
 */
export const ScheduleLockStoreToken: Token<ScheduleLockStore> = token<ScheduleLockStore>(
  'strutvane.schedule.locks',
)

/** The default lock table. */
export const SCHEDULE_LOCKS_TABLE = 'schedule_locks'

/** The longest lock key the table holds. */
export const MAX_LOCK_KEY = 255

/**
 * A random lock owner (32 hex characters): only the run that took a lock can release it.
 *
 * @example
 * const owner = lockOwner()
 */
export function lockOwner(): string {
  return randomBytes(16).toString('hex')
}

function checkKey(key: string): void {
  if (typeof key !== 'string' || key === '' || key.length > MAX_LOCK_KEY)
    throw new TypeError(`A lock key must be 1 to ${MAX_LOCK_KEY} characters.`)
}

function ttlMs(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
    throw new TypeError('A lock lifetime must be a positive number of seconds.')
  return Math.ceil(ttlSeconds * 1000)
}

/**
 * Locks in this process's memory: tests, and `schedule:work` on a single machine when no
 * database is configured. Useless across processes (each `schedule:run` is a new process).
 *
 * @example
 * const locks = new MemoryScheduleLockStore({ clock })
 */
export class MemoryScheduleLockStore implements ScheduleLockStore {
  readonly #locks = new Map<string, { owner: string; expiresAt: number }>()
  readonly #clock: Clock

  constructor(options: { readonly clock?: Clock } = {}) {
    this.#clock = options.clock ?? systemClock
  }

  async acquire(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    checkKey(key)
    const now = this.#clock.now()
    const held = this.#locks.get(key)
    if (held !== undefined && held.expiresAt > now) return false
    this.#locks.set(key, { owner, expiresAt: now + ttlMs(ttlSeconds) })
    return true
  }

  async release(key: string, owner: string): Promise<boolean> {
    const held = this.#locks.get(key)
    if (held === undefined || held.owner !== owner) return false
    return this.#locks.delete(key)
  }

  async prune(): Promise<number> {
    const now = this.#clock.now()
    let count = 0
    for (const [key, held] of this.#locks)
      if (held.expiresAt <= now && this.#locks.delete(key)) count++
    return count
  }

  async clear(prefix: string): Promise<number> {
    let count = 0
    for (const key of [...this.#locks.keys()])
      if (key.startsWith(prefix) && this.#locks.delete(key)) count++
    return count
  }
}

/**
 * Locks in the `schedule_locks` table, shared by every server's `schedule:run`.
 *
 * @example
 * const locks = new DatabaseScheduleLockStore({ connection: app.make(DatabaseConnectionToken) })
 */
export class DatabaseScheduleLockStore implements ScheduleLockStore {
  readonly #db: Connection
  readonly #table: string
  readonly #clock: Clock

  constructor(options: {
    readonly connection: Connection
    readonly table?: string
    readonly clock?: Clock
  }) {
    this.#db = options.connection
    this.#table = options.table ?? SCHEDULE_LOCKS_TABLE
    this.#clock = options.clock ?? systemClock
  }

  acquire(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    checkKey(key)
    const lifetime = ttlMs(ttlSeconds)
    return this.#retryBusy(() => this.#acquire(key, owner, lifetime))
  }

  async #acquire(key: string, owner: string, lifetime: number): Promise<boolean> {
    const now = this.#clock.now()
    const expires = now + lifetime
    const table = sql.id(this.#table)
    const keyColumn = sql.id('key')
    await this.#db.run(
      isMysqlFamily(this.#db.grammar.dialect)
        ? sql`INSERT INTO ${table} (${keyColumn}, owner, expires_at) VALUES (${key}, ${owner}, ${expires}) ON DUPLICATE KEY UPDATE ${keyColumn} = ${keyColumn}`
        : sql`INSERT INTO ${table} (${keyColumn}, owner, expires_at) VALUES (${key}, ${owner}, ${expires}) ON CONFLICT (${keyColumn}) DO NOTHING`,
    )
    if (await this.#ownedBy(key, owner)) return true
    await this.#db.run(
      sql`UPDATE ${table} SET owner = ${owner}, expires_at = ${expires} WHERE ${keyColumn} = ${key} AND expires_at <= ${now}`,
    )
    return this.#ownedBy(key, owner)
  }

  async #ownedBy(key: string, owner: string): Promise<boolean> {
    const result = await this.#db.run(
      sql`SELECT owner FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} = ${key}`,
    )
    return result.rows[0]?.['owner'] === owner
  }

  release(key: string, owner: string): Promise<boolean> {
    return this.#retryBusy(async () => {
      const result = await this.#db.run(
        sql`DELETE FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} = ${key} AND owner = ${owner}`,
      )
      return result.rowsAffected === 1
    })
  }

  prune(): Promise<number> {
    return this.#retryBusy(async () => {
      const result = await this.#db.run(
        sql`DELETE FROM ${sql.id(this.#table)} WHERE expires_at <= ${this.#clock.now()}`,
      )
      return result.rowsAffected
    })
  }

  /**
   * SQLite allows one writer per file, and `node:sqlite` fails at once with "database is
   * locked" while another process (the web server, another `schedule:run`) writes. Retry here,
   * asynchronously with a short backoff, instead of a driver-wide busy timeout that would block
   * the event loop of every process sharing the file. Each attempt is a complete, idempotent
   * step (insert-if-absent, compare-and-set, read-back), so retrying is safe.
   */
  async #retryBusy<TResult>(work: () => Promise<TResult>): Promise<TResult> {
    const deadline = Date.now() + BUSY_RETRY_MS
    for (let attempt = 0; ; attempt++) {
      try {
        return await work()
      } catch (error) {
        if (this.#db.grammar.dialect !== 'sqlite' || !isBusy(error) || Date.now() >= deadline)
          throw error
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(250, 10 * 2 ** attempt) * (0.5 + Math.random())),
        )
      }
    }
  }

  async clear(prefix: string): Promise<number> {
    // The prefix is ours ('schedule:'); escape LIKE wildcards anyway, so no prefix over-matches.
    const pattern = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    const result = await this.#db.run(
      sql`DELETE FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} LIKE ${pattern} ESCAPE ${'\\'}`,
    )
    return result.rowsAffected
  }
}

/** How long a lock operation keeps retrying SQLite's "database is locked". */
const BUSY_RETRY_MS = 5000

/** SQLite's busy/locked errors (`SQLITE_BUSY` = 5, `SQLITE_LOCKED` = 6), anywhere in the cause chain. */
export function isBusy(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    const errcode = (current as { errcode?: unknown }).errcode
    if (errcode === 5 || errcode === 6) return true
    if (/database (table )?is locked|SQLITE_BUSY/i.test(current.message)) return true
    current = current.cause
  }
  return false
}

/**
 * Create `schedule_locks` if it doesn't exist (tests and scripts; apps run `schedule:table`, then
 * `migrate`). Times are epoch milliseconds in a `BIGINT`, so every engine compares them alike.
 *
 * @example
 * await createScheduleLocksTable(connection)
 */
export async function createScheduleLocksTable(
  connection: Connection,
  table: string = SCHEDULE_LOCKS_TABLE,
): Promise<void> {
  const big = connection.grammar.dialect === 'sqlite' ? sql`INTEGER` : sql`BIGINT`
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(table)} (
    ${sql.id('key')} VARCHAR(255) NOT NULL PRIMARY KEY,
    owner VARCHAR(64) NOT NULL,
    expires_at ${big} NOT NULL
  )`)
}

/**
 * The migration `schedule:table` writes: the same table through the schema builder, created
 * `{ internal: true, global: true }` like the cache tables. Internal, so it never gets a generated
 * resource or screen; global, because one lock table serves the whole app (task keys are not
 * tenant data), so a multi-tenant app's ORM guard doesn't refuse the scheduler's SQL.
 *
 * @example
 * writeFileSync(path, scheduleLocksMigration())
 */
export function scheduleLocksMigration(table: string = SCHEDULE_LOCKS_TABLE): string {
  return `import { migration } from '@strutvane/framework/schema'

/**
 * The scheduler's locks (withoutOverlapping, onOneServer). Expiry times are epoch milliseconds,
 * so a crashed run never blocks a task forever. Internal (no automatic API or screen) and global
 * (one table for the whole app: schedules are not tenant data).
 */
export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
      t.string('key', ${MAX_LOCK_KEY}).primary()
      t.string('owner', 64)
      t.bigInteger('expires_at')
    }, { internal: true, global: true })
  },
  down(schema) {
    schema.dropIfExists('${table}')
  },
})
`
}
