/**
 * RFC-0042 W1 on SQLite, at the connection: SQLite has no row locks, so a transaction whose first
 * statement locks begins `BEGIN IMMEDIATE` under a bounded busy timeout, and only such a
 * transaction does. The lock question only arises across processes on one file, so the holder
 * here is a second Node process (a busy wait inside node:sqlite blocks its own thread, so two
 * connections in one process could never release each other).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { withFoundRows } from '../../src/database/db/mysql-driver.ts'
import {
  Connection,
  OrmUsageError,
  QUERY_LISTENER_WARNING,
  QueryAbortedError,
  sql,
  sqliteDriver,
} from '../../src/database/index.ts'

const ROOT = mkdtempSync(join(tmpdir(), 'sv-sqlite-lock-'))
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 })
})

const open: Connection[] = []
const children: ChildProcess[] = []
afterEach(async () => {
  for (const child of children.splice(0)) child.kill()
  await Promise.all(open.splice(0).map((connection) => connection.close()))
})

let files = 0
/** A fresh database file with one row in `items`. */
async function database(): Promise<{ readonly file: string; readonly db: Connection }> {
  files += 1
  const file = join(ROOT, `lock-${files}.sqlite`)
  const db = new Connection(sqliteDriver(file))
  open.push(db)
  await db.run(sql`CREATE TABLE items (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL)`)
  await db.run(sql`INSERT INTO items (id, qty) VALUES (${1}, ${0})`)
  return { file, db }
}

/**
 * Another process that takes the file's write lock, says `locked`, holds it for `holdMs` and
 * commits. Resolves once the lock is held; `done` settles when the process exits.
 */
async function holdWriteLock(
  file: string,
  holdMs: number,
): Promise<{ readonly done: Promise<number | null> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    // Its COMMIT needs the exclusive lock; a waiter's BEGIN IMMEDIATE attempt holds a shared
    // lock for an instant, so let the COMMIT wait for that, as a real app's connection would.
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    db.exec('UPDATE items SET qty = qty + 100 WHERE id = 1')
    process.stdout.write('locked\\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]))
    db.exec('COMMIT')
    db.close()
  `
  const child = spawn(process.execPath, ['-e', script, file, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const done = new Promise<number | null>((resolve) => child.on('exit', resolve))
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('locked')) resolve()
    })
    child.on('exit', (code) => reject(new Error(`the lock holder exited early (${code})`)))
  })
  return { done }
}

/**
 * Another process that holds a READ transaction on the file for `holdMs` (rollback journal:
 * a writer's COMMIT must wait for it). Resolves once the read is held.
 */
async function holdRead(
  file: string,
  holdMs: number,
): Promise<{ readonly done: Promise<number | null> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    db.exec('BEGIN')
    db.prepare('SELECT qty FROM items').all()
    process.stdout.write('reading\\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]))
    db.exec('COMMIT')
    db.close()
  `
  const child = spawn(process.execPath, ['-e', script, file, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const done = new Promise<number | null>((resolve) => child.on('exit', resolve))
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('reading')) resolve()
    })
    child.on('exit', (code) => reject(new Error(`the reader exited early (${code})`)))
  })
  return { done }
}

describe('SQLite row locks across processes', () => {
  test('a locking transaction waits for the other process, then reads its committed write', async () => {
    const { file, db } = await database()
    const holder = await holdWriteLock(file, 600)
    const started = performance.now()
    const qty = await db.transaction(async () => {
      const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
      await db.run(sql`UPDATE items SET qty = qty + 1 WHERE id = ${1}`)
      return Number(rows[0]?.['qty'])
    })
    const waited = performance.now() - started
    expect(await holder.done).toBe(0)
    expect(qty).toBe(100)
    expect(waited).toBeGreaterThan(300)
    const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
    expect(Number(rows[0]?.['qty'])).toBe(101)
    // The longer busy timeout belonged to that transaction only.
    const timeout = await db.run(sql`PRAGMA busy_timeout`)
    expect(Number(Object.values(timeout.rows[0] ?? {})[0])).toBe(0)
  })

  test('a transaction that does not lock keeps failing fast, as before', async () => {
    const { file, db } = await database()
    const holder = await holdWriteLock(file, 1_500)
    const started = performance.now()
    await expect(
      db.transaction(() => db.run(sql`UPDATE items SET qty = 5 WHERE id = ${1}`)),
    ).rejects.toThrow(/locked|busy/i)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(await holder.done).toBe(0)
  })
})

