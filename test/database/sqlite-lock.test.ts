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
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { withFoundRows } from '../../src/database/db/mysql-driver.ts'
import { Connection, OrmUsageError, sql, sqliteDriver } from '../../src/database/index.ts'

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
