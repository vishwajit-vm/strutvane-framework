/**
 * The connection: runs fragments, owns transactions, reports every query.
 *
 * Transactions follow Laravel's model: `transaction(fn)` commits when `fn` resolves and rolls
 * back when it throws; calling it again inside opens a SAVEPOINT, so an inner failure undoes only
 * the inner work. The difference from Laravel: Node is concurrent, so "the current transaction"
 * travels with the async call chain (AsyncLocalStorage), not with a global connection object.
 * `Post.create()` inside the callback joins the transaction automatically, while a request
 * running in parallel never does.
 *
 * **After commit** (Laravel's `DB::afterCommit`): {@link Connection.afterCommit} runs a callback
 * once the outermost transaction commits, and never when it rolls back. A callback queued inside a
 * savepoint that rolls back is dropped with it. Model events (`post.created`, …) use it, so a
 * listener never sees a row that was rolled back.
 *
 * Tenancy on Postgres (ADR-0007): a statement on a tenant table runs inside a transaction that
 * first calls `set_config('app.tenant_id', …, true)`, transaction-locally, so row-level security
 * enforces the same boundary as the ORM's tenant scope even if app code removes that scope.
 *
 * **Cancellation (RFC-0014 §4).** A statement run with `options.signal` is refused when the signal
 * already fired, stops waiting for a pooled connection when it fires (a late connection goes back
 * untouched), and rejects at once when it fires mid-statement (the driver keeps the pool slot until
 * the statement has ended, and cancels it on the server when that is turned on). Inside
 * `transaction()` or `session()` an aborted statement cancels the whole block: every later
 * statement and the COMMIT are refused with `QueryAbortedError`, and the connection is destroyed
 * when the block ends.
 *
 * **When the server ends the transaction itself (framework#65).** MySQL and MariaDB roll back the
 * whole transaction, savepoints included, when it is picked as a deadlock victim (errno 1213) or
 * hits a lock-wait timeout (1205; see `server-rollback.ts`). The connection then records the
 * server's error: a savepoint around the failing statement skips its `ROLLBACK TO SAVEPOINT` (the
 * savepoint is gone, and that statement's `ER_SP_DOES_NOT_EXIST` would hide the deadlock), every
 * later statement in the transaction is refused with `TransactionRolledBackError` (instead of
 * running in autocommit mode), and the outermost `transaction()` rolls back and rethrows the
 * server's original error, so retry logic keyed on deadlocks still sees one. Fail closed: even
 * when the callback catches the error and returns, nothing is committed.
 *
 * **Row locks on SQLite (RFC-0042 W1).** SQLite has no row locks: a write transaction locks the
 * whole file, and within one process the driver already runs one statement at a time. The lock
 * question only arises across processes on one file (a web server and a queue worker). So a
 * SQLite transaction sends its `BEGIN` with its first statement: when that statement locks
 * (`lockForUpdate()`), the transaction begins `BEGIN IMMEDIATE` and holds the write lock before it
 * reads, so a second process waits instead of reading rows it is about to overwrite. Every other
 * transaction still begins with a plain, deferred `BEGIN`. A lock after other statements already
 * ran in a deferred transaction can't be taken safely (upgrading a read lock can deadlock), so it
 * is refused with `lock_unsupported`, never silently ignored.
 *
 * - **One BEGIN per transaction.** Statements started together (`Promise.all`) share one pending
 *   BEGIN instead of each sending their own; a lock that arrives while a deferred BEGIN is pending
 *   is refused like any other late lock. A BEGIN that fails is forgotten, so a later statement may
 *   try again.
 * - **The wait never blocks the event loop.** node:sqlite's busy handler sleeps on the thread, so
 *   `BEGIN IMMEDIATE` is sent with a busy timeout of 0 and retried with a short, growing pause for
 *   up to {@link SQLITE_LOCK_BUSY_TIMEOUT_MS}; the statement's signal and `timeoutMs` end the wait
 *   early. The connection's own busy timeout is put back before the BEGIN's result is returned,
 *   whether it succeeded or not. The COMMIT of a locking transaction waits the same way (in the
 *   default rollback-journal mode it needs every other process's readers to finish).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { abortErrorFor, QueryAbortedError } from '../orm/abort.ts'
import {
  OrmError,
  OrmUsageError,
  TenantMismatchError,
  TransactionRolledBackError,
} from '../orm/errors.ts'
import { type SqlFragment, sql } from '../sql/fragment.ts'
import { type Grammar, grammarFor, type RenderedSql } from '../sql/grammar.ts'
import { StatementCancelledError, StatementTimeLimitError } from './cancel.ts'
import type { Driver, DriverSession, QueryResult, StatementOptions } from './driver.ts'
import { guardStatement } from './guard.ts'
import { abortsWholeTransaction } from './server-rollback.ts'

/**
 * What a query listener receives. Parameters are included for debugging and tests; in the
 * product they pass through the logger's redaction (RFC-0004) before being written anywhere.
 *
 * **Timing (RFC-0042 O1).** `startedAt` and `durationMs` come from the same monotonic clock
 * (`performance.now()`), so `startedAt + durationMs` is when the statement finished. Tracing and
 * the inspector used to work the start out as "now minus duration", which drifts when the event
 * loop is busy. Neither field uses the app's `ClockToken`: a fake test clock would otherwise give
 * a fake start next to a real duration.
 *
 * @example
 * connection.onQuery((event) => {
 *   spans.record({ name: event.connection, start: event.startedAt, end: event.startedAt + event.durationMs })
 * })
 */
export interface QueryEvent {
  readonly sql: string
  readonly params: readonly unknown[]
  readonly durationMs: number
  /**
   * When the statement was sent, in epoch milliseconds: `performance.timeOrigin` plus the
   * monotonic start mark (fractional). Never the app clock (`ClockToken`), see above.
   */
  readonly startedAt: number
  /**
   * The connection's name: the configured name for the framework's connections (`default` for
   * the `DB_*` one, `reports` for `DB_REPORTS_*`, RFC-0007), the `name` given to a hand-built
   * {@link Connection}, else {@link UNNAMED_CONNECTION}. A name is configuration, not a secret.
   */
  readonly connection: string
}

/**
 * The name of a {@link Connection} built without a `name` option (a hand-built one in a script
 * or a test). Deliberately not `default`: that name means the app's `DB_*` connection, and an
 * inspector must not show a script's connection as the app's.
 *
 * @example
 * new Connection(sqliteDriver(':memory:')).name // 'unnamed'
 */
