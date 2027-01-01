/**
 * A connection that a transaction could not close cleanly is never handed to the next user as it
 * is, on every engine and in every path that hands connections out:
 *
 * - inside `db.session(…)`, where the pinned connection is released by `session()`, not by the
 *   transaction (later work in the same session is refused, and the connection is released broken);
 * - by the single-connection drivers (node:sqlite, PGlite), which can't destroy their one
 *   connection: they reset it, and refuse every later session when even that fails.
 *
 * And query listeners (tracing, logging) can never break a statement or the process: a listener
 * that throws or rejects is reported once, without its message (it may quote bound values).
 */
import { DatabaseSync } from 'node:sqlite'
import { PGlite } from '@electric-sql/pglite'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  Connection,
  connectMysqlFamily,
  type Driver,
  mysqlDriver,
  OrmError,
  pgDriver,
  pgliteDriver,
  QUERY_LISTENER_WARNING,
  sql,
  sqliteDriver,
} from '../../src/database/index.ts'
import { serverDatabase, skipReason } from '../helpers/server-database.ts'

const open: Connection[] = []
const drops: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(open.splice(0).map((connection) => connection.close()))
  for (const drop of drops.splice(0)) await drop()
})

/** `driver`, except that its next `count` ROLLBACK statements fail (a dropped link, a bug). */
function failingRollbacks(driver: Driver, count: number): Driver {
  let left = count
  return {
    dialect: driver.dialect,
    close: () => driver.close(),
    async acquire(options) {
      const session = await driver.acquire(options)
      return {
        run(text, params, statement) {
          if (text === 'ROLLBACK' && left > 0) {
            left -= 1
            return Promise.reject(new Error('the ROLLBACK failed (test)'))
          }
          return session.run(text, params, statement)
        },
        release: (broken) => session.release(broken),
      }
    },
  }
}

interface Engine {
  readonly name: string
  /** Why a real-server engine is skipped (no Docker, `STRUTVANE_TEST_DOCKER=off`). */
  readonly skipped: string | undefined
  readonly driver: () => Promise<Driver>
}

/** A fresh database on a real server (dropped after the test) and a driver for it. */
async function onServer(
  engine: 'mysql' | 'mariadb' | 'postgres',
  open: (url: string) => Promise<Driver>,
): Promise<Driver> {
  const database = await serverDatabase(engine)
  drops.push(() => database.drop())
  return open(database.url)
}

// Pooled engines destroy a broken connection; single-connection ones reset it.
/** The describe title, with the skip reason when there is one (so a skipped run says why). */
function engineTitle(engine: Engine): string {
  return engine.skipped === undefined ? engine.name : `${engine.name} (skipped: ${engine.skipped})`
}

const ENGINES: readonly Engine[] = [
  {
    name: 'mysql',
    skipped: skipReason('mysql'),
    driver: () => onServer('mysql', async (uri) => mysqlDriver({ uri })),
  },
  {
    name: 'mariadb',
    skipped: skipReason('mariadb'),
    driver: () => onServer('mariadb', (uri) => connectMysqlFamily({ uri })),
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    driver: () => onServer('postgres', async (url) => pgDriver({ connectionString: url })),
  },
  { name: 'pglite', skipped: undefined, driver: async () => pgliteDriver(await PGlite.create()) },
  { name: 'sqlite', skipped: undefined, driver: async () => sqliteDriver(':memory:') },
]

async function connect(driver: Driver): Promise<Connection> {
  const db = new Connection(driver)
  open.push(db)
  await db.run(sql`CREATE TABLE items (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL)`)
  await db.run(sql`INSERT INTO items (id, qty) VALUES (${1}, ${0})`)
  return db
}

async function caught(work: () => Promise<unknown>): Promise<unknown> {
  return work().then(
    () => undefined,
    (error: unknown) => error,
  )
}

async function qty(db: Connection): Promise<number> {
  const { rows } = await db.run(sql`SELECT qty FROM items WHERE id = ${1}`)
  return Number(rows[0]?.['qty'])
}