describe('SQLite lock rules', () => {
  test('a lock after another statement in the transaction is refused (lock_unsupported)', async () => {
    const { db } = await database()
    const error = await db
      .transaction(async () => {
        await db.run(sql`SELECT 1 AS one`)
        await db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
      })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      )
    expect(error).toBeInstanceOf(OrmUsageError)
    expect((error as OrmUsageError).code).toBe('lock_unsupported')
  })

  test('a lock outside a transaction is refused (lock_outside_transaction)', async () => {
    const { db } = await database()
    const error = await db.run(sql`SELECT qty FROM items`, { lock: true }).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(OrmUsageError)
    expect((error as OrmUsageError).code).toBe('lock_outside_transaction')
  })

  test('BEGIN is sent with the first statement; an empty transaction sends nothing', async () => {
    const { db } = await database()
    const statements: string[] = []
    const stop = db.onQuery((event) => statements.push(event.sql))
    try {
      await db.transaction(async () => undefined)
      expect(statements).toEqual([])
      await db.transaction(() => db.run(sql`SELECT 1 AS one`))
      expect(statements).toEqual(['BEGIN', 'SELECT 1 AS one', 'COMMIT'])
      statements.length = 0
      await expect(
        db.transaction(async () => {
          await db.run(sql`UPDATE items SET qty = 7 WHERE id = ${1}`)
          throw new Error('undo')
        }),
      ).rejects.toThrow('undo')
      expect(statements.at(0)).toBe('BEGIN')
      expect(statements.at(-1)).toBe('ROLLBACK')
      const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
      expect(Number(rows[0]?.['qty'])).toBe(0)
    } finally {
      stop()
    }
  })
})

/** The connection's busy timeout, read with the PRAGMA. */
async function busyTimeout(db: Connection): Promise<number> {
  const { rows } = await db.run(sql`PRAGMA busy_timeout`)
  return Number(Object.values(rows[0] ?? {})[0])
}

/** What `work` threw, or `undefined` when it settled. */
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  return work().then(
    () => undefined,
    (error: unknown) => error,
  )
}

