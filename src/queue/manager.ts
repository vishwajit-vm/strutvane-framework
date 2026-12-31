/**
 * The queue manager (RFC-0006 §3, §6–§8, §10): named connections, dispatch, chains, batches,
 * unique locks, the outbox relay, the per-job lifecycle the worker drives, and the observability
 * hooks.
 *
 * The worker (`worker.ts`) is only a loop around {@link QueueManager.processNext}; everything
 * that decides what happens to a job lives here, so the `sync` connection, `dispatchSync` and the
 * worker behave the same way.
 *
 * @module
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Logger } from '../contracts/logger.ts'
import type { QueueDriver, QueueLockStore, ReservedJob } from '../contracts/queue.ts'
import { type Clock, systemClock } from '../core/clock.ts'
import { uuidv7 } from '../core/uuid.ts'
import { currentTenant, runWithTenant } from '../database/orm/tenancy.ts'
import { assertTenantId } from '../database/types.ts'
import { closestMatch } from '../support/str.ts'
import type { BatchRepository, BatchStatus } from './batches.ts'
import {
  type CompletedJobStore,
  type CompletedOutcome,
  MemoryCompletedJobStore,
} from './completed.ts'
import { settledWithin, withDeadline } from './deadline.ts'
import { isQueueError, QueueError } from './errors.ts'
import type { QueueEvent, QueueListener } from './events.ts'
import {
  backoffDelay,
  checkQueueName,
  type DispatchOptions,
  JobCall,
  type RegisteredJob,
} from './job.ts'
import type { OutboxMessage, OutboxStore } from './outbox.ts'
import {
  assertPlainData,
  type BatchInfo,
  type ChainStep,
  type Envelope,
  type EnvelopeSigner,
  type JsonData,
} from './payload.ts'
import type { JobRegistry } from './registry.ts'
import { type AttemptOutcome, isLastAttempt, runAttempt } from './runner.ts'
import { describeError, type FailedJob, type FailedJobStore } from './stores.ts'
import type { QueueDispatcher } from './tokens.ts'

/**
 * One resolved connection.
 *
 * @example
 * manager.connection('database').driver.size('default')
 */
export interface QueueConnection {
  readonly name: string
  /** `undefined` for the `sync` connection, which runs jobs at dispatch. */
  readonly driver: QueueDriver | undefined
  /** The queue jobs go to when neither the job nor the dispatch names one. */
  readonly defaultQueue: string
  /** Seconds a reservation lasts; a job timeout must stay below it. */
  readonly retryAfter: number
  /** Push only after the current transaction commits, unless a dispatch says otherwise. */
  readonly afterCommit: boolean
}

/**
 * What the manager needs to run `afterCommit` dispatches: the app's database connection, if any.
 *
 * @example
 * const tx: TransactionHooks = { inTransaction: () => db.inTransaction(), afterCommit: (fn, undo) => db.afterCommit(fn, { onRollback: undo }) }
 */
export interface TransactionHooks {
  inTransaction(): boolean
  /**
   * Run `callback` after COMMIT; `onRollback` instead when the work is undone. The manager awaits
   * the registration (not the callback), so a refusal (the transaction already ended: un-awaited
   * work) rejects the dispatch instead of losing the job or leaving an unhandled rejection.
   */
  afterCommit(callback: () => Promise<void>, onRollback: () => Promise<void>): void | Promise<void>
}

/**
 * Options for {@link QueueManager}.
 *
 * @example
 * new QueueManager({ connections: [conn], defaultConnection: 'database', signer, jobs, failed, locks, logger })
 */
export interface QueueManagerOptions {
  readonly connections: readonly QueueConnection[]
  readonly defaultConnection: string
  readonly signer: EnvelopeSigner
  readonly jobs: JobRegistry
  readonly failed: FailedJobStore
  readonly locks: QueueLockStore
  readonly logger: Logger
  readonly clock?: Clock
  /** Runs job handlers inside the app (container, config, database). */
  readonly scope?: <TResult>(work: () => Promise<TResult>) => Promise<TResult>
  readonly transactions?: () => TransactionHooks | undefined
  /** Jitter source for exponential backoff (tests pass a fixed one). */
  readonly random?: () => number
  /** Where batches live (database by default); without it `Bus.batch` is refused. */
  readonly batches?: BatchRepository
  /** The transactional outbox (database only); without it `viaOutbox` is refused. */
  readonly outbox?: () => OutboxStore | undefined
  /**
   * The completed-job ledger: ids that finished, so a copy of one is never run again. Default: a
   * per-process memory ledger (apps on the database get the shared `queue_completed` table).
   */
  readonly completed?: CompletedJobStore
}

/** Extra envelope fields for one push. */
interface EnvelopeExtras {
  readonly chain?: readonly ChainStep[] | undefined
  readonly chainCatch?: ChainStep | undefined
  readonly unique?: Envelope['unique']
  readonly batch?: BatchInfo | undefined
  readonly id?: string
  readonly tenantId?: string | undefined
  /** The push delay: signed as `notBefore`, which the ledger counts an envelope's age from. */
  readonly delaySeconds?: number
}

/**
 * What processing one reserved job ended with (the worker uses it for its counters and exits).
 *
 * @example
 * const result = await manager.processNext('database', ['default'])
 */
export interface ProcessResult {
  readonly jobId: string
  readonly job: string
  /**
   * `abandoned`: the handler outlived its timeout and its grace period and is still running. The
   * job stays reserved (no second worker gets it before `retryAfter`), and the worker must stop
   * so its supervisor starts a clean process. `duplicate`: the job had already finished (the
   * completed-job ledger knows its id), so it was not run again. `lost`: the reservation ran out
   * or could not be renewed, and the job was left for its next delivery.
   */
  readonly outcome:
    | 'processed'
    | 'released'
    | 'failed'
    | 'poisoned'
    | 'lost'
    | 'abandoned'
    | 'duplicate'
  /**
   * The job is done with, but its `failed()` hook outlived its deadline and grace and is still
   * running: the worker must stop, like after `abandoned`.
   */
  readonly stuck?: boolean
}

/** Per-call worker overrides. */
export interface ProcessOptions {
  /** Override every job's timeout (the worker's `--timeout`). */
  readonly timeoutSeconds?: number
  /** Milliseconds a timed-out handler gets to stop before the job is abandoned. Default 5000. */
  readonly graceMs?: number
}

/**
 * A chain being built: `Bus.chain([...]).onFailure(Job.with(x)).dispatch()`.
 *
 * @example
 * await manager.chain([Resize.with({ id }), Publish.with({ id })]).dispatch()
 */
export class PendingChain {
  readonly #manager: QueueManager
  readonly #calls: readonly JobCall[]
  readonly #catch: JobCall | undefined

  constructor(manager: QueueManager, calls: readonly JobCall[], onFailure?: JobCall) {
    this.#manager = manager
    this.#calls = calls
    this.#catch = onFailure
  }

  /** The job pushed once when a step fails for good. */
  onFailure(call: JobCall): PendingChain {
    return new PendingChain(this.#manager, this.#calls, call)
  }

  /** Push the first step (it carries the rest). Resolves to its id. */
  dispatch(): Promise<string | undefined> {
    return this.#manager.dispatchChain(this.#calls, this.#catch)
  }
}

/**
 * A batch being built: `Bus.batch([...]).onSuccess(Done.with(x)).dispatch()`.
 *
 * @example
 * const id = await manager.batch(rows.map((row) => ImportRow.with(row))).name('import').dispatch()
 */
export class PendingBatch {
  readonly #manager: QueueManager
  readonly #calls: readonly JobCall[]
  readonly #options: BatchOptions

  constructor(manager: QueueManager, calls: readonly JobCall[], options: BatchOptions = {}) {
    this.#manager = manager
    this.#calls = calls
    this.#options = options
  }