describe.each(ENGINES.map((engine) => ({ ...engine, title: engineTitle(engine) })))(
  '$title: a transaction that failed to roll back inside session()',
  ({ skipped, driver }) => {
    const onEngine = test.skipIf(skipped !== undefined)
    onEngine(
      'later work in the session is refused, and the next user gets a clean connection',
      async () => {
        const db = await connect(failingRollbacks(await driver(), 1))
        const later: unknown[] = []
        const failed = await caught(() =>
          db.session(async () => {
            const undone = await caught(() =>
              db.transaction(async () => {
                await db.run(sql`UPDATE items SET qty = ${99} WHERE id = ${1}`)
                throw new Error('undo')
              }),
            )
            expect(String(undone)).toMatch(/undo/)
            // Code that caught the error and carried on: neither a plain statement nor a new
            // transaction may run on a connection still inside the failed transaction.
            later.push(await caught(() => db.run(sql`UPDATE items SET qty = ${7} WHERE id = ${1}`)))
            later.push(await caught(() => db.transaction(() => db.run(sql`SELECT 1 AS one`))))
            throw later[0]
          }),
        )
        expect(failed).toBeInstanceOf(OrmError)
        for (const error of later) {
          expect((error as OrmError).code).toBe('session_unusable')
          // The transaction's own error stays visible as the cause.
          expect(String((error as OrmError).cause)).toMatch(/undo/)
        }
        // The session released the connection as broken: the driver rolled the transaction back, so
        // neither the undone write nor anything after it is there, and transactions work again.
        expect(await qty(db)).toBe(0)
        await db.transaction(() => db.run(sql`UPDATE items SET qty = ${5} WHERE id = ${1}`))
        expect(await qty(db)).toBe(5)
      },
    )

    onEngine('a transaction that rolled back cleanly leaves the session usable', async () => {
      const db = await connect(await driver())
      await db.session(async () => {
        await caught(() =>
          db.transaction(async () => {
            await db.run(sql`UPDATE items SET qty = ${99} WHERE id = ${1}`)
            throw new Error('undo')
          }),
        )
        await db.run(sql`UPDATE items SET qty = ${3} WHERE id = ${1}`)
      })
      expect(await qty(db)).toBe(3)
    })
  },
)

describe('sqlite: a session that switched foreign keys off (the migrator around a table rebuild)', () => {
  test('after a failed ROLLBACK the next session has foreign keys on again', async () => {
    const db = await connect(failingRollbacks(sqliteDriver(':memory:'), 1))
    await db.run(
      sql`CREATE TABLE lines (id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES items(id))`,
    )
    const failed = await caught(() =>
      db.session(async () => {
        await db.run(sql`PRAGMA foreign_keys = OFF`)
        try {
          await db.transaction(async () => {
            await db.run(sql`UPDATE items SET qty = ${1} WHERE id = ${1}`)
            throw new Error('the migration failed')
          })
        } finally {
          // What the migrator's cleanup does: refused here, and it must not hide the error.
          await db.run(sql`PRAGMA foreign_keys = ON`).catch(() => undefined)
        }
      }),
    )
    expect(String(failed)).toMatch(/the migration failed/)
    const { rows } = await db.run(sql`PRAGMA foreign_keys`)
    expect(Number(Object.values(rows[0] ?? {})[0])).toBe(1)
    await expect(
      db.run(sql`INSERT INTO lines (id, item_id) VALUES (${1}, ${404})`),
    ).rejects.toThrow(/FOREIGN KEY/)
  })
})