describe('SQLite: statements started together share one BEGIN', () => {
  test('two first statements in Promise.all both run, and the transaction commits', async () => {
    const { db } = await database()
    const statements: string[] = []
    const stop = db.onQuery((event) => statements.push(event.sql))
    try {
      const [read, write] = await db.transaction(() =>
        Promise.all([
          db.run(sql`SELECT qty FROM items WHERE id = ${1}`),
          db.run(sql`UPDATE items SET qty = 9 WHERE id = ${1}`),
        ]),
      )
      expect(read.rows).toHaveLength(1)
      expect(write.rowsAffected).toBe(1)
    } finally {
      stop()
    }
    expect(statements.filter((text) => text.startsWith('BEGIN'))).toEqual(['BEGIN'])
    expect(statements.at(-1)).toBe('COMMIT')
    const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
    expect(Number(rows[0]?.['qty'])).toBe(9)
  })

  test('a lock read started first together with plain reads begins IMMEDIATE once', async () => {
    const { db } = await database()
    const statements: string[] = []
    const stop = db.onQuery((event) => statements.push(event.sql))
    try {
      await db.transaction(() =>
        Promise.all([
          db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true }),
          db.run(sql`SELECT 1 AS one`),
          db.run(sql`UPDATE items SET qty = 3 WHERE id = ${1}`),
        ]),
      )
    } finally {
      stop()
    }
    expect(statements.filter((text) => text.startsWith('BEGIN'))).toEqual(['BEGIN IMMEDIATE'])
    expect(statements.at(-1)).toBe('COMMIT')
  })

  test('property: any mix started together commits when the lock comes first, else nothing does', async () => {
    const { db } = await database()
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 6 }),
        fc.option(fc.nat({ max: 5 }), { nil: undefined }),
        async (count, lockAt) => {
          await db.run(sql`UPDATE items SET qty = 0 WHERE id = ${1}`)
          const lockIndex = lockAt === undefined ? undefined : lockAt % count
          const error = await caught(() =>
            db.transaction(() =>
              Promise.all(
                Array.from({ length: count }, (_, index) =>
                  index === lockIndex
                    ? db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
                    : db.run(sql`UPDATE items SET qty = qty + 1 WHERE id = ${1}`),
                ),
              ),
            ),
          )
          const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
          const qty = Number(rows[0]?.['qty'])
          if (lockIndex === undefined || lockIndex === 0) {
            expect(error).toBeUndefined()
            expect(qty).toBe(lockIndex === undefined ? count : count - 1)
          } else {
            expect(error).toBeInstanceOf(OrmUsageError)
            expect((error as OrmUsageError).code).toBe('lock_unsupported')
            expect(qty).toBe(0)
          }
          // Whatever happened, the connection is left outside any transaction.
          await db.transaction(() => db.run(sql`SELECT 1 AS one`))
        },
      ),
      { numRuns: 40 },
    )
  })

  test('a statement left running when the transaction returns never runs after it', async () => {
    const { db } = await database()
    let late: Promise<unknown> | undefined
    await db.transaction(async () => {
      late = db.run(sql`UPDATE items SET qty = 42 WHERE id = ${1}`)
    })
    await expect(late).rejects.toThrow(/already finished/)
    const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
    expect(Number(rows[0]?.['qty'])).toBe(0)
    await db.transaction(() => db.run(sql`SELECT 1 AS one`))
  })
})

describe('SQLite: waiting for the write lock', () => {
  test('the wait does not block the event loop', async () => {
    const { file, db } = await database()
    const holder = await holdWriteLock(file, 600)
    let ticks = 0
    const interval = setInterval(() => {
      ticks += 1
    }, 10)
    try {
      await db.transaction(() => db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true }))
    } finally {
      clearInterval(interval)
    }
    expect(await holder.done).toBe(0)
    expect(ticks).toBeGreaterThan(10)
  })

  test('the signal ends the wait at once and cancels the transaction', async () => {
    const { file, db } = await database()
    const holder = await holdWriteLock(file, 2_500)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const started = performance.now()
    let after: unknown
    const error = await caught(() =>
      db.transaction(async () => {
        try {
          await db.run(sql`SELECT qty FROM items WHERE id = ${1}`, {
            lock: true,
            signal: controller.signal,
          })
        } finally {
          after = await caught(() => db.run(sql`SELECT 1 AS one`))
        }
      }),
    )
    expect(performance.now() - started).toBeLessThan(1_500)
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect(after).toBeInstanceOf(QueryAbortedError)
    expect(await holder.done).toBe(0)
  })

  test('timeoutMs shortens the wait; the busy timeout is put back after a failed and a retried lock', async () => {
    const { file, db } = await database()
    await db.run(sql`PRAGMA busy_timeout = 250`)
    const holder = await holdWriteLock(file, 1_500)
    const started = performance.now()
    const error = await caught(() =>
      db.transaction(() =>
        db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true, timeoutMs: 200 }),
      ),
    )
    expect(performance.now() - started).toBeLessThan(1_200)
    expect(String(error)).toMatch(/locked|busy/i)
    expect(await busyTimeout(db)).toBe(250)
    expect(await holder.done).toBe(0)
    // The retry succeeds once the other process is gone, and leaves the timeout as it found it.
    await db.transaction(() => db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true }))
    expect(await busyTimeout(db)).toBe(250)
  })
})

