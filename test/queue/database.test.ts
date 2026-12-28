/**
 * The queue on real engines (RFC-0006 §5, §7.2, §10): the database failed-job and lock stores,
 * `afterCommit` dispatch through `Connection.afterCommit`, and two workers on separate pools that
 * never run one job twice. SQLite and PGlite in process; MySQL, MariaDB and PostgreSQL as
 * throwaway servers (skipped with the reason when Docker is off).
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { QueueDriver } from '../../src/contracts/queue.ts'
import { type Clock, createTestClock } from '../../src/core/clock.ts'
import type { Connection } from '../../src/database/db/connection.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { DatabaseBatchRepository } from '../../src/queue/batches.ts'
import { DatabaseCompletedJobStore } from '../../src/queue/completed.ts'
import { DatabaseQueueDriver } from '../../src/queue/drivers/database.ts'
import { defineJob } from '../../src/queue/job.ts'
import { DatabaseOutboxStore } from '../../src/queue/outbox.ts'
import { DatabaseFailedJobStore, DatabaseQueueLockStore } from '../../src/queue/stores.ts'
import { createQueueTables } from '../../src/queue/tables.ts'
import { WORKER_EXIT, Worker } from '../../src/queue/worker.ts'
import { ENGINES, engineTitle, type OpenDatabase } from '../migrations/v2/engines.ts'
import { harness, runWithDispatcher, signingKey } from './support.ts'

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(`queue on ${engineTitle(engine)}`, () => {
    let db: OpenDatabase
    beforeEach(async () => {
      db = await engine.open()
      await createQueueTables(db.connection)
      // Running it twice is harmless (apps without migrations call it at start-up).
      await createQueueTables(db.connection)
    })
    afterEach(async () => {
      await db.close()
    })

    function onDatabase(
      connection: Connection,
      key = signingKey(),
      options: {
        readonly wrap?: (driver: DatabaseQueueDriver) => QueueDriver
        readonly memoryLocks?: boolean
      } = {},
    ) {
      const clock = createTestClock()
      return harness({
        clock,
        key,
        driver: (c) => {
          const driver = new DatabaseQueueDriver({ connection, clock: c, retryAfter: 90 })
          return options.wrap?.(driver) ?? driver
        },
        failed: new DatabaseFailedJobStore({ connection }),
        ...(options.memoryLocks === true
          ? {}
          : { locks: (c: Clock) => new DatabaseQueueLockStore({ connection, clock: c }) }),
        completed: (c) => new DatabaseCompletedJobStore({ connection, clock: c }),
        batches: (c) => new DatabaseBatchRepository({ connection, clock: c }),
        outbox: (c) => new DatabaseOutboxStore({ connection, clock: c }),
        transactions: () => ({
          inTransaction: () => connection.inTransaction(),
          afterCommit: (callback, onRollback) => connection.afterCommit(callback, { onRollback }),
        }),
      })
    }

    test('the failed-job store records, lists, finds, forgets and flushes', async () => {
      const store = new DatabaseFailedJobStore({ connection: db.connection })
      const base = { connection: 'main', queue: 'default', job: 'j', payload: '{"x":1}' }
      await store.log({
        ...base,
        id: 'a',
        error: { name: 'Error', message: 'one' },
        failedAt: 1000,
      })
      await store.log({
        ...base,
        id: 'b',
        error: { name: 'QueueError', message: 'two', code: 'queue_job_timed_out', stack: 'at x' },
        failedAt: 2000,
      })
      await store.log({
        ...base,
        id: 'a',
        error: { name: 'Error', message: 'again' },
        failedAt: 3000,
      })
      expect((await store.all()).map((r) => r.id)).toEqual(['a', 'b'])
      expect(await store.find('b')).toMatchObject({ error: { code: 'queue_job_timed_out' } })
      expect((await store.find('a'))?.error.message).toBe('again')
      expect(await store.find('missing')).toBeUndefined()
      // The limit is applied in SQL (a huge failed_jobs table is never read whole), newest first.
      expect((await store.all(1)).map((r) => r.id)).toEqual(['a'])
      expect((await store.all(0)).map((r) => r.id)).toEqual(['a'])
      expect(await store.forget('a')).toBe(true)
      expect(await store.forget('a')).toBe(false)
      await store.log({ ...base, id: 'c', error: { name: 'Error', message: 'c' }, failedAt: 500 })
      expect(await store.flush(1000)).toBe(1)
      expect(await store.flush()).toBe(1)
      expect(await store.all()).toEqual([])
    })

    test('the lock store: one owner at a time, expiry, release only by the owner', async () => {
      const clock = createTestClock()
      const locks = new DatabaseQueueLockStore({ connection: db.connection, clock })
      expect(await locks.acquire('k', 'one', 60)).toBe(true)
      expect(await locks.acquire('k', 'two', 60)).toBe(false)
      expect(await locks.release('k', 'two')).toBe(false)
      clock.advance(60_000)
      expect(await locks.acquire('k', 'two', 60)).toBe(true)
      expect(await locks.release('k', 'one')).toBe(false)
      expect(await locks.release('k', 'two')).toBe(true)
      expect(await locks.acquire('k', 'three', 60)).toBe(true)
    })

    test.skipIf(!engine.server)('two pools racing for one lock: exactly one wins', async () => {
      const other = db.second?.()
      if (other === undefined) return
      const clock = createTestClock()
      const a = new DatabaseQueueLockStore({ connection: db.connection, clock })
      const b = new DatabaseQueueLockStore({ connection: other, clock })
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).acquire('race', `o${i}`, 60)),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
    })

    test('afterCommit: pushed only when the transaction commits, never after a rollback', async () => {
      const h = onDatabase(db.connection)
      const Job = defineJob({ name: 'after-commit', async handle(_data: { n: number }) {} })
      await runWithDispatcher(h.manager, async () => {
        await db.connection.transaction(async () => {
          await Job.with({ n: 1 }).afterCommit().dispatch()
          expect(await h.driver.size('default')).toBe(0)
        })
        expect(await h.driver.size('default')).toBe(1)
        await expect(
          db.connection.transaction(async () => {
            await Job.dispatch({ n: 2 }, { afterCommit: true })
            throw new Error('roll back')
          }),
        ).rejects.toThrow('roll back')
        await db.connection.transaction(async () => {
          await Job.dispatch({ n: 3 }, { afterCommit: true })
          await db.connection
            .transaction(async () => {
              await Job.dispatch({ n: 4 }, { afterCommit: true })
              throw new Error('savepoint only')
            })
            .catch(() => undefined)
        })
        // Outside a transaction it is pushed at once.
        await Job.dispatch({ n: 5 }, { afterCommit: true })
      })
      const pushed: unknown[] = []
      for (;;) {
        const job = await h.driver.pop('default')
        if (job === undefined) break
        pushed.push(h.signer.decode(job.payload).data)
      }
      expect(pushed).toEqual([{ n: 1 }, { n: 3 }, { n: 5 }])
    })

    test('a unique afterCommit job whose transaction rolls back gives its lock back', async () => {
      const h = onDatabase(db.connection)
      const Job = defineJob({
        name: 'unique-in-tx',
        unique: { key: () => 'one', for: 3600 },
        async handle(_data: unknown) {},
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, async () => {
        await expect(
          db.connection.transaction(async () => {
            await Job.dispatch({}, { afterCommit: true })
            throw new Error('roll back')
          }),
        ).rejects.toThrow('roll back')
        // Inside a transaction that carries on, only the savepoint's dispatch is undone.
        await db.connection.transaction(async () => {
          await db.connection
            .transaction(async () => {
              await Job.dispatch({}, { afterCommit: true })
              throw new Error('savepoint only')
            })
            .catch(() => undefined)
          // Without the rollback callback this would be skipped for an hour.
          expect(await Job.dispatch({}, { afterCommit: true })).toBeDefined()
        })
      })
      expect(await h.driver.size('default')).toBe(1)
    })

    test('afterCommit: a callback added after the transaction ended (a sibling still running) is refused, never run', async () => {
      // The release/0.3 merge kept 0.2's rule (test/database/orm/events.test.ts): work still
      // running after the transaction ended is un-awaited work, refused like its statements.
      // Neither the callback nor onRollback runs; the registration rejects instead.
      const ran: string[] = []
      let late: Promise<unknown> = Promise.resolve()
      const register = (): Promise<void> =>
        db.connection.afterCommit(
          async () => {
            ran.push('commit')
          },
          {
            onRollback: async () => {
              ran.push('rollback')
            },
          },
        )
      // Settled into a value at once: a rejection with no handler yet would be reported as
      // unhandled by --unhandled-rejections=strict.
      const later = (): Promise<unknown> =>
        new Promise((resolve) => setTimeout(resolve, 30)).then(register).then(
          () => 'ran',
          (error: unknown) => error,
        )
      await expect(
        db.connection.transaction(async () => {
          late = later()
          throw new Error('roll back')
        }),
      ).rejects.toThrow('roll back')
      expect(String(await late)).toMatch(/already finished/)
      await db.connection.transaction(async () => {
        late = later()
      })
      expect(String(await late)).toMatch(/already finished/)
      expect(ran).toEqual([])
    })

    test('a unique afterCommit job dispatched after its transaction ended rejects and gives its lock back', async () => {
      const h = onDatabase(db.connection)
      const Job = defineJob({
        name: 'late-unique',
        unique: { key: () => 'one', for: 3600 },
        async handle(_data: unknown) {},
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, async () => {
        let late: Promise<unknown> = Promise.resolve()
        await db.connection.transaction(async () => {
          late = new Promise((resolve) => setTimeout(resolve, 30))
            .then(() => Job.dispatch({}, { afterCommit: true }))
            .then(
              () => 'pushed',
              (error: unknown) => error,
            )
        })
        expect(String(await late)).toMatch(/already finished/)
        // The refused dispatch released its unique lock: the next one is not skipped.
        expect(await Job.dispatch({}, { afterCommit: true })).toBeDefined()
      })
      expect(await h.driver.size('default')).toBe(1)
    })

    test('a row copied in the jobs table under a new id is refused (replay)', async () => {
      const h = onDatabase(db.connection)
      let runs = 0
      const Job = defineJob({
        name: 'charge',
        async handle(_data: unknown) {
          runs++
        },
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, () => Job.dispatch({}))
      await db.connection.run(
        sql`INSERT INTO ${sql.id('jobs')} (id, queue, payload, attempts, reserved_until, reservation, available_at, created_at) SELECT ${'0193a000-0000-7000-8000-0000000000cc'}, queue, payload, attempts, reserved_until, reservation, available_at, created_at FROM ${sql.id('jobs')}`,
      )
      const outcomes: (string | undefined)[] = []
      for (;;) {
        const result = await h.manager.processNext('main', ['default'])
        if (result === undefined) break
        outcomes.push(result.outcome)
      }
      expect(outcomes.sort()).toEqual(['poisoned', 'processed'])
      expect(runs).toBe(1)
    })

    test('an attempts counter edited to the INTEGER maximum fails the job instead of overflowing', async () => {
      const h = onDatabase(db.connection)
      const Job = defineJob({ name: 'overflow', tries: 3, async handle(_data: unknown) {} })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, () => Job.dispatch({}))
      await db.connection.run(sql`UPDATE ${sql.id('jobs')} SET attempts = ${2_147_483_647}`)
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
      expect((await h.failed.all())[0]?.error.code).toBe('queue_max_attempts_exceeded')
      expect(await h.driver.size('default')).toBe(0)
    })

    test('a job and its failure survive in the database; queue:retry runs it again', async () => {
      const h = onDatabase(db.connection)
      let fail = true
      const Job = defineJob({
        name: 'db-retry',
        async handle(_data: unknown) {
          if (fail) throw new Error('remote down')
        },
      })
      h.jobs.register(Job)
      const id = await runWithDispatcher(h.manager, () => Job.dispatch({}))
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('failed')
      expect((await h.failed.find(id ?? ''))?.error.message).toBe('remote down')
      fail = false
      expect(await h.manager.retryFailed(id ?? '')).toBe(true)
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
      expect(await h.failed.all()).toEqual([])
    })

    test('a row edited in the jobs table is refused, not run', async () => {
      const h = onDatabase(db.connection)
      let ran = false
      const Job = defineJob({
        name: 'guarded',
        async handle(_data: { amount: number }) {
          ran = true
        },
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, () => Job.dispatch({ amount: 1 }))
      const { rows } = await db.connection.run(sql`SELECT id, payload FROM ${sql.id('jobs')}`)
      const row = rows[0]
      const edited = String(row?.['payload']).replace('"amount":1', '"amount":1000000')
      await db.connection.run(
        sql`UPDATE ${sql.id('jobs')} SET payload = ${edited} WHERE id = ${String(row?.['id'])}`,
      )
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('poisoned')
      expect(ran).toBe(false)
      expect((await h.failed.all())[0]?.error.code).toBe('queue_payload_tampered')
    })

    // Real time on purpose (the fake-timer cases are in worker.test.ts): this proves the deadline
    // holds with real database round trips. In-process SQLite only, so it costs ~4 s once.
    test.skipIf(engine.name !== 'sqlite')(
      '--max-time=2 stops a resting and an idle worker in 1.9–3.5 s, not after the rest or the next poll (H-06)',
      async () => {
        // The second job is held back until after the 2 s deadline (#79). Without the hold, the
        // rest's timer can wake a few milliseconds before the worker's own clock says the limit
        // is reached (timers and `Date.now()` tick differently, notably on Windows), and the
        // worker then rightly takes the job that is waiting: a timing race, not a missed limit.
        // Held, the job is only on offer once the limit has passed, so the worker must stop
        // without taking it, and `processed: 1` still proves no job starts past the limit.
        let heldUntil = Number.POSITIVE_INFINITY
        let pops = 0
        const h = onDatabase(db.connection, signingKey(), {
          wrap: (driver) => ({
            preservesIds: true,
            push: (queue, payload, options) => driver.push(queue, payload, options),
            pop: async (queue, options) => {
              pops++
              // The first pop takes the first job; later ones see nothing until the hold ends.
              if (pops > 1 && performance.now() < heldUntil) return undefined
              return driver.pop(queue, options)
            },
            release: (job, delay) => driver.release(job, delay),
            extend: (job, seconds) => driver.extend(job, seconds),
            size: (queue) => driver.size(queue),
            clear: (queue) => driver.clear(queue),
            ack: (job) => driver.ack(job),
          }),
        })
        const Job = defineJob({ name: 'rest-then-stop', async handle(_data: unknown) {} })
        h.jobs.register(Job)
        await runWithDispatcher(h.manager, async () => {
          await Job.dispatch({})
          await Job.dispatch({})
        })
        // Busy, then a 60 s rest: the rest is cut at the 2 s limit.
        let started = performance.now()
        // 250 ms past the deadline: well after it, well before the 3.5 s bound below.
        heldUntil = started + 2250
        const resting = await new Worker(h.manager, { maxTime: 2, rest: 60 }).run()
        let elapsed = performance.now() - started
        expect(resting).toEqual({ code: WORKER_EXIT.ok, reason: 'max-time', processed: 1 })
        expect(elapsed).toBeGreaterThanOrEqual(1900)
        expect(elapsed).toBeLessThan(3500)
        // The held job is still waiting: the stopped worker did not take it.
        expect(await h.driver.size('default')).toBe(1)
        // Idle on an empty queue with a 3 s poll sleep: stops at 2 s, not at the next poll.
        started = performance.now()
        const idle = await new Worker(h.manager, { maxTime: 2, sleep: 3, queues: ['empty'] }).run()
        elapsed = performance.now() - started
        expect(idle).toEqual({ code: WORKER_EXIT.ok, reason: 'max-time', processed: 0 })
        expect(elapsed).toBeGreaterThanOrEqual(1900)
        expect(elapsed).toBeLessThan(3500)
      },
    )

    test.skipIf(!engine.server)(
      'two workers on separate pools run each of 30 jobs exactly once',
      async () => {
        const other = db.second?.()
        if (other === undefined) return
        const key = signingKey()
        const first = onDatabase(db.connection, key)
        const second = onDatabase(other, key)
        const runs = new Map<number, number>()
        const Job = defineJob({
          name: 'exactly-once',
          async handle(data: { n: number }) {
            runs.set(data.n, (runs.get(data.n) ?? 0) + 1)
            await new Promise((resolve) => setTimeout(resolve, 2))
          },
        })
        first.jobs.register(Job)
        second.jobs.register(Job)
        await runWithDispatcher(first.manager, async () => {
          for (let n = 0; n < 30; n++) await Job.dispatch({ n })
        })
        const results = await Promise.all([
          new Worker(first.manager, { stopWhenEmpty: true, memory: 1_000_000 }).run(),
          new Worker(second.manager, { stopWhenEmpty: true, memory: 1_000_000 }).run(),
          new Worker(first.manager, { stopWhenEmpty: true, memory: 1_000_000 }).run(),
        ])
        expect(results.every((r) => r.code === WORKER_EXIT.ok)).toBe(true)
        expect(results.reduce((sum, r) => sum + r.processed, 0)).toBe(30)
        expect(runs.size).toBe(30)
        expect([...runs.values()].every((count) => count === 1)).toBe(true)
      },
    )
    test('a worker that stops after recording a job: the next worker (another pool) does not run it again', async () => {
      const key = signingKey()
      let crash = true
      const first = onDatabase(db.connection, key, {
        wrap: (driver) => ({
          preservesIds: true,
          push: (queue, payload, options) => driver.push(queue, payload, options),
          pop: (queue, options) => driver.pop(queue, options),
          release: (job, delay) => driver.release(job, delay),
          extend: (job, seconds) => driver.extend(job, seconds),
          size: (queue) => driver.size(queue),
          clear: (queue) => driver.clear(queue),
          ack: async (job) => {
            if (crash) {
              crash = false
              throw new Error('process died')
            }
            return driver.ack(job)
          },
        }),
      })
      const second = onDatabase(db.second?.() ?? db.connection, key)
      let runs = 0
      const Job = defineJob({
        name: 'charge-card',
        async handle(_data: unknown) {
          runs++
        },
      })
      first.jobs.register(Job)
      second.jobs.register(Job)
      await runWithDispatcher(first.manager, () => Job.dispatch({}))
      await expect(first.manager.processNext('main', ['default'])).rejects.toThrow('process died')
      second.clock.advance(90_000)
      expect((await second.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
      expect(runs).toBe(1)
      expect(await second.driver.size('default')).toBe(0)
    })

    test('a job put back under its id after it ran (a restored backup) is not run again', async () => {
      const h = onDatabase(db.connection)
      let runs = 0
      const Job = defineJob({
        name: 'restored',
        async handle(_data: unknown) {
          runs++
        },
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, () => Job.dispatch({}))
      const { rows } = await db.connection.run(sql`SELECT id, payload FROM ${sql.id('jobs')}`)
      const saved = rows[0]
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('processed')
      await h.driver.push('default', String(saved?.['payload']), { id: String(saved?.['id']) })
      expect((await h.manager.processNext('main', ['default']))?.outcome).toBe('duplicate')
      expect(runs).toBe(1)
      const ledger = new DatabaseCompletedJobStore({ connection: db.connection, clock: h.clock })
      expect(await ledger.find('main', String(saved?.['id']))).toBe('succeeded')
      // Expired records are pruned; the envelope age check covers what they no longer do.
      h.clock.advance(ledger.retentionMs + 1)
      expect(await ledger.find('main', String(saved?.['id']))).toBeUndefined()
      expect(await ledger.prune(h.clock.now() - ledger.retentionMs)).toBe(1)
    })

    test('the ledger prunes expired records by itself as it writes', async () => {
      const clock = createTestClock()
      const ledger = new DatabaseCompletedJobStore({
        connection: db.connection,
        clock,
        retentionMs: 60_000,
      })
      await ledger.add('main', 'old', 'succeeded')
      clock.advance(120_000)
      // Every 500th write prunes what the retention no longer needs: writes 2 to 499 keep it.
      await db.connection.transaction(async () => {
        for (let n = 2; n < 500; n++) await ledger.add('main', `new-${n}`, 'succeeded')
      })
      const count = async () =>
        Number(
          (await db.connection.run(sql`SELECT COUNT(*) AS n FROM ${sql.id('queue_completed')}`))
            .rows[0]?.['n'],
        )
      expect(await count()).toBe(499)
      expect(await ledger.find('main', 'old')).toBeUndefined()
      // Write 500 removes the expired record.
      await ledger.add('main', 'new-500', 'succeeded')
      expect(await count()).toBe(499)
    })

    test('a batch whose worker stopped before finishing it is finished by the redelivery', async () => {
      let dying = false
      const h = onDatabase(db.connection, signingKey(), {
        wrap: (driver) => ({
          preservesIds: true,
          push: async (queue, payload, options) => {
            // The batch's onSuccess push fails while the process is "dying".
            if (dying) throw new Error('process died')
            return driver.push(queue, payload, options)
          },
          pop: (queue, options) => driver.pop(queue, options),
          release: async (job, delay) => {
            if (dying) {
              dying = false
              throw new Error('process died')
            }
            return driver.release(job, delay)
          },
          extend: (job, seconds) => driver.extend(job, seconds),
          ack: (job) => driver.ack(job),
          size: (queue) => driver.size(queue),
          clear: (queue) => driver.clear(queue),
        }),
      })
      const log: string[] = []
      const Item = defineJob({
        name: 'batch-item',
        async handle(_data: unknown) {
          log.push('item')
          dying = true
        },
      })
      const Done = defineJob({
        name: 'batch-done',
        async handle(_data: unknown) {
          log.push('done')
        },
      })
      h.jobs.register(Item, Done)
      const id = await runWithDispatcher(h.manager, () =>
        h.manager
          .batch([Item.with({})])
          .onSuccess(Done.with({}))
          .dispatch(),
      )
      await expect(h.manager.processNext('main', ['default'])).rejects.toThrow('process died')
      expect(await h.manager.findBatch(id)).toMatchObject({ pending: 0, finished: false })
      h.clock.advance(90_000)
      while (await h.manager.processNext('main', ['default'])) {}
      expect(log).toEqual(['item', 'done'])
      expect(await h.manager.findBatch(id)).toMatchObject({ finished: true })
      const batches = new DatabaseBatchRepository({ connection: db.connection })
      // A repeated delivery of a member that succeeded is never counted as a failure.
      await batches.create({ id: 'b2', name: 'n', jobIds: ['j'] })
      expect(await batches.recordSuccess('b2', 'j')).toMatchObject({ state: 'done' })
      expect(await batches.recordFailure('b2', 'j')).toMatchObject({
        counted: false,
        state: 'done',
        status: { failed: 0, caught: false },
      })
    })

    test('a batch in a transaction is pushed after the commit; a rollback leaves nothing behind', async () => {
      const h = onDatabase(db.connection)
      const Item = defineJob({ name: 'tx-batch-item', async handle(_data: unknown) {} })
      h.jobs.register(Item)
      const committed = await runWithDispatcher(h.manager, () =>
        db.connection.transaction(async () => {
          const id = await h.manager
            .batch([Item.with({}).afterCommit(), Item.with({}).afterCommit()])
            .dispatch()
          expect(await h.driver.size('default')).toBe(0)
          return id
        }),
      )
      expect(await h.driver.size('default')).toBe(2)
      let rolledBack = ''
      await expect(
        runWithDispatcher(h.manager, () =>
          db.connection.transaction(async () => {
            rolledBack = await h.manager.batch([Item.with({}).afterCommit()]).dispatch()
            throw new Error('roll back')
          }),
        ),
      ).rejects.toThrow('roll back')
      expect(await h.driver.size('default')).toBe(2)
      // The batch rows were written in the transaction: rolled back with it.
      expect(await h.manager.findBatch(rolledBack)).toBeUndefined()
      expect(await h.manager.findBatch(committed)).toMatchObject({ total: 2, pending: 2 })
    })

    test('a unique outbox dispatch whose transaction rolls back gives back a lock held elsewhere', async () => {
      const h = onDatabase(db.connection, signingKey(), { memoryLocks: true })
      const Job = defineJob({
        name: 'unique-outbox',
        unique: { key: () => 'one', for: 3600 },
        async handle(_data: unknown) {},
      })
      h.jobs.register(Job)
      await runWithDispatcher(h.manager, async () => {
        await expect(
          db.connection.transaction(async () => {
            await Job.with({}).viaOutbox().dispatch()
            throw new Error('roll back')
          }),
        ).rejects.toThrow('roll back')
        // The memory lock is not part of the database transaction; without the rollback
        // callback this dispatch would be skipped for an hour.
        expect(await Job.with({}).viaOutbox().dispatch()).toBeDefined()
      })
    })

    describe('afterCommit callbacks belong to the level they were registered at', () => {
      function recorder() {
        const ran: string[] = []
        const at = (name: string) =>
          db.connection.afterCommit(
            async () => {
              ran.push(`${name}:commit`)
            },
            {
              onRollback: async () => {
                ran.push(`${name}:rollback`)
              },
            },
          )
        return { ran, at }
      }

      test('a savepoint that rolls back drops its own callbacks, not one an outer sibling registered meanwhile', async () => {
        const { ran, at } = recorder()
        await db.connection.transaction(async () => {
          await Promise.all([
            db.connection
              .transaction(async () => {
                await at('inner')
                await new Promise((resolve) => setTimeout(resolve, 30))
                throw new Error('savepoint only')
              })
              .catch(() => undefined),
            (async () => {
              await new Promise((resolve) => setTimeout(resolve, 10))
              await at('outer')
            })(),
          ])
        })
        expect(ran).toEqual(['inner:rollback', 'outer:commit'])
      })

      test('a callback registered after its savepoint rolled back is dropped, even when the transaction commits', async () => {
        const { ran, at } = recorder()
        let late: Promise<void> = Promise.resolve()
        await db.connection.transaction(async () => {
          await db.connection
            .transaction(async () => {
              late = (async () => {
                await new Promise((resolve) => setTimeout(resolve, 30))
                await at('late')
              })()
              throw new Error('savepoint only')
            })
            .catch(() => undefined)
          await late
        })
        expect(ran).toEqual(['late:rollback'])
      })

      test('a released savepoint inside one that rolls back is dropped; one that survives is kept', async () => {
        const { ran, at } = recorder()
        await db.connection.transaction(async () => {
          await db.connection
            .transaction(async () => {
              await db.connection.transaction(async () => {
                await at('nested')
              })
              throw new Error('outer savepoint')
            })
            .catch(() => undefined)
          await db.connection.transaction(async () => {
            await at('kept')
          })
        })
        expect(ran).toEqual(['nested:rollback', 'kept:commit'])
      })
    })
  })
}
