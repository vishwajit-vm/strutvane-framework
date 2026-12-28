/**
 * The database lock store on real engines (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in throwaway
 * containers; SQLite files and PGlite in process): acquire/release/expiry/prune/clear, races
 * between independent connections (one winner, always), and two schedulers racing on one
 * `onOneServer` task minute after minute.
 */
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestClock, type TestClock } from '../../src/core/clock.ts'
import { Connection } from '../../src/database/db/connection.ts'
import { connectMysqlFamily, mysqlDriver } from '../../src/database/db/mysql-driver.ts'
import { pgDriver } from '../../src/database/db/pg-driver.ts'
import { pgliteDriver } from '../../src/database/db/pglite-driver.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { isScheduleError, ScheduleError } from '../../src/schedule/errors.ts'
import {
  createScheduleLocksTable,
  DatabaseScheduleLockStore,
  isBusy,
  lockOwner,
  MemoryScheduleLockStore,
  scheduleLocksMigration,
} from '../../src/schedule/locks.ts'
import { buildSchedule } from '../../src/schedule/schedule.ts'
import { Scheduler } from '../../src/schedule/scheduler.ts'
import { type ServerDatabase, serverDatabase, skipReason } from '../helpers/server-database.ts'
import { fakeApp, MemoryLogger, tempFolder } from './support.ts'

const T0 = Date.UTC(2026, 10, 27, 10, 0)

/** One engine: a way to open `count` independent connections to one fresh database. */
interface LockEngine {
  readonly name: string
  readonly skipped: string | undefined
  /** Whether the connections are really independent (PGlite has one). */
  readonly independent: boolean
  open(count: number): Promise<{ connections: Connection[]; cleanup: () => Promise<void> }>
}

async function onServer(
  engine: 'mysql' | 'mariadb' | 'postgres',
  count: number,
  connect: (db: ServerDatabase) => Promise<Connection>,
): Promise<{ connections: Connection[]; cleanup: () => Promise<void> }> {
  const db = await serverDatabase(engine)
  const connections: Connection[] = []
  try {
    for (let i = 0; i < count; i++) connections.push(await connect(db))
  } catch (error) {
    await Promise.all(connections.map((c) => c.close()))
    await db.drop()
    throw error
  }
  return {
    connections,
    cleanup: async () => {
      await Promise.all(connections.map((c) => c.close()))
      await db.drop()
    },
  }
}

const ENGINES: readonly LockEngine[] = [
  {
    name: 'mysql',
    skipped: skipReason('mysql'),
    independent: true,
    open: (count) =>
      onServer('mysql', count, async (db) => new Connection(mysqlDriver({ uri: db.url }))),
  },
  {
    name: 'mariadb',
    skipped: skipReason('mariadb'),
    independent: true,
    open: (count) =>
      onServer(
        'mariadb',
        count,
        async (db) => new Connection(await connectMysqlFamily({ uri: db.url })),
      ),
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    independent: true,
    open: (count) =>
      onServer(
        'postgres',
        count,
        async (db) => new Connection(pgDriver({ connectionString: db.url })),
      ),
  },
  {
    name: 'sqlite (file, separate connections)',
    skipped: undefined,
    independent: true,
    open: async (count) => {
      const file = join(tempFolder(), 'locks.sqlite')
      const connections = Array.from({ length: count }, () => new Connection(sqliteDriver(file)))
      return {
        connections,
        cleanup: async () => {
          await Promise.all(connections.map((c) => c.close()))
        },
      }
    },
  },
  {
    name: 'pglite',
    skipped: undefined,
    independent: false,
    open: async (count) => {
      const connection = new Connection(pgliteDriver(await PGlite.create()))
      return {
        connections: Array.from({ length: count }, () => connection),
        cleanup: () => connection.close(),
      }
    },
  },
]

describe('the migration schedule:table writes', () => {
  it('creates the same table through the schema builder', () => {
    const text = scheduleLocksMigration()
    expect(text).toContain("import { migration } from '@strutvane/framework/schema'")
    expect(text).toContain("schema.create('schedule_locks'")
    expect(text).toContain("t.string('key', 255).primary()")
    expect(text).toContain("t.bigInteger('expires_at')")
    expect(text).toContain("schema.dropIfExists('schedule_locks')")
  })
})

