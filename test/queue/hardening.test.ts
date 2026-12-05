/**
 * The queue's guarantees under pressure (RFC-0006 §4, §7, §8, §13): reservations cover every step
 * of a job, nothing the worker waits on can stall it forever, a job that finished never runs
 * again, batches always finish, batch dispatch respects the caller's transaction, and what the
 * failed store keeps is redacted. Each describe block covers one class of behaviour; the
 * real-engine versions live in database.test.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, test } from 'vitest'
import type { QueueDriver, QueueLockStore } from '../../src/contracts/queue.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { currentTenant, runWithTenant } from '../../src/database/orm/tenancy.ts'
import { MemoryBatchRepository } from '../../src/queue/batches.ts'
import {
  DEFAULT_COMPLETED_RETENTION_MS,
  MemoryCompletedJobStore,
} from '../../src/queue/completed.ts'
import { settledWithin, withDeadline } from '../../src/queue/deadline.ts'
import { MemoryQueueDriver } from '../../src/queue/drivers/memory.ts'
import { defineJob, type JobContext } from '../../src/queue/job.ts'
import { deriveId, type TransactionHooks } from '../../src/queue/manager.ts'
import type { OutboxMessage, OutboxStore } from '../../src/queue/outbox.ts'
import {
  describeError,
  MemoryFailedJobStore,
  MemoryQueueLockStore,
  redactText,
} from '../../src/queue/stores.ts'
import { Worker } from '../../src/queue/worker.ts'
import { harness, runWithDispatcher } from './support.ts'

const TENANT = '0193a000-0000-7000-8000-0000000000a1'

/** A memory driver with some methods replaced (a driver that can't renew, a push that fails). */
function wrapDriver(inner: MemoryQueueDriver, overrides: Partial<QueueDriver> = {}): QueueDriver {
  const base: QueueDriver = {
    preservesIds: true,
    push: (queue, payload, options) => inner.push(queue, payload, options),
    pop: (queue, options) => inner.pop(queue, options),
    ack: (job) => inner.ack(job),
    release: (job, delay) => inner.release(job, delay),
    extend: (job, seconds) => inner.extend(job, seconds),
    size: (queue) => inner.size(queue),
    clear: (queue) => inner.clear(queue),
  }
  return { ...base, ...overrides }
}

/** A driver without `extend`: the reservation pop() made is all a worker gets. */
function withoutExtend(inner: MemoryQueueDriver): QueueDriver {
  const { extend: _extend, ...rest } = wrapDriver(inner)
  return rest
}