export const UNNAMED_CONNECTION = 'unnamed'

/**
 * Options for a {@link Connection}.
 *
 * @example
 * new Connection(pgDriver({ connectionString }), { name: 'reports' })
 */
export interface ConnectionOptions {
  /**
   * The name query events report (`QueryEvent.connection`). The framework passes the configured
   * connection name; a hand-built connection may pass its own. Defaults to
   * {@link UNNAMED_CONNECTION}.
   */
  readonly name?: string
}

/**
 * Options for one statement or transaction.
 *
 * @example
 * await connection.run(fragment, { tenantId })
 */
export interface RunOptions {
  /** The tenant this statement belongs to; Postgres sets it for row-level security. */
  readonly tenantId?: string
  /**
   * Cancels the statement (RFC-0014 §4): `QueryAbortedError` (`query_aborted`, or
   * `query_timed_out` for a timeout reason), never retried. See the module notes for the rules.
   */
  readonly signal?: AbortSignal
  /**
   * The time left for the statement, in milliseconds: a server-side backstop for when no cancel
   * reaches the server (RFC-0014 §3). On PostgreSQL a tenant statement (which runs in its own short
   * transaction) gets a transaction-local `statement_timeout` of this value, only when that lowers
   * the limit in force; the MySQL driver adds it to a `SELECT` as a `MAX_EXECUTION_TIME` hint and
   * MariaDB to any statement through `SET STATEMENT`. A MySQL write with only `timeoutMs` (no signal)
   * has no server-side bound.
   */
  readonly timeoutMs?: number
  /**
   * The statement locks the rows it reads (`Builder.lockForUpdate()`, RFC-0042 W1). Only inside
   * {@link Connection.transaction}: outside one it is refused with `lock_outside_transaction`.
   * PostgreSQL, MySQL and MariaDB lock with the statement's own `FOR UPDATE`; SQLite has no row
   * locks, so there the transaction starts as `BEGIN IMMEDIATE` (it holds the database's write
   * lock before its first read, waiting up to {@link SQLITE_LOCK_BUSY_TIMEOUT_MS} for another
   * process to finish, without blocking the event loop). See the module notes.
   *
   * **Lock by key.** On MySQL and MariaDB (InnoDB) a locking read or an `update()` locks every
   * index record it scans, and the gaps between them, until the transaction ends. Lock by primary
   * key, or give tenant tables indexes that start with the tenant column (`(tenant_id, …)`):
   * a condition no such index covers can scan, and so lock, rows of other tenants. No data
   * crosses tenants; it is contention.
   */
  readonly lock?: boolean
}

/**
 * How long a SQLite transaction that locks (`lockForUpdate()`) waits for another process's write
 * lock before it fails with `SQLITE_BUSY` ("database is locked"): long enough for a short write
 * elsewhere to finish, short enough that a stuck process surfaces as an error, not a hang. The
 * wait is asynchronous (retries with a pause), so other requests keep being served meanwhile.
 */
export const SQLITE_LOCK_BUSY_TIMEOUT_MS = 5_000

/** The first and the longest pause between two `BEGIN IMMEDIATE` attempts on a busy file. */
const SQLITE_LOCK_RETRY_FIRST_MS = 2
const SQLITE_LOCK_RETRY_MAX_MS = 50

/** Why a transaction or pinned session was cancelled (RFC-0014 §4 rule 5). */
interface Cancelled {
  /** The abort that cancelled it; later statements get the same code and cause. */
  readonly error: QueryAbortedError
  /**
   * The statement was cancelled while it ran (the driver sent a server cancel or gave up on it):
   * the connection may still be busy, so no ROLLBACK is sent; destroying the connection rolls the
   * transaction back on the server instead of waiting behind the cancelled statement.
   */
  readonly inFlight: boolean
}

/** A driver session pinned by `session()`, and whether a statement on it was cancelled. */
interface PinnedSession {
  readonly session: DriverSession
  cancelled: Cancelled | undefined
  /**
   * A transaction inside the session could not be closed cleanly (its ROLLBACK failed, or the
   * SQLite busy timeout could not be put back), so the connection may still be inside it. Later
   * statements and transactions in the same `session()` are refused, and `session()` releases the
   * connection as broken (the driver destroys or resets it) instead of handing it to the next user.
   */
  broken: boolean
  /** The error of the transaction that left it broken, kept as the `cause` of later refusals. */
  brokenBy: unknown
}

/**
 * Work to run after the outermost transaction commits (Laravel's `DB::afterCommit`).
 *
 * @example
 * const callback: AfterCommitCallback = async () => { await search.index(post) }
 */
export type AfterCommitCallback = () => void | Promise<void>

/**
 * Options for {@link Connection.afterCommit}.
 *
 * @example
 * await db.afterCommit(push, { onRollback: () => locks.release(key, owner) })
 */
export interface AfterCommitOptions {
  /**
   * Runs instead of the callback when the work is undone: the transaction, or the savepoint the
   * callback was registered in, rolled back. The queue gives a unique-job lock back here. Its
   * errors are ignored (the rollback already happened; the caller sees the original error).
   */
  readonly onRollback?: AfterCommitCallback
}

/** The state of one open transaction level, carried by AsyncLocalStorage. */
interface TransactionState {
  readonly session: DriverSession
  /** 1 for the outermost transaction, 2 for the first savepoint, … */
  readonly depth: number
  /**
   * Shared by every level of one transaction: the tenant set with set_config, and whether the
   * transaction has ended (async work started inside it may still be running afterwards).
   */
  readonly shared: {
    tenantId: string | undefined
    ended: boolean
    /** Set when a statement in it was aborted: later statements and COMMIT are refused. */
    cancelled: Cancelled | undefined
    /**
     * The server's error when the server rolled the whole transaction back by itself (a MySQL /
     * MariaDB deadlock or lock-wait timeout, framework#65): later statements, savepoint rollbacks
     * and COMMIT are refused, and the outermost level rethrows this error.
     */
    rolledBack: { readonly error: unknown } | undefined
    /**
     * Callbacks for after the outermost COMMIT, in registration order (see
     * Connection.afterCommit). Each remembers its level, so a savepoint rollback drops its own.
     */
    readonly afterCommit: AfterCommitEntry[]
    /**
     * SQLite only (RFC-0042 W1): how the transaction began. SQLite's BEGIN is sent with the first
     * statement, so a transaction whose first statement locks can begin `immediate` (holding the
     * write lock before it reads); `undefined` until then. Other engines begin at once (`deferred`
     * here only means "begun").
     */
    begun: 'deferred' | 'immediate' | undefined
    /**
     * SQLite: the BEGIN being sent, shared by every statement that arrives before it finished
     * (statements started together with `Promise.all`), so exactly one BEGIN is sent. Cleared when
     * it fails, so a later statement may try again.
     */
    beginning: Promise<void> | undefined
    /**
     * SQLite: putting the connection's busy timeout back failed, so the session is released as
     * broken (the driver then resets what it can) instead of being reused as it is.
     */
    busyTimeoutLost: boolean
  }
  /** True while a nested level is open (two parallel savepoints on one connection would interleave). */
  childOpen: boolean
  /** This level (the transaction or one savepoint), which after-commit callbacks belong to. */
  readonly level: TransactionLevel
}