  /** A name for dashboards and `findBatch`. */
  name(name: string): PendingBatch {
    return new PendingBatch(this.#manager, this.#calls, { ...this.#options, name })
  }

  /** Keep going when a job fails for good (the batch is not cancelled; `onSuccess` is skipped). */
  allowFailures(): PendingBatch {
    return new PendingBatch(this.#manager, this.#calls, { ...this.#options, allowFailures: true })
  }

  /**
   * Pushed once when every job succeeded (Laravel's `then`; renamed because an object with a
   * `then` method is a thenable, and `await`ing the builder would call it).
   */
  onSuccess(call: JobCall): PendingBatch {
    return new PendingBatch(this.#manager, this.#calls, { ...this.#options, onSuccess: call })
  }

  /** Pushed once, on the first job that failed for good (Laravel's `catch`). */
  onFailure(call: JobCall): PendingBatch {
    return new PendingBatch(this.#manager, this.#calls, { ...this.#options, onFailure: call })
  }

  /** Pushed once when every job has finished, successfully or not (Laravel's `finally`). */
  onFinish(call: JobCall): PendingBatch {
    return new PendingBatch(this.#manager, this.#calls, { ...this.#options, onFinish: call })
  }

  /** Create the batch and push its jobs. Resolves to the batch id. */
  dispatch(): Promise<string> {
    return this.#manager.dispatchBatch(this.#calls, this.#options)
  }
}

/**
 * What a batch is built with.
 *
 * @example
 * const options: BatchOptions = { name: 'import', allowFailures: true }
 */
export interface BatchOptions {
  readonly name?: string
  readonly allowFailures?: boolean
  readonly onSuccess?: JobCall
  readonly onFailure?: JobCall
  readonly onFinish?: JobCall
}

const SYNC = 'sync'

/**
 * The queue manager.
 *
 * @example
 * await manager.dispatch(SendWelcomeEmail.with({ userId }))
 */
export class QueueManager implements QueueDispatcher {
  readonly #connections = new Map<string, QueueConnection>()
  readonly #default: string
  readonly #signer: EnvelopeSigner
  readonly #clock: Clock
  readonly #listeners = new Set<QueueListener>()
  readonly #options: QueueManagerOptions
  /** The job registry the worker resolves names with. */
  readonly jobs: JobRegistry
  /** The failed-job store. */
  readonly failed: FailedJobStore
  /** The lock store unique jobs use. */
  readonly locks: QueueLockStore
  readonly #logger: Logger
  readonly #completed: CompletedJobStore
  #relayDisabled = false
  /** After a transient outbox error, no relay before this time (ms). */
  #relayRetryAt = 0

  constructor(options: QueueManagerOptions) {
    for (const connection of options.connections) {
      checkQueueName(connection.defaultQueue)
      this.#connections.set(connection.name, connection)
    }
    this.#options = options
    this.#signer = options.signer
    this.#clock = options.clock ?? systemClock
    this.jobs = options.jobs
    this.failed = options.failed
    this.locks = options.locks
    this.#logger = options.logger.child({ component: 'queue' })
    this.#completed = options.completed ?? new MemoryCompletedJobStore({ clock: this.#clock })
    this.#default = options.defaultConnection
    this.connection(options.defaultConnection)
  }

  /** The default connection's name. */
  get defaultConnection(): string {
    return this.#default
  }

  /** Every connection name. */
  get connectionNames(): readonly string[] {
    return [...this.#connections.keys()]
  }

  /**
   * A connection by name (default when omitted); `queue_connection_unknown` otherwise.
   *
   * @example
   * manager.connection('database').driver
   */
  connection(name: string = this.#default): QueueConnection {
    const found = this.#connections.get(name)
    if (found !== undefined) return found
    const guess = closestMatch(name, [...this.#connections.keys()])
    throw new QueueError(
      'queue_connection_unknown',
      `No queue connection is called "${name}".`,
      guess === undefined
        ? `Add it to connections in config/queue.ts (known: ${[...this.#connections.keys()].join(', ')}).`
        : `Did you mean "${guess}"?`,
    )
  }

  /**
   * Subscribe to queue events; returns the unsubscribe function.
   *
   * @example
   * const stop = manager.listen((event) => events.push(event))
   */
  listen(listener: QueueListener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Emit an event to every listener (errors are logged, never thrown). */
  emit(event: Omit<QueueEvent, 'at'>): void {
    const full: QueueEvent = { at: this.#clock.now(), ...event }
    for (const listener of this.#listeners) {
      try {
        listener(full)
      } catch (error) {
        this.#logger.warn('A queue event listener threw; the event was skipped for it.', {
          event: full.type,
          error: describeError(error).message,
        })
      }
    }
  }

  /**
   * Start a chain.
   *
   * @example
   * await manager.chain([A.with(a), B.with(b)]).dispatch()
   */
  chain(calls: readonly JobCall[]): PendingChain {
    return new PendingChain(this, calls)
  }

  /**
   * Start a batch.
   *
   * @example
   * await manager.batch(rows.map((row) => ImportRow.with(row))).onSuccess(Done.with({})).dispatch()
   */
  batch(calls: readonly JobCall[]): PendingBatch {
    return new PendingBatch(this, calls)
  }

  #batches(): BatchRepository {
    const batches = this.#options.batches
    if (batches === undefined)
      throw new QueueError(
        'queue_not_configured',
        'Batches need a batch store, and this queue has none.',
        'Batches live in the job_batches tables: run node strut queue:table && node strut migrate, and use a database-backed app.',
      )
    return batches
  }

  /**
   * A batch's progress, or `undefined`.
   *
   * @example
   * const batch = await manager.findBatch(id)
   */
  async findBatch(id: string): Promise<BatchStatus | undefined> {
    return this.#batches().find(id)
  }

  /**
   * Cancel a batch: its jobs still run unless they check `ctx.batch()`, and `onSuccess` never runs.
   *
   * @example
   * await manager.cancelBatch(id)
   */
  async cancelBatch(id: string): Promise<boolean> {
    return this.#batches().cancel(id)
  }

  /**
   * Remove finished or cancelled batches older than `beforeMs` (`queue:prune-batches`).
   *
   * @example
   * await manager.pruneBatches(Date.now() - 24 * 3_600_000)
   */
  async pruneBatches(beforeMs: number): Promise<number> {
    return this.#batches().prune(beforeMs)
  }

  /**
   * Remove dispatched outbox rows older than `beforeMs` (`queue:prune-outbox`); 0 without an
   * outbox.
   *
   * @example
   * await manager.pruneOutbox(Date.now() - 24 * 3_600_000)
   */
  async pruneOutbox(beforeMs: number): Promise<number> {
    const outbox = this.#options.outbox?.()
    return outbox === undefined ? 0 : outbox.prune(beforeMs)
  }

  /**
   * Create a batch and push its jobs (see {@link PendingBatch}). Each member is pushed the way a
   * single dispatch of it would be: `viaOutbox` members go into the outbox in the caller's
   * transaction, and `afterCommit` members (the dispatch option, or the connection's default)
   * wait for the caller's transaction to commit and are never pushed after a rollback (which
   * cancels the batch).
   */
  async dispatchBatch(calls: readonly JobCall[], options: BatchOptions): Promise<string> {
    const batches = this.#batches()
    const id = uuidv7()
    const info: BatchInfo = {
      id,
      allowFailures: options.allowFailures === true,
      ...(options.onSuccess === undefined
        ? {}
        : { onSuccess: this.#step(options.onSuccess, 'batch.onSuccess') }),
      ...(options.onFailure === undefined
        ? {}
        : { onFailure: this.#step(options.onFailure, 'batch.onFailure') }),
      ...(options.onFinish === undefined
        ? {}
        : { onFinish: this.#step(options.onFinish, 'batch.onFinish') }),
    }
    // Build (and so validate) every envelope before anything is stored or pushed.
    const members: BatchMember[] = []
    for (const [index, call] of calls.entries()) {
      if (call.job.uniqueLock(call.data) !== undefined)
        throw new QueueError(
          'queue_invalid_option',
          `The "${call.job.name}" job is unique and can't be part of a batch (batch[${index}]).`,
          'Dispatch unique jobs on their own; a skipped member would leave the batch unfinished.',
        )
      const connection = call.options.connection ?? call.job.options.connection ?? this.#default
      const delay = this.#delaySeconds(call.options)
      const envelope = await this.#envelope(call, connection, { batch: info, delaySeconds: delay })
      this.#signer.encode(envelope)
      members.push({ envelope, call, delay })
    }
    const tenantId = currentTenant()
    const tx = this.#options.transactions?.()
    const inTransaction = tx?.inTransaction() === true
    const outboxed: BatchMember[] = []
    const now: BatchMember[] = []
    const later: BatchMember[] = []
    for (const member of members) {
      const connection = this.connection(member.envelope.connection)
      if (member.call.options.viaOutbox === true) outboxed.push(member)
      else if (inTransaction && (member.call.options.afterCommit ?? connection.afterCommit))
        later.push(member)
      else now.push(member)
    }
    // An empty batch finishes at once, or after the commit like a member would be pushed.
    const finishLater =
      members.length === 0 && inTransaction && this.connection(this.#default).afterCommit
    await batches.create({
      id,
      name: options.name ?? '',
      jobIds: members.map((member) => member.envelope.id),
    })
    try {
      for (const member of outboxed)
        await this.#addToOutbox(
          this.connection(member.envelope.connection),
          member.envelope,
          member.delay,
        )
      for (const member of now) await this.#pushMember(member)
    } catch (error) {
      await batches.cancel(id)
      throw error
    }
    if (tx !== undefined && (later.length > 0 || finishLater)) {
      try {
        await tx.afterCommit(
          async () => {
            try {
              for (const member of later) await this.#pushMember(member)
              if (members.length === 0) await this.#finishBatch(info, tenantId, this.#default)
            } catch (error) {
              // The caller's transaction committed already: nothing to throw to. The batch is
              // cancelled so it can't wait forever for members that were never pushed.
              this.#logger.error('A batch dispatched after commit could not be pushed whole.', {
                batchId: id,
                error: describeError(error).message,
              })
              await this.#cancelQuietly(id)
            }
          },
          () => this.#cancelQuietly(id),
        )
      } catch (error) {
        // Refused (the transaction already ended): nothing will push the rest, so the batch
        // must not wait for it.
        await this.#cancelQuietly(id)
        throw error
      }
    } else if (members.length === 0) {
      await this.#finishBatch(info, tenantId, this.#default)
    }
    return id
  }

  #pushMember(member: BatchMember): Promise<void> {
    return this.#push(
      this.connection(member.envelope.connection),
      member.envelope,
      member.delay,
      member.call.job,
    )
  }

  /** Cancel a batch, logging (never throwing) when the batch store can't be reached. */
  async #cancelQuietly(id: string): Promise<void> {
    try {
      await this.#batches().cancel(id)
    } catch (error) {
      this.#logger.error('A batch could not be cancelled.', {
        batchId: id,
        error: describeError(error).message,
      })
    }
  }

  /**
   * Queue a job (see `Job.dispatch`). Resolves to its id, or `undefined` when a unique job's
   * lock is held.
   */
  async dispatch(call: JobCall): Promise<string | undefined> {
    return this.#dispatch(call, undefined, undefined)
  }

  /** Push the first step of a chain; it carries the rest. */
  async dispatchChain(
    calls: readonly JobCall[],
    onFailure: JobCall | undefined,
  ): Promise<string | undefined> {
    const [first, ...rest] = calls
    if (first === undefined)
      throw new QueueError(
        'queue_invalid_option',
        'A chain needs at least one job.',
        'Pass the jobs in order: Bus.chain([A.with(a), B.with(b)]).',
      )
    const steps = rest.map((call, index) => this.#step(call, `chain[${index + 1}]`))
    const catchStep = onFailure === undefined ? undefined : this.#step(onFailure, 'chain.catch')
    return this.#dispatch(first, steps, catchStep)
  }

  /**
   * Run a job now in this process, through the whole lifecycle (validation, tenant, retries
   * without delays, `failed()`); the final error is thrown to the caller.
   */
  async dispatchSync(call: JobCall): Promise<void> {
    const connection = call.options.connection ?? call.job.options.connection ?? this.#default
    const envelope = await this.#envelope(call, connection, {})
    await this.#runSync(envelope, call.job)
  }

  #step(call: JobCall, path: string): ChainStep {
    const data = assertPlainData(call.data, `${path}.data`)
    const delay = this.#delaySeconds(call.options)
    return {
      job: call.job.name,
      data,
      ...(call.options.queue === undefined ? {} : { queue: checkQueueName(call.options.queue) }),
      ...(call.options.connection === undefined ? {} : { connection: call.options.connection }),
      ...(delay === 0 ? {} : { delaySeconds: delay }),
    }
  }

  #delaySeconds(options: DispatchOptions): number {
    const { delay } = options
    if (delay === undefined) return 0
    const seconds =
      delay instanceof Date ? Math.ceil((delay.getTime() - this.#clock.now()) / 1000) : delay
    if (!Number.isInteger(seconds) && !(delay instanceof Date))
      throw new QueueError(
        'queue_invalid_option',
        `A dispatch delay must be whole seconds or a Date; got ${String(delay)}.`,
        'Pass delay: 60 or delay: new Date(...).',
      )
    return Math.max(0, seconds)
  }

  async #envelope(
    call: JobCall,
    connectionName: string,
    extras: EnvelopeExtras,
  ): Promise<Envelope> {
    const { chain, chainCatch, unique, batch, id, delaySeconds = 0 } = extras
    const connection = this.connection(connectionName)
    const options = call.job.options
    const queue = checkQueueName(call.options.queue ?? options.queue ?? connection.defaultQueue)
    const data: JsonData = assertPlainData(call.data)
    await call.job.parse(data)
    if (connection.driver !== undefined)
      checkTimeoutFits(
        options.timeout,
        connection.retryAfter,
        connection.name,
        `The "${call.job.name}" job's timeout`,
      )
    const tenantId = 'tenantId' in extras ? extras.tenantId : currentTenant()
    if (tenantId !== undefined) assertTenantId(tenantId)
    const now = this.#clock.now()
    return {
      v: 1,
      id: id ?? uuidv7(),
      job: call.job.name,
      data,
      queue,
      connection: connection.name,
      dispatchedAt: now,
      ...(delaySeconds > 0 ? { notBefore: now + delaySeconds * 1000 } : {}),
      tries: options.tries,
      backoff: options.backoff,
      timeout: options.timeout,
      ...(options.retryUntil === undefined ? {} : { retryUntil: now + options.retryUntil * 1000 }),
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(chain === undefined || chain.length === 0 ? {} : { chain }),
      ...(chainCatch === undefined ? {} : { chainCatch }),
      ...(unique === undefined ? {} : { unique }),
      ...(batch === undefined ? {} : { batch }),
    }
  }

  async #dispatch(
    call: JobCall,
    chain: readonly ChainStep[] | undefined,
    chainCatch: ChainStep | undefined,
  ): Promise<string | undefined> {
    const connectionName = call.options.connection ?? call.job.options.connection ?? this.#default
    const connection = this.connection(connectionName)
    const lock = call.job.uniqueLock(call.data)
    let unique: Envelope['unique']
    if (lock !== undefined) {
      const owner = randomBytes(12).toString('base64url')
      const key = uniqueLockKey(call.job.name, currentTenant(), lock.key)
      if (!(await this.locks.acquire(key, owner, lock.for))) {
        this.emit({
          type: 'queue.job.skipped',
          connection: connection.name,
          job: call.job.name,
          reason: 'unique lock held',
        })
        return undefined
      }
      unique = { key, owner, until: lock.until }
    }
    try {
      const delay = this.#delaySeconds(call.options)
      const envelope = await this.#envelope(call, connection.name, {
        chain,
        chainCatch,
        unique,
        delaySeconds: delay,
      })
      if (call.options.viaOutbox === true) {
        // In the caller's transaction (if any): the job exists exactly when the data committed.
        await this.#addToOutbox(connection, envelope, delay)
        // A rollback undoes the outbox row, but not a lock held elsewhere (Redis, memory, another
        // connection): give it back then, or the next dispatch is skipped for `for` seconds.
        const tx = unique === undefined ? undefined : this.#options.transactions?.()
        if (tx?.inTransaction() === true)
          await tx.afterCommit(
            async () => {},
            () => this.#releaseUniqueQuietly(envelope),
          )
        return envelope.id
      }
      const push = async (): Promise<void> => {
        await this.#push(connection, envelope, delay, call.job)
      }
      const afterCommit = call.options.afterCommit ?? connection.afterCommit
      const tx = afterCommit ? this.#options.transactions?.() : undefined
      if (tx?.inTransaction() === true) {
        await tx.afterCommit(
          async () => {
            try {
              await push()
            } catch (error) {
              this.#logger.error('A job dispatched after commit could not be pushed.', {
                jobId: envelope.id,
                job: envelope.job,
                error: describeError(error).message,
              })
              await this.#releaseUniqueQuietly(envelope)
            }
          },
          () => this.#releaseUniqueQuietly(envelope),
        )
      } else {
        await push()
      }
      return envelope.id
    } catch (error) {
      if (unique !== undefined) await this.locks.release(unique.key, unique.owner)
      throw error
    }
  }

  async #push(
    connection: QueueConnection,
    envelope: Envelope,
    delaySeconds: number,
    job: RegisteredJob,
  ): Promise<void> {
    if (connection.driver === undefined) {
      await this.#runSync(envelope, job)
      return
    }
    await connection.driver.push(envelope.queue, this.#signer.encode(envelope), {
      id: envelope.id,
      ...(delaySeconds > 0 ? { delaySeconds } : {}),
    })
    this.emit({
      type: 'queue.job.queued',
      connection: connection.name,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      ...(delaySeconds > 0 ? { delaySeconds } : {}),
    })
  }