describe('MemoryScheduleLockStore', () => {
  it('refuses bad keys and lifetimes', async () => {
    const store = new MemoryScheduleLockStore()
    await expect(store.acquire('', 'o', 60)).rejects.toThrow('1 to 255')
    await expect(store.acquire('k'.repeat(256), 'o', 60)).rejects.toThrow('1 to 255')
    await expect(store.acquire('k', 'o', 0)).rejects.toThrow('positive')
    await expect(store.acquire('k', 'o', Number.NaN)).rejects.toThrow('positive')
  })

  it('works without an explicit clock', async () => {
    const store = new MemoryScheduleLockStore()
    expect(await store.acquire('k', 'a', 60)).toBe(true)
    expect(await store.release('k', 'b')).toBe(false)
    expect(await store.release('missing', 'a')).toBe(false)
    expect(await store.release('k', 'a')).toBe(true)
  })

  it('prunes expired locks and clears by prefix', async () => {
    const clock = createTestClock(T0)
    const store = new MemoryScheduleLockStore({ clock })
    await store.acquire('schedule:a', 'o', 60)
    await store.acquire('schedule:b', 'o', 600)
    await store.acquire('queue:c', 'o', 600)
    clock.advance(60_000)
    expect(await store.prune()).toBe(1)
    expect(await store.clear('schedule:')).toBe(1)
    expect(await store.acquire('queue:c', 'p', 60)).toBe(false)
  })
})

describe('SQLite busy retries', () => {
  const busy = (): Error => Object.assign(new Error('database is locked'), { errcode: 5 })

  it('recognises busy and locked errors, also as a cause', () => {
    expect(isBusy(busy())).toBe(true)
    expect(isBusy(Object.assign(new Error('x'), { errcode: 6 }))).toBe(true)
    expect(isBusy(new Error('wrapped', { cause: new Error('SQLITE_BUSY: try again') }))).toBe(true)
    expect(isBusy(new Error('no such table: schedule_locks'))).toBe(false)
    expect(isBusy('database is locked')).toBe(false)
  })

  /** A connection whose first `failures` statements fail with `error`. */
  function flaky(dialect: string, failures: number, error: () => Error) {
    let left = failures
    const statements: number[] = []
    const connection = {
      grammar: { dialect },
      run: async () => {
        statements.push(1)
        if (left-- > 0) throw error()
        return { rows: [{ owner: 'o' }], rowsAffected: 1 }
      },
    } as unknown as Connection
    return { connection, statements }
  }

  it('retries a busy SQLite file until it is free', async () => {
    const { connection } = flaky('sqlite', 3, busy)
    const store = new DatabaseScheduleLockStore({ connection })
    expect(await store.acquire('schedule:x', 'o', 60)).toBe(true)
    expect(await store.release('schedule:x', 'o')).toBe(true)
    expect(await store.prune()).toBe(1)
  })

  it('does not retry other errors or other engines', async () => {
    const other = flaky('sqlite', 1, () => new Error('no such table: schedule_locks'))
    await expect(
      new DatabaseScheduleLockStore({ connection: other.connection }).acquire('k', 'o', 60),
    ).rejects.toThrow('no such table')
    expect(other.statements).toHaveLength(1)
    const mysql = flaky('mysql', 1, busy)
    await expect(
      new DatabaseScheduleLockStore({ connection: mysql.connection }).acquire('k', 'o', 60),
    ).rejects.toThrow('locked')
  })
})

