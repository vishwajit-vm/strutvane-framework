/**
 * Worker and manager robustness (RFC-0006 §4, §5, §10): what happens when the parts around a job
 * misbehave. A worker must never die of one bad turn, a timed-out handler must never run beside a
 * second attempt, follow-ups (the next chain step, batch bookkeeping) must not undo a job that
 * already ran, and nothing unsigned (a copied row, a failed_jobs column, a number JSON can't
 * represent) may steer what runs.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, test } from 'vitest'
import type { QueueDriver } from '../../src/contracts/queue.ts'
import { createContainer } from '../../src/core/container.ts'
import { currentTenant, runWithTenant } from '../../src/database/orm/tenancy.ts'
import { MemoryBatchRepository } from '../../src/queue/batches.ts'
import { QueueDriversToken, registerQueueDriver } from '../../src/queue/config.ts'
import { MemoryQueueDriver } from '../../src/queue/drivers/memory.ts'
import { isMissingTableError, type QueueError } from '../../src/queue/errors.ts'
import { defineJob } from '../../src/queue/job.ts'
import { uniqueLockKey } from '../../src/queue/manager.ts'
import type { OutboxStore } from '../../src/queue/outbox.ts'
import { assertPlainData } from '../../src/queue/payload.ts'
import { type FailedJobStore, MemoryFailedJobStore } from '../../src/queue/stores.ts'
import { Worker } from '../../src/queue/worker.ts'
import { harness, runWithDispatcher } from './support.ts'

const TENANT_A = '0193a000-0000-7000-8000-0000000000a1'
const TENANT_B = '0193a000-0000-7000-8000-0000000000b2'

/** A memory driver whose methods can be made to throw (a failover, a broken connection). */
function flakyDriver(
  inner: MemoryQueueDriver,
  faults: { pop?: () => boolean; push?: (count: number) => boolean; preservesIds?: boolean },
): QueueDriver {
  let pushes = 0
  return {
    ...(faults.preservesIds === false ? {} : { preservesIds: true }),
    push: async (queue, payload, options) => {
      pushes++
      if (faults.push?.(pushes) === true) throw new Error('connection reset (push)')
      return inner.push(queue, payload, options)
    },
    pop: async (queue, options) => {
      if (faults.pop?.() === true) throw new Error('connection reset (pop)')
      return inner.pop(queue, options)
    },
    ack: (job) => inner.ack(job),
    release: (job, delay) => inner.release(job, delay),
    extend: (job, seconds) => inner.extend(job, seconds),
    size: (queue) => inner.size(queue),
    clear: (queue) => inner.clear(queue),
  }
}

/** An outbox that is always empty and counts how often it was read (or throws). */
function countingOutbox(fail?: () => Error | undefined): OutboxStore & { claims: number } {
  const store = {
    claims: 0,
    async add() {},
    async claim() {
      store.claims++
      const error = fail?.()
      if (error !== undefined) throw error
      return { messages: [], claim: 'c' }
    },
    async markDispatched() {
      return false
    },
    async pending() {
      return 0
    },
    async prune() {
      return 0
    },
  }
  return store
}