  async #addToOutbox(
    connection: QueueConnection,
    envelope: Envelope,
    delaySeconds: number,
  ): Promise<void> {
    const outbox = this.#options.outbox?.()
    if (outbox === undefined || connection.driver === undefined)
      throw new QueueError(
        'queue_not_configured',
        connection.driver === undefined
          ? `The "${connection.name}" connection runs jobs at dispatch, so it can't go through the outbox.`
          : 'viaOutbox needs the queue_outbox table on the app database, and this queue has no outbox.',
        'Use a queued connection (such as database) and run node strut queue:table && node strut migrate.',
      )
    await outbox.add({
      id: envelope.id,
      connection: connection.name,
      queue: envelope.queue,
      payload: this.#signer.encode(envelope),
      availableAt: this.#clock.now() + delaySeconds * 1000,
    })
    this.emit({
      type: 'queue.job.queued',
      connection: connection.name,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      reason: 'outbox',
      ...(delaySeconds > 0 ? { delaySeconds } : {}),
    })
  }

  /**
   * Move due outbox rows to their queues (one relay tick; workers run it when idle). Returns how
   * many rows were pushed. A row that can't be pushed stays claimed until its claim runs out,
   * then is tried again.
   *
   * @example
   * await manager.relayOutbox()
   */
  async relayOutbox(limit = 20): Promise<number> {
    if (this.#relayDisabled || this.#clock.now() < this.#relayRetryAt) return 0
    const outbox = this.#options.outbox?.()
    if (outbox === undefined) return 0
    let claimed: Awaited<ReturnType<OutboxStore['claim']>>
    try {
      claimed = await outbox.claim(limit, 60)
    } catch (error) {
      const message = describeError(error).message
      if (MISSING_TABLE.test(message)) {
        // An app that never created the outbox table: say it once and stop trying in this
        // process, instead of an error on every idle tick.
        this.#relayDisabled = true
        this.#logger.warn('The outbox relay is off in this process: there is no outbox table.', {
          error: message,
          hint: 'Run node strut queue:table && node strut migrate if you dispatch with viaOutbox.',
        })
      } else {
        // Anything else (a failover, a deadlock) is transient: try again in 30 seconds.
        this.#relayRetryAt = this.#clock.now() + 30_000
        this.#logger.error('The outbox could not be read; the relay tries again in 30 seconds.', {
          error: message,
        })
      }
      return 0
    }
    const { messages, claim } = claimed
    let pushed = 0
    for (const message of messages) {
      // Routed by the signed envelope only: the row's connection and queue columns are not
      // signed, so an edited row can't send a job somewhere else.
      let envelope: Envelope
      try {
        envelope = this.#signer.decode(message.payload)
      } catch (error) {
        await this.#refuseOutboxRow(outbox, message, claim, error)
        continue
      }
      try {
        const driver = this.connection(envelope.connection).driver
        if (driver === undefined) throw new Error(`"${envelope.connection}" has no queue driver.`)
        await driver.push(envelope.queue, message.payload, { id: envelope.id })
        await outbox.markDispatched(message.id, claim)
        pushed++
      } catch (error) {
        this.#logger.error(
          'An outbox row could not be pushed; it is retried when its claim runs out.',
          {
            jobId: message.id,
            connection: envelope.connection,
            error: describeError(error).message,
          },
        )
      }
    }
    return pushed
  }

  /** An outbox row that doesn't verify: to the failed store, and never pushed. */
  async #refuseOutboxRow(
    outbox: OutboxStore,
    message: OutboxMessage,
    claim: string,
    error: unknown,
  ): Promise<void> {
    this.#logger.warn('An outbox row was refused and moved to the failed jobs without running.', {
      jobId: message.id,
      errorCode: errorCode(error),
    })
    await this.#recordFailure({
      id: message.id,
      connection: message.connection,
      queue: message.queue,
      job: jobNameOf(message.payload),
      payload: message.payload,
      error: describeError(error),
      failedAt: this.#clock.now(),
    })
    try {
      await outbox.markDispatched(message.id, claim)
    } catch (markError) {
      this.#logger.error('A refused outbox row could not be marked; it is refused again later.', {
        jobId: message.id,
        error: describeError(markError).message,
      })
    }
  }

  /** The `sync` path: attempts back to back, in this process; the final error is thrown. */
  async #runSync(envelope: Envelope, job: RegisteredJob): Promise<void> {
    // The same bytes a worker would see: what can't be signed can't run synchronously either.
    this.#signer.encode(envelope)
    const timeoutMs = envelope.timeout * 1000
    const parsed = await this.#parseFor(job, envelope, timeoutMs)
    if (parsed.kind !== 'ok') throw parsed.error
    if (envelope.unique?.until === 'processing') await this.#releaseUniqueQuietly(envelope)
    for (let attempt = 1; ; attempt++) {
      const started = this.#clock.now()
      const outcome = await this.#attempt(job, parsed.data, envelope, attempt, SYNC, {})
      if (outcome.kind === 'done') {
        await this.#successFollowUps(envelope)
        this.#emitProcessed(envelope, SYNC, attempt, started)
        return
      }
      // A job that keeps releasing itself must still stop: a release counts as an attempt.
      // A timed-out handler may still be running: never start another attempt beside it.
      const final =
        outcome.kind === 'failed' ? outcome.final || outcome.timedOut : attempt >= envelope.tries
      if (!final) continue
      const error = outcome.kind === 'failed' ? outcome.error : releasedTooOften(envelope)
      await this.#recordFinalFailure(envelope, error, SYNC, attempt, undefined)
      // failed() never runs beside a handler that may still be running: it gets the grace to
      // stop, and the hook is skipped (and said so) when it doesn't.
      const stopped =
        outcome.kind !== 'failed' ||
        !outcome.timedOut ||
        (await settledWithin(outcome.settled, DEFAULT_GRACE_MS))
      if (stopped)
        await this.#runFailedHook(envelope, error, SYNC, attempt, job, parsed.data, {
          limitMs: timeoutMs,
          graceMs: DEFAULT_GRACE_MS,
        })
      else
        this.#logger.error(
          'A job timed out and its handler is still running, so its failed() hook was not run beside it.',
          { jobId: envelope.id, job: envelope.job, attempt },
        )
      await this.#failureFollowUps(envelope)
      this.#emitFailed(envelope, SYNC, attempt, error)
      throw error
    }
  }

  #attempt(
    job: RegisteredJob,
    data: unknown,
    envelope: Envelope,
    attempt: number,
    connection: string,
    options: ProcessOptions & { readonly limitMs?: number },
  ): Promise<AttemptOutcome> {
    this.emit({
      type: 'queue.job.processing',
      connection,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      attempt,
    })
    return runAttempt({
      job,
      data,
      envelope,
      attempt,
      connection,
      logger: this.#logger,
      now: () => this.#clock.now(),
      findBatch: (id) => this.#options.batches?.find(id) ?? Promise.resolve(undefined),
      ...(this.#options.scope === undefined ? {} : { scope: this.#options.scope }),
      ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
      ...(options.limitMs === undefined ? {} : { limitMs: options.limitMs }),
    })
  }

  /**
   * Run `work` the way a handler runs: inside the app scope (container, config, database) and
   * the job's tenant, so a schema check or a `failed()` hook that reads through the ORM sees the
   * same tenant scope and RLS setting as `handle()`.
   */
  #inJobScope<T>(envelope: Envelope, work: () => Promise<T>): Promise<T> {
    const scope = this.#options.scope ?? (<R>(inner: () => Promise<R>): Promise<R> => inner())
    const tenantId = envelope.tenantId
    return Promise.resolve().then(() =>
      scope(() => (tenantId === undefined ? work() : runWithTenant(tenantId, work))),
    )
  }

  /**
   * The job's schema check, in the job's scope, with a deadline. A schema that refuses the data
   * is permanent (`invalid`: a poison message); anything else it throws (a database it reads was
   * down) or running out of time is an attempt that failed, and is retried like one.
   */
  async #parseFor(job: RegisteredJob, envelope: Envelope, limitMs: number): Promise<ParseOutcome> {
    const result = await withDeadline(
      this.#inJobScope(envelope, () => job.parse(envelope.data)),
      limitMs,
    )
    if (result.kind === 'ok') return { kind: 'ok', data: result.value }
    if (result.kind === 'error')
      return isQueueError(result.error) && result.error.code === 'queue_payload_invalid'
        ? { kind: 'invalid', error: result.error }
        : { kind: 'failed', error: result.error, timedOut: false, settled: Promise.resolve() }
    return {
      kind: 'failed',
      error: new QueueError(
        'queue_job_timed_out',
        `The "${envelope.job}" job's data check (its schema) ran longer than ${Math.max(0, Math.round(limitMs / 1000))}s.`,
        'Keep schema checks fast; move lookups that can be slow into the handler, where ctx.signal stops them on timeout.',
      ),
      timedOut: true,
      settled: result.settled,
    }
  }

  /**
   * Reserve and process the next job from the first of `queues` that has one. `undefined` when
   * every queue is empty. This is one turn of the worker loop.
   *
   * @example
   * while (await manager.processNext('database', ['high', 'default'])) {}
   */
  async processNext(
    connectionName: string,
    queues: readonly string[],
    options: ProcessOptions = {},
  ): Promise<ProcessResult | undefined> {
    const connection = this.connection(connectionName)
    const driver = connection.driver
    if (driver === undefined)
      throw new QueueError(
        'queue_invalid_option',
        `The "${connection.name}" connection runs jobs at dispatch; there is nothing to work.`,
        'Run the worker on a queued connection, such as database: node strut queue:work database.',
      )
    for (const queue of queues) {
      const reserved = await driver.pop(checkQueueName(queue), {
        visibilitySeconds: connection.retryAfter,
      })
      if (reserved !== undefined) return this.#process(connection, driver, reserved, options)
    }
    return undefined
  }

  async #process(
    connection: QueueConnection,
    driver: QueueDriver,
    reserved: ReservedJob,
    options: ProcessOptions,
  ): Promise<ProcessResult> {
    let envelope: Envelope
    let job: RegisteredJob
    try {
      envelope = this.#signer.decode(reserved.payload)
      // A driver that keeps ids stores each job under its envelope's id: a signed envelope copied
      // into another row (a replay) carries a different id, and is refused.
      if (driver.preservesIds === true && envelope.id !== reserved.id)
        throw new QueueError(
          'queue_payload_tampered',
          'A queued job was refused because its row id does not match its signed id (a copied row).',
          'Jobs are written by the framework only; look for something writing to the jobs table directly.',
        )
      // The signed connection and queue must be where the job was reserved: a row moved to
      // another queue (or into another connection's table) is refused, never run there.
      if (envelope.connection !== connection.name || envelope.queue !== reserved.queue)
        throw new QueueError(
          'queue_payload_tampered',
          `A queued job was refused because it was signed for queue "${envelope.queue}" on "${envelope.connection}" but reserved from "${reserved.queue}" on "${connection.name}" (a moved row).`,
          'Jobs are written by the framework only; to run a failed job again use node strut queue:retry, which routes it by its signed fields.',
        )
      job = this.jobs.require(envelope.job)
      if (envelope.tenantId !== undefined) assertTenantId(envelope.tenantId)
    } catch (error) {
      return this.#poison(connection, driver, reserved, error)
    }
    const attempt = reserved.attempts
    const ctx: Processing = {
      connection,
      driver,
      reserved,
      envelope,
      job,
      attempt,
      options,
      hold: new Reservation(driver, reserved, connection.retryAfter, this.#clock, this.#logger),
      base: { jobId: envelope.id, job: envelope.job },
    }
    // A job that already finished never runs again (a copy put back, or a worker that crashed
    // after recording it); only its idempotent follow-ups are completed.
    const completed = await this.#completed.find(connection.name, envelope.id)
    if (completed !== undefined) return this.#redelivered(ctx, completed)
    // Older than the ledger remembers: refused by age, so no copy slips through once the record
    // of its run is gone.
    const expired = this.#expired(envelope)
    if (expired !== undefined) return this.#poison(connection, driver, reserved, expired)
    const timeoutMs = (options.timeoutSeconds ?? envelope.timeout) * 1000
    const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
    const parsed = await this.#parseFor(job, envelope, Math.min(timeoutMs, ctx.hold.budgetMs()))
    if (parsed.kind === 'invalid') return this.#poison(connection, driver, reserved, parsed.error)
    if (
      parsed.kind === 'failed' &&
      parsed.timedOut &&
      !(await settledWithin(parsed.settled, ctx.hold.graceMs(graceMs)))
    )
      return this.#abandon(ctx, 'its data check')
    const data = parsed.kind === 'ok' ? { value: parsed.data } : undefined
    const now = this.#clock.now()
    if (
      attempt > envelope.tries ||
      (envelope.retryUntil !== undefined && now > envelope.retryUntil)
    ) {
      const error = new QueueError(
        'queue_max_attempts_exceeded',
        `The "${envelope.job}" job was attempted ${attempt - 1} time(s) without finishing; its limit is ${envelope.tries}.`,
        'An earlier attempt probably crashed or killed the worker (memory, a native crash). Check the worker logs around this job id.',
      )
      return this.#finalFailure(ctx, error, data)
    }
    if (parsed.kind === 'failed')
      return this.#failedAttempt(ctx, parsed.error, isLastAttempt(envelope, attempt, now), data)
    if (envelope.unique?.until === 'processing') await this.#releaseUniqueQuietly(envelope)
    // Everything so far (the claim, decoding, the ledger, the schema check) ran on the
    // reservation pop() made: renew it, so the handler gets its whole timeout inside it.
    if ((await ctx.hold.renew()) === 'lost') return this.#lost(ctx, 'its handler ran')
    const limitMs = ctx.hold.budgetMs()
    if (limitMs <= 0) {
      // Only on a driver that can't renew: too little of the reservation is left to run safely.
      const ok = await driver.release(reserved, 0)
      this.#logger.warn(
        'A job was put back without running: too little of its reservation was left. Raise retryAfter, or use a driver that can renew reservations.',
        { jobId: envelope.id, job: envelope.job, attempt },
      )
      return { ...ctx.base, outcome: ok ? 'released' : 'lost' }
    }
    const started = this.#clock.now()
    const outcome = await this.#attempt(job, parsed.data, envelope, attempt, connection.name, {
      ...options,
      limitMs,
    })
    if (outcome.kind === 'failed' && outcome.timedOut) {
      // The handler may still be running: keep the job reserved (so no second worker starts it)
      // until it really stops. If the reservation can't be kept, don't wait at all: the worker
      // stops, and the job comes back to a clean process.
      const renewed = await ctx.hold.renew()
      const stopped = await settledWithin(
        outcome.settled,
        renewed === 'lost' ? 0 : ctx.hold.graceMs(graceMs),
      )
      if (!stopped) return this.#abandon(ctx, 'its handler')
      if (renewed === 'lost') return this.#lost(ctx, 'its timed-out attempt was settled')
    }
    if (outcome.kind === 'done') return this.#succeeded(ctx, started)
    if (outcome.kind === 'released') {
      const ok = await driver.release(reserved, outcome.delaySeconds)
      this.emit({
        type: 'queue.job.released',
        connection: connection.name,
        queue: envelope.queue,
        jobId: envelope.id,
        job: envelope.job,
        attempt,
        delaySeconds: outcome.delaySeconds,
      })
      return { ...ctx.base, outcome: ok ? 'released' : 'lost' }
    }
    return this.#failedAttempt(ctx, outcome.error, outcome.final, data)
  }

  /** An attempt failed: retried with backoff while attempts remain, else failed for good. */
  async #failedAttempt(
    ctx: Processing,
    error: Error,
    final: boolean,
    data: ParsedData | undefined,
  ): Promise<ProcessResult> {
    if (final) return this.#finalFailure(ctx, error, data)
    const { envelope, connection, attempt } = ctx
    const delay = backoffDelay(envelope.backoff, attempt, this.#options.random)
    const ok = await ctx.driver.release(ctx.reserved, delay)
    this.#logger.warn('A job attempt failed; it will be retried.', {
      jobId: envelope.id,
      job: envelope.job,
      attempt,
      retryInSeconds: delay,
      errorCode: errorCode(error),
    })
    this.emit({
      type: 'queue.job.released',
      connection: connection.name,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      attempt,
      delaySeconds: delay,
      errorCode: errorCode(error),
    })
    return { ...ctx.base, outcome: ok ? 'released' : 'lost' }
  }

  /** The handler succeeded: record it, then the follow-ups, then acknowledge. */
  async #succeeded(ctx: Processing, started: number): Promise<ProcessResult> {
    const { connection, envelope } = ctx
    // Recorded before anything else: from here on a second delivery never runs the handler. If
    // the record can't be written, the job is not acknowledged (at-least-once).
    await this.#completed.add(connection.name, envelope.id, 'succeeded')
    const followUps = await this.#successFollowUps(envelope)
    this.#emitProcessed(envelope, connection.name, ctx.attempt, started)
    if (followUps === 'retry') return this.#followUpsLater(ctx, 'processed', false)
    const acked = await this.#ack(ctx.driver, ctx.reserved, envelope)
    return { ...ctx.base, outcome: acked ? 'processed' : 'lost' }
  }

  /** The job failed for good: failed store, failed() hook, ledger, follow-ups, acknowledge. */
  async #finalFailure(
    ctx: Processing,
    error: Error,
    data: ParsedData | undefined,
  ): Promise<ProcessResult> {
    const { connection, envelope, attempt, job, options } = ctx
    await this.#recordFinalFailure(envelope, error, connection.name, attempt, ctx.reserved.payload)
    let stuck = false
    if (data === undefined) {
      this.#logger.warn("A job's failed() hook was not run: its data could not be checked.", {
        jobId: envelope.id,
        job: envelope.job,
      })
    } else {
      // The hook gets the job's timeout too, inside a renewed reservation; a reservation that
      // can't be kept leaves the hook to the worker that gets the job next.
      if ((await ctx.hold.renew()) === 'lost') return this.#lost(ctx, 'its failed() hook ran')
      const timeoutMs = (options.timeoutSeconds ?? envelope.timeout) * 1000
      const hook = await this.#runFailedHook(
        envelope,
        error,
        connection.name,
        attempt,
        job,
        data.value,
        {
          limitMs: Math.min(timeoutMs, ctx.hold.budgetMs()),
          graceMs: ctx.hold.graceMs(options.graceMs ?? DEFAULT_GRACE_MS),
        },
      )
      stuck = hook === 'stuck'
    }
    await this.#completed.add(connection.name, envelope.id, 'failed')
    const followUps = await this.#failureFollowUps(envelope)
    this.#emitFailed(envelope, connection.name, attempt, error)
    if (followUps === 'retry') return this.#followUpsLater(ctx, 'failed', stuck)
    await this.#ack(ctx.driver, ctx.reserved, envelope)
    return { ...ctx.base, outcome: 'failed', ...(stuck ? { stuck: true } : {}) }
  }

  /**
   * A job the ledger says already finished: never run again. Its follow-ups are repeated (they
   * are idempotent), which completes a job whose worker crashed after recording it, and is a
   * no-op for a copy of one that finished long ago.
   */
  async #redelivered(ctx: Processing, completed: CompletedOutcome): Promise<ProcessResult> {
    const { connection, envelope } = ctx
    this.#logger.warn('A job that already finished was delivered again; it was not run again.', {
      jobId: envelope.id,
      job: envelope.job,
      outcome: completed,
    })
    this.emit({
      type: 'queue.job.skipped',
      connection: connection.name,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      reason: 'already completed',
    })
    const followUps =
      completed === 'succeeded'
        ? await this.#successFollowUps(envelope)
        : await this.#failureFollowUps(envelope)
    if (followUps === 'retry') return this.#followUpsLater(ctx, 'duplicate', false)
    const acked = await this.#ack(ctx.driver, ctx.reserved, envelope)
    return { ...ctx.base, outcome: acked ? 'duplicate' : 'lost' }
  }

  /**
   * A follow-up failed for a reason that can pass (a database or driver error): put the job back
   * for a few seconds instead of acknowledging it. It comes back as already finished, so only
   * the follow-ups run again.
   */
  async #followUpsLater(
    ctx: Processing,
    outcome: 'processed' | 'failed' | 'duplicate',
    stuck: boolean,
  ): Promise<ProcessResult> {
    const ok = await ctx.driver.release(ctx.reserved, FOLLOW_UP_RETRY_SECONDS)
    this.#logger.warn(
      'A job finished, but what has to happen after it is not done yet; it comes back in a few seconds to finish that (it does not run again).',
      { jobId: ctx.envelope.id, job: ctx.envelope.job, retryInSeconds: FOLLOW_UP_RETRY_SECONDS },
    )
    return { ...ctx.base, outcome: ok ? outcome : 'lost', ...(stuck ? { stuck: true } : {}) }
  }

  /** The handler (or the schema check) outlived its deadline and its grace. */
  #abandon(ctx: Processing, what: string): ProcessResult {
    this.#logger.error(
      `A job outlived its timeout and did not stop (${what}); it stays reserved and comes back after retryAfter. The worker stops so a clean process can take over.`,
      {
        jobId: ctx.envelope.id,
        job: ctx.envelope.job,
        attempt: ctx.attempt,
        retryAfter: ctx.connection.retryAfter,
      },
    )
    return { ...ctx.base, outcome: 'abandoned' }
  }

  /** The reservation could not be kept: stop here and let the job be delivered again. */
  #lost(ctx: Processing, before: string): ProcessResult {
    this.#logger.warn(
      `A job's reservation could not be renewed before ${before}; it was left for the next delivery instead of risking two workers on it.`,
      { jobId: ctx.envelope.id, job: ctx.envelope.job, attempt: ctx.attempt },
    )
    return { ...ctx.base, outcome: 'lost' }
  }

  /** `queue_job_expired` when the envelope is older than the completed-job ledger remembers. */
  #expired(envelope: Envelope): QueueError | undefined {
    const since = envelope.notBefore ?? envelope.dispatchedAt
    const age = this.#clock.now() - since
    if (age <= this.#completed.retentionMs) return undefined
    return new QueueError(
      'queue_job_expired',
      `The "${envelope.job}" job became available ${Math.floor(age / 3_600_000)} hour(s) ago, longer than finished jobs are remembered, so it can't be told apart from a copy of one that already ran.`,
      'If it should still run, use node strut queue:retry with its id (it is re-signed as a new job); raise completed.retentionDays in config/queue.ts for jobs that wait longer.',
    )
  }

  async #ack(driver: QueueDriver, reserved: ReservedJob, envelope: Envelope): Promise<boolean> {
    const acked = await driver.ack(reserved)
    if (!acked)
      this.#logger.warn(
        'A job finished after its reservation ran out; another worker may run it again. Keep job timeouts below retryAfter.',
        { jobId: envelope.id, job: envelope.job },
      )
    return acked
  }

  /**
   * Report an error a worker survived (it backs off and carries on).
   *
   * @example
   * manager.reportWorkerError('database', error)
   */
  reportWorkerError(connection: string, error: unknown): void {
    this.#logger.error('The queue worker hit an error; it backs off and carries on.', {
      connection,
      errorCode: errorCode(error),
      error: describeError(error).message,
    })
    this.emit({ type: 'queue.worker.error', connection, errorCode: errorCode(error) })
  }

  /**
   * Record a failed job without ever throwing: a failed store that can't be written (a
   * missing table, a value the column refuses) must not take the worker down with it.
   */
  async #recordFailure(record: FailedJob): Promise<void> {
    try {
      await this.failed.log(record)
    } catch (storeError) {
      this.#logger.error('A failed job could not be written to the failed-job store.', {
        jobId: record.id,
        job: record.job,
        errorCode: record.error.code ?? record.error.name,
        storeError: describeError(storeError).message,
      })
    }
  }

  /** A payload that can't run: straight to the failed store, acknowledged, never retried. */
  async #poison(
    connection: QueueConnection,
    driver: QueueDriver,
    reserved: ReservedJob,
    error: unknown,
  ): Promise<ProcessResult> {
    const code = errorCode(error)
    const name = jobNameOf(reserved.payload)
    this.#logger.warn('A queued job was refused and moved to the failed jobs without running.', {
      jobId: reserved.id,
      queue: reserved.queue,
      errorCode: code,
    })
    await this.#recordFailure({
      id: reserved.id,
      connection: connection.name,
      queue: reserved.queue,
      job: name,
      payload: reserved.payload,
      error: describeError(error),
      failedAt: this.#clock.now(),
    })
    await driver.ack(reserved)
    this.emit({
      type: 'queue.job.failed',
      connection: connection.name,
      queue: reserved.queue,
      jobId: reserved.id,
      job: name,
      attempt: reserved.attempts,
      errorCode: code,
    })
    return { jobId: reserved.id, job: name, outcome: 'poisoned' }
  }

  #emitProcessed(envelope: Envelope, connection: string, attempt: number, started: number): void {
    this.emit({
      type: 'queue.job.processed',
      connection,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      attempt,
      durationMs: this.#clock.now() - started,
    })
  }

  #emitFailed(envelope: Envelope, connection: string, attempt: number, error: Error): void {
    this.emit({
      type: 'queue.job.failed',
      connection,
      queue: envelope.queue,
      jobId: envelope.id,
      job: envelope.job,
      attempt,
      errorCode: errorCode(error),
    })
  }

  /** Log a final failure and write it to the failed store (when there is a payload to keep). */
  async #recordFinalFailure(
    envelope: Envelope,
    error: Error,
    connection: string,
    attempt: number,
    payload: string | undefined,
  ): Promise<void> {
    this.#logger.error('A job failed for good.', {
      jobId: envelope.id,
      job: envelope.job,
      attempt,
      errorCode: errorCode(error),
    })
    if (payload === undefined) return
    await this.#recordFailure({
      id: envelope.id,
      connection,
      queue: envelope.queue,
      job: envelope.job,
      payload,
      error: describeError(error),
      failedAt: this.#clock.now(),
    })
  }

  /**
   * Run the job's `failed()` hook in the job's scope and tenant, with a deadline like a handler:
   * on timeout its signal is aborted and it gets the grace to stop. `stuck` when it still hasn't:
   * the worker finishes the job's bookkeeping and then stops, so a clean process takes over.
   */
  async #runFailedHook(
    envelope: Envelope,
    error: Error,
    connection: string,
    attempt: number,
    job: RegisteredJob,
    data: unknown,
    limits: { readonly limitMs: number; readonly graceMs: number },
  ): Promise<'ok' | 'stuck'> {
    const controller = new AbortController()
    const hook = (): Promise<void> =>
      job.onFailure(data, error, {
        jobId: envelope.id,
        attempt,
        queue: envelope.queue,
        connection,
        tenantId: envelope.tenantId,
        signal: controller.signal,
        log: this.#logger.child({ jobId: envelope.id, job: envelope.job, attempt }),
        batchId: envelope.batch?.id,
        batch: () => this.findBatchOf(envelope),
        release() {},
        fail() {},
      })
    const result = await withDeadline(this.#inJobScope(envelope, hook), limits.limitMs)
    if (result.kind === 'ok') return 'ok'
    if (result.kind === 'error') {
      this.#logger.error("A job's failed() hook threw.", {
        jobId: envelope.id,
        job: envelope.job,
        error: describeError(result.error).message,
      })
      return 'ok'
    }
    const timedOut = new QueueError(
      'queue_job_timed_out',
      `The "${envelope.job}" job's failed() hook ran longer than ${Math.max(0, Math.round(limits.limitMs / 1000))}s.`,
      'Keep failed() short (record the failure, notify), and pass ctx.signal to slow calls so they stop on timeout.',
    )
    controller.abort(timedOut)
    this.#logger.error("A job's failed() hook timed out; its signal was aborted.", {
      jobId: envelope.id,
      job: envelope.job,
      errorCode: timedOut.code,
    })
    return (await settledWithin(result.settled, limits.graceMs)) ? 'ok' : 'stuck'
  }

  /**
   * Run a follow-up (the next chain step, the batch bookkeeping) without letting its failure undo
   * the job that already ran. A permanent failure (a renamed job or a changed schema in a later
   * deploy: a `QueueError`) is logged and reported, and the job is still acknowledged; anything
   * else (a database or driver error) is `retry`: the job comes back to finish its follow-ups.
   */
  async #followUp(
    envelope: Envelope,
    code: string,
    work: () => Promise<void>,
  ): Promise<'ok' | 'retry'> {
    try {
      await work()
      return 'ok'
    } catch (error) {
      const permanent = isQueueError(error)
      this.#logger.error(
        permanent
          ? 'A job finished, but what had to happen after it could not.'
          : 'A job finished, but what has to happen after it failed for now; it is tried again.',
        {
          jobId: envelope.id,
          job: envelope.job,
          errorCode: code,
          cause: errorCode(error),
          error: describeError(error).message,
        },
      )
      this.emit({
        type: 'queue.job.failed',
        connection: envelope.connection,
        queue: envelope.queue,
        jobId: envelope.id,
        job: envelope.job,
        errorCode: code,
      })
      return permanent ? 'ok' : 'retry'
    }
  }

  /** After success: the next chain step, the `completed` unique lock, the batch. Idempotent. */
  async #successFollowUps(envelope: Envelope): Promise<'ok' | 'retry'> {
    const results: ('ok' | 'retry')[] = []
    const [next, ...rest] = envelope.chain ?? []
    if (next !== undefined)
      // Pushed before this job is acknowledged, with an id derived from this one: a crash in
      // between makes the second push a no-op on drivers with idempotent pushes (and the ledger
      // refuses a second run on the others).
      results.push(
        await this.#followUp(envelope, 'queue_chain_push_failed', () =>
          this.#pushStep(next, rest, envelope, deriveId(envelope.id, 'chain-next')),
        ),
      )
    if (envelope.unique?.until === 'completed') await this.#releaseUniqueQuietly(envelope)
    const batch = envelope.batch
    if (batch !== undefined)
      results.push(
        await this.#followUp(envelope, 'queue_batch_update_failed', async () => {
          const recorded = await this.#batches().recordSuccess(batch.id, envelope.id)
          if (recorded.status?.pending === 0)
            await this.#finishBatch(batch, envelope.tenantId, envelope.connection)
        }),
      )
    return results.includes('retry') ? 'retry' : 'ok'
  }

  /** After a final failure: the chain's catch job, the unique lock, the batch. Idempotent. */
  async #failureFollowUps(envelope: Envelope): Promise<'ok' | 'retry'> {
    const results: ('ok' | 'retry')[] = []
    const chainCatch = envelope.chainCatch
    if (chainCatch !== undefined)
      results.push(
        await this.#followUp(envelope, 'queue_chain_push_failed', () =>
          this.#pushStep(chainCatch, [], envelope, deriveId(envelope.id, 'chain-catch')),
        ),
      )
    await this.#releaseUniqueQuietly(envelope)
    const batch = envelope.batch
    if (batch !== undefined)
      results.push(
        await this.#followUp(envelope, 'queue_batch_update_failed', () =>
          this.#batchFailure(batch, envelope),
        ),
      )
    return results.includes('retry') ? 'retry' : 'ok'
  }

  async #pushStep(
    step: ChainStep,
    rest: readonly ChainStep[],
    parent: Pick<Envelope, 'tenantId' | 'chainCatch'>,
    id: string,
  ): Promise<void> {
    const job = this.jobs.require(step.job)
    const call = new JobCall(job, step.data, {
      ...(step.queue === undefined ? {} : { queue: step.queue }),
      ...(step.connection === undefined ? {} : { connection: step.connection }),
    })
    const connectionName = step.connection ?? job.options.connection ?? this.#default
    const delay = step.delaySeconds ?? 0
    const envelope = await this.#envelope(call, connectionName, {
      chain: rest,
      chainCatch: rest.length > 0 ? parent.chainCatch : undefined,
      id,
      tenantId: parent.tenantId,
      delaySeconds: delay,
    })
    await this.#push(this.connection(connectionName), envelope, delay, job)
  }

  /**
   * A batch member failed for good: count it once; on the batch's first failure cancel it
   * (unless failures are allowed) and push `onFailure`, *then* mark it caught, so a crash in
   * between repeats the (idempotent) push instead of losing it.
   */
  async #batchFailure(batch: BatchInfo, envelope: Envelope): Promise<void> {
    const batches = this.#batches()
    const recorded = await batches.recordFailure(batch.id, envelope.id)
    // Only a member that really failed may trigger onFailure (not a repeated delivery of one
    // that succeeded).
    if (recorded.state === 'failed' && recorded.status !== undefined && !recorded.status.caught) {
      if (!batch.allowFailures) await batches.cancel(batch.id)
      if (batch.onFailure !== undefined)
        await this.#pushStep(batch.onFailure, [], envelope, deriveId(batch.id, 'batch-failure'))
      await batches.claimCaught(batch.id)
    }
    if (recorded.status?.pending === 0)
      await this.#finishBatch(batch, envelope.tenantId, envelope.connection)
  }

  /**
   * Nothing pending: push `onSuccess` (no failures, not cancelled) and `onFinish`, then mark the
   * batch finished. The pushes use ids derived from the batch id, so repeating them (two members
   * finishing at once, a redelivery after a crash) is recognised as the same job.
   */
  async #finishBatch(
    batch: BatchInfo,
    tenantId: string | undefined,
    connection: string,
  ): Promise<void> {
    const batches = this.#batches()
    const status = await batches.find(batch.id)
    if (status === undefined || status.pending > 0 || status.finished) return
    const parent: Pick<Envelope, 'tenantId'> = tenantId === undefined ? {} : { tenantId }
    if (batch.onSuccess !== undefined && status.failed === 0 && !status.cancelled)
      await this.#pushStep(batch.onSuccess, [], parent, deriveId(batch.id, 'batch-success'))
    if (batch.onFinish !== undefined)
      await this.#pushStep(batch.onFinish, [], parent, deriveId(batch.id, 'batch-finish'))
    if (!(await batches.claimFinished(batch.id))) return
    // Once per batch (the mark above is a CAS), for dashboards; never the members' data.
    this.emit({
      type: 'queue.batch.finished',
      connection,
      batchId: batch.id,
      reason: status.cancelled ? 'cancelled' : status.failed > 0 ? 'failed' : 'succeeded',
    })
  }

  /** The batch of a job's envelope, if any. */
  findBatchOf(envelope: Envelope): Promise<BatchStatus | undefined> {
    if (envelope.batch === undefined || this.#options.batches === undefined)
      return Promise.resolve(undefined)
    return this.#options.batches.find(envelope.batch.id)
  }

  async #releaseUnique(envelope: Envelope): Promise<void> {
    if (envelope.unique === undefined) return
    await this.locks.release(envelope.unique.key, envelope.unique.owner)
  }

  /**
   * Release a unique lock without ever failing the job: a lock store that can't be reached
   * leaves the lock to run out on its own (`for` seconds), which is logged.
   */
  async #releaseUniqueQuietly(envelope: Envelope): Promise<void> {
    try {
      await this.#releaseUnique(envelope)
    } catch (error) {
      this.#logger.warn("A unique job's lock could not be released; it runs out on its own.", {
        jobId: envelope.id,
        job: envelope.job,
        errorCode: 'queue_unique_release_failed',
        cause: errorCode(error),
      })
    }
  }

  /**
   * Push a failed job again (`queue:retry`, RFC-0006 §7.2): the stored payload is verified first
   * (a tampered one is refused), then **re-signed as a new job**: a new id derived from the
   * failed one (retrying the same record twice is recognised as one job), a fresh dispatch time
   * and attempt count. The failed job's own id stays recorded as finished, so a copy of its old
   * payload never runs; and the new row never collides with the old one while a worker is still
   * acknowledging it. Then the record is removed from the failed store.
   *
   * @example
   * await manager.retryFailed(id)
   */
  async retryFailed(id: string): Promise<boolean> {
    const record = await this.failed.find(id)
    if (record === undefined) return false
    const failed = this.#signer.decode(record.payload)
    // Routed by the signed envelope, never by the (unsigned) failed_jobs columns.
    const connection = this.connection(failed.connection)
    const now = this.#clock.now()
    const { notBefore: _notBefore, retryUntil, ...kept } = failed
    const envelope: Envelope = {
      ...kept,
      id: deriveId(failed.id, 'retry'),
      dispatchedAt: now,
      ...(retryUntil === undefined ? {} : { retryUntil: now + (retryUntil - failed.dispatchedAt) }),
    }
    if (connection.driver === undefined) {
      await this.#runSync(envelope, this.jobs.require(envelope.job))
    } else {
      await connection.driver.push(envelope.queue, this.#signer.encode(envelope), {
        id: envelope.id,
      })
      this.emit({
        type: 'queue.job.queued',
        connection: connection.name,
        queue: envelope.queue,
        jobId: envelope.id,
        job: envelope.job,
        reason: `retry of ${failed.id}`,
      })
    }
    await this.failed.forget(id)
    return true
  }
}

