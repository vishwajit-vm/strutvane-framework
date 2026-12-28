/**
 * framework#65: when MySQL/MariaDB roll the whole transaction back by themselves (a deadlock,
 * errno 1213, or a lock-wait timeout, errno 1205), the connection must not hide the error behind
 * the savepoint's `ER_SP_DOES_NOT_EXIST`, and must never let later statements autocommit.
 *
 * These tests drive the connection's state machine with a scripted driver, so every statement it
 * sends (or doesn't) is visible; the real-server proof (a forced deadlock between two connections
 * on MySQL 8.4, MariaDB 11.4 and PostgreSQL 18) is `orm/transaction-server-rollback.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import { Connection } from '../../src/database/db/connection.ts'
import type { Driver, DriverSession } from '../../src/database/db/driver.ts'
import { abortsWholeTransaction } from '../../src/database/db/server-rollback.ts'
import { sql } from '../../src/database/index.ts'
import type { Dialect } from '../../src/database/sql/grammar.ts'
import { isTransientDatabaseError } from '../../src/database/transient-errors.ts'

/** A mysql2-shaped server error. */
function serverError(errno: number, message: string): Error {
  return Object.assign(new Error(message), { errno, code: `ER_${String(errno)}` })
}

/**
 * A driver whose one session records every statement, fails the statement containing `FAIL`
 * with `failure`, and, like a real MySQL server after a transaction-wide rollback, fails
 * `ROLLBACK TO SAVEPOINT` with 1305 once `failure` was thrown when `serverDropsSavepoints`.
 */
function scripted(
  dialect: Dialect,
  failure: Error,
  serverDropsSavepoints: boolean,
): { driver: Driver; sent: string[]; released: boolean[] } {
  const sent: string[] = []
  const released: boolean[] = []
  let failed = false
  const session: DriverSession = {
    run: async (text) => {
      sent.push(text)
      if (text.includes('FAIL')) {
        failed = true
        throw failure
      }
      if (failed && serverDropsSavepoints && text.startsWith('ROLLBACK TO SAVEPOINT'))
        throw serverError(1305, 'SAVEPOINT sv_1 does not exist')
      return { rows: [], rowsAffected: 1 }
    },
    release: (broken) => {
      released.push(broken === true)
    },
  }
  return {
    driver: { dialect, acquire: async () => session, close: async () => undefined },
    sent,
    released,
  }
}

const deadlock = (): Error =>
  serverError(1213, 'Deadlock found when trying to get lock; try restarting transaction')
const lockWait = (): Error =>
  serverError(1205, 'Lock wait timeout exceeded; try restarting transaction')

describe('abortsWholeTransaction', () => {
  test.each(['mysql', 'mariadb'] as const)('%s: 1213 and 1205 end the whole transaction', (d) => {
    expect(abortsWholeTransaction(d, deadlock())).toBe(true)
    expect(abortsWholeTransaction(d, lockWait())).toBe(true)
    // Found through a wrapper's cause chain, too.
    expect(abortsWholeTransaction(d, new Error('wrapped', { cause: deadlock() }))).toBe(true)
  })

  test.each(['mysql', 'mariadb'] as const)('%s: other errors do not', (d) => {
    expect(abortsWholeTransaction(d, serverError(1062, 'Duplicate entry'))).toBe(false)
    expect(abortsWholeTransaction(d, serverError(1305, 'SAVEPOINT does not exist'))).toBe(false)
    expect(abortsWholeTransaction(d, new Error('no errno'))).toBe(false)
    expect(abortsWholeTransaction(d, 'not an error')).toBe(false)
    expect(abortsWholeTransaction(d, undefined)).toBe(false)
  })

  test.each(['postgres', 'sqlite'] as const)('%s: never (a savepoint survives there)', (d) => {
    expect(abortsWholeTransaction(d, deadlock())).toBe(false)
    expect(abortsWholeTransaction(d, Object.assign(new Error('deadlock'), { code: '40P01' }))).toBe(
      false,
    )
  })

  test('a cause chain is followed only so far (no endless loop on a cycle)', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    a.cause = b
    expect(abortsWholeTransaction('mysql', a)).toBe(false)
  })
})

