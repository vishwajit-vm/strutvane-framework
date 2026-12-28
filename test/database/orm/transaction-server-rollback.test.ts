/**
 * framework#65 on the real servers (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in throwaway
 * containers; PGlite and SQLite in process). No SQL mocks.
 *
 * Two connections force a real deadlock in which the transaction inside a savepoint is the
 * victim. On MySQL/MariaDB the server rolls the **whole** transaction back: the caller must see
 * the deadlock (1213), not the savepoint's `ER_SP_DOES_NOT_EXIST` (1305); a statement run after
 * catching it is refused instead of autocommitting; and nothing of that transaction is left in
 * the table. A lock-wait timeout (1205) inside a savepoint ends the whole transaction too, even
 * with the servers' default `innodb_rollback_on_timeout=OFF` (fail closed). On PostgreSQL a
 * deadlock aborts only the savepoint, so the outer transaction carries on and commits, as before.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { type Connection, OrmError, sql } from '../../../src/database/index.ts'
import { isMysqlFamily } from '../../../src/database/sql/grammar.ts'
import { isTransientDatabaseError } from '../../../src/database/transient-errors.ts'
import { type Engine, engines, engineTitle } from './support/engines.ts'

const ROWS = 20

/** A promise with its resolver, to order two connections' steps. */
function step(): { done: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined
  const done = new Promise<void>((r) => {
    resolve = r
  })
  return { done, resolve }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The ids in the table, sorted. */
async function ids(db: Connection): Promise<number[]> {
  const { rows } = await db.run(sql`SELECT id FROM sp65 ORDER BY id`)
  return rows.map((row) => Number(row['id']))
}

/** This connection's server-side id (to watch its lock wait from a third connection). */
async function serverId(db: Connection, engine: Engine): Promise<number> {
  const { rows } = await db.run(
    engine.dialect === 'postgres'
      ? sql`SELECT pg_backend_pid() AS id`
      : sql`SELECT CONNECTION_ID() AS id`,
  )
  return Number(rows[0]?.['id'])
}

/** Wait until the PostgreSQL backend `id` is blocked on a row lock. */
async function waitUntilBlocked(probe: Connection, id: number): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const { rows } = await probe.run(
      sql`SELECT count(*) AS n FROM pg_locks WHERE pid = ${id} AND NOT granted`,
    )
    if (Number(rows[0]?.['n']) > 0) return
    await sleep(25)
  }
  throw new Error(`Connection ${String(id)} never waited for a lock.`)
}