/** Milliseconds a timed-out handler (or hook) gets to stop before it is abandoned. */
const DEFAULT_GRACE_MS = 5000

/** Seconds before a job whose follow-ups failed for now comes back to finish them. */
const FOLLOW_UP_RETRY_SECONDS = 10

/**
 * Seconds a reservation must outlast a job's timeout (RFC-0006 §4): the work before the handler
 * (claiming, decoding, the ledger, the schema check) and the grace a timed-out handler gets to
 * stop both happen inside the reservation, plus room for clocks that disagree a little. A job
 * timeout must therefore be at most `retryAfter - 5` seconds.
 */
export const RESERVATION_MARGIN_SECONDS = 5

/**
 * Throw `queue_timeout_not_below_retry_after` unless `timeout` leaves the reservation margin
 * below `retryAfter`.
 *
 * @example
 * checkTimeoutFits(60, 90, 'database', 'The "import" job timeout') // ok
 */
export function checkTimeoutFits(
  timeout: number,
  retryAfter: number,
  connection: string,
  what: string,
): void {
  if (timeout + RESERVATION_MARGIN_SECONDS < retryAfter) return
  throw new QueueError(
    'queue_timeout_not_below_retry_after',
    `${what} (${timeout}s) does not stay ${RESERVATION_MARGIN_SECONDS}s below the "${connection}" connection's retryAfter (${retryAfter}s).`,
    `Keep timeouts at most retryAfter - ${RESERVATION_MARGIN_SECONDS}: lower the timeout, or raise retryAfter on the "${connection}" connection in config/queue.ts (create that file if the app has none), or a slow job could be handed to a second worker while it still runs.`,
  )
}

