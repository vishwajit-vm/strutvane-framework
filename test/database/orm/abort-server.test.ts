/**
 * Server-side cancel (RFC-0014 §4, rules 2, 3, 5–7) on the real servers: PostgreSQL 18, MySQL 8.4
 * and MariaDB 11.4 in throwaway containers (no SQL mocks).
 *
 * For each server: a long sleep aborted after 100 ms rejects with `query_aborted` within a second,
 * the statement is gone from the server's activity list, the connection was destroyed, and the
 * next query works; `timeout()` gives `query_timed_out`; an abort inside a transaction refuses the
 * COMMIT and leaves nothing behind; an abort inside `session()` destroys the pinned connection; an
 * abort while waiting in a full pool rejects at once and the late connection goes back; past
 * `maxCancels` the cancel is skipped (the statement keeps running) but the caller is still freed.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  CancelGate,
  cancellable,
  pgCancelPacket,
  StatementCancelledError,
  sendPgCancel,
} from '../../../src/database/db/cancel.ts'
import { statementTimeout } from '../../../src/database/db/connection.ts'
import {
  Connection,
  connectMysqlFamily,
  type Driver,
  mysqlDriver,
  pgDriver,
  QueryAbortedError,
  sql,
} from '../../../src/database/index.ts'
import { type ServerDatabase, serverDatabase, skipReason } from '../../helpers/server-database.ts'

type ServerEngine = 'postgres' | 'mysql' | 'mariadb'

/** A driver for the engine with the given extra options (pool size, maxCancels). */
async function driverFor(
  engine: ServerEngine,
  url: string,
  options: { readonly poolSize?: number; readonly maxCancels?: number } = {},
): Promise<Driver & { readonly activeCancels: number }> {
  const cancel = options.maxCancels === undefined ? {} : { maxCancels: options.maxCancels }
  if (engine === 'postgres')
    return pgDriver(
      {
        connectionString: url,
        ...(options.poolSize === undefined ? {} : { max: options.poolSize }),
      },
      cancel,
    )
  const pool = {
    uri: url,
    ...(options.poolSize === undefined ? {} : { connectionLimit: options.poolSize }),
  }
  if (engine === 'mysql') return mysqlDriver(pool, { dialect: 'mysql' }, cancel)
  // MariaDB: the version decides the dialect, like an app configured as "mysql".
  const detected = await connectMysqlFamily(pool, cancel)
  return detected as Driver & { readonly activeCancels: number }
}

/** A statement that sleeps `seconds` on the server and carries `marker` so it can be found. */
function sleepFor(engine: ServerEngine, seconds: number, marker: string) {
  // The marker is a fixed-format literal written by the test (letters, digits, underscores).
  if (!/^[a-z0-9_]+$/.test(marker)) throw new Error('bad marker')
  return engine === 'postgres'
    ? sql`SELECT pg_sleep(${seconds}) AS ${sql.id(marker)}`
    : // Not SLEEP() alone: MySQL answers an interrupted lone SLEEP() with 1 and no error.
      sql`SELECT SLEEP(${seconds}) AS ${sql.id(marker)} FROM (SELECT 1 AS one) AS t`
}

/** Is a statement carrying `marker` still running on the server (seen from another connection)? */
async function running(
  engine: ServerEngine,
  observer: Connection,
  marker: string,
): Promise<boolean> {
  const like = `%${marker}%`
  const { rows } =
    engine === 'postgres'
      ? await observer.run(
          sql`SELECT COUNT(*) AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE ${like} AND pid <> pg_backend_pid()`,
        )
      : await observer.run(
          sql`SELECT COUNT(*) AS n FROM information_schema.processlist WHERE info LIKE ${like} AND id <> CONNECTION_ID()`,
        )
  return Number(rows[0]?.['n'] ?? 0) > 0
}

/** Poll `check` until it is true or `ms` passed. */
async function eventually(check: () => Promise<boolean>, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return check()
}