describe('SQLite: a locking transaction finishes cleanly', () => {
  test("its COMMIT waits for another process's reader instead of failing", async () => {
    const { file, db } = await database()
    const reader = await holdRead(file, 400)
    await db.transaction(async () => {
      await db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
      await db.run(sql`UPDATE items SET qty = 11 WHERE id = ${1}`)
    })
    expect(await reader.done).toBe(0)
    const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
    expect(Number(rows[0]?.['qty'])).toBe(11)
    expect(await busyTimeout(db)).toBe(0)
  })

  test('a lock query left running stops waiting once the transaction returns', async () => {
    const { file, db } = await database()
    const holder = await holdWriteLock(file, 2_500)
    let late: Promise<unknown> | undefined
    const started = performance.now()
    await db.transaction(async () => {
      late = db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
      late.catch(() => undefined)
    })
    expect(performance.now() - started).toBeLessThan(1_000)
    await expect(late).rejects.toThrow(/locked|busy|finished/i)
    expect(await holder.done).toBe(0)
    await db.transaction(() => db.run(sql`SELECT 1 AS one`))
  })
})

describe('query listeners never break a transaction', () => {
  test('a listener that throws on every statement: the transaction commits and the connection is clean', async () => {
    const { db } = await database()
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const stop = db.onQuery(() => {
      throw new Error('tracer bug')
    })
    try {
      await db.transaction(() => db.run(sql`UPDATE items SET qty = 5 WHERE id = ${1}`))
      await db.transaction(async () => {
        await db.run(sql`SELECT qty FROM items WHERE id = ${1}`, { lock: true })
        await db.run(sql`UPDATE items SET qty = 6 WHERE id = ${1}`)
      })
      const failed = await caught(() =>
        db.transaction(async () => {
          await db.run(sql`UPDATE items SET qty = 99 WHERE id = ${1}`)
          throw new Error('undo')
        }),
      )
      expect(String(failed)).toMatch(/undo/)
      // Reported once for the listener, and without its message (it may quote bound values).
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.not.stringContaining('tracer bug'),
        expect.objectContaining({ code: QUERY_LISTENER_WARNING }),
      )
    } finally {
      stop()
      warn.mockRestore()
    }
    const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
    expect(Number(rows[0]?.['qty'])).toBe(6)
    await db.transaction(() => db.run(sql`SELECT 1 AS one`))
  })
})

describe('SQLite driver: release(broken)', () => {
  test('a broken session leaves no open transaction for the next one', async () => {
    const driver = sqliteDriver(':memory:')
    try {
      const first = await driver.acquire()
      await first.run('BEGIN', [])
      first.release(true)
      const second = await driver.acquire()
      await second.run('PRAGMA busy_timeout = 1234', [])
      second.release(true)
      const reset = await driver.acquire()
      const { rows } = await reset.run('PRAGMA busy_timeout', [])
      expect(Number(Object.values(rows[0] ?? {})[0])).toBe(0)
      await reset.run('BEGIN', [])
      await reset.run('COMMIT', [])
      reset.release()
      // A healthy release keeps the session as it is (the connection owns its transaction).
      const third = await driver.acquire()
      await third.run('BEGIN', [])
      third.release()
      const fourth = await driver.acquire()
      await expect(fourth.run('BEGIN', [])).rejects.toThrow(/within a transaction/)
      await fourth.run('ROLLBACK', [])
      fourth.release()
    } finally {
      await driver.close()
    }
  })
})

describe('MySQL found rows (withFoundRows)', () => {
  test('FOUND_ROWS is always on, whatever flags the app passes', () => {
    expect(withFoundRows(undefined)).toEqual(['FOUND_ROWS'])
    expect(withFoundRows('-FOUND_ROWS')).toEqual(['FOUND_ROWS'])
    expect(withFoundRows('-found_rows, compress')).toEqual(['COMPRESS', 'FOUND_ROWS'])
    expect(withFoundRows(['MULTI_STATEMENTS', '-FOUND_ROWS', 'FOUND_ROWS'])).toEqual([
      'MULTI_STATEMENTS',
      'FOUND_ROWS',
    ])
    expect(withFoundRows(42)).toEqual(['FOUND_ROWS'])
  })
})