/** Jobs already reported by {@link warnJobTimeouts}, per manager: each is logged once per process. */
const reportedTimeouts = new WeakMap<QueueManager, Set<string>>()

/**
 * Log one warning for every registered job whose timeout does not stay
 * {@link RESERVATION_MARGIN_SECONDS} below its connection's `retryAfter`, the rule
 * {@link checkTimeoutFits} enforces at dispatch. Returns the job names warned about by this call.
 *
 * **Why:** dispatch refuses such a job (`queue_timeout_not_below_retry_after`), but an add-on that
 * dispatches in the background (a thumbnail after an upload) catches the refusal, so the work
 * silently never happens: media-library 0.1.0's 300 s conversion job on the default 90 s
 * `retryAfter` (strutvane-media-library#14). Checking when the jobs are known (after every
 * provider booted, and after `queue:work` discovered `app/jobs`) makes the mismatch visible
 * before the first dispatch.
 *
 * **A warning, not a refusal:** the app works without the job, and stopping its boot over one
 * add-on's job would take everything down; dispatch still refuses the job (fail closed), and
 * the warning says how to fix it. The connection checked is the one dispatch uses when the call
 * names none: the job's own `connection`, else the default. Jobs on a connection without a
 * driver (`sync`, which runs inline and reserves nothing) and on a connection this app doesn't
 * have (dispatch reports that with its own code) are skipped.
 *
 * @example
 * warnJobTimeouts(app.make(QueueManagerToken), app.make(LoggerToken)) // ['media.convert']
 */