/** The server's id for the connection that runs this statement. */
async function backendId(engine: ServerEngine, connection: Connection): Promise<number> {
  const { rows } = await connection.run(
    engine === 'postgres' ? sql`SELECT pg_backend_pid() AS id` : sql`SELECT CONNECTION_ID() AS id`,
  )
  return Number(rows[0]?.['id'])
}

/** Is the server connection with this id still open? */
async function backendAlive(
  engine: ServerEngine,
  observer: Connection,
  id: number,
): Promise<boolean> {
  const { rows } = await observer.run(
    engine === 'postgres'
      ? sql`SELECT COUNT(*) AS n FROM pg_stat_activity WHERE pid = ${id}`
      : sql`SELECT COUNT(*) AS n FROM information_schema.processlist WHERE id = ${id}`,
  )
  return Number(rows[0]?.['n'] ?? 0) > 0
}

async function errorOf(attempt: () => Promise<unknown>): Promise<unknown> {
  try {
    await attempt()
  } catch (error) {
    return error
  }
  return undefined
}

const marker = (): string => `sv_cancel_${randomUUID().replaceAll('-', '').slice(0, 12)}`

function suite(engine: ServerEngine): void {
  let database: ServerDatabase | undefined
  let observer: Connection | undefined
  const opened: Connection[] = []

  const url = (): string => {
    if (database === undefined) throw new Error('no database')
    return database.url
  }
  const watch = (): Connection => {
    if (observer === undefined) throw new Error('no observer')
    return observer
  }
  const open = async (
    options: { readonly poolSize?: number; readonly maxCancels?: number } = {},
  ): Promise<{ connection: Connection; driver: Driver & { readonly activeCancels: number } }> => {
    const driver = await driverFor(engine, url(), options)
    const connection = new Connection(driver)
    opened.push(connection)
    return { connection, driver }
  }

  beforeAll(async () => {
    database = await serverDatabase(engine)
    observer = new Connection(await driverFor(engine, database.url))
    await observer.run(
      sql`CREATE TABLE ${sql.id('cancel_notes')} (${sql.id('id')} INTEGER PRIMARY KEY, ${sql.id('body')} VARCHAR(40) NOT NULL)`,
    )
  })

  afterAll(async () => {
    for (const connection of opened) await connection.close()
    await observer?.close()
    await database?.drop()
  })

  test('an aborted sleep is cancelled on the server; the connection is destroyed; the next query works', async () => {
    const { connection, driver } = await open()
    const id = await backendId(engine, connection)
    const name = marker()
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('client went away')), 100)
    const started = Date.now()
    const error = await errorOf(() =>
      connection.run(sleepFor(engine, 5, name), { signal: controller.signal }),
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as QueryAbortedError).code).toBe('query_aborted')
    expect((error as Error).cause).toEqual(new Error('client went away'))
    // The statement is gone from the server, and its connection (the one idle before) was
    // destroyed rather than returned to the pool.
    expect(await eventually(async () => !(await running(engine, watch(), name)))).toBe(true)
    expect(await eventually(async () => !(await backendAlive(engine, watch(), id)))).toBe(true)
    expect(await eventually(async () => driver.activeCancels === 0)).toBe(true)
    const { rows } = await connection.run(sql`SELECT 1 AS one`)
    expect(Number(rows[0]?.['one'])).toBe(1)
  })

  test('a timeout signal gives query_timed_out', async () => {
    const { connection } = await open()
    const name = marker()
    const error = await errorOf(() =>
      connection.run(sleepFor(engine, 5, name), { signal: AbortSignal.timeout(100) }),
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as QueryAbortedError).code).toBe('query_timed_out')
    expect((error as QueryAbortedError).timedOut).toBe(true)
    expect(await eventually(async () => !(await running(engine, watch(), name)))).toBe(true)
  })

  test('a statement that finished before the abort is returned (rule 4)', async () => {
    const { connection } = await open()
    const controller = new AbortController()
    const { rows } = await connection.run(sql`SELECT 7 AS seven`, { signal: controller.signal })
    controller.abort()
    expect(Number(rows[0]?.['seven'])).toBe(7)
  })

  test('an abort inside a transaction refuses later statements and the COMMIT; nothing is kept', async () => {
    const { connection } = await open()
    const name = marker()
    const controller = new AbortController()
    const seen: unknown[] = []
    const outcome = await errorOf(() =>
      connection.transaction(async () => {
        await connection.run(
          sql`INSERT INTO ${sql.id('cancel_notes')} (${sql.id('id')}, ${sql.id('body')}) VALUES (${1}, ${'lost'})`,
        )
        setTimeout(() => controller.abort(), 100)
        seen.push(
          await errorOf(() =>
            connection.run(sleepFor(engine, 5, name), { signal: controller.signal }),
          ),
        )
        // The app catches the abort and carries on: the transaction refuses to run anything more.
        seen.push(await errorOf(() => connection.run(sql`SELECT 1 AS one`)))
      }),
    )
    expect(seen[0]).toBeInstanceOf(QueryAbortedError)
    expect(seen[1]).toBeInstanceOf(QueryAbortedError)
    // The callback resolved, but COMMIT is refused.
    expect(outcome).toBeInstanceOf(QueryAbortedError)
    const { rows } = await watch().run(sql`SELECT COUNT(*) AS n FROM ${sql.id('cancel_notes')}`)
    expect(Number(rows[0]?.['n'])).toBe(0)
    expect(await eventually(async () => !(await running(engine, watch(), name)))).toBe(true)
  })

  test('an abort inside session() destroys the pinned connection', async () => {
    const { connection } = await open()
    let pinnedId = 0
    const name = marker()
    await connection.session(async () => {
      pinnedId = await backendId(engine, connection)
      const error = await errorOf(() =>
        connection.run(sleepFor(engine, 5, name), { signal: AbortSignal.timeout(100) }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      await expect(connection.run(sql`SELECT 1 AS one`)).rejects.toBeInstanceOf(QueryAbortedError)
    })
    expect(await eventually(async () => !(await backendAlive(engine, watch(), pinnedId)))).toBe(
      true,
    )
    expect(await backendId(engine, connection)).not.toBe(pinnedId)
  })

  test('an abort while waiting in a full pool rejects at once; the late connection goes back', async () => {
    const { connection } = await open({ poolSize: 1 })
    let holderId = 0
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = connection.session(async () => {
      holderId = await backendId(engine, connection)
      await held
    })
    // Wait until the only connection is pinned.
    expect(await eventually(async () => holderId !== 0)).toBe(true)
    const started = Date.now()
    const error = await errorOf(() =>
      connection.run(sql`SELECT 1 AS one`, { signal: AbortSignal.timeout(100) }),
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect(Date.now() - started).toBeLessThan(1_000)
    release()
    await holding
    // The connection that arrived after the abort was given back untouched: it is reused.
    expect(await backendId(engine, connection)).toBe(holderId)
  })

  test('past maxCancels the server cancel is skipped, but the caller is freed and the connection destroyed', async () => {
    const { connection, driver } = await open({ maxCancels: 0 })
    const id = await backendId(engine, connection)
    const name = marker()
    const started = Date.now()
    const error = await errorOf(() =>
      connection.run(sleepFor(engine, 2, name), { signal: AbortSignal.timeout(100) }),
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(driver.activeCancels).toBe(0)
    // No cancel was sent: the statement still runs on the server (until it ends on its own).
    expect(await running(engine, watch(), name)).toBe(true)
    expect(await eventually(async () => !(await running(engine, watch(), name)), 5_000)).toBe(true)
    expect(await eventually(async () => !(await backendAlive(engine, watch(), id)), 5_000)).toBe(
      true,
    )
  })

  test('an abort storm opens at most maxCancels cancel connections and leaks nothing', async () => {
    const { connection, driver } = await open({ poolSize: 6, maxCancels: 2 })
    let peak = 0
    const timer = setInterval(() => {
      peak = Math.max(peak, driver.activeCancels)
    }, 1)
    try {
      const names = Array.from({ length: 6 }, () => marker())
      const errors = await Promise.all(
        names.map((name) =>
          errorOf(() =>
            connection.run(sleepFor(engine, 2, name), { signal: AbortSignal.timeout(100) }),
          ),
        ),
      )
      for (const error of errors) expect(error).toBeInstanceOf(QueryAbortedError)
      for (const name of names)
        expect(await eventually(async () => !(await running(engine, watch(), name)), 5_000)).toBe(
          true,
        )
    } finally {
      clearInterval(timer)
    }
    expect(peak).toBeLessThanOrEqual(2)
    expect(await eventually(async () => driver.activeCancels === 0)).toBe(true)
    const { rows } = await connection.run(sql`SELECT 1 AS one`)
    expect(Number(rows[0]?.['one'])).toBe(1)
  })

  if (engine === 'postgres') {
    test('PostgreSQL: a tenant statement gets SET LOCAL statement_timeout as a backstop', async () => {
      const { connection } = await open()
      const statements: string[] = []
      const stop = connection.onQuery((event) => statements.push(event.sql))
      try {
        await connection.run(sql`SELECT 1 AS one`, {
          tenantId: '0193a0b2-0000-7000-8000-00000000000a',
          timeoutMs: 4_999.2,
          signal: AbortSignal.timeout(60_000),
        })
      } finally {
        stop()
      }
      expect(statements).toContain('SET LOCAL statement_timeout = 5000')
      // Only for the connection's own one-statement transaction: it can't outlive it.
      const after = await connection.run(sql`SHOW statement_timeout`)
      expect(String(after.rows[0]?.['statement_timeout'])).not.toBe('5s')
    })

    test('PostgreSQL: the backstop alone stops a statement whose cancel was skipped', async () => {
      const { connection } = await open({ maxCancels: 0 })
      const name = marker()
      const error = await errorOf(() =>
        connection.run(sleepFor(engine, 5, name), {
          tenantId: '0193a0b2-0000-7000-8000-00000000000a',
          timeoutMs: 300,
          signal: AbortSignal.timeout(300),
        }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      // Without a cancel, the server's own statement_timeout ends the sleep well before 5 s.
      expect(await eventually(async () => !(await running(engine, watch(), name)), 2_000)).toBe(
        true,
      )
    })
  }
}

describe.each(['postgres', 'mysql', 'mariadb'] as const)('server-side cancel on %s', (engine) => {
  const skipped = skipReason(engine)
  describe.skipIf(skipped !== undefined)(
    skipped === undefined ? engine : `${engine} (skipped: ${skipped})`,
    () => suite(engine),
  )
})

describe('cancel helpers (pure)', () => {
  test('the CancelRequest packet is 16 bytes: length, code 80877102, pid, key', () => {
    const packet = pgCancelPacket(4242, -7)
    expect(packet.length).toBe(16)
    expect(packet.readInt32BE(0)).toBe(16)
    expect(packet.readInt32BE(4)).toBe(80_877_102)
    expect(packet.readInt32BE(8)).toBe(4242)
    expect(packet.readInt32BE(12)).toBe(-7)
  })

  test('the gate runs at most max tasks at once and ignores their failures', async () => {
    const gate = new CancelGate(2)
    let finish: () => void = () => undefined
    const blocked = new Promise<void>((resolve) => {
      finish = resolve
    })
    expect(gate.tryRun(() => blocked)).toBe(true)
    expect(gate.tryRun(() => Promise.reject(new Error('cancel failed')))).toBe(true)
    expect(gate.tryRun(() => blocked)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(1)
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(0)
    // A task that throws synchronously frees its slot too.
    expect(
      gate.tryRun(() => {
        throw new Error('sync failure')
      }),
    ).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(0)
    expect(() => new CancelGate(-1)).toThrow(RangeError)
    expect(() => new CancelGate(65)).toThrow(RangeError)
    expect(() => new CancelGate(1.5)).toThrow(RangeError)
    expect(new CancelGate(0).tryRun(() => Promise.resolve())).toBe(false)
  })

  test('sendPgCancel writes the packet to the server and resolves when it closes', async () => {
    const received = new Promise<Buffer>((resolve) => {
      const server = createServer((socket) => {
        const chunks: Buffer[] = []
        socket.on('data', (chunk: Buffer) => chunks.push(chunk))
        socket.on('end', () => {
          socket.end()
          server.close()
          resolve(Buffer.concat(chunks))
        })
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address === null || typeof address === 'string') throw new Error('no port')
        void sendPgCancel({ host: '127.0.0.1', port: address.port, processId: 42, secretKey: 7 })
      })
    })
    expect(await received).toEqual(pgCancelPacket(42, 7))
  })

  test('sendPgCancel never rejects: a refused port, a missing socket, a silent server', async () => {
    const closed = createServer()
    const port = await new Promise<number>((resolve) => {
      closed.listen(0, '127.0.0.1', () => {
        const address = closed.address()
        resolve(address !== null && typeof address !== 'string' ? address.port : 0)
      })
    })
    await new Promise((resolve) => closed.close(resolve))
    await expect(
      sendPgCancel({ host: '127.0.0.1', port, processId: 1, secretKey: 1 }),
    ).resolves.toBeUndefined()
    await expect(
      sendPgCancel({ host: '/nonexistent-sv-dir', port: 5432, processId: 1, secretKey: 1 }),
    ).resolves.toBeUndefined()
    // A server that accepts and never closes: bounded by the timeout.
    const silent = createServer(() => undefined)
    const silentPort = await new Promise<number>((resolve) => {
      silent.listen(0, '127.0.0.1', () => {
        const address = silent.address()
        resolve(address !== null && typeof address !== 'string' ? address.port : 0)
      })
    })
    try {
      await expect(
        sendPgCancel({ host: '127.0.0.1', port: silentPort, processId: 1, secretKey: 1 }, 50),
      ).resolves.toBeUndefined()
    } finally {
      silent.close()
    }
  })

  test('cancellable: no signal runs as is; a fired signal never sends; first to settle wins', async () => {
    let sent = 0
    const send = async (): Promise<string> => {
      sent++
      return 'done'
    }
    expect(await cancellable(send, undefined, () => undefined)).toBe('done')
    const fired = new AbortController()
    fired.abort('gone')
    await expect(cancellable(send, fired.signal, () => undefined)).rejects.toBeInstanceOf(
      StatementCancelledError,
    )
    expect(sent).toBe(1)
    // The statement fails on its own first: its error, not an abort.
    const live = new AbortController()
    await expect(
      cancellable(
        () => Promise.reject(new Error('syntax')),
        live.signal,
        () => undefined,
      ),
    ).rejects.toThrow('syntax')
    // Aborted mid-flight: onAbort runs once, the late result is dropped.
    const midway = new AbortController()
    let aborted = 0
    let finish: (value: string) => void = () => undefined
    const pending = cancellable(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        }),
      midway.signal,
      () => {
        aborted++
      },
    )
    midway.abort('stop')
    finish('late')
    await expect(pending).rejects.toMatchObject({ cause: 'stop' })
    expect(aborted).toBe(1)
  })

  test('the backstop value is a whole number of milliseconds from 1 to one day', () => {
    expect(statementTimeout(4_999.2)).toBe('SET LOCAL statement_timeout = 5000')
    expect(statementTimeout(0)).toBe('SET LOCAL statement_timeout = 1')
    expect(statementTimeout(1e12)).toBe('SET LOCAL statement_timeout = 86400000')
    expect(() => statementTimeout(Number.NaN)).toThrow(RangeError)
  })
})