describe('the worker survives a bad turn', () => {
  test('an error while reserving is reported, the worker backs off and carries on', async () => {
    let failOnce = true
    const h = harness({
      driver: (clock) =>
        flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), {
          pop: () => {
            if (!failOnce) return false
            failOnce = false
            return true
          },
        }),
    })
    const done: number[] = []
    const Job = defineJob({
      name: 'survivor',
      async handle(data: { n: number }) {
        done.push(data.n)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({ n: 1 }))
    const result = await new Worker(h.manager, { sleep: 1, stopWhenEmpty: true }).run()
    expect(result).toMatchObject({ reason: 'empty', processed: 1 })
    expect(done).toEqual([1])
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: 'queue.worker.error', connection: 'main' }),
    )
    expect(h.logs.join('\n')).toContain('backs off and carries on')
  })

  test('a missing queue table is not a bad turn: run() fails at once with the fix (G-03)', async () => {
    let pops = 0
    const h = harness({
      driver: (clock) => {
        const driver = flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), {})
        return {
          ...driver,
          pop: async () => {
            pops++
            throw Object.assign(new Error('SQLITE_ERROR: no such table: jobs'), {
              code: 'SQLITE_ERROR',
            })
          },
        }
      },
    })
    const started = Date.now()
    // No --stop-when-empty and an hour of sleep: before, this worker looped for ever.
    const failure = await new Worker(h.manager, { sleep: 3600 }).run().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(Date.now() - started).toBeLessThan(5000)
    expect(pops).toBe(1)
    expect(failure).toMatchObject({ name: 'QueueError', code: 'queue_tables_missing' })
    expect((failure as QueueError).hint).toBe(
      'Create them: node strut queue:table, then node strut migrate.',
    )
    expect((failure as Error).message).toContain('for the "main" connection')
    expect(h.events.at(-1)).toMatchObject({
      type: 'queue.worker.stopping',
      reason: 'tables-missing',
    })
  })

  test('--max-time ends an idle worker and a backing-off one on time (G-04)', async () => {
    const idle = harness()
    const started = Date.now()
    const result = await new Worker(idle.manager, { maxTime: 1, sleep: 3600 }).run()
    expect(result).toMatchObject({ reason: 'max-time', processed: 0 })
    expect(Date.now() - started).toBeLessThan(5000)
    const failing = harness({
      driver: (clock) =>
        flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), { pop: () => true }),
    })
    const again = Date.now()
    expect(await new Worker(failing.manager, { maxTime: 1, sleep: 3600 }).run()).toMatchObject({
      reason: 'max-time',
    })
    expect(Date.now() - again).toBeLessThan(5000)
  })

  test('stop() during the back-off ends the worker at once', async () => {
    const h = harness({
      driver: (clock) =>
        flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), { pop: () => true }),
    })
    const worker = new Worker(h.manager, { sleep: 3600 })
    const run = worker.run()
    await new Promise((resolve) => setTimeout(resolve, 20))
    worker.stop()
    expect((await run).reason).toBe('stopped')
  })

  test('a restart signal that throws (cache down) never stops the work', async () => {
    const h = harness()
    const Job = defineJob({ name: 'cache-down', async handle(_data: unknown) {} })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const result = await new Worker(h.manager, {
      stopWhenEmpty: true,
      restartSignal: async () => {
        throw new Error('cache unreachable')
      },
    }).run()
    expect(result).toMatchObject({ reason: 'empty', processed: 1 })
    expect(h.events.filter((e) => e.type === 'queue.worker.error').length).toBeGreaterThan(0)
  })

  test('the restart marker is compared by value: any change stops the worker', async () => {
    const h = harness()
    // A marker written by a machine whose clock is far behind this one still counts.
    let marker: number | undefined = 1_000
    const Job = defineJob({
      name: 'restart-by-value',
      async handle(_data: unknown) {
        marker = 999
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, async () => {
      await Job.dispatch({})
      await Job.dispatch({})
    })
    const result = await new Worker(h.manager, { restartSignal: async () => marker }).run()
    expect(result).toMatchObject({ reason: 'restart', processed: 1 })
  })

  test('a failed store that cannot be written never takes the worker down', async () => {
    const broken: FailedJobStore = Object.assign(new MemoryFailedJobStore(), {
      async log(): Promise<void> {
        throw new Error('failed_jobs is missing')
      },
    })
    const h = harness({ failed: broken })
    const Job = defineJob({
      name: 'fails-into-nothing',
      async handle(_data: unknown) {
        throw new Error('boom')
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
    // Acknowledged all the same: a job whose failure can't be stored must not loop forever.
    expect(await h.driver.size('default')).toBe(0)
    expect(h.logs.join('\n')).toContain('could not be written to the failed-job store')
  })

  test('worker options are checked up front, with the fix', () => {
    const h = harness({ retryAfter: 90 })
    for (const options of [
      { sleep: 0 },
      { sleep: 1.5 },
      { memory: 0 },
      { maxJobs: -1 },
      { maxTime: Number.NaN },
      { rest: -1 },
      { graceMs: -5 },
      { relayEveryMs: 0.5 },
      { timeout: 0 },
    ])
      expect(() => new Worker(h.manager, options), JSON.stringify(options)).toThrow(
        expect.objectContaining({ code: 'queue_invalid_option' }),
      )
    // A timeout must leave the 5 s reservation margin below retryAfter.
    for (const timeout of [90, 86, 85])
      expect(() => new Worker(h.manager, { timeout }), String(timeout)).toThrow(
        expect.objectContaining({ code: 'queue_timeout_not_below_retry_after' }),
      )
    expect(new Worker(h.manager, { timeout: 84, sleep: 1, maxJobs: 0 }).queues).toEqual(['default'])
  })
})

describe('timeouts never run two attempts side by side', () => {
  test('on the sync connection a timed-out attempt is final, even with tries left', async () => {
    const h = harness()
    let calls = 0
    const Job = defineJob({
      name: 'sync-timeout',
      connection: 'sync',
      timeout: 1,
      tries: 3,
      async handle(_data: unknown, ctx) {
        calls++
        await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()))
      },
    })
    h.jobs.register(Job)
    await expect(runWithDispatcher(h.manager, () => Job.dispatch({}))).rejects.toMatchObject({
      code: 'queue_job_timed_out',
    })
    expect(calls).toBe(1)
  })

  test('a timed-out job keeps its reservation while the handler gets its grace', async () => {
    const h = harness()
    let finish: () => void = () => {}
    const Job = defineJob({
      name: 'slow-to-stop',
      timeout: 1,
      tries: 2,
      async handle(_data: unknown) {
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const processing = h.manager.processNext('main', ['default'], { graceMs: 5000 })
    // Past the timeout, inside the grace: the reservation was extended, so nobody else gets it.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    h.clock.advance(89_000)
    expect(await h.driver.pop('default', { visibilitySeconds: 90 })).toBeUndefined()
    finish()
    expect((await processing)?.outcome).toBe('released')
  })
})

describe('outbox relay', () => {
  test('a busy worker still relays the outbox on a timer', async () => {
    const outbox = countingOutbox()
    const h = harness({ outbox: () => outbox })
    const Job = defineJob({
      name: 'busy',
      async handle(_data: unknown) {
        h.clock.advance(3000)
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, async () => {
      for (let n = 0; n < 4; n++) await Job.dispatch({})
    })
    await new Worker(h.manager, { clock: h.clock, stopWhenEmpty: true, relayEveryMs: 5000 }).run()
    // At 6 s and 12 s while busy, then once when idle.
    expect(outbox.claims).toBe(3)
  })

  test('a transient outbox error pauses the relay for 30 seconds, then it tries again', async () => {
    let fail = true
    const outbox = countingOutbox(() => (fail ? new Error('deadlock detected') : undefined))
    const h = harness({ outbox: () => outbox })
    expect(await h.manager.relayOutbox()).toBe(0)
    expect(h.logs.join('\n')).toContain('tries again in 30 seconds')
    expect(await h.manager.relayOutbox()).toBe(0)
    expect(outbox.claims).toBe(1)
    fail = false
    h.clock.advance(30_000)
    expect(await h.manager.relayOutbox()).toBe(0)
    expect(outbox.claims).toBe(2)
  })

  test('a missing outbox table turns the relay off for good', async () => {
    const outbox = countingOutbox(() => new Error('relation "queue_outbox" does not exist'))
    const h = harness({ outbox: () => outbox })
    await h.manager.relayOutbox()
    h.clock.advance(3_600_000)
    await h.manager.relayOutbox()
    expect(outbox.claims).toBe(1)
    expect(h.logs.join('\n')).toContain('there is no outbox table')
  })
})

describe('follow-ups never undo a job that ran', () => {
  test('a next chain step that cannot be pushed for now comes back to be pushed; the handler runs once', async () => {
    const h = harness({
      driver: (clock) =>
        flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), {
          // The first push is the dispatch; the second is the next step.
          push: (count) => count === 2,
        }),
    })
    const runs: string[] = []
    const Step = defineJob({
      name: 'followed',
      async handle(data: { n: string }) {
        runs.push(data.n)
      },
    })
    h.jobs.register(Step)
    await runWithDispatcher(h.manager, () =>
      h.manager.chain([Step.with({ n: '1' }), Step.with({ n: '2' })]).dispatch(),
    )
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toEqual(['1'])
    // Not acknowledged: put back for a few seconds, to finish what has to happen after it.
    expect(await h.driver.size('default')).toBe(1)
    expect(await h.manager.processNext('main', ['default'])).toBeUndefined()
    h.clock.advance(10_000)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toEqual(['1', '2'])
    expect(await h.driver.size('default')).toBe(0)
  })

  test('a next chain step this deploy no longer has is reported; the job is still acknowledged', async () => {
    const h = harness()
    const runs: string[] = []
    const Step = defineJob({
      name: 'kept',
      async handle(data: { n: string }) {
        runs.push(data.n)
      },
    })
    // Never registered with the worker: a job renamed or removed in a later deploy.
    const Gone = defineJob({ name: 'gone', async handle(_data: unknown) {} })
    h.jobs.register(Step)
    await runWithDispatcher(h.manager, () =>
      h.manager.chain([Step.with({ n: '1' }), Gone.with({})]).dispatch(),
    )
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(runs).toEqual(['1'])
    expect(await h.driver.size('default')).toBe(0)
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: 'queue.job.failed', errorCode: 'queue_chain_push_failed' }),
    )
  })

  test('a batch store that fails for now: the member comes back to be counted, and runs once', async () => {
    let failures = 1
    class FlakyBatches extends MemoryBatchRepository {
      override async recordSuccess(batchId: string, jobId: string) {
        if (failures-- > 0) throw new Error('job_batches is locked')
        return super.recordSuccess(batchId, jobId)
      }
    }
    const h = harness({ batches: (clock) => new FlakyBatches({ clock }) })
    let runs = 0
    const Item = defineJob({
      name: 'member',
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Item)
    const id = await runWithDispatcher(h.manager, () => h.manager.batch([Item.with({})]).dispatch())
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: 'queue.job.failed', errorCode: 'queue_batch_update_failed' }),
    )
    expect(await h.driver.size('default')).toBe(1)
    h.clock.advance(10_000)
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
    expect(runs).toBe(1)
    expect(await h.driver.size('default')).toBe(0)
    expect(await h.manager.findBatch(id)).toMatchObject({ pending: 0, finished: true })
  })

  test("failed() runs in the app scope and the job's tenant", async () => {
    const scope = new AsyncLocalStorage<string>()
    const h = harness({ scope: (work) => scope.run('app', work) })
    const seen: unknown[] = []
    const Job = defineJob({
      name: 'tenant-failure',
      async handle(_data: unknown) {
        throw new Error('nope')
      },
      failed() {
        seen.push(scope.getStore(), currentTenant())
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => runWithTenant(TENANT_A, () => Job.dispatch({})))
    await h.manager.processNext('main', ['default'])
    expect(seen).toEqual(['app', TENANT_A])
  })
})

describe('unique locks', () => {
  test("are per tenant: one tenant's job never blocks another's", async () => {
    const h = harness()
    const Job = defineJob({
      name: 'sync-account',
      unique: { key: () => 'same', for: 60 },
      async handle(_data: unknown) {},
    })
    h.jobs.register(Job)
    const ids = await runWithDispatcher(h.manager, async () => [
      await runWithTenant(TENANT_A, () => Job.dispatch({})),
      await runWithTenant(TENANT_B, () => Job.dispatch({})),
      await runWithTenant(TENANT_A, () => Job.dispatch({})),
      await Job.dispatch({}),
    ])
    expect(ids.map((id) => id !== undefined)).toEqual([true, true, false, true])
  })

  test('keys are hashed, so any app key fits the lock column', () => {
    const key = uniqueLockKey('job', TENANT_A, 'x'.repeat(200))
    expect(key).toMatch(new RegExp(`^queue:unique:${TENANT_A}:job:[0-9a-f]{64}$`))
    expect(key.length).toBeLessThan(255)
    expect(uniqueLockKey('job', undefined, 'a')).not.toBe(uniqueLockKey('job', TENANT_A, 'a'))
  })
})

describe('nothing unsigned steers a job', () => {
  test('a signed envelope copied under another id is refused (replay)', async () => {
    const h = harness()
    let runs = 0
    const Job = defineJob({
      name: 'pay-once',
      tries: 2,
      async handle(_data: unknown) {
        runs++
      },
    })
    h.jobs.register(Job)
    await runWithDispatcher(h.manager, () => Job.dispatch({}))
    const original = await h.driver.pop('default', { visibilitySeconds: 90 })
    if (original === undefined) throw new Error('expected a job')
    await h.driver.push('default', original.payload, { id: 'copied-row' })
    await h.driver.release(original, 0)
    const outcomes = [
      (await h.manager.processNext('main', ['default']))?.outcome,
      (await h.manager.processNext('main', ['default']))?.outcome,
    ].sort()
    expect(outcomes).toEqual(['poisoned', 'processed'])
    expect(runs).toBe(1)
    expect((await h.failed.all())[0]?.error.code).toBe('queue_payload_tampered')
  })

  test('a driver that makes its own ids (no preservesIds) is not held to the signed id', async () => {
    const h = harness({
      driver: (clock) =>
        flakyDriver(new MemoryQueueDriver({ clock, retryAfter: 90 }), { preservesIds: false }),
    })
    const Job = defineJob({ name: 'foreign-ids', async handle(_data: unknown) {} })
    h.jobs.register(Job)
    const signed = h.signer.encode({
      v: 1,
      id: '0193a000-0000-7000-8000-000000000999',
      job: 'foreign-ids',
      data: {},
      queue: 'default',
      connection: 'main',
      dispatchedAt: h.clock.now(),
      tries: 1,
      backoff: [0],
      timeout: 10,
    })
    await h.driver.push('default', signed, { id: 'driver-made-id' })
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
  })

  test.each([
    ['Infinity', 'null', '1e999'],
    ['-0', '0', '-0'],
  ])('a row edited to %s still matches the MAC, and is refused', async (_what, from, to) => {
    const h = harness()
    const Job = defineJob({ name: 'numbers', async handle(_data: { n: number | null }) {} })
    h.jobs.register(Job)
    const value = from === 'null' ? null : 0
    const id = await runWithDispatcher(h.manager, () => Job.dispatch({ n: value }))
    const reserved = await h.driver.pop('default', { visibilitySeconds: 90 })
    if (reserved === undefined || id === undefined) throw new Error('expected a job')
    await h.driver.ack(reserved)
    const edited = reserved.payload.replace(`"n":${from}`, `"n":${to}`)
    expect(edited).not.toBe(reserved.payload)
    await h.driver.push('default', edited, { id })
    expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('poisoned')
    expect((await h.failed.all())[0]?.error.code).toBe('queue_payload_tampered')
  })

  test('-0 is refused at dispatch (it would not survive the signed round trip)', () => {
    expect(() => assertPlainData({ n: -0 })).toThrow(
      expect.objectContaining({ code: 'queue_payload_not_plain' }),
    )
  })

  test('queue:retry routes by the signed envelope, never by the failed_jobs columns', async () => {
    const h = harness()
    const Job = defineJob({
      name: 'retry-routing',
      async handle(_data: unknown) {
        throw new Error('down')
      },
    })
    h.jobs.register(Job)
    const id = await runWithDispatcher(h.manager, () => Job.dispatch({}))
    await h.manager.processNext('main', ['default'])
    const record = await h.failed.find(id ?? '')
    if (record === undefined) throw new Error('expected a failed job')
    await h.failed.forget(record.id)
    // Someone edits the unsigned columns to send it elsewhere (another queue, the sync connection).
    await h.failed.log({ ...record, queue: 'admin', connection: 'sync' })
    expect(await h.manager.retryFailed(record.id)).toBe(true)
    expect(await h.driver.size('default')).toBe(1)
    expect(await h.driver.size('admin')).toBe(0)
  })
})

describe('registerQueueDriver', () => {
  test('replacing a registered driver (built in or not) must be deliberate', () => {
    const container = createContainer()
    const factory = () => new MemoryQueueDriver()
    expect(() => registerQueueDriver(container, 'database', factory)).toThrow(
      expect.objectContaining({ code: 'queue_invalid_option' }),
    )
    registerQueueDriver(container, 'fast', factory)
    expect(() => registerQueueDriver(container, 'fast', factory)).toThrow(/already registered/)
    registerQueueDriver(container, 'fast', factory, { replace: true })
    registerQueueDriver(container, 'database', factory, { replace: true })
    expect(container.make(QueueDriversToken).get('database')).toBe(factory)
  })
})

describe('observability events (RFC-0006 §12)', () => {
  test('queue.worker.idle once per idle stretch; queue.batch.finished once per batch', async () => {
    const h = harness()
    const Item = defineJob({ name: 'observed-member', async handle(_data: unknown) {} })
    h.jobs.register(Item)
    const batchId = await runWithDispatcher(h.manager, () =>
      h.manager.batch([Item.with({}), Item.with({})]).dispatch(),
    )
    const worker = new Worker(h.manager, { sleep: 1 })
    const run = worker.run()
    while (!h.events.some((e) => e.type === 'queue.worker.idle'))
      await new Promise((resolve) => setTimeout(resolve, 10))
    // Two idle ticks later there is still only one idle event.
    await new Promise((resolve) => setTimeout(resolve, 2100))
    worker.stop()
    await run
    expect(h.events.filter((e) => e.type === 'queue.worker.idle')).toHaveLength(1)
    expect(h.events.filter((e) => e.type === 'queue.batch.finished')).toEqual([
      expect.objectContaining({ batchId, connection: 'main', reason: 'succeeded' }),
    ])
  })

  test('an empty batch and a failed batch report how they finished', async () => {
    const h = harness()
    const Bad = defineJob({
      name: 'bad-member',
      async handle(_data: unknown) {
        throw new Error('no')
      },
    })
    h.jobs.register(Bad)
    await runWithDispatcher(h.manager, async () => {
      await h.manager.batch([]).dispatch()
      await h.manager
        .batch([Bad.with({})])
        .allowFailures()
        .dispatch()
    })
    while (await h.manager.processNext('main', ['default'])) {}
    expect(h.events.filter((e) => e.type === 'queue.batch.finished').map((e) => e.reason)).toEqual([
      'succeeded',
      'failed',
    ])
  })
})

describe('isMissingTableError (G-03)', () => {
  test.each([
    ['SQLite', new Error('SQLITE_ERROR: no such table: jobs')],
    ['PostgreSQL code', Object.assign(new Error('boom'), { code: '42P01' })],
    ['PostgreSQL text', new Error('relation "failed_jobs" does not exist')],
    ['MySQL code', Object.assign(new Error('boom'), { code: 'ER_NO_SUCH_TABLE' })],
    ['MySQL errno', Object.assign(new Error('boom'), { errno: 1146 })],
    ['MariaDB text', new Error("Table 'app.jobs' doesn't exist")],
    ['wrapped', new Error('query failed', { cause: new Error('no such table: jobs') })],
  ])('%s is a missing table', (_name, error) => {
    expect(isMissingTableError(error)).toBe(true)
  })

  test.each([
    ['a missing database', new Error('database "app" does not exist')],
    ['a missing role', new Error('role "worker" does not exist')],
    ['a reset connection', new Error('connection reset (pop)')],
    ['not an error', 'no such table: jobs'],
  ])('%s is not', (_name, error) => {
    expect(isMissingTableError(error)).toBe(false)
  })
})