describe.each(['mysql', 'mariadb'] as const)(
  '%s: the server rolled the transaction back',
  (dialect) => {
    test.each([
      ['a deadlock (1213)', deadlock],
      ['a lock-wait timeout (1205)', lockWait],
    ])('%s inside a savepoint surfaces the original error, not 1305', async (_name, make) => {
      const failure = make()
      const { driver, sent, released } = scripted(dialect, failure, true)
      const db = new Connection(driver)
      let inner: unknown
      let outer: unknown
      try {
        await db.transaction(async () => {
          await db.run(sql`UPDATE t SET v = 1 WHERE id = ${1}`)
          try {
            await db.transaction(async () => {
              await db.run(sql`UPDATE t SET v = 2 WHERE FAIL = ${2}`)
            })
          } catch (error) {
            inner = error
          }
          // Carrying on after catching it: refused, never autocommitted.
          await expect(db.run(sql`INSERT INTO t (id) VALUES (${3})`)).rejects.toMatchObject({
            code: 'transaction_rolled_back',
            cause: failure,
          })
        })
      } catch (error) {
        outer = error
      }
      expect(inner).toBe(failure)
      expect(outer).toBe(failure)
      expect(isTransientDatabaseError(outer)).toBe(true)
      // No ROLLBACK TO SAVEPOINT (the savepoint is gone), no INSERT, no COMMIT: a plain ROLLBACK.
      expect(sent).toEqual([
        'BEGIN',
        'UPDATE t SET v = 1 WHERE id = ?',
        'SAVEPOINT sv_1',
        'UPDATE t SET v = 2 WHERE FAIL = ?',
        'ROLLBACK',
      ])
      // ROLLBACK worked, so the connection is reusable.
      expect(released).toEqual([false])
    })

    test('the refusal itself is classified transient (retry the whole transaction)', async () => {
      const failure = deadlock()
      const db = new Connection(scripted(dialect, failure, true).driver)
      let refusal: unknown
      await expect(
        db.transaction(async () => {
          await db.run(sql`SELECT FAIL`).catch(() => undefined)
          refusal = await db.run(sql`SELECT 1`).catch((error: unknown) => error)
          throw refusal
        }),
      ).rejects.toBe(failure)
      expect(refusal).toMatchObject({ name: 'TransactionRolledBackError' })
      expect(isTransientDatabaseError(refusal)).toBe(true)
      expect((refusal as Error).message).toContain('retry the whole transaction')
    })

    test('at the outermost level: a caught error still refuses the COMMIT', async () => {
      const failure = deadlock()
      const { driver, sent } = scripted(dialect, failure, true)
      const db = new Connection(driver)
      await expect(
        db.transaction(async () => {
          await db.run(sql`SELECT FAIL`).catch(() => undefined)
          return 'swallowed'
        }),
      ).rejects.toBe(failure)
      expect(sent).toEqual(['BEGIN', 'SELECT FAIL', 'ROLLBACK'])
    })

    test('nested two deep: every savepoint skips its rollback; nothing runs after', async () => {
      const failure = deadlock()
      const { driver, sent } = scripted(dialect, failure, true)
      const db = new Connection(driver)
      const seen: unknown[] = []
      await expect(
        db.transaction(async () => {
          await db
            .transaction(async () => {
              await db
                .transaction(() => db.run(sql`SELECT FAIL`))
                .catch((error: unknown) => {
                  seen.push(error)
                })
              // A new savepoint after the rollback is refused too.
              await db.transaction(() => db.run(sql`SELECT 2`))
            })
            .catch((error: unknown) => {
              seen.push(error)
            })
        }),
      ).rejects.toBe(failure)
      expect(seen[0]).toBe(failure)
      expect(seen[1]).toMatchObject({ code: 'transaction_rolled_back', cause: failure })
      expect(sent).toEqual(['BEGIN', 'SAVEPOINT sv_1', 'SAVEPOINT sv_2', 'SELECT FAIL', 'ROLLBACK'])
    })

    test('after-commit callbacks are dropped and their rollback hooks run', async () => {
      const failure = deadlock()
      const db = new Connection(scripted(dialect, failure, true).driver)
      const ran: string[] = []
      await expect(
        db.transaction(async () => {
          await db.afterCommit(() => void ran.push('outer'), {
            onRollback: () => void ran.push('outer rolled back'),
          })
          await db
            .transaction(async () => {
              await db.afterCommit(() => void ran.push('inner'), {
                onRollback: () => void ran.push('inner rolled back'),
              })
              await db.run(sql`SELECT FAIL`)
            })
            .catch(() => undefined)
        }),
      ).rejects.toBe(failure)
      expect(ran).toEqual(['inner rolled back', 'outer rolled back'])
    })

    test('other errors keep the savepoint behaviour (rollback to it, carry on, commit)', async () => {
      const failure = serverError(1062, 'Duplicate entry')
      const { driver, sent } = scripted(dialect, failure, false)
      const db = new Connection(driver)
      await db.transaction(async () => {
        await expect(db.transaction(() => db.run(sql`SELECT FAIL`))).rejects.toBe(failure)
        await db.run(sql`SELECT 2`)
      })
      expect(sent).toEqual([
        'BEGIN',
        'SAVEPOINT sv_1',
        'SELECT FAIL',
        'ROLLBACK TO SAVEPOINT sv_1',
        'RELEASE SAVEPOINT sv_1',
        'SELECT 2',
        'COMMIT',
      ])
    })

    test('statements outside a transaction are unaffected', async () => {
      const failure = deadlock()
      const { driver, sent } = scripted(dialect, failure, true)
      const db = new Connection(driver)
      await expect(db.run(sql`SELECT FAIL`)).rejects.toBe(failure)
      await db.run(sql`SELECT 2`)
      expect(sent).toEqual(['SELECT FAIL', 'SELECT 2'])
    })
  },
)

describe.each(['postgres', 'sqlite'] as const)('%s: unchanged', (dialect) => {
  test('an error with errno 1213 rolls back to the savepoint and the transaction commits', async () => {
    const failure = deadlock()
    const { driver, sent } = scripted(dialect, failure, false)
    const db = new Connection(driver)
    await db.transaction(async () => {
      await expect(db.transaction(() => db.run(sql`SELECT FAIL`))).rejects.toBe(failure)
      await db.run(sql`SELECT 2`)
    })
    expect(sent).toEqual([
      'BEGIN',
      'SAVEPOINT sv_1',
      'SELECT FAIL',
      'ROLLBACK TO SAVEPOINT sv_1',
      'RELEASE SAVEPOINT sv_1',
      'SELECT 2',
      'COMMIT',
    ])
  })
})