function suite(engine: Engine): void {
  const server = engine.name === 'mysql' || engine.name === 'mariadb' || engine.name === 'postgres'
  let a: Connection
  let b: Connection | undefined
  let probe: Connection | undefined
  let cleanup: () => Promise<void> = async () => undefined

  beforeAll(async () => {
    const opened = await engine.connect()
    a = opened.connection
    cleanup = opened.cleanup
    if (server) {
      b = await engine.connectAgain()
      probe = await engine.connectAgain()
    }
    await a.run(sql`CREATE TABLE sp65 (id INT PRIMARY KEY, v INT NOT NULL)`)
  })

  afterAll(async () => {
    await probe?.close()
    await b?.close()
    await a?.close()
    await cleanup()
  })

  beforeEach(async () => {
    await a.run(sql`DELETE FROM sp65`)
    for (let id = 1; id <= ROWS; id++)
      await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${id}, ${0})`)
  })

  test('an error the callback throws itself is never taken for a server rollback', async () => {
    await a.transaction(async () => {
      await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${99}, ${1})`)
      const own = Object.assign(new Error('app error that looks like a deadlock'), { errno: 1213 })
      await expect(
        a.transaction(async () => {
          await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${100}, ${1})`)
          throw own
        }),
      ).rejects.toBe(own)
      await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${101}, ${1})`)
    })
    const after = await ids(a)
    expect(after).toContain(99)
    expect(after).not.toContain(100)
    expect(after).toContain(101)
  })

  test.skipIf(!server)(
    'a deadlock inside a savepoint: the right error, and the outer transaction behaves per engine',
    async () => {
      const other = b as Connection
      const watch = probe as Connection
      const aHasRow1 = step()
      const bHasRest = step()
      let aId = 0
      let inner: unknown
      let after: unknown
      const first = a.transaction(async () => {
        aId = await serverId(a, engine)
        // Row 0, below B's range (ids 2..20): MariaDB's range scan also locks the first row past
        // its end (MySQL 8.0.18+ does not), so a row 99 written here made B wait for A at its
        // first UPDATE, before the deadlock, and the test hung until the lock-wait timeout.
        await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${0}, ${1})`)
        await a.run(sql`UPDATE sp65 SET v = ${1} WHERE id = ${1}`)
        aHasRow1.resolve()
        await bHasRest.done
        try {
          await a.transaction(async () => {
            // Blocks on B's lock; B then closes the cycle and A (the lighter one) is the victim.
            await a.run(sql`UPDATE sp65 SET v = ${1} WHERE id = ${2}`)
          })
        } catch (error) {
          inner = error
        }
        // Carrying on after catching the error.
        after = await a
          .run(sql`INSERT INTO sp65 (id, v) VALUES (${100}, ${1})`)
          .then(() => 'ran')
          .catch((error: unknown) => error)
        return 'carried on'
      })
      const second = other.transaction(async () => {
        await aHasRow1.done
        // Many rows: B is the heavier transaction, so InnoDB picks A as the deadlock victim.
        await other.run(sql`UPDATE sp65 SET v = ${2} WHERE id >= ${2} AND id <= ${ROWS}`)
        bHasRest.resolve()
        // PostgreSQL aborts whichever waiter's deadlock check runs first (the one that waited
        // first), so A must really be waiting. InnoDB picks the lighter transaction whatever the
        // order, so MySQL/MariaDB only need A to be on its way (MariaDB's INNODB_TRX did not
        // report the wait reliably in CI).
        if (engine.dialect === 'postgres') await waitUntilBlocked(watch, aId)
        else await sleep(500)
        await other.run(sql`UPDATE sp65 SET v = ${2} WHERE id = ${1}`)
      })
      const [outcome, otherOutcome] = await Promise.allSettled([first, second])
      expect(otherOutcome.status).toBe('fulfilled')

      if (isMysqlFamily(engine.dialect)) {
        // The deadlock itself, not ER_SP_DOES_NOT_EXIST (1305).
        expect(inner).toMatchObject({ errno: 1213 })
        expect(isTransientDatabaseError(inner)).toBe(true)
        // The statement after it was refused, not autocommitted.
        expect(after).toBeInstanceOf(OrmError)
        expect(after).toMatchObject({ code: 'transaction_rolled_back', cause: inner })
        // transaction() rejects with the server's original error even though the callback
        // caught it and returned.
        expect(outcome).toEqual({ status: 'rejected', reason: inner })
        // Nothing of A's transaction committed: not the write before the deadlock, not after.
        const left = await ids(a)
        expect(left).not.toContain(0)
        expect(left).not.toContain(100)
      } else {
        // PostgreSQL: only the savepoint was aborted; the outer transaction carried on.
        expect(inner).toMatchObject({ code: '40P01' })
        expect(after).toBe('ran')
        expect(outcome).toEqual({ status: 'fulfilled', value: 'carried on' })
        const left = await ids(a)
        expect(left).toContain(0)
        expect(left).toContain(100)
      }
    },
  )

  test.skipIf(!isMysqlFamily(engine.dialect))(
    'a lock-wait timeout inside a savepoint ends the whole transaction (fail closed)',
    async () => {
      const other = b as Connection
      const bHasRow2 = step()
      const aFinished = step()
      let inner: unknown
      let after: unknown
      const holder = other.transaction(async () => {
        await other.run(sql`UPDATE sp65 SET v = ${2} WHERE id = ${2}`)
        bHasRow2.resolve()
        await aFinished.done
      })
      await bHasRow2.done
      // session() pins one connection, so the short lock-wait timeout set on it is put back on
      // that same connection (it is session-level and would otherwise outlive this test).
      const outcome = await a.session(async () => {
        await a.run(sql`SET SESSION innodb_lock_wait_timeout = 1`)
        try {
          return await a
            .transaction(async () => {
              await a.run(sql`INSERT INTO sp65 (id, v) VALUES (${99}, ${1})`)
              try {
                await a.transaction(async () => {
                  await a.run(sql`UPDATE sp65 SET v = ${1} WHERE id = ${2}`)
                })
              } catch (error) {
                inner = error
              }
              after = await a
                .run(sql`INSERT INTO sp65 (id, v) VALUES (${100}, ${1})`)
                .then(() => 'ran')
                .catch((error: unknown) => error)
            })
            .then(
              () => 'committed',
              (error: unknown) => error,
            )
        } finally {
          await a.run(sql`SET SESSION innodb_lock_wait_timeout = DEFAULT`)
        }
      })
      aFinished.resolve()
      await holder
      expect(inner).toMatchObject({ errno: 1205 })
      expect(after).toMatchObject({ code: 'transaction_rolled_back', cause: inner })
      expect(outcome).toBe(inner)
      const left = await ids(a)
      expect(left).not.toContain(99)
      expect(left).not.toContain(100)
    },
  )
}

describe.each(engines)('server rollback inside a savepoint on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