/**
 * One level of a transaction: the outermost transaction or a savepoint. An after-commit callback
 * remembers the level it was registered at, so a savepoint that rolls back drops exactly its own
 * callbacks (and those of savepoints inside it), whatever order siblings registered theirs in.
 */
interface TransactionLevel {
  /** Set when this savepoint rolled back: its work, and every callback under it, is undone. */
  undone: boolean
  readonly parent: TransactionLevel | undefined
}

/** Is `level` (or a level it is nested in) undone? */
function levelUndone(level: TransactionLevel): boolean {
  for (let at: TransactionLevel | undefined = level; at !== undefined; at = at.parent)
    if (at.undone) return true
  return false
}

/** Is `level` the same as `ancestor` or nested inside it? */
function levelWithin(level: TransactionLevel, ancestor: TransactionLevel): boolean {
  for (let at: TransactionLevel | undefined = level; at !== undefined; at = at.parent)
    if (at === ancestor) return true
  return false
}

/**
 * A database connection the ORM uses.
 *
 * @example
 * const db = new Connection(sqliteDriver(':memory:'), { name: 'reports' })
 * await db.transaction(async () => { await Post.create({ title: 'Hi' }) })
 */
export class Connection {
  readonly #driver: Driver
  readonly #transactions = new AsyncLocalStorage<TransactionState>()
  /** A driver session pinned by {@link Connection.session} for the current async call chain. */
  readonly #pinned = new AsyncLocalStorage<PinnedSession>()
  readonly #listeners = new Set<(event: QueryEvent) => void>()
  /** The dialect's grammar, used by the compiler. */
  readonly grammar: Grammar
  /**
   * The name every query event of this connection reports (see {@link ConnectionOptions}).
   *
   * @example
   * new Connection(sqliteDriver(':memory:'), { name: 'reports' }).name // 'reports'
   */
  readonly name: string

  constructor(driver: Driver, options: ConnectionOptions = {}) {
    const name = options.name ?? UNNAMED_CONNECTION
    // Fail at construction, not in a listener far away: an empty or padded name would make two
    // connections look alike (or unnamed) in every trace and inspector entry.
    if (typeof name !== 'string' || name === '' || name.trim() !== name)
      throw new TypeError(
        `A connection name must be a non-empty string without surrounding spaces; got ${JSON.stringify(name)}. Pass the configured connection name, e.g. { name: 'reports' }, or leave it out.`,
      )
    this.name = name
    this.#driver = driver
    this.grammar = grammarFor(
      driver.dialect,
      driver.insertReturning === undefined ? {} : { insertReturning: driver.insertReturning },
    )
  }