export function warnJobTimeouts(manager: QueueManager, logger: Logger): readonly string[] {
  const reported = reportedTimeouts.get(manager) ?? new Set<string>()
  reportedTimeouts.set(manager, reported)
  const warned: string[] = []
  for (const name of manager.jobs.names()) {
    const job = manager.jobs.get(name)
    if (job === undefined || reported.has(name)) continue
    let connection: QueueConnection
    try {
      connection = manager.connection(job.options.connection ?? manager.defaultConnection)
    } catch (error) {
      if (error instanceof QueueError) continue
      throw error
    }
    if (connection.driver === undefined) continue
    try {
      checkTimeoutFits(
        job.options.timeout,
        connection.retryAfter,
        connection.name,
        `The "${name}" job's timeout`,
      )
    } catch (error) {
      if (!(error instanceof QueueError)) throw error
      reported.add(name)
      warned.push(name)
      logger.warn(`${error.message} Dispatching it is refused until this is fixed.`, {
        code: error.code,
        job: name,
        connection: connection.name,
        timeout: job.options.timeout,
        retryAfter: connection.retryAfter,
        hint: error.hint,
      })
    }
  }
  return warned
}

/** One batch member, built and checked before anything is stored or pushed. */
interface BatchMember {
  readonly envelope: Envelope
  readonly call: JobCall
  readonly delay: number
}

