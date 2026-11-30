/**
 * The completed-job ledger (RFC-0006 §7.2, §13): which job ids have finished for good, per
 * connection, for a bounded time.
 *
 * **Why.** A signed envelope stays valid after its job ran: a copy of it can come back with the
 * same id (a `failed_jobs` payload written into `jobs`, an outbox row marked undispatched again, a
 * jobs table restored from a backup). The signature proves the framework wrote it, not that it
 * hasn't run. So the worker records every id that finished (succeeded, or failed for good) before
 * it acknowledges the job, and a delivery of a recorded id doesn't run the handler again: only
 * the idempotent follow-ups (the next chain step, batch bookkeeping, the unique lock) are
 * repeated, which is also how a worker that crashed between "recorded" and "acknowledged"
 * finishes its job.
 *
 * **Bounded.** Records are kept for `retentionMs` (7 days by default) and pruned as new ones are
 * written; an envelope older than the retention (counted from when it became available) is refused
 * by age instead, so nothing slips through the gap once a record is gone.
 *
 * `queue:retry` re-signs a failed job with a new, derived id, so a deliberate retry is a new job
 * and never collides with the record of the one that failed.
 *
 * @module
 */
import type { Clock } from '../core/clock.ts'
import { systemClock } from '../core/clock.ts'
import type { Connection } from '../database/db/connection.ts'
import { sql } from '../database/sql/fragment.ts'
import { isMysqlFamily } from '../database/sql/grammar.ts'
import { DEFAULT_QUEUE_TABLES } from './tables.ts'

/** How long completed ids are remembered by default: 7 days. */
export const DEFAULT_COMPLETED_RETENTION_MS: number = 7 * 24 * 3_600_000

/**
 * How a job finished for good.
 *
 * @example
 * const outcome: CompletedOutcome = 'succeeded'
 */
export type CompletedOutcome = 'succeeded' | 'failed'

/**
 * Where completed job ids are remembered.
 *
 * @example
 * await ledger.add('database', jobId, 'succeeded')
 * await ledger.find('database', jobId) // 'succeeded'
 */
export interface CompletedJobStore {
  /** How long a record is kept, in milliseconds (envelopes older than this are refused). */
  readonly retentionMs: number
  /** How the job finished, or `undefined` when it hasn't (or the record expired). */
  find(connection: string, id: string): Promise<CompletedOutcome | undefined>
  /** Record a finished job. Recording it again keeps the first outcome. */
  add(connection: string, id: string, outcome: CompletedOutcome): Promise<void>
  /** Remove records older than `beforeMs`; returns how many. */
  prune(beforeMs: number): Promise<number>
}

function checkRetention(value: number | undefined): number {
  const retention = value ?? DEFAULT_COMPLETED_RETENTION_MS
  if (!Number.isSafeInteger(retention) || retention < 60_000)
    throw new TypeError(
      `The completed-job retention must be a whole number of milliseconds of at least one minute; got ${String(value)}.`,
    )
  return retention
}

/**
 * The ledger in memory, per process (tests, `sync`): at most `maxPerConnection` ids per
 * connection, the oldest dropped first, and none older than the retention.
 *
 * @example
 * const ledger = new MemoryCompletedJobStore({ clock })
 */
export class MemoryCompletedJobStore implements CompletedJobStore {
  readonly retentionMs: number
  readonly #clock: Clock
  readonly #max: number
  readonly #byConnection = new Map<string, Map<string, { outcome: CompletedOutcome; at: number }>>()

  constructor(
    options: {
      readonly clock?: Clock
      readonly retentionMs?: number
      readonly maxPerConnection?: number
    } = {},
  ) {
    this.#clock = options.clock ?? systemClock
    this.retentionMs = checkRetention(options.retentionMs)
    this.#max = options.maxPerConnection ?? 100_000
  }

  async find(connection: string, id: string): Promise<CompletedOutcome | undefined> {
    const found = this.#byConnection.get(connection)?.get(id)
    if (found === undefined || found.at < this.#clock.now() - this.retentionMs) return undefined
    return found.outcome
  }

  async add(connection: string, id: string, outcome: CompletedOutcome): Promise<void> {
    let ids = this.#byConnection.get(connection)
    if (ids === undefined) {
      ids = new Map()
      this.#byConnection.set(connection, ids)
    }
    if (ids.has(id)) return
    ids.set(id, { outcome, at: this.#clock.now() })
    // Maps keep insertion order: the first key is the oldest record.
    while (ids.size > this.#max) {
      const oldest = ids.keys().next()
      if (oldest.done === true) break
      ids.delete(oldest.value)
    }
  }

  async prune(beforeMs: number): Promise<number> {
    let removed = 0
    for (const ids of this.#byConnection.values())
      for (const [id, record] of ids)
        if (record.at < beforeMs) {
          ids.delete(id)
          removed++
        }
    return removed
  }
}

/** Prune expired records once every this many writes (per process). */
const PRUNE_EVERY = 500

/**
 * The ledger in the `queue_completed` table, shared by every worker.
 *
 * @example
 * const ledger = new DatabaseCompletedJobStore({ connection })
 */
export class DatabaseCompletedJobStore implements CompletedJobStore {
  readonly retentionMs: number
  readonly #db: Connection
  readonly #table: string
  readonly #clock: Clock
  #writes = 0

  constructor(options: {
    readonly connection: Connection
    readonly table?: string
    readonly clock?: Clock
    readonly retentionMs?: number
  }) {
    this.#db = options.connection
    this.#table = options.table ?? DEFAULT_QUEUE_TABLES.completed
    this.#clock = options.clock ?? systemClock
    this.retentionMs = checkRetention(options.retentionMs)
  }

  async find(connection: string, id: string): Promise<CompletedOutcome | undefined> {
    const result = await this.#db.run(
      sql`SELECT outcome FROM ${sql.id(this.#table)} WHERE connection = ${connection} AND id = ${id} AND completed_at >= ${this.#clock.now() - this.retentionMs}`,
    )
    const outcome = result.rows[0]?.['outcome']
    return outcome === 'succeeded' || outcome === 'failed' ? outcome : undefined
  }

  async add(connection: string, id: string, outcome: CompletedOutcome): Promise<void> {
    const table = sql.id(this.#table)
    const values = sql`(${connection}, ${id}, ${outcome}, ${this.#clock.now()})`
    await this.#db.run(
      isMysqlFamily(this.#db.grammar.dialect)
        ? sql`INSERT INTO ${table} (connection, id, outcome, completed_at) VALUES ${values} ON DUPLICATE KEY UPDATE id = id`
        : sql`INSERT INTO ${table} (connection, id, outcome, completed_at) VALUES ${values} ON CONFLICT (connection, id) DO NOTHING`,
    )
    // Keep the table bounded without a separate command: every few hundred writes, drop what
    // the retention no longer needs.
    this.#writes++
    if (this.#writes % PRUNE_EVERY === 0) await this.prune(this.#clock.now() - this.retentionMs)
  }

  async prune(beforeMs: number): Promise<number> {
    const result = await this.#db.run(
      sql`DELETE FROM ${sql.id(this.#table)} WHERE completed_at < ${beforeMs}`,
    )
    return result.rowsAffected
  }
}