  /**
   * Listen to every statement (Laravel's `DB::listen`). Returns the "stop listening" function.
   *
   * @example
   * const stop = db.onQuery(() => count++)
   * stop()
   */
  onQuery(listener: (event: QueryEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /**
   * Is the current async call chain inside a transaction on this connection?
   *
   * @example
   * await db.transaction(async () => db.inTransaction()) // true
   */
  inTransaction(): boolean {
    return this.#transactions.getStore() !== undefined
  }

  /**
   * Run `callback` after the current transaction commits: at once (awaited) outside a
   * transaction, never if the transaction (or the savepoint it was queued in) rolls back. Model
   * events use it, and the queue (RFC-0006 §3) pushes `afterCommit` jobs through it, so a worker
   * never picks up a job whose data isn't visible yet.
   *
   * After a commit every queued callback runs, in order, once the transaction's connection is
   * back in the pool (SQLite has only one), even when one of them fails; then `transaction()`
   * rejects with the first failure (an `AggregateError` for several). The data stays committed: a
   * failing callback can't undo it, so make callbacks retry-safe. (The queue's own callbacks
   * catch and log their push failures, so a dispatch never makes a committed transaction reject.)
   *
   * Each callback belongs to the level it was registered at: a savepoint that rolls back drops
   * its own callbacks and those of savepoints inside it, never those of the levels around it,
   * whatever order siblings registered theirs in. `options.onRollback` runs instead of a dropped
   * callback (the queue gives a unique-job lock back there); a registration made after its
   * savepoint already rolled back (a sibling in `Promise.all` still running) runs `onRollback` at
   * once. A registration after the whole transaction ended is refused: that is un-awaited work.
   *
   * **Where a callback runs:** in the async context it was *queued* in (its tenant, request
   * context and locale: everything carried by AsyncLocalStorage), minus the finished transaction.
   * Without this it would inherit the context of whoever called `transaction()`: work queued
   * inside `runWithTenant(b, …)` within a transaction started as another tenant (or as none)
   * would run as that other tenant after the commit. The snapshot is taken here, at queue time;
   * only this connection's transaction is left, so the callback's statements run on their own
   * (a `session()` pin around the transaction still applies, as before). `onRollback` runs where
   * the rollback happens.
   *
   * @example
   * await db.transaction(async () => {
   *   await order.save()
   *   await db.afterCommit(() => mailer.send(receipt)) // only if the order really exists
   * })
   */
  async afterCommit(
    callback: AfterCommitCallback,
    options: AfterCommitOptions = {},
  ): Promise<void> {
    const state = this.#transactions.getStore()
    if (state === undefined) return callback()
    if (state.shared.ended)
      throw new Error(
        'This transaction has already finished, so afterCommit() has nothing to wait for. Call it inside transaction(…) before the callback returns.',
      )
    // The queue-time context (see above); the ended transaction is left so statements don't
    // join it ("already finished") but run after the commit like any other statement.
    const resume = AsyncLocalStorage.snapshot()
    const entry: AfterCommitEntry = {
      callback: () => resume(() => this.#transactions.exit(callback)),
      onRollback: options.onRollback,
      level: state.level,
    }
    // Its savepoint already rolled back: the work it waits for will never commit.
    if (levelUndone(state.level)) return runRollbackHooks([entry])
    state.shared.afterCommit.push(entry)
  }

  /**
   * Run one fragment and return its rows. Inside a transaction it uses the transaction's
   * connection; on Postgres a tenant statement outside a transaction gets its own tiny one.
   *
   * @example
   * const { rows } = await db.run(sql`SELECT 1 AS one`)
   */
  async run(fragment: SqlFragment, options: RunOptions = {}): Promise<QueryResult> {
    // Every statement passes the guard first (the ORM's tenant check lives there).
    const rowSecurity = guardStatement(fragment)
    const rendered = this.grammar.render(fragment)
    const { signal } = options
    // Rule 1: a fired signal is refused before any connection is borrowed.
    if (signal?.aborted === true) throw abortErrorFor(signal, undefined)
    const state = this.#transactions.getStore()
    // framework#188: a deliberate cross-tenant statement with no tenant set. Where row-level
    // security binds this role, it would see no rows at all and "succeed": refuse it instead.
    if (
      rowSecurity !== undefined &&
      this.grammar.dialect === 'postgres' &&
      options.tenantId === undefined &&
      state?.shared.tenantId === undefined
    ) {
      const limited = await this.#rowSecurityLimits(rowSecurity.tables, signal)
      if (limited.length > 0) throw rowSecurity.blocked(limited)
    }
    if (state !== undefined) {
      await this.#applyTenant(state, options.tenantId)
      return this.#executeIn(state, rendered, statementOf(options), options.lock === true)
    }
    // A lock that ends with its own statement protects nothing (RFC-0042 W1): fail closed.
    if (options.lock === true) throw lockOutsideTransaction()
    if (options.tenantId !== undefined && this.grammar.dialect === 'postgres') {
      // RLS reads the tenant from a transaction-local setting, so the statement needs a transaction.
      return this.transaction(async () => {
        const own = this.#transactions.getStore()
        // The backstop costs one statement, and only here: this transaction exists for this one
        // statement, so the transaction-local setting can't outlive it and slow down someone
        // else's statements. It only ever lowers the limit the pool (or role) already sets.
        if (own !== undefined && options.timeoutMs !== undefined)
          await this.#executeIn(own, statementTimeout(options.timeoutMs))
        return this.run(fragment, options)
      }, options)
    }
    const pinned = this.#pinned.getStore()
    if (pinned !== undefined) return this.#executePinned(pinned, rendered, statementOf(options))
    const session = await this.#acquire(signal)
    let broken = false
    try {
      return await this.#execute(session, rendered, statementOf(options))
    } catch (error) {
      // An aborted statement's connection is destroyed (the driver may have sent a cancel).
      broken = isConnectionFailure(error) || error instanceof QueryAbortedError
      throw error
    } finally {
      session.release(broken)
    }
  }

  /**
   * Run `fn` in a transaction. Nested calls become savepoints. Inner work joins automatically.
   *
   * @example
   * await db.transaction(async () => {
   *   await order.save()
   *   await db.transaction(async () => { await audit.save() }) // a savepoint
   * })
   */
  async transaction<T>(fn: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    const current = this.#transactions.getStore()
    if (current !== undefined) return this.#savepoint(current, fn, options)
    // Inside session(): the transaction runs on the pinned connection, which session() releases.
    const pinned = this.#pinned.getStore()
    if (pinned !== undefined) refuseUnusable(pinned)
    const session = pinned?.session ?? (await this.#acquire(options.signal))
    const state: TransactionState = {
      session,
      depth: 1,
      shared: {
        tenantId: undefined,
        ended: false,
        cancelled: undefined,
        rolledBack: undefined,
        afterCommit: [],
        begun: undefined,
        beginning: undefined,
        busyTimeoutLost: false,
      },
      childOpen: false,
      level: { undone: false, parent: undefined },
    }
    let broken = false
    let result: T | undefined
    let failed = false
    let failure: unknown
    try {
      // SQLite begins with its first statement (see the module notes); the others begin now.
      if (this.grammar.dialect !== 'sqlite') {
        await this.#execute(session, plain('BEGIN'))
        state.shared.begun = 'deferred'
      }
      await this.#applyTenant(state, options.tenantId)
      result = await this.#transactions.run(state, fn)
      // Mark the end *before* COMMIT/ROLLBACK: work still running inside (an un-awaited promise,
      // a sibling in Promise.all) must not slip in after them and run in autocommit mode.
      state.shared.ended = true
      await settled(state.shared.beginning)
      // Rule 5: work that caught an abort and carried on must not commit what is left.
      const cancelled = state.shared.cancelled
      if (cancelled !== undefined) throw repeatAbort(cancelled)
      // framework#65: the server already rolled everything back; a COMMIT would "succeed" with
      // nothing in it, while statements the callback ran after catching the error are refused.
      const rolledBack = state.shared.rolledBack
      if (rolledBack !== undefined) throw rolledBack.error
      // A SQLite transaction that ran no statement never began: nothing to commit.
      if (state.shared.begun === 'immediate' && this.grammar.dialect === 'sqlite')
        // The COMMIT of a locking transaction may have to wait for another process's readers
        // (rollback journal): the same asynchronous wait as its BEGIN IMMEDIATE.
        await this.#withAsyncBusyWait(state, () => this.#retryWhileBusy(state, 'COMMIT', {}))
      else if (state.shared.begun !== undefined) await this.#execute(session, plain('COMMIT'))
      broken = state.shared.busyTimeoutLost
    } catch (error) {
      state.shared.ended = true
      // A BEGIN still on its way would otherwise land after the decision below, leaving the
      // released connection inside a transaction.
      await settled(state.shared.beginning)
      const cancelled = state.shared.cancelled
      // A statement cancelled mid-flight may still hold the connection: don't queue a ROLLBACK
      // behind it; destroying the connection rolls the transaction back on the server.
      broken =
        cancelled?.inFlight === true
          ? true
          : state.shared.begun === undefined
            ? cancelled !== undefined
            : (await this.#rollback(session)) || cancelled !== undefined
      if (state.shared.busyTimeoutLost) broken = true
      failed = true
      // framework#65: whatever the callback made of it (caught it, wrapped it, hit a refused
      // statement), the transaction failed because the server rolled it back: rethrow the server's
      // own error, which retry logic and the transient-error check recognise.
      failure = state.shared.rolledBack === undefined ? error : state.shared.rolledBack.error
    } finally {
      // Inside session() the pinned connection is released by session(): hand the verdict over,
      // or a connection still inside this transaction would serve the next statements.
      if (pinned === undefined) session.release(broken)
      else if (broken) {
        pinned.broken = true
        pinned.brokenBy ??= failure
      }
    }
    // After the connection went back to the pool: a callback that queries (the queue pushing a
    // job, or releasing its lock) must not wait for the connection this transaction held (SQLite
    // has only one).
    const entries = state.shared.afterCommit.splice(0)
    if (failed) {
      await runRollbackHooks(entries)
      throw failure
    }
    await runAfterCommit(entries)
    return result as T
  }

  /**
   * Run `fn` with one connection pinned to its async call chain, without opening a transaction:
   * every statement and transaction inside uses that same connection, and it is released when
   * `fn` settles. Session-scoped state needs this, such as MySQL's `GET_LOCK` / `RELEASE_LOCK` and
   * PostgreSQL's session advisory locks, which the migrator holds around a whole run. Nested calls
   * (or a call inside a transaction) reuse what is already pinned.
   *
   * @example
   * await db.session(async () => {
   *   await db.run(sql`SELECT GET_LOCK(${'migrate'}, ${10})`)
   *   try { await work() } finally { await db.run(sql`SELECT RELEASE_LOCK(${'migrate'})`) }
   * })
   */
  async session<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#transactions.getStore() !== undefined || this.#pinned.getStore() !== undefined)
      return fn()
    const session = await this.#driver.acquire()
    const pinned: PinnedSession = {
      session,
      cancelled: undefined,
      broken: false,
      brokenBy: undefined,
    }
    let broken = false
    try {
      return await this.#pinned.run(pinned, fn)
    } catch (error) {
      broken = isConnectionFailure(error)
      throw error
    } finally {
      // Rule 5: a session in which a statement was cancelled is destroyed, never reused; so is one
      // a transaction inside could not close cleanly.
      session.release(broken || pinned.broken || pinned.cancelled !== undefined)
    }
  }

  /**
   * Close the underlying driver. Safe to call twice.
   *
   * @example
   * await db.close()
   */
  close(): Promise<void> {
    return this.#driver.close()
  }

  async #savepoint<T>(
    parent: TransactionState,
    fn: () => Promise<T>,
    options: RunOptions,
  ): Promise<T> {
    if (parent.childOpen) {
      throw new Error(
        'Two nested transactions are running at the same time on one connection (for example inside Promise.all). ' +
          'Savepoints are a stack, so run nested transactions one after another.',
      )
    }
    const name = `sv_${parent.depth}`
    const child: TransactionState = {
      session: parent.session,
      depth: parent.depth + 1,
      shared: parent.shared,
      childOpen: false,
      level: { undone: false, parent: parent.level },
    }
    // ROLLBACK TO SAVEPOINT also undoes a set_config made inside the savepoint; remember what was
    // set before, so the next tenant statement sets it again instead of running without a tenant.
    const tenantBefore = parent.shared.tenantId
    parent.childOpen = true
    try {
      await this.#executeIn(parent, plain(`SAVEPOINT ${name}`))
      await this.#applyTenant(child, options.tenantId)
      try {
        const result = await this.#transactions.run(child, fn)
        await this.#executeIn(parent, plain(`RELEASE SAVEPOINT ${name}`))
        // The savepoint's callbacks stay in the shared list: its work now belongs to the parent.
        return result
      } catch (error) {
        // A cancelled transaction runs nothing more (rule 5): the whole transaction is rolled
        // back (or its connection destroyed) when it ends, so the original error goes up as is.
        // The same when the server already rolled the whole transaction back (framework#65): the
        // savepoint no longer exists, so ROLLBACK TO SAVEPOINT would only fail with
        // ER_SP_DOES_NOT_EXIST and hide the server's error.
        if (parent.shared.cancelled !== undefined || parent.shared.rolledBack !== undefined) {
          child.level.undone = true
          const all = parent.shared.afterCommit
          const dropped = all.filter((entry) => levelWithin(entry.level, child.level))
          all.splice(0, all.length, ...all.filter((entry) => !dropped.includes(entry)))
          await runRollbackHooks(dropped)
          throw error
        }
        // Callbacks registered inside this savepoint (at any depth) belong to undone work: drop
        // them. Callbacks of the levels around it stay, even if they were registered later.
        // Marked before the ROLLBACK statement, so a failing rollback can't leave them queued.
        child.level.undone = true
        const all = parent.shared.afterCommit
        const dropped = all.filter((entry) => levelWithin(entry.level, child.level))
        const kept = all.filter((entry) => !dropped.includes(entry))
        all.splice(0, all.length, ...kept)
        // Undo only this level, then drop the savepoint; the outer transaction carries on.
        await this.#executeIn(parent, plain(`ROLLBACK TO SAVEPOINT ${name}`))
        parent.shared.tenantId = tenantBefore
        await runRollbackHooks(dropped)
        await this.#executeIn(parent, plain(`RELEASE SAVEPOINT ${name}`))
        throw error
      }
    } finally {
      parent.childOpen = false
    }
  }

  /**
   * Run inside a transaction, unless it already ended. Found by the spike: with
   * `Promise.all([transaction(a), transaction(b)])`, b's failure rolls the outer transaction
   * back while a is still running; without this check a's remaining statements ran in
   * autocommit mode on a connection already handed back to the pool.
   */
  async #executeIn(
    state: TransactionState,
    rendered: RenderedSql,
    statement: StatementOptions = {},
    lock = false,
  ): Promise<QueryResult> {
    if (state.shared.ended) {
      throw new Error(
        'This transaction has already finished (committed or rolled back), so this statement was not run. Await all work inside transaction(…) before it returns.',
      )
    }
    const cancelled = state.shared.cancelled
    if (cancelled !== undefined) throw repeatAbort(cancelled)
    // framework#65: the connection is out of the transaction; this statement would autocommit.
    const rolledBack = state.shared.rolledBack
    if (rolledBack !== undefined) throw new TransactionRolledBackError(rolledBack.error)
    if (this.grammar.dialect === 'sqlite') {
      await this.#beginSqlite(state, lock, statement)
      // The transaction may have ended while this statement waited for its BEGIN.
      if (state.shared.ended)
        throw new Error(
          'This transaction has already finished (committed or rolled back), so this statement was not run. Await all work inside transaction(…) before it returns.',
        )
    }
    try {
      return await this.#execute(state.session, rendered, statement, this.#cancelIn(state))
    } catch (error) {
      // An abort is handled by the cancelled state above (rule 5), even when its cause is a lock
      // error; anything else that made the server end the transaction is recorded here.
      if (
        !(error instanceof QueryAbortedError) &&
        abortsWholeTransaction(this.grammar.dialect, error)
      )
        state.shared.rolledBack ??= { error }
      throw error
    }
  }

  /**
   * SQLite: send the transaction's BEGIN with its first statement (RFC-0042 W1, module notes).
   * Every statement that arrives before the BEGIN finished waits for that same BEGIN. A first
   * statement that locks begins `BEGIN IMMEDIATE`; a lock in a transaction that began (or is
   * beginning) deferred is refused (`lock_unsupported`).
   */
  async #beginSqlite(
    state: TransactionState,
    lock: boolean,
    statement: StatementOptions,
  ): Promise<void> {
    const { shared } = state
    if (shared.begun === undefined) {
      if (shared.beginning === undefined) {
        const beginning = this.#sendSqliteBegin(state, lock, statement)
        shared.beginning = beginning
        // Forget a failed BEGIN (nothing began), so a later statement may try again.
        beginning.catch(() => {
          if (shared.beginning === beginning) shared.beginning = undefined
        })
      }
      await shared.beginning
    }
    if (lock && shared.begun !== 'immediate')
      throw new OrmUsageError(
        'lock_unsupported',
        'On SQLite, lockForUpdate() must be the first query of its transaction: SQLite has no row locks, so the transaction takes the database write lock (BEGIN IMMEDIATE) when it starts, and a transaction that already read can not take it safely. Move the lockForUpdate() query to the start of transaction(…), outside nested transactions, and do not start it together with other queries (Promise.all).',
      )
  }

  /** Send the BEGIN itself: deferred, or `BEGIN IMMEDIATE` for a first statement that locks. */
  async #sendSqliteBegin(
    state: TransactionState,
    lock: boolean,
    statement: StatementOptions,
  ): Promise<void> {
    if (!lock) {
      await this.#execute(state.session, plain('BEGIN'))
      state.shared.begun = 'deferred'
      return
    }
    await this.#withAsyncBusyWait(state, () =>
      this.#retryWhileBusy(state, 'BEGIN IMMEDIATE', statement),
    )
  }

  /**
   * Run `work` with the connection's busy timeout at 0, then put the timeout back. node:sqlite's
   * busy handler sleeps on the thread (no other request would be served meanwhile), so a wait for
   * another process's lock happens in {@link #retryWhileBusy} instead. The first error wins; if
   * putting the timeout back fails too, the session is marked so it is released as broken.
   */
  async #withAsyncBusyWait(state: TransactionState, work: () => Promise<void>): Promise<void> {
    const { session } = state
    const { rows } = await this.#execute(session, plain('PRAGMA busy_timeout'))
    const raw = Number(Object.values(rows[0] ?? {})[0] ?? 0)
    const before = Number.isSafeInteger(raw) && raw > 0 ? raw : 0
    if (before !== 0) await this.#execute(session, plain('PRAGMA busy_timeout = 0'))
    let failure: { readonly error: unknown } | undefined
    try {
      await work()
    } catch (error) {
      failure = { error }
    }
    if (before !== 0) {
      try {
        await this.#execute(session, plain(`PRAGMA busy_timeout = ${before}`))
      } catch (restoreError) {
        state.shared.busyTimeoutLost = true
        if (failure === undefined) throw restoreError
      }
    }
    if (failure !== undefined) throw failure.error
  }

  /**
   * Send `command` (`BEGIN IMMEDIATE` or a locking transaction's `COMMIT`), retried while another
   * process holds the lock (`SQLITE_BUSY`), for up to {@link SQLITE_LOCK_BUSY_TIMEOUT_MS} or the
   * statement's `timeoutMs`, whichever is shorter. The statement's signal ends the wait at once,
   * cancelling the transaction (rule 5). A BEGIN stops retrying once the transaction has ended
   * (nothing is left to run in it).
   */
  async #retryWhileBusy(
    state: TransactionState,
    command: 'BEGIN IMMEDIATE' | 'COMMIT',
    statement: StatementOptions,
  ): Promise<void> {
    const { shared, session } = state
    const budget = Math.min(SQLITE_LOCK_BUSY_TIMEOUT_MS, statement.timeoutMs ?? Infinity)
    const deadline = performance.now() + budget
    let pause = SQLITE_LOCK_RETRY_FIRST_MS
    for (;;) {
      try {
        await this.#execute(session, plain(command), statement, this.#cancelIn(state))
        if (command === 'BEGIN IMMEDIATE') shared.begun = 'immediate'
        return
      } catch (error) {
        if (!isSqliteBusy(error) || performance.now() + pause > deadline) throw error
        if (command === 'BEGIN IMMEDIATE' && shared.ended) throw error
      }
      const { signal } = statement
      if ((await pauseUnlessAborted(pause, signal)) && signal !== undefined) {
        const error = abortErrorFor(signal, undefined)
        this.#cancelIn(state)({ error, inFlight: false })
        throw error
      }
      pause = Math.min(pause * 2, SQLITE_LOCK_RETRY_MAX_MS)
    }
  }

  /**
   * What an abort inside a transaction cancels (rule 5): the transaction and, inside `session()`,
   * the pinned connection it runs on.
   */
  #cancelIn(state: TransactionState): (abort: Cancelled) => void {
    return (abort) => {
      state.shared.cancelled ??= abort
      const pinned = this.#pinned.getStore()
      if (pinned !== undefined && pinned.session === state.session) pinned.cancelled ??= abort
    }
  }

  /** A statement on the connection `session()` pinned (outside any transaction). */
  async #executePinned(
    pinned: PinnedSession,
    rendered: RenderedSql,
    statement: StatementOptions,
  ): Promise<QueryResult> {
    const cancelled = pinned.cancelled
    if (cancelled !== undefined) throw repeatAbort(cancelled)
    refuseUnusable(pinned)
    return this.#execute(pinned.session, rendered, statement, (abort) => {
      pinned.cancelled ??= abort
    })
  }

  /**
   * Borrow a connection; with a signal, stop waiting when it fires (rule 2). `Pool.connect()`
   * can't be cancelled, so the wait is raced: a connection that arrives after the abort goes back
   * untouched.
   */
  async #acquire(signal: AbortSignal | undefined): Promise<DriverSession> {
    if (signal === undefined) return this.#driver.acquire()
    if (signal.aborted) throw abortErrorFor(signal, undefined)
    const acquiring = this.#driver.acquire({ signal })
    return new Promise<DriverSession>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortErrorFor(signal, undefined))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      acquiring.then(
        (session) => {
          signal.removeEventListener('abort', onAbort)
          // Too late: the caller already got the abort. Give the connection back as it came.
          if (signal.aborted) session.release()
          else resolve(session)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  /**
   * The tables among `tables` whose row-level security binds the current PostgreSQL role: RLS is
   * on, and the role is neither a superuser nor `BYPASSRLS`, nor the owner of a table that does
   * not `FORCE` it. Asked of the database each time (one catalog read, only for audited
   * cross-tenant statements with no tenant), on the connection the statement will use, so a
   * `SET ROLE` in a pinned session or transaction is seen. Tables that don't resolve are skipped:
   * the statement itself then fails with the engine's own error.
   */
  async #rowSecurityLimits(
    tables: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<string[]> {
    if (tables.length === 0) return []
    const oids = sql.join(
      tables.map((table) => sql`pg_catalog.to_regclass(pg_catalog.quote_ident(${table}::text))`),
      ', ',
    )
    const probe = sql`SELECT c.relname AS name FROM pg_catalog.pg_class c WHERE c.oid IN (${oids}) AND c.relrowsecurity AND (c.relforcerowsecurity OR NOT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls))`
    const { rows } = await this.run(probe, signal === undefined ? {} : { signal })
    return rows.map((row) => String(row['name']))
  }

  /** Set the tenant once per transaction; refuse a second, different tenant. */
  async #applyTenant(state: TransactionState, tenantId: string | undefined): Promise<void> {
    if (tenantId === undefined || this.grammar.dialect !== 'postgres') return
    if (state.shared.tenantId === tenantId) return
    if (state.shared.tenantId !== undefined) {
      throw new TenantMismatchError(
        'this transaction',
        `it already belongs to tenant ${state.shared.tenantId}, not ${tenantId}`,
      )
    }
    // `true` = transaction-local (ADR-0007 rule 3). A session-level SET would leak through pooling.
    await this.#executeIn(state, {
      sql: "SELECT set_config('app.tenant_id', $1, true)",
      params: [tenantId],
    })
    state.shared.tenantId = tenantId
  }

  /** Roll back, reporting whether the connection is unusable afterwards. */
  async #rollback(session: DriverSession): Promise<boolean> {
    try {
      await this.#execute(session, plain('ROLLBACK'))
      return false
    } catch {
      // If even ROLLBACK fails the connection state is unknown: destroy it rather than reuse it.
      return true
    }
  }

  /**
   * Run one statement on a session. With a signal: refused when it already fired; a driver error
   * after the signal fired becomes `QueryAbortedError` (before any transient-error check, so it is
   * never retried: rule 6), and `onAbort` records the cancellation on the transaction or session.
   * Its `cause` is the driver's own error when the driver failed on its own (anything but the
   * driver's `StatementCancelledError`), so the real failure stays visible in the server log; else
   * the signal's reason. A statement that finished is returned even if the signal fired meanwhile
   * (rule 4). `statement.timeoutMs` goes to the driver for its server-side backstop.
   */
  async #execute(
    session: DriverSession,
    rendered: RenderedSql,
    statement: StatementOptions = {},
    onAbort?: (abort: Cancelled) => void,
  ): Promise<QueryResult> {
    const started = performance.now()
    const { signal } = statement
    let result: QueryResult
    if (signal?.aborted === true) {
      const error = abortErrorFor(signal, undefined)
      onAbort?.({ error, inFlight: false })
      throw error
    }
    try {
      result =
        signal === undefined && statement.timeoutMs === undefined
          ? await session.run(rendered.sql, rendered.params)
          : await session.run(rendered.sql, rendered.params, statement)
    } catch (cause) {
      // The driver's own time limit ended the statement (it may do so a little before the
      // caller's timeout fires): the same `query_timed_out` as a timeout, never retried.
      if (cause instanceof StatementTimeLimitError) {
        const error = new QueryAbortedError(undefined, true, cause.cause)
        // Given up on by the driver (not stopped by the server): the connection may be busy.
        onAbort?.({ error, inFlight: !cause.serverStopped })
        throw error
      }
      if (signal === undefined || !signal.aborted) throw cause
      const cancelled = cause instanceof StatementCancelledError
      const error = abortErrorFor(signal, undefined, cancelled ? undefined : cause)
      onAbort?.({ error, inFlight: cancelled })
      throw error
    }
    const event: QueryEvent = {
      sql: rendered.sql,
      params: rendered.params,
      durationMs: performance.now() - started,
      // RFC-0042 O1: the start on the same monotonic clock as the duration, as epoch ms.
      startedAt: performance.timeOrigin + started,
      connection: this.name,
    }
    // A listener (tracing, logging, a test) must never turn a statement that ran into a failure:
    // after a BEGIN or COMMIT that would leave the connection's transaction state unknown to the
    // caller (a BEGIN it never rolls back, a COMMIT it reports as failed).
    // An async listener's rejection is observed too: left alone it would be an unhandled
    // rejection, which ends the process under Node's default `--unhandled-rejections=throw`.
    for (const listener of this.#listeners) {
      try {
        const returned: unknown = listener(event)
        if (isThenable(returned))
          returned.then(undefined, (error: unknown) => reportListenerError(listener, error))
      } catch (error) {
        reportListenerError(listener, error)
      }
    }
    return result
  }
}