/** A schema check's outcome on the worker. */
type ParseOutcome =
  | { readonly kind: 'ok'; readonly data: unknown }
  | { readonly kind: 'invalid'; readonly error: Error }
  | {
      readonly kind: 'failed'
      readonly error: Error
      readonly timedOut: boolean
      readonly settled: Promise<void>
    }

/** Data that passed the job's schema (absent when the check couldn't finish). */
interface ParsedData {
  readonly value: unknown
}

/** Everything one job's processing needs, passed between the steps of {@link QueueManager}. */
interface Processing {
  readonly connection: QueueConnection
  readonly driver: QueueDriver
  readonly reserved: ReservedJob
  readonly envelope: Envelope
  readonly job: RegisteredJob
  readonly attempt: number
  readonly options: ProcessOptions
  readonly hold: Reservation
  readonly base: { readonly jobId: string; readonly job: string }
}

/**
 * The reservation a worker holds on one job: when it runs out, renewing it, and how much of it
 * is left for work. Every step before and after the handler is counted against it.
 */
class Reservation {
  readonly #driver: QueueDriver
  readonly #job: ReservedJob
  readonly #seconds: number
  readonly #clock: Clock
  readonly #logger: Logger
  #until: number

  constructor(
    driver: QueueDriver,
    job: ReservedJob,
    seconds: number,
    clock: Clock,
    logger: Logger,
  ) {
    this.#driver = driver
    this.#job = job
    this.#seconds = seconds
    this.#clock = clock
    this.#logger = logger
    this.#until = job.reservedUntil
  }