/** Resolves when the signal aborts. */
function aborted(ctx: JobContext): Promise<void> {
  return new Promise((resolve) => {
    if (ctx.signal.aborted) resolve()
    else ctx.signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/** A standard schema that runs `check` before accepting the value. */
function schemaThat<T>(check: () => Promise<void> | void) {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: async (value: unknown) => {
        await check()
        return { value: value as T }
      },
    },
  }
}

/** A transaction the test opens, commits and rolls back by hand. */
function manualTransaction() {
  let open = false
  const entries: { commit: () => Promise<void>; rollback: () => Promise<void> }[] = []
  const hooks: TransactionHooks = {
    inTransaction: () => open,
    afterCommit: (commit, rollback) => {
      entries.push({ commit, rollback })
    },
  }
  return {
    hooks,
    begin() {
      open = true
    },
    async commit() {
      open = false
      for (const entry of entries.splice(0)) await entry.commit()
    },
    async rollback() {
      open = false
      for (const entry of entries.splice(0)) await entry.rollback()
    },
  }
}

/** An outbox in memory, with rows a test can edit. */
function memoryOutbox(): OutboxStore & { rows: (OutboxMessage & { dispatched: boolean })[] } {
  const rows: (OutboxMessage & { dispatched: boolean })[] = []
  return {
    rows,
    async add(message) {
      rows.push({ ...message, dispatched: false })
    },
    async claim() {
      return { messages: rows.filter((row) => !row.dispatched), claim: 'c' }
    },
    async markDispatched(id) {
      const row = rows.find((candidate) => candidate.id === id)
      if (row === undefined) return false
      row.dispatched = true
      return true
    },
    async pending() {
      return rows.filter((row) => !row.dispatched).length
    },
    async prune() {
      return 0
    },
  }
}

describe('the reservation covers every step of a job', () => {
  test('the reservation is renewed after the work before the handler, so the handler gets its whole timeout', async () => {
    const order: string[] = []
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          extend: async (job, seconds) => {
            order.push('renew')
            return inner.extend(job, seconds)
          },
        })
      },
    })
    let checking = false
    const Job = defineJob({
      name: 'renewed',
      schema: schemaThat<unknown>(() => {
        if (checking) order.push('check')
      }),
      async handle(_data: unknown) {
        order.push('handle')
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    checking = true
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(order).toEqual(['check', 'renew', 'handle'])
  })

  test('without renewals, the handler only gets what is left of the reservation, minus the margin', async () => {
    const h = harness({
      driver: (clock) => withoutExtend(new MemoryQueueDriver({ clock, retryAfter: 90 })),
    })
    let slow = false
    const Job = defineJob({
      name: 'late-start',
      // 84 s of the 90 s reservation go to the schema check: 1 s is left after the 5 s margin.
      schema: schemaThat<unknown>(() => {
        if (slow) h.clock.advance(84_000)
      }),
      async handle(_data: unknown, ctx) {
        await aborted(ctx)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    slow = true
    const started = Date.now()
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    expect(Date.now() - started).toBeLessThan(5000)
    const [record] = await h.failed.all()
    expect(record?.error.code).toBe('queue_job_timed_out')
    expect(record?.error.message).toContain('reservation was about to run out')
  })

  test('without renewals, a job with no reservation left is put back without running', async () => {
    const h = harness({
      driver: (clock) => withoutExtend(new MemoryQueueDriver({ clock, retryAfter: 90 })),
    })
    let slow = false
    let runs = 0
    const Job = defineJob({
      name: 'no-time-left',
      schema: schemaThat<unknown>(() => {
        if (slow) h.clock.advance(86_000)
      }),
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    slow = true
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('released')
    expect(runs).toBe(0)
    expect(await h.driver.size('default')).toBe(1)
    expect(h.logs.join('\n')).toContain('too little of its reservation was left')
  })

  test.each([
    ['says the reservation is gone', async () => false],
    [
      'throws',
      async (): Promise<boolean> => {
        throw new Error('connection reset (extend)')
      },
    ],
  ])('a renewal that %s means the handler never runs here', async (_name, extend) => {
    const h = harness({
      driver: (clock) => wrapDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), { extend }),
    })
    let runs = 0
    const Job = defineJob({
      name: 'not-renewed',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('lost')
    expect(runs).toBe(0)
    // Not acknowledged and not released: it is delivered again once the reservation runs out.
    expect(await h.driver.size('default')).toBe(1)
    expect(await h.manager.processNext('main', ['default'])).toBeUndefined()
    h.clock.advance(90_000)
    // Renewals still fail, so it is never run beside a possible other owner.
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('lost')
  })

  test('a timed-out handler whose reservation cannot be renewed stops the worker at once', async () => {
    let renewals = 0
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          extend: async (job, seconds) => {
            renewals++
            // The renewal before the handler works; the one after its timeout doesn't.
            return renewals === 1 ? inner.extend(job, seconds) : false
          },
        })
      },
    })
    const Job = defineJob({
      name: 'stuck-unrenewed',
      timeout: 1,
      async handle(_data: unknown) {
        await new Promise(() => {})
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const started = Date.now()
    const result = await h.manager.processNext('main', ['default'], { graceMs: 5000 })
    expect(result?.outcome).toBe('abandoned')
    // No grace was waited: without a reservation the job may be handed out again.
    expect(Date.now() - started).toBeLessThan(4000)
  })

  test('a timeout must leave the margin below retryAfter, at dispatch', async () => {
    const h = harness({ retryAfter: 90 })
    for (const timeout of [86, 85]) {
      const Job = defineJob({
        name: `too-long-${timeout}`,
        timeout,
        async handle(_data: unknown) {},
      })
      await expect(runWithDispatcher(h.manager, () => Job.dispatch({}))).rejects.toMatchObject({
        code: 'queue_timeout_not_below_retry_after',
      })
    }
    const Fits = defineJob({ name: 'fits', timeout: 84, async handle(_data: unknown) {} })
    expect(await runWithDispatcher(h.manager, () => Fits.dispatch({}))).toBeDefined()
  })
})

describe('nothing the worker waits on can stall it', () => {
  test('a failed() hook that never settles is given up on, and the worker stops (exit 2)', async () => {
    const h = harness()
    let signalled = false
    const Job = defineJob({
      name: 'hook-never-settles',
      timeout: 1,
      async handle(_data: unknown) {
        throw new Error('nope')
      },
      failed(_data, _error, ctx) {
        ctx.signal.addEventListener('abort', () => {
          signalled = true
        })
        return new Promise<void>(() => {})
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const result = await new Worker(h.manager, {
      graceMs: 50,
      stopWhenEmpty: true,
      clock: h.clock,
    }).run()
    expect(result).toMatchObject({ code: 2, reason: 'timed-out', processed: 1 })
    expect(signalled).toBe(true)
    // The job itself is done with: recorded as failed and acknowledged.
    expect(await h.driver.size('default')).toBe(0)
    expect(await h.failed.all()).toHaveLength(1)
    expect(h.logs.join('\n')).toContain('failed() hook timed out')
  })

  test('a failed() hook that stops on its signal lets the worker carry on', async () => {
    const h = harness()
    const Job = defineJob({
      name: 'hook-stops',
      timeout: 1,
      async handle(_data: unknown) {
        throw new Error('nope')
      },
      async failed(_data, _error, ctx) {
        await aborted(ctx)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const result = await new Worker(h.manager, {
      graceMs: 1000,
      stopWhenEmpty: true,
      clock: h.clock,
    }).run()
    expect(result).toMatchObject({ code: 0, reason: 'empty', processed: 1 })
  })

  test('a schema check that never settles keeps the job reserved and stops the worker', async () => {
    const h = harness()
    let hang = false
    const Job = defineJob({
      name: 'check-never-settles',
      timeout: 1,
      schema: schemaThat<unknown>(() => (hang ? new Promise<void>(() => {}) : undefined)),
      async handle(_data: unknown) {},
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    hang = true
    const result = await new Worker(h.manager, {
      graceMs: 50,
      stopWhenEmpty: true,
      clock: h.clock,
    }).run()
    expect(result).toMatchObject({ code: 2, reason: 'timed-out' })
    expect(await h.driver.size('default')).toBe(1)
    expect(await h.failed.all()).toHaveLength(0)
  })

  test('a slow schema check that settles within the grace is a failed attempt, retried', async () => {
    const h = harness()
    let slow = false
    let runs = 0
    const Job = defineJob({
      name: 'check-slow',
      timeout: 1,
      tries: 2,
      schema: schemaThat<unknown>(async () => {
        if (!slow) return
        slow = false
        await new Promise((resolve) => setTimeout(resolve, 1200))
      }),
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    slow = true
    expect((await h.manager.processNext('main', ['default'], { graceMs: 2000 }))?.outcome).toBe(
      'released',
    )
    expect(runs).toBe(0)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(1)
  })

  test('sync: a failed() hook that never settles does not hang the caller', async () => {
    const h = harness()
    const Job = defineJob({
      name: 'sync-hook-never-settles',
      timeout: 1,
      async handle(_data: unknown) {
        throw new Error('nope')
      },
      failed() {
        return new Promise<void>(() => {})
      },
    })
    h.jobs.register(Job)
    await expect(
      runWithDispatcher(h.manager, () => h.manager.dispatch(Job.with({}).onConnection('sync'))),
    ).rejects.toThrow('nope')
  }, 15_000)

  test('sync: failed() never runs while a timed-out handler may still be running', async () => {
    const h = harness()
    let hookRuns = 0
    const Job = defineJob({
      name: 'sync-handler-never-stops',
      timeout: 1,
      async handle(_data: unknown) {
        await new Promise(() => {})
      },
      failed() {
        hookRuns++
      },
    })
    h.jobs.register(Job)
    await expect(
      runWithDispatcher(h.manager, () => h.manager.dispatch(Job.with({}).onConnection('sync'))),
    ).rejects.toMatchObject({ code: 'queue_job_timed_out' })
    expect(hookRuns).toBe(0)
    expect(h.logs.join('\n')).toContain('failed() hook was not run beside it')
  }, 15_000)

  test('sync: a timed-out handler that stops within the grace still gets its failed() hook', async () => {
    const h = harness()
    let hookRuns = 0
    const Job = defineJob({
      name: 'sync-handler-stops',
      timeout: 1,
      async handle(_data: unknown, ctx) {
        await aborted(ctx)
      },
      failed() {
        hookRuns++
      },
    })
    h.jobs.register(Job)
    await expect(
      runWithDispatcher(h.manager, () => h.manager.dispatch(Job.with({}).onConnection('sync'))),
    ).rejects.toMatchObject({ code: 'queue_job_timed_out' })
    expect(hookRuns).toBe(1)
  })

  test('deadlines: an early result clears the timer; a late one is reported as a timeout', async () => {
    expect(await withDeadline(Promise.resolve(1), 10_000)).toEqual({ kind: 'ok', value: 1 })
    const failed = await withDeadline(Promise.reject('plain'), 10_000)
    expect(failed.kind === 'error' && failed.error.message).toBe('plain')
    const late = await withDeadline(new Promise<void>(() => {}), 0)
    expect(late.kind).toBe('timeout')
    expect(await settledWithin(new Promise<void>(() => {}), 10)).toBe(false)
    expect(await settledWithin(Promise.resolve(), 10)).toBe(true)
  })
})

describe('the schema check runs like the handler', () => {
  test("in the app scope and the job's tenant", async () => {
    const scope = new AsyncLocalStorage<string>()
    const h = harness({ scope: (work) => scope.run('app', work) })
    const seen: unknown[] = []
    let watching = false
    const Job = defineJob({
      name: 'scoped-check',
      schema: schemaThat<unknown>(() => {
        if (watching) seen.push(scope.getStore(), currentTenant())
      }),
      async handle(_data: unknown) {},
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => runWithTenant(TENANT, () => Job.dispatch({})))
    watching = true
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(seen).toEqual(['app', TENANT])
  })

  test('a check that throws something other than invalid data is retried, not refused', async () => {
    const h = harness()
    let failures = 0
    let runs = 0
    const Job = defineJob({
      name: 'check-needs-db',
      tries: 2,
      schema: schemaThat<unknown>(() => {
        if (failures-- > 0) throw new Error('connection reset (lookup)')
      }),
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    failures = 1
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('released')
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(1)
    expect(await h.failed.all()).toHaveLength(0)
  })

  test('on the last attempt it fails the job for good, without a failed() hook it has no data for', async () => {
    const h = harness()
    let failing = false
    let hookRuns = 0
    const Job = defineJob({
      name: 'check-keeps-failing',
      schema: schemaThat<unknown>(() => {
        if (failing) throw new Error('connection reset (lookup)')
      }),
      async handle(_data: unknown) {},
      failed() {
        hookRuns++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    failing = true
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    expect(hookRuns).toBe(0)
    expect(h.logs.join('\n')).toContain('its data could not be checked')
  })

  test('the attempt limit with data that cannot be checked fails the job without its hook', async () => {
    const h = harness()
    let failing = false
    const Job = defineJob({
      name: 'crashed-then-unchecked',
      schema: schemaThat<unknown>(() => {
        if (failing) throw new Error('connection reset (lookup)')
      }),
      async handle(_data: unknown) {},
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    // The first delivery "crashed the worker": reserved, never finished.
    await h.driver.pop('default')
    h.clock.advance(90_000)
    failing = true
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    expect((await h.failed.all())[0]?.error.code).toBe('queue_max_attempts_exceeded')
  })
})

describe('a job that finished never runs again', () => {
  /** A harness whose driver records every payload pushed. */
  function recording() {
    const pushed: { queue: string; payload: string; id: string | undefined }[] = []
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          push: (queue, payload, options) => {
            pushed.push({ queue, payload, id: options?.id })
            return inner.push(queue, payload, options)
          },
        })
      },
    })
    return { h, pushed }
  }

  test('the same signed payload put back under its id after it ran is not run again', async () => {
    const { h, pushed } = recording()
    let runs = 0
    const Job = defineJob({
      name: 'charge-once',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    const id = await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    const [first] = pushed
    await h.driver.push('default', first?.payload ?? '', { id: id ?? '' })
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
    expect(runs).toBe(1)
    expect(await h.driver.size('default')).toBe(0)
    expect(h.events).toContainEqual(
      expect.objectContaining({
        type: 'queue.job.skipped',
        jobId: id,
        reason: 'already completed',
      }),
    )
  })

  test("a failed job's stored payload put back is not run again; queue:retry runs it as a new job", async () => {
    const { h, pushed } = recording()
    let runs = 0
    let hookRuns = 0
    const Job = defineJob({
      name: 'flaky-once',
      async handle(_data: unknown) {
        runs++
        if (runs === 1) throw new Error('first time fails')
      },
      failed() {
        hookRuns++
      },
    })
    h.jobs.register(Job)
    const id = (await runWithDispatcher(h.manager, () => Job.dispatch({}))) ?? ''
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    const record = await h.failed.find(id)
    await h.driver.push('default', record?.payload ?? '', { id })
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
    expect([runs, hookRuns]).toEqual([1, 1])
    // A deliberate retry is re-signed as a new job: a new derived id, a fresh dispatch time.
    h.clock.advance(60_000)
    expect(await h.manager.retryFailed(id)).toBe(true)
    const retried = pushed.at(-1)
    const envelope = h.signer.decode(retried?.payload ?? '')
    expect(retried?.id).toBe(deriveId(id, 'retry'))
    expect(envelope).toMatchObject({ id: deriveId(id, 'retry'), dispatchedAt: h.clock.now() })
    expect(retried?.payload).not.toBe(record?.payload)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(2)
    expect(await h.failed.all()).toHaveLength(0)
  })

  test('queue:retry while the failed job is still being acknowledged never loses it', async () => {
    let retried: Promise<boolean> | undefined
    class RetryingStore extends MemoryFailedJobStore {
      manager: { retryFailed(id: string): Promise<boolean> } | undefined
      override async log(record: Parameters<MemoryFailedJobStore['log']>[0]): Promise<void> {
        await super.log(record)
        // An operator runs queue:retry the moment the record appears, before the worker has
        // acknowledged the job's row.
        retried ??= this.manager?.retryFailed(record.id)
        await retried
      }
    }
    const store = new RetryingStore()
    const h = harness({ failed: store })
    store.manager = h.manager
    let runs = 0
    const Job = defineJob({
      name: 'retried-early',
      async handle(_data: unknown) {
        runs++
        if (runs === 1) throw new Error('first time fails')
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    expect(await retried).toBe(true)
    // The original row was acknowledged; the retried job is a separate row, still there.
    expect(await h.driver.size('default')).toBe(1)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(2)
  })

  test('an envelope older than the ledger remembers is refused; queue:retry can still run it', async () => {
    const h = harness()
    let runs = 0
    const Job = defineJob({
      name: 'waited-too-long',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    const id = (await runWithDispatcher(h.manager, () => Job.dispatch({}))) ?? ''
    h.clock.advance(DEFAULT_COMPLETED_RETENTION_MS + 1)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('poisoned')
    expect(runs).toBe(0)
    expect((await h.failed.find(id))?.error.code).toBe('queue_job_expired')
    expect(await h.manager.retryFailed(id)).toBe(true)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(1)
  })

  test('a delayed job counts its age from when it became available', async () => {
    const h = harness()
    let runs = 0
    const Job = defineJob({
      name: 'delayed-long',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}, { delay: 2 * 24 * 3600 }))
    // Eight days after dispatch, six after it became available: inside the 7-day retention.
    h.clock.advance(8 * 24 * 3_600_000)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toBe(1)
  })

  test('the memory ledger is bounded per connection and by time', async () => {
    const h = harness()
    const ledger = new MemoryCompletedJobStore({ clock: h.clock, maxPerConnection: 2 })
    await ledger.add('a', '1', 'succeeded')
    await ledger.add('a', '2', 'failed')
    await ledger.add('a', '2', 'succeeded')
    await ledger.add('a', '3', 'succeeded')
    await ledger.add('b', '1', 'failed')
    expect(await ledger.find('a', '1')).toBeUndefined()
    expect(await ledger.find('a', '2')).toBe('failed')
    expect(await ledger.find('b', '1')).toBe('failed')
    expect(await ledger.find('c', '1')).toBeUndefined()
    h.clock.advance(DEFAULT_COMPLETED_RETENTION_MS + 1)
    expect(await ledger.find('a', '3')).toBeUndefined()
    expect(await ledger.prune(h.clock.now())).toBe(3)
    expect(() => new MemoryCompletedJobStore({ retentionMs: 10 })).toThrow('at least one minute')
  })
})

describe('batches always finish', () => {
  function batchJobs(log: string[]) {
    const Item = defineJob({
      name: 'item',
      async handle(data: { fail?: boolean }) {
        log.push('item')
        if (data.fail === true) throw new Error('item failed')
      },
    })
    const Hook = defineJob({
      name: 'hook',
      async handle(data: { kind: string }) {
        log.push(`hook:${data.kind}`)
      },
    })
    return { Item, Hook }
  }

  test('a worker that stops after recording a member and before finishing: the redelivery finishes the batch', async () => {
    let dying = false
    class DyingBatches extends MemoryBatchRepository {
      override async find(id: string) {
        if (dying) throw new Error('process died')
        return super.find(id)
      }
    }
    const h = harness({
      batches: (clock) => new DyingBatches({ clock }),
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          release: async (job, delay) => {
            if (dying) throw new Error('process died')
            return inner.release(job, delay)
          },
        })
      },
    })
    const log: string[] = []
    const { Item, Hook } = batchJobs(log)
    h.jobs.register(Item, Hook)
    const id = await runWithDispatcher(h.manager, () =>
      h.manager
        .batch([Item.with({})])
        .onSuccess(Hook.with({ kind: 'then' }))
        .onFinish(Hook.with({ kind: 'finally' }))
        .dispatch(),
    )
    dying = true
    await expect(h.manager.processNext('main', ['default'])).rejects.toThrow('process died')
    dying = false
    expect(await h.manager.findBatch(id)).toMatchObject({ pending: 0, finished: false })
    h.clock.advance(90_000)
    while (await h.manager.processNext('main', ['default'])) {}
    expect(log.sort()).toEqual(['hook:finally', 'hook:then', 'item'])
    expect(await h.manager.findBatch(id)).toMatchObject({ finished: true })
    expect(h.events.filter((event) => event.type === 'queue.batch.finished')).toHaveLength(1)
  })

  test('callbacks are pushed before the batch is marked finished: a failed push is not lost', async () => {
    let pushes = 0
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          push: async (queue, payload, options) => {
            pushes++
            // Push 1 is the member; push 2 is the batch's onSuccess.
            if (pushes === 2) throw new Error('connection reset (push)')
            return inner.push(queue, payload, options)
          },
        })
      },
    })
    const log: string[] = []
    const { Item, Hook } = batchJobs(log)
    h.jobs.register(Item, Hook)
    const id = await runWithDispatcher(h.manager, () =>
      h.manager
        .batch([Item.with({})])
        .onSuccess(Hook.with({ kind: 'then' }))
        .dispatch(),
    )
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(await h.manager.findBatch(id)).toMatchObject({ pending: 0, finished: false })
    h.clock.advance(10_000)
    while (await h.manager.processNext('main', ['default'])) {}
    expect(log.sort()).toEqual(['hook:then', 'item'])
    expect(await h.manager.findBatch(id)).toMatchObject({ finished: true })
  })

  test('onFailure is pushed before the failure is marked handled: a failed push is not lost', async () => {
    let pushes = 0
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          push: async (queue, payload, options) => {
            pushes++
            // Push 1 is the member; push 2 is the batch's onFailure.
            if (pushes === 2) throw new Error('connection reset (push)')
            return inner.push(queue, payload, options)
          },
        })
      },
    })
    const log: string[] = []
    const { Item, Hook } = batchJobs(log)
    h.jobs.register(Item, Hook)
    const id = await runWithDispatcher(h.manager, () =>
      h.manager
        .batch([Item.with({ fail: true })])
        .onFailure(Hook.with({ kind: 'catch' }))
        .onFinish(Hook.with({ kind: 'finally' }))
        .dispatch(),
    )
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    expect(await h.manager.findBatch(id)).toMatchObject({ failed: 1, caught: false })
    h.clock.advance(10_000)
    while (await h.manager.processNext('main', ['default'])) {}
    expect(log.sort()).toEqual(['hook:catch', 'hook:finally', 'item'])
    expect(await h.manager.findBatch(id)).toMatchObject({
      caught: true,
      cancelled: true,
      finished: true,
    })
  })

  test('the member state says how a repeated delivery was recorded', async () => {
    const h = harness()
    const batches = new MemoryBatchRepository({ clock: h.clock })
    await batches.create({ id: 'b', name: 'n', jobIds: ['j'] })
    expect(await batches.recordSuccess('b', 'j')).toMatchObject({ counted: true, state: 'done' })
    // A repeated delivery that failed this time: not counted, and not a failure of the batch.
    expect(await batches.recordFailure('b', 'j')).toMatchObject({ counted: false, state: 'done' })
    expect(await batches.recordSuccess('b', 'missing')).toMatchObject({ state: undefined })
    expect(await batches.recordSuccess('none', 'j')).toEqual({
      counted: false,
      state: undefined,
      status: undefined,
    })
  })
})

describe("batch dispatch respects the caller's transaction", () => {
  test('afterCommit members are pushed only after the commit, and never after a rollback', async () => {
    const tx = manualTransaction()
    const h = harness({ transactions: () => tx.hooks, afterCommit: true })
    const log: string[] = []
    const Item = defineJob({
      name: 'tx-item',
      async handle(_data: unknown) {
        log.push('item')
      },
    })
    h.jobs.register(Item)
    tx.begin()
    const committed = await runWithDispatcher(h.manager, () =>
      h.manager.batch([Item.with({}), Item.with({})]).dispatch(),
    )
    expect(await h.driver.size('default')).toBe(0)
    await tx.commit()
    expect(await h.driver.size('default')).toBe(2)
    tx.begin()
    const rolledBack = await runWithDispatcher(h.manager, () =>
      h.manager.batch([Item.with({})]).dispatch(),
    )
    await tx.rollback()
    expect(await h.driver.size('default')).toBe(2)
    expect(await h.manager.findBatch(rolledBack)).toMatchObject({ cancelled: true })
    expect(await h.manager.findBatch(committed)).toMatchObject({ cancelled: false })
  })

  test('a member that opts out of afterCommit is pushed at once; outbox members go to the outbox', async () => {
    const tx = manualTransaction()
    const outbox = memoryOutbox()
    const h = harness({ transactions: () => tx.hooks, outbox: () => outbox })
    const Item = defineJob({ name: 'tx-mixed', async handle(_data: unknown) {} })
    h.jobs.register(Item)
    tx.begin()
    await runWithDispatcher(h.manager, () =>
      h.manager
        .batch([Item.with({}), Item.with({}).afterCommit(), Item.with({}).viaOutbox()])
        .dispatch(),
    )
    expect(await h.driver.size('default')).toBe(1)
    expect(outbox.rows).toHaveLength(1)
    await tx.commit()
    expect(await h.driver.size('default')).toBe(2)
  })

  test('an empty batch finishes after the commit, like its members would be pushed', async () => {
    const tx = manualTransaction()
    const h = harness({ transactions: () => tx.hooks, afterCommit: true })
    const log: string[] = []
    const Hook = defineJob({
      name: 'empty-hook',
      async handle(_data: unknown) {
        log.push('finally')
      },
    })
    h.jobs.register(Hook)
    tx.begin()
    const id = await runWithDispatcher(h.manager, () =>
      h.manager.batch([]).onFinish(Hook.with({})).dispatch(),
    )
    expect(await h.manager.findBatch(id)).toMatchObject({ finished: false })
    await tx.commit()
    expect(await h.manager.findBatch(id)).toMatchObject({ finished: true })
    expect(await h.driver.size('default')).toBe(1)
  })

  test('members that cannot be pushed after the commit cancel the batch', async () => {
    const tx = manualTransaction()
    const h = harness({
      transactions: () => tx.hooks,
      afterCommit: true,
      driver: (clock) =>
        wrapDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), {
          push: async () => {
            throw new Error('connection reset (push)')
          },
        }),
    })
    const Item = defineJob({ name: 'tx-unpushable', async handle(_data: unknown) {} })
    h.jobs.register(Item)
    tx.begin()
    const id = await runWithDispatcher(h.manager, () => h.manager.batch([Item.with({})]).dispatch())
    await tx.commit()
    expect(await h.manager.findBatch(id)).toMatchObject({ cancelled: true })
    expect(h.logs.join('\n')).toContain('could not be pushed whole')
  })
})

describe('the signed fields decide where a job runs', () => {
  test('a row moved to another queue is refused', async () => {
    const pushed: string[] = []
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          push: (queue, payload, options) => {
            pushed.push(payload)
            return inner.push(queue, payload, options)
          },
        })
      },
    })
    let runs = 0
    const Job = defineJob({
      name: 'stays-put',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    const id = (await runWithDispatcher(h.manager, () => Job.dispatch({}))) ?? ''
    await h.driver.clear('default')
    await h.driver.push('other', pushed[0] ?? '', { id })
    expect((await h.manager.processNext('main', ['other']))?.outcome).toBe('poisoned')
    expect(runs).toBe(0)
    expect((await h.failed.find(id))?.error.message).toContain('a moved row')
  })

  test('a job taken from another connection that shares the table is refused', async () => {
    const clock = createTestClock()
    const shared = new MemoryQueueDriver({ clock, retryAfter: 90 })
    const h = harness({
      clock,
      driver: () => shared,
      extraConnections: [
        {
          name: 'second',
          driver: shared,
          defaultQueue: 'default',
          retryAfter: 90,
          afterCommit: false,
        },
      ],
    })
    let runs = 0
    const Job = defineJob({
      name: 'one-connection',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('second', ['default']))?.outcome).toBe('poisoned')
    expect(runs).toBe(0)
  })

  test('the outbox relay routes by the signed envelope, and refuses a row that does not verify', async () => {
    const outbox = memoryOutbox()
    const h = harness({ outbox: () => outbox })
    const Job = defineJob({ name: 'relayed', async handle(_data: unknown) {} })
    h.jobs.register(Job)
    const id = (await runWithDispatcher(h.manager, () => Job.with({}).viaOutbox().dispatch())) ?? ''
    const row = outbox.rows[0]
    if (row === undefined) throw new Error('no outbox row')
    // The unsigned columns are edited: the relay still pushes to the signed queue.
    outbox.rows[0] = { ...row, queue: 'other', connection: 'sync' }
    outbox.rows.push({ ...row, id: 'forged', payload: '{"job":"relayed"}', dispatched: false })
    expect(await h.manager.relayOutbox()).toBe(1)
    expect(await h.driver.size('default')).toBe(1)
    expect(await h.driver.size('other')).toBe(0)
    expect(outbox.rows.every((candidate) => candidate.dispatched)).toBe(true)
    expect((await h.failed.find('forged'))?.error.code).toBe('queue_payload_tampered')
    expect((await h.manager.processNext('main', ['default']))?.jobId).toBe(id)
  })
})

describe('the failed store keeps errors redacted', () => {
  test('secret-looking values in messages are redacted, the rest kept', () => {
    expect(redactText('login failed: password=hunter2 user=ann')).toBe(
      'login failed: password=[REDACTED] user=ann',
    )
    expect(redactText('{"token":"abc.def","id":"7"}')).toBe('{"token":[REDACTED],"id":"7"}')
    expect(redactText("api_key: 'k-123', retry: 3")).toBe('api_key: [REDACTED], retry: 3')
    const leaky = 'connect postgres://app:s3cret@db:5432/main failed' // trufflehog:ignore
    const redacted = 'connect postgres://app:[REDACTED]@db:5432/main failed' // trufflehog:ignore
    expect(redactText(leaky)).toBe(redacted)
    expect(redactText('the header was Bearer eyJhbGciOi.x.y')).toBe(
      'the header was Bearer [REDACTED]',
    )
    expect(redactText('Authorization: Bearer eyJhbGciOi.x.y')).not.toContain('eyJ')
    expect(redactText('no secrets here: count=3')).toBe('no secrets here: count=3')
  })

  test('messages and stacks are redacted and bounded', () => {
    const error = new Error(`password=hunter2 ${'x'.repeat(5000)}`)
    error.stack = [
      'Error: password=hunter2',
      ...Array.from({ length: 40 }, (_, i) => `    at f${i}`),
    ].join('\n')
    const described = describeError(error)
    expect(described.message).not.toContain('hunter2')
    expect(described.message.length).toBeLessThanOrEqual(2000)
    expect(described.stack).not.toContain('hunter2')
    expect(described.stack?.split('\n')).toHaveLength(22)
    expect(described.stack).toContain('more frame(s)')
    expect(describeError('token=abc')).toEqual({ name: 'Error', message: 'token=[REDACTED]' })
  })

  test('a job error with a credential in it is stored redacted', async () => {
    const h = harness()
    const Job = defineJob({
      name: 'leaky-error',
      async handle(_data: unknown) {
        throw new Error('connect postgres://app:s3cret@db/main failed; secret=abc') // trufflehog:ignore
      },
    })
    h.jobs.register(Job)
    const id = (await runWithDispatcher(h.manager, () => Job.dispatch({}))) ?? ''
    await h.manager.processNext('main', ['default'])
    const record = await h.failed.find(id)
    expect(JSON.stringify(record?.error)).not.toMatch(/s3cret|secret=abc/)
    expect(h.logs.join('\n')).not.toContain('s3cret')
  })
})

describe('a lock store that fails never fails a job that ran', () => {
  class BrokenRelease extends MemoryQueueLockStore {
    override async release(): Promise<boolean> {
      throw new Error('lock store unreachable')
    }
  }

  test.each(['processing', 'completed'] as const)(
    'a unique job (until %s) whose lock cannot be released still succeeds',
    async (until) => {
      const h = harness({ locks: (clock): QueueLockStore => new BrokenRelease({ clock }) })
      let runs = 0
      const Job = defineJob({
        name: `unique-${until}`,
        unique: { key: () => 'k', for: 60, until },
        async handle(_data: unknown) {
          runs++
        },
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, () => Job.dispatch({}))
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
      expect(runs).toBe(1)
      expect(await h.driver.size('default')).toBe(0)
      expect(h.logs.join('\n')).toContain('could not be released; it runs out on its own')
    },
  )

  test('sync: a lock that cannot be released does not fail the dispatch', async () => {
    const h = harness({ locks: (clock): QueueLockStore => new BrokenRelease({ clock }) })
    const Job = defineJob({
      name: 'unique-sync',
      unique: { key: () => 'k', for: 60, until: 'completed' },
      async handle(_data: unknown) {},
    })
    h.jobs.register(Job)
    await expect(
      runWithDispatcher(h.manager, () => h.manager.dispatch(Job.with({}).onConnection('sync'))),
    ).resolves.toBeDefined()
  })
})

describe('the less common paths', () => {
  test('a timed-out handler that stops at once, with a reservation that is gone, is left for the next delivery', async () => {
    let renewals = 0
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          extend: async (job, seconds) => {
            renewals++
            return renewals === 1 ? inner.extend(job, seconds) : false
          },
        })
      },
    })
    const Job = defineJob({
      name: 'stops-unrenewed',
      timeout: 1,
      async handle(_data: unknown, ctx) {
        await aborted(ctx)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('lost')
    expect(await h.failed.all()).toHaveLength(0)
  })

  test('a repeated delivery whose follow-ups still fail comes back again', async () => {
    let pushes = 0
    const h = harness({
      driver: (clock) => {
        const inner = new MemoryQueueDriver({ clock, retryAfter: 90 })
        return wrapDriver(inner, {
          push: async (queue, payload, options) => {
            pushes++
            // Push 1 is the dispatch; pushes 2 and 3 (the next step) fail.
            if (pushes === 2 || pushes === 3) throw new Error('connection reset (push)')
            return inner.push(queue, payload, options)
          },
        })
      },
    })
    const runs: string[] = []
    const Step = defineJob({
      name: 'step-again',
      async handle(data: { n: string }) {
        runs.push(data.n)
      },
    })
    h.jobs.register(Step)
    await runWithDispatcher(h.manager, () =>
      h.manager.chain([Step.with({ n: '1' }), Step.with({ n: '2' })]).dispatch(),
    )
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    h.clock.advance(10_000)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
    expect(await h.driver.size('default')).toBe(1)
    h.clock.advance(10_000)
    while (await h.manager.processNext('main', ['default'])) {}
    expect(runs).toEqual(['1', '2'])
  })

  test('queue:retry of a job signed for the sync connection runs it at once', async () => {
    const h = harness()
    let runs = 0
    const Job = defineJob({
      name: 'retried-sync',
      schema: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: (value: unknown) =>
            typeof (value as { n?: unknown }).n === 'number'
              ? { value: value as { n: number } }
              : { issues: [{ message: 'n must be a number', path: ['n'] }] },
        },
      },
      async handle(_data: { n: number }) {
        runs++
      },
    })
    h.jobs.register(Job)
    const envelope = (id: string, data: { n: unknown }) => ({
      v: 1 as const,
      id,
      job: 'retried-sync',
      data: data as { n: number },
      queue: 'default',
      connection: 'sync',
      dispatchedAt: h.clock.now(),
      tries: 1,
      backoff: [0],
      timeout: 10,
    })
    const record = (id: string, payload: string) => ({
      id,
      connection: 'sync',
      queue: 'default',
      job: 'retried-sync',
      payload,
      error: { name: 'Error', message: 'x' },
      failedAt: h.clock.now(),
    })
    await h.failed.log(record('ok', h.signer.encode(envelope('ok', { n: 1 }))))
    await h.failed.log(record('bad', h.signer.encode(envelope('bad', { n: 'x' }))))
    expect(await h.manager.retryFailed('ok')).toBe(true)
    expect(runs).toBe(1)
    await expect(h.manager.retryFailed('bad')).rejects.toMatchObject({
      code: 'queue_payload_invalid',
    })
  })

  test('a failed() hook sees its batch through ctx.batch()', async () => {
    const h = harness()
    const seen: unknown[] = []
    const Job = defineJob({
      name: 'batch-hook',
      async handle(_data: unknown) {
        throw new Error('nope')
      },
      async failed(_data, _error, ctx) {
        seen.push((await ctx.batch())?.total)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () =>
      h.manager
        .batch([Job.with({})])
        .allowFailures()
        .dispatch(),
    )
    await h.manager.processNext('main', ['default'])
    expect(seen).toEqual([1])
  })

  test('a batch that cannot be cancelled after a rollback is logged, never thrown', async () => {
    const tx = manualTransaction()
    class StuckBatches extends MemoryBatchRepository {
      override async cancel(): Promise<boolean> {
        throw new Error('job_batches is locked')
      }
    }
    const h = harness({
      transactions: () => tx.hooks,
      afterCommit: true,
      batches: (clock) => new StuckBatches({ clock }),
    })
    const Item = defineJob({ name: 'tx-stuck', async handle(_data: unknown) {} })
    h.jobs.register(Item)
    tx.begin()
    await runWithDispatcher(h.manager, () => h.manager.batch([Item.with({})]).dispatch())
    await tx.rollback()
    expect(h.logs.join('\n')).toContain('A batch could not be cancelled.')
  })

  test('a refused outbox row that cannot be marked is logged and refused again later', async () => {
    const outbox = memoryOutbox()
    const h = harness({
      outbox: () => ({
        ...outbox,
        markDispatched: async () => {
          throw new Error('queue_outbox is locked')
        },
      }),
    })
    await outbox.add({
      id: 'forged',
      connection: 'main',
      queue: 'default',
      payload: '{"job":"x"}',
      availableAt: h.clock.now(),
    })
    expect(await h.manager.relayOutbox()).toBe(0)
    expect(h.logs.join('\n')).toContain('could not be marked')
    expect(await h.failed.find('forged')).toBeDefined()
  })
})
