/**
 * Where failed jobs and unique-job locks live (RFC-0006 §5, §7.2): a memory version (tests, the
 * `sync` driver) and a database version (the `failed_jobs` and `queue_locks` tables).
 *
 * @module
 */
import type { QueueLockStore } from '../contracts/queue.ts'
import { type Clock, systemClock } from '../core/clock.ts'
import { REDACTED, sensitiveKeyMatcher } from '../core/logger/serialize.ts'
import type { Connection } from '../database/db/connection.ts'
import { sql } from '../database/sql/fragment.ts'
import { isMysqlFamily } from '../database/sql/grammar.ts'
import { toInt } from './drivers/shared.ts'
import { DEFAULT_QUEUE_TABLES } from './tables.ts'

/**
 * What is kept about the error of a failed job: never the job data.
 *
 * @example
 * const error: FailedJobError = { name: 'Error', message: 'SMTP refused', code: 'smtp_refused' }
 */
export interface FailedJobError {
  readonly name: string
  readonly message: string
  readonly code?: string
  readonly stack?: string
}

/**
 * One failed job.
 *
 * @example
 * const record: FailedJob = { id, connection: 'database', queue: 'default', job: 'send-mail', payload, error, failedAt }
 */
export interface FailedJob {
  /** The job id (the same id the job had in its queue). */
  readonly id: string
  readonly connection: string
  readonly queue: string
  /** The job name, or `'(unknown)'` when the payload couldn't be read. */
  readonly job: string
  /** The envelope as it was stored (re-verified on retry). */
  readonly payload: string
  readonly error: FailedJobError
  /** Epoch milliseconds. */
  readonly failedAt: number
}

/**
 * The failed-job store.
 *
 * @example
 * await store.all() // newest first
 */
export interface FailedJobStore {
  /** Record a failure. Recording the same id again replaces the record. */
  log(record: FailedJob): Promise<void>
  /** Failed jobs, newest first. */
  all(limit?: number): Promise<readonly FailedJob[]>
  find(id: string): Promise<FailedJob | undefined>
  /** Remove one; `true` when it existed. */
  forget(id: string): Promise<boolean>
  /** Remove all, or those that failed before `beforeMs`; returns how many. */
  flush(beforeMs?: number): Promise<number>
}

/** The longest error message kept, in characters. */
const MAX_MESSAGE = 2000
/** Stack frames kept after the first line. */
const MAX_FRAMES = 20

let matcher: ((key: string) => boolean) | undefined
function isSensitive(key: string): boolean {
  matcher ??= sensitiveKeyMatcher()
  return matcher(key)
}

/**
 * Redact what looks like a secret inside free text, the way a log record redacts sensitive keys
 * (RFC-0006 §7.2): an error message or stack often quotes the value that caused it, and the
 * failed-job store ends up in dashboards and backups. Handles `key=value` / `key: value` /
 * `"key":"value"` pairs whose key is sensitive, credentials in URLs (`scheme://user:pass@host`) // trufflehog:ignore
 * and `Bearer` / `Basic` authorization values.
 *
 * @example
 * redactText('login failed: password=hunter2') // 'login failed: password=[REDACTED]'
 */
export function redactText(text: string): string {
  return redactPairs(
    text
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${REDACTED}`)
      .replace(
        /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi,
        (_match, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`,
      ),
  )
}

/**
 * Redact the values of `key=value`-style pairs whose key is sensitive. After a pair whose key
 * isn't, the scan goes on *inside* its value: in `failed: password=x` the value of `failed` holds
 * the pair that matters.
 */