describe('ScheduleError', () => {
  it('describes itself and is recognised across module copies', () => {
    const error = new ScheduleError('invalid_cron', 'Bad.', 'Fix it.')
    expect(error.describe()).toBe('Bad.\n  → Fix it.')
    expect(isScheduleError(error)).toBe(true)
    const copy = Object.assign(new Error('x'), { name: 'ScheduleError', code: 'a', hint: 'b' })
    expect(isScheduleError(copy)).toBe(true)
    expect(isScheduleError(new Error('x'))).toBe(false)
    expect(isScheduleError('ScheduleError')).toBe(false)
  })
})

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `DatabaseScheduleLockStore on ${engine.name}${engine.skipped ? ` (skipped: ${engine.skipped})` : ''}`,
    () => {
      const COUNT = 6
      let connections: Connection[] = []
      let cleanup: () => Promise<void> = async () => undefined
      let clock: TestClock
      const stores = (): DatabaseScheduleLockStore[] =>
        connections.map((connection) => new DatabaseScheduleLockStore({ connection, clock }))

      beforeAll(async () => {
        const opened = await engine.open(COUNT)
        connections = opened.connections
        cleanup = opened.cleanup
        await createScheduleLocksTable(connections[0] ?? fail())
        // Idempotent.
        await createScheduleLocksTable(connections[0] ?? fail())
      })
      afterAll(() => cleanup())
      beforeEach(async () => {
        clock = createTestClock(T0)
        await (connections[0] ?? fail()).run(sql`DELETE FROM ${sql.id('schedule_locks')}`)
      })

      it('acquires, refuses a held lock, releases only for its owner', async () => {
        const [a, b] = stores()
        if (a === undefined || b === undefined) return fail()
        expect(await a.acquire('schedule:x', 'owner-a', 60)).toBe(true)
        expect(await b.acquire('schedule:x', 'owner-b', 60)).toBe(false)
        expect(await a.acquire('schedule:x', 'owner-a2', 60)).toBe(false)
        expect(await b.release('schedule:x', 'owner-b')).toBe(false)
        expect(await a.release('schedule:x', 'owner-a')).toBe(true)
        expect(await a.release('schedule:x', 'owner-a')).toBe(false)
        expect(await b.acquire('schedule:x', 'owner-b', 60)).toBe(true)
      })

      it('lets an expired lock be taken over, and prunes expired rows', async () => {
        const [a, b] = stores()
        if (a === undefined || b === undefined) return fail()
        expect(await a.acquire('schedule:crashed', 'dead', 60)).toBe(true)
        expect(await a.acquire('schedule:live', 'alive', 600)).toBe(true)
        clock.advance(59_999)
        expect(await b.acquire('schedule:crashed', 'new', 60)).toBe(false)
        clock.advance(1)
        expect(await b.acquire('schedule:crashed', 'new', 60)).toBe(true)
        // The old owner can't release the new owner's lock.
        expect(await a.release('schedule:crashed', 'dead')).toBe(false)
        clock.advance(60_000)
        expect(await a.prune()).toBe(1)
        expect(await b.acquire('schedule:live', 'other', 60)).toBe(false)
      })

      it('clears only keys with the prefix, treating LIKE wildcards literally', async () => {
        const [a] = stores()
        if (a === undefined) return fail()
        await a.acquire('schedule:a', 'o', 60)
        await a.acquire('schedule:b@2026-11-27T10:00', 'o', 60)
        await a.acquire('queue:unique:x', 'o', 60)
        await a.acquire('schedule_x', 'o', 60)
        expect(await a.clear('schedule_')).toBe(1)
        expect(await a.clear('schedule:')).toBe(2)
        expect(await a.acquire('queue:unique:x', 'p', 60)).toBe(false)
      })

      it('one winner when every connection races for a free lock', async () => {
        for (let round = 0; round < 15; round++) {
          const key = `schedule:race-${round}`
          const results = await Promise.all(stores().map((s) => s.acquire(key, lockOwner(), 60)))
          expect(results.filter(Boolean)).toHaveLength(1)
        }
      })

      it('one winner when every connection races to take over an expired lock', async () => {
        for (let round = 0; round < 15; round++) {
          const key = `schedule:takeover-${round}`
          const [first] = stores()
          if (first === undefined) return fail()
          expect(await first.acquire(key, 'dead', 1)).toBe(true)
          clock.advance(1000)
          const results = await Promise.all(stores().map((s) => s.acquire(key, lockOwner(), 60)))
          expect(results.filter(Boolean)).toHaveLength(1)
        }
      })

      it('two schedulers racing every minute: an onOneServer task runs once per minute', async () => {
        let runs = 0
        const make = (connection: Connection): Scheduler => {
          const app = fakeApp()
          return new Scheduler({
            app,
            schedule: buildSchedule(app, [
              (s) =>
                void s
                  .call('report', () => {
                    runs++
                  })
                  .onOneServer(),
            ]),
            logger: new MemoryLogger(),
            clock,
            locks: () => new DatabaseScheduleLockStore({ connection, clock }),
            isDown: () => false,
          })
        }
        const schedulers = connections.slice(0, 3).map(make)
        const MINUTES = 12
        for (let minute = 0; minute < MINUTES; minute++) {
          const at = T0 + minute * 60_000
          const reports = await Promise.all(schedulers.map((s) => s.runDue(at + 1000)))
          const statuses = reports.map((r) => r.results[0]?.status)
          expect(statuses.filter((s) => s === 'success')).toHaveLength(1)
          expect(statuses.filter((s) => s === 'skipped')).toHaveLength(schedulers.length - 1)
        }
        expect(runs).toBe(MINUTES)
      })

      it.skipIf(!engine.independent)(
        'withoutOverlapping across connections: a held lock skips the other scheduler',
        async () => {
          let release = (): void => undefined
          const held = new Promise<void>((resolve) => {
            release = resolve
          })
          // The first task has started (so its lock is held) before the second scheduler looks:
          // a fixed sleep raced under load, and the second then ran the task and waited forever.
          let started = (): void => undefined
          const running1 = new Promise<void>((resolve) => {
            started = resolve
          })
          const make = (connection: Connection): Scheduler => {
            const app = fakeApp()
            return new Scheduler({
              app,
              schedule: buildSchedule(app, [
                (s) =>
                  void s
                    .call('import', () => {
                      started()
                      return held
                    })
                    .withoutOverlapping(),
              ]),
              logger: new MemoryLogger(),
              clock,
              locks: () => new DatabaseScheduleLockStore({ connection, clock }),
              isDown: () => false,
            })
          }
          const [first, second] = connections.slice(0, 2).map(make)
          if (first === undefined || second === undefined) return fail()
          const running = first.runDue(T0)
          await running1
          expect((await second.runDue(T0 + 60_000)).results[0]?.reason).toBe('overlapping')
          release()
          expect((await running).results[0]?.status).toBe('success')
          expect((await second.runDue(T0 + 120_000)).results[0]?.status).toBe('success')
        },
      )
    },
  )
}

function fail(): never {
  throw new Error('missing connection')
}