  /**
   * Push the reservation out by the connection's `retryAfter`. `lost` when the driver says it
   * is no longer ours (or the renewal failed: then it can't be relied on either); `unsupported`
   * when the driver can't renew, and the original reservation is all there is.
   */
  async renew(): Promise<'ok' | 'lost' | 'unsupported'> {
    if (this.#driver.extend === undefined) return 'unsupported'
    try {
      if (!(await this.#driver.extend(this.#job, this.#seconds))) return 'lost'
    } catch (error) {
      this.#logger.warn("A job's reservation could not be renewed.", {
        jobId: this.#job.id,
        cause: errorCode(error),
      })
      return 'lost'
    }
    this.#until = this.#clock.now() + this.#seconds * 1000
    return 'ok'
  }

  /** Milliseconds of work that still fit, keeping the margin for the grace and clock skew. */
  budgetMs(): number {
    return this.#until - this.#clock.now() - RESERVATION_MARGIN_SECONDS * 1000
  }

  /** The grace a timed-out promise may get: `requested`, but never past the reservation. */
  graceMs(requested: number): number {
    return Math.min(requested, Math.max(0, this.#until - this.#clock.now()))
  }
}

/** The error of a job that released itself on every attempt. */
function releasedTooOften(envelope: Envelope): QueueError {
  return new QueueError(
    'queue_max_attempts_exceeded',
    `The "${envelope.job}" job released itself on every one of its ${envelope.tries} attempt(s).`,
    'Raise tries, or stop calling ctx.release() once the condition can no longer change.',
  )
}

/**
 * A stable id derived from another (chain steps, catch jobs): the same input gives the same id,
 * so a repeated push is recognised as the same job.
 *
 * @example
 * deriveId('0193…', 'chain-next')
 */
export function deriveId(id: string, purpose: string): string {
  const hex = createHash('sha256').update(`${id}:${purpose}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * The lock key of a unique job: per tenant (one tenant's job never blocks, or reveals, another
 * tenant's), and with the app's key hashed so it always fits the 255-character lock column.
 *
 * @example
 * uniqueLockKey('sync-account', undefined, 'acme') // 'queue:unique:_:sync-account:5f1c…'
 */
export function uniqueLockKey(job: string, tenantId: string | undefined, key: string): string {
  const hashed = createHash('sha256').update(key).digest('hex')
  return `queue:unique:${tenantId ?? '_'}:${job}:${hashed}`
}

/** Errors that mean "the table isn't there" on SQLite, PostgreSQL, MySQL and MariaDB. */
const MISSING_TABLE = /no such table|does not exist|doesn't exist|42P01|ER_NO_SUCH_TABLE/i

function errorCode(error: unknown): string {
  if (isQueueError(error)) return error.code
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : error.name
  }
  return 'Error'
}

function jobNameOf(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (parsed !== null && typeof parsed === 'object') {
      const job = (parsed as { job?: unknown }).job
      if (typeof job === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/.test(job)) return job
    }
  } catch {
    // Not JSON: there's no name to show.
  }
  return '(unknown)'
}