function redactPairs(text: string): string {
  const pair = /(["']?)([A-Za-z_][\w.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/g
  let out = ''
  let copied = 0
  for (let match = pair.exec(text); match !== null; match = pair.exec(text)) {
    const [whole, quote = '', key = '', separator = ''] = match
    if (isSensitive(key)) {
      out += `${text.slice(copied, match.index)}${quote}${key}${quote}${separator}${REDACTED}`
      copied = match.index + whole.length
    } else {
      pair.lastIndex = match.index + quote.length * 2 + key.length + separator.length
    }
  }
  return out + text.slice(copied)
}

/** Redact, then bound: the redaction can make a text a little longer. */
function boundedRedacted(text: string, max: number): string {
  return redactText(text.slice(0, max * 2)).slice(0, max)
}

function keepFrames(stack: string): string {
  const lines = stack.split('\n')
  const kept = lines.slice(0, MAX_FRAMES + 1)
  if (lines.length > kept.length) kept.push(`    … ${lines.length - kept.length} more frame(s)`)
  return kept.join('\n')
}

/**
 * Describe an error for the failed-job store and for logs: the name, the code, and the message
 * and stack with secret-looking values redacted ({@link redactText}) and bounded in size.
 *
 * @example
 * describeError(new Error('boom')) // { name: 'Error', message: 'boom', stack: '…' }
 */
export function describeError(error: unknown): FailedJobError {
  if (!(error instanceof Error))
    return { name: 'Error', message: boundedRedacted(String(error), MAX_MESSAGE) }
  const code = (error as { code?: unknown }).code
  return {
    name: String(error.name).slice(0, 128),
    message: boundedRedacted(String(error.message), MAX_MESSAGE),
    ...(typeof code === 'string' ? { code: code.slice(0, 128) } : {}),
    ...(error.stack === undefined ? {} : { stack: redactText(keepFrames(String(error.stack))) }),
  }
}

/**
 * Failed jobs in memory (tests, `sync`).
 *
 * @example
 * const failed = new MemoryFailedJobStore()
 */
export class MemoryFailedJobStore implements FailedJobStore {
  readonly #records = new Map<string, FailedJob>()

  async log(record: FailedJob): Promise<void> {
    this.#records.delete(record.id)
    this.#records.set(record.id, record)
  }

  async all(limit = 1000): Promise<readonly FailedJob[]> {
    return [...this.#records.values()].sort((a, b) => b.failedAt - a.failedAt).slice(0, limit)
  }

  async find(id: string): Promise<FailedJob | undefined> {
    return this.#records.get(id)
  }

  async forget(id: string): Promise<boolean> {
    return this.#records.delete(id)
  }

  async flush(beforeMs?: number): Promise<number> {
    let count = 0
    for (const [id, record] of this.#records) {
      if (beforeMs === undefined || record.failedAt < beforeMs) {
        this.#records.delete(id)
        count++
      }
    }
    return count
  }
}

/**
 * Failed jobs in the `failed_jobs` table.
 *
 * @example
 * const failed = new DatabaseFailedJobStore({ connection })
 */
export class DatabaseFailedJobStore implements FailedJobStore {
  readonly #db: Connection
  readonly #table: string

  constructor(options: { readonly connection: Connection; readonly table?: string }) {
    this.#db = options.connection
    this.#table = options.table ?? DEFAULT_QUEUE_TABLES.failed
  }

  async log(record: FailedJob): Promise<void> {
    const table = sql.id(this.#table)
    await this.#db.transaction(async () => {
      await this.#db.run(sql`DELETE FROM ${table} WHERE id = ${record.id}`)
      await this.#db.run(
        sql`INSERT INTO ${table} (id, connection, queue, job, payload, exception, failed_at) VALUES (${record.id}, ${record.connection}, ${record.queue}, ${record.job.slice(0, 128)}, ${record.payload}, ${JSON.stringify(record.error)}, ${record.failedAt})`,
      )
    })
  }

  async all(limit = 1000): Promise<readonly FailedJob[]> {
    const capped = Math.max(1, Math.min(10_000, Math.floor(limit)))
    const result = await this.#db.run(
      sql`SELECT id, connection, queue, job, payload, exception, failed_at FROM ${sql.id(this.#table)} ORDER BY failed_at DESC, id DESC LIMIT ${capped}`,
    )
    return result.rows.map(toFailedJob)
  }

  async find(id: string): Promise<FailedJob | undefined> {
    const result = await this.#db.run(
      sql`SELECT id, connection, queue, job, payload, exception, failed_at FROM ${sql.id(this.#table)} WHERE id = ${id}`,
    )
    const row = result.rows[0]
    return row === undefined ? undefined : toFailedJob(row)
  }

  async forget(id: string): Promise<boolean> {
    const result = await this.#db.run(sql`DELETE FROM ${sql.id(this.#table)} WHERE id = ${id}`)
    return result.rowsAffected === 1
  }

  async flush(beforeMs?: number): Promise<number> {
    const table = sql.id(this.#table)
    const result = await this.#db.run(
      beforeMs === undefined
        ? sql`DELETE FROM ${table}`
        : sql`DELETE FROM ${table} WHERE failed_at < ${beforeMs}`,
    )
    return result.rowsAffected
  }
}