/** One `afterCommit` registration inside a transaction. */
interface AfterCommitEntry {
  /** The callback, already wrapped to run in the context it was queued in. */
  readonly callback: () => void | Promise<void>
  readonly onRollback: AfterCommitCallback | undefined
  /** The level it was registered at: a rollback of that level (or one around it) drops it. */
  readonly level: TransactionLevel
}

/** Run every after-commit callback in order; report failures once all of them ran. */
async function runAfterCommit(entries: readonly AfterCommitEntry[]): Promise<void> {
  const errors: unknown[] = []
  for (const entry of entries) {
    try {
      await entry.callback()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, `${errors.length} after-commit callbacks failed`)
}

/**
 * Run the `onRollback` hooks of dropped callbacks, in order. A throwing one never stops the rest
 * and is ignored: the rollback already happened, and the caller sees the error that caused it.
 */
async function runRollbackHooks(entries: readonly AfterCommitEntry[]): Promise<void> {
  for (const entry of entries) {
    try {
      await entry.onRollback?.()
    } catch {
      // Ignored by design (see above): hooks report their own errors (the queue logs them).
    }
  }
}

/** The warning code a throwing query listener is reported with. */
export const QUERY_LISTENER_WARNING = 'STRUTVANE_QUERY_LISTENER_FAILED'

/** Listeners already reported: each failing listener is reported once, not once per statement. */
const reportedListeners = new WeakSet<object>()

/**
 * Report a query listener that threw or rejected, without failing the statement it listened to.
 *
 * **Once per listener, and never its message:** the warning goes to stderr, outside the logger's
 * redaction, and a listener's error message may quote the statement's bound values. So only the
 * error's class name is named (`TypeError`), and a listener failing on every statement produces
 * one warning, not a flood.
 */
function reportListenerError(listener: object, error: unknown): void {
  if (reportedListeners.has(listener)) return
  reportedListeners.add(listener)
  if (typeof process === 'undefined' || typeof process.emitWarning !== 'function') return
  process.emitWarning(
    `A db.onQuery() listener failed (${errorKind(error)}). The statement itself succeeded; fix the listener so it never throws or rejects. Later failures of the same listener are not reported again.`,
    { type: 'Warning', code: QUERY_LISTENER_WARNING },
  )
}

/**
 * An error's class name, when it is a plain identifier (never free text from the error). Reading
 * it must not throw either (a Proxy, a throwing `name` getter): the report would then fail the
 * statement, or become an unhandled rejection, all over again.
 */
function errorKind(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error
    const name: unknown = error.name
    return typeof name === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : 'Error'
  } catch {
    return 'unknown'
  }
}