describe('single-connection drivers: release(broken) when the reset itself fails', () => {
  test('sqlite: a transaction that cannot be rolled back makes the driver refuse later sessions', async () => {
    const driver = sqliteDriver(':memory:')
    try {
      const first = await driver.acquire()
      await first.run('BEGIN', [])
      const exec = DatabaseSync.prototype.exec
      vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
        this: DatabaseSync,
        text: string,
      ) {
        if (text === 'ROLLBACK') throw new Error('the ROLLBACK failed (test)')
        return exec.call(this, text)
      })
      first.release(true)
      vi.restoreAllMocks()
      // Fail closed: a later session would otherwise run inside the transaction left open.
      await expect(driver.acquire()).rejects.toThrow(/unusable/)
      await expect(driver.acquire()).rejects.toThrow(/unusable/)
    } finally {
      await driver.close()
    }
  })

  test('pglite: a broken session is rolled back before the next session starts', async () => {
    const driver = pgliteDriver(await PGlite.create())
    try {
      const setup = await driver.acquire()
      await setup.run('CREATE TABLE items (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL)', [])
      await setup.run('INSERT INTO items (id, qty) VALUES (1, 0)', [])
      setup.release()
      const first = await driver.acquire()
      await first.run('BEGIN', [])
      await first.run('UPDATE items SET qty = 99 WHERE id = 1', [])
      first.release(true)
      const next = await driver.acquire()
      // Inside the old transaction this BEGIN would only warn, and the 99 would still be visible.
      const { rows } = await next.run('SELECT qty FROM items WHERE id = 1', [])
      expect(Number(rows[0]?.['qty'])).toBe(0)
      await next.run('BEGIN', [])
      await next.run('COMMIT', [])
      next.release()
    } finally {
      await driver.close()
    }
  })

  test('pglite: a reset that fails makes the driver refuse later sessions', async () => {
    const client = await PGlite.create()
    const driver = pgliteDriver(client)
    try {
      const first = await driver.acquire()
      await first.run('BEGIN', [])
      const query = client.query.bind(client)
      vi.spyOn(client, 'query').mockImplementation((text, params, options) =>
        text === 'ROLLBACK'
          ? Promise.reject(new Error('the ROLLBACK failed (test)'))
          : query(text, params, options),
      )
      first.release(true)
      await expect(driver.acquire()).rejects.toThrow(/unusable/)
    } finally {
      vi.restoreAllMocks()
      await driver.close()
    }
  })
})

describe('query listeners never break a statement or the process', () => {
  test('an async listener that rejects: no unhandled rejection, and the transaction commits', async () => {
    const db = await connect(sqliteDriver(':memory:'))
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const stop = db.onQuery(async () => {
      throw new Error('exporter down')
    })
    try {
      await db.transaction(() => db.run(sql`UPDATE items SET qty = ${4} WHERE id = ${1}`))
      // Give rejections a few turns to surface as unhandled, if anything left them unobserved.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('listener failed (Error)'),
        expect.objectContaining({ code: QUERY_LISTENER_WARNING }),
      )
    } finally {
      stop()
      process.off('unhandledRejection', onUnhandled)
    }
    expect(await qty(db)).toBe(4)
  })

  test('each failing listener is reported once, and never with its message', async () => {
    const db = await connect(sqliteDriver(':memory:'))
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    // A listener whose message quotes the bound values it saw (here: a secret-looking value).
    const quoting = (event: { readonly params: readonly unknown[] }): void => {
      throw new TypeError(`bad params ${JSON.stringify(event.params)}`)
    }
    const stopQuoting = db.onQuery(quoting)
    const stopOther = db.onQuery(() => {
      throw Object.assign(new Error('x'), { name: 'Not a name <script>' })
    })
    try {
      for (let index = 0; index < 5; index += 1)
        await db.run(sql`UPDATE items SET qty = ${`hunter2-${index}`} WHERE id = ${1}`)
    } finally {
      stopQuoting()
      stopOther()
    }
    // A listener whose error can't even be inspected (a throwing `name` getter).
    const stopHostile = db.onQuery(() => {
      throw Object.defineProperty(new Error('x'), 'name', {
        get() {
          throw new Error('no')
        },
      })
    })
    try {
      await db.run(sql`SELECT 1 AS one`)
    } finally {
      stopHostile()
    }
    const messages = warn.mock.calls.map((call) => String(call[0]))
    expect(messages).toHaveLength(3)
    expect(messages.join('\n')).not.toMatch(/hunter2|bad params|script/)
    expect(messages[0]).toContain('(TypeError)')
    expect(messages[1]).toContain('(Error)')
    expect(messages[2]).toContain('(unknown)')
  })
})