function toFailedJob(row: Readonly<Record<string, unknown>>): FailedJob {
  let error: FailedJobError = { name: 'Error', message: String(row['exception']) }
  try {
    const parsed: unknown = JSON.parse(String(row['exception']))
    if (parsed !== null && typeof parsed === 'object' && 'message' in parsed)
      error = parsed as FailedJobError
  } catch {
    // An exception column written by something else: keep its text as the message.
  }
  return {
    id: String(row['id']),
    connection: String(row['connection']),
    queue: String(row['queue']),
    job: String(row['job']),
    payload: String(row['payload']),
    error,
    failedAt: toInt(row['failed_at']),
  }
}

/**
 * Unique-job locks in memory (one process).
 *
 * @example
 * const locks = new MemoryQueueLockStore({ clock })
 */
export class MemoryQueueLockStore implements QueueLockStore {
  readonly #locks = new Map<string, { owner: string; expiresAt: number }>()
  readonly #clock: Clock

  constructor(options: { readonly clock?: Clock } = {}) {
    this.#clock = options.clock ?? systemClock
  }

  async acquire(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const now = this.#clock.now()
    const held = this.#locks.get(key)
    if (held !== undefined && held.expiresAt > now) return false
    this.#locks.set(key, { owner, expiresAt: now + ttlSeconds * 1000 })
    return true
  }

  async release(key: string, owner: string): Promise<boolean> {
    const held = this.#locks.get(key)
    if (held === undefined || held.owner !== owner) return false
    return this.#locks.delete(key)
  }
}

/**
 * Unique-job locks in the `queue_locks` table, shared by every worker and web process.
 * `acquire` inserts the lock, or takes over an expired one with a compare-and-set update.
 *
 * @example
 * const locks = new DatabaseQueueLockStore({ connection })
 */
export class DatabaseQueueLockStore implements QueueLockStore {
  readonly #db: Connection
  readonly #table: string
  readonly #clock: Clock

  constructor(options: {
    readonly connection: Connection
    readonly table?: string
    readonly clock?: Clock
  }) {
    this.#db = options.connection
    this.#table = options.table ?? DEFAULT_QUEUE_TABLES.locks
    this.#clock = options.clock ?? systemClock
  }

  async acquire(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    if (key.length > 255) throw new TypeError('A lock key must be at most 255 characters.')
    const now = this.#clock.now()
    const expires = now + ttlSeconds * 1000
    const table = sql.id(this.#table)
    const keyColumn = sql.id('key')
    // Insert if absent, or take over an expired lock; then read who owns it. Reading the owner
    // back (instead of trusting affected-row counts) is what makes this correct on MySQL, whose
    // driver reports "found" rather than "changed" rows for ON DUPLICATE KEY UPDATE.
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

  async release(key: string, owner: string): Promise<boolean> {
    const result = await this.#db.run(
      sql`DELETE FROM ${sql.id(this.#table)} WHERE ${sql.id('key')} = ${key} AND owner = ${owner}`,
    )
    return result.rowsAffected === 1
  }
}