/** Is `value` a promise-like (what an `async` listener returns)? */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

/**
 * Refuse work on a `session()` whose connection a transaction left in an unknown state (see
 * `PinnedSession.broken`): running it would join whatever that transaction left open.
 */
function refuseUnusable(pinned: PinnedSession): void {
  if (!pinned.broken) return
  const error = new OrmError(
    'session_unusable',
    'This statement was not run: an earlier transaction in this db.session(…) could not be closed cleanly, so its connection may still be inside that transaction. Let the error end the session(…) block; the connection is then discarded and the next session starts clean.',
  )
  // The transaction's own error, so whoever sees this refusal can still see what went wrong.
  if (pinned.brokenBy !== undefined) error.cause = pinned.brokenBy
  throw error
}

/** Wait for `promise` to settle, ignoring its outcome (its own awaiters handle a rejection). */
async function settled(promise: Promise<unknown> | undefined): Promise<void> {
  if (promise !== undefined) await promise.then(noop, noop)
}

function noop(): void {
  // Intentionally empty: used to swallow an outcome that is handled elsewhere.
}

/**
 * Whether `error` is SQLite's `SQLITE_BUSY` (another connection holds the lock). node:sqlite
 * reports the primary result code as `errcode` (5, or an extended code whose low byte is 5).
 */
function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { readonly errcode?: unknown }).errcode
  return typeof code === 'number' && (code & 0xff) === 5
}

/** Wait `ms`; `true` as soon as `signal` fires instead (the timer is cleared either way). */
function pauseUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted === true) {
      resolve(true)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(false)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** `lock_outside_transaction`: a row lock outside `transaction()` (RFC-0042 W1). */
function lockOutsideTransaction(): OrmUsageError {
  return new OrmUsageError(
    'lock_outside_transaction',
    'lockForUpdate() only works inside transaction(…): a lock that ends with its own statement protects nothing. Wrap the read and the writes that depend on it in db.transaction(async () => { … }).',
  )
}

/** A new error for a statement refused because its transaction or session was cancelled. */
function repeatAbort(cancelled: Cancelled): QueryAbortedError {
  return new QueryAbortedError(undefined, cancelled.error.timedOut, cancelled.error.cause)
}

/**
 * The PostgreSQL backstop statement: a transaction-local `statement_timeout` of `ms` (a whole
 * number of milliseconds from 1 to one day), **only when that lowers the limit already in force**.
 *
 * **Why it compares on the server:** a time limit longer than the pool's `statement_timeout`
 * (`timeout(60_000)` on a 5 s pool) must never raise it: the pool's limit is the outer bound
 * (RFC-0014 §3). The limit in force can come from the pool settings, a role or database default
 * (`ALTER ROLE … SET statement_timeout`) or a connection-string option, so it is read where it is
 * known for sure: `pg_settings.setting` is the session's value in milliseconds, `0` = none. The
 * `WHERE` then makes `set_config(…, true)` (= `SET LOCAL`) run only for a lower value. Both values
 * are parameters.
 *
 * @example
 * statementTimeout(4_999.2).params // ['5000', 5000]
 */
export function statementTimeout(ms: number): RenderedSql {
  if (!Number.isFinite(ms))
    throw new RangeError(`A statement timeout must be a number of milliseconds; got ${String(ms)}.`)
  const whole = Math.min(86_400_000, Math.max(1, Math.ceil(ms)))
  return {
    sql:
      "SELECT pg_catalog.set_config('statement_timeout', $1, true) FROM pg_catalog.pg_settings " +
      "WHERE name = 'statement_timeout' AND (setting::bigint = 0 OR setting::bigint > $2::bigint)",
    params: [String(whole), whole],
  }
}

/** The per-statement options the driver receives (RFC-0014 §4), without empty keys. */
function statementOf(options: RunOptions): StatementOptions {
  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  }
}

/** SQL the connection writes itself (transaction control): no values, no identifiers from input. */
function plain(text: string): RenderedSql {
  return { sql: text, params: [] }
}

/** Errors that mean "this connection is dead", as opposed to "this statement was wrong". */
function isConnectionFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return /connection (terminated|closed)|ECONNRESET|database is closed/i.test(message)
}
