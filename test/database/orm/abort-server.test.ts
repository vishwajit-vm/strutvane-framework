/**
 * Cancellation (RFC-0014 §4, rules 2, 3, 5–7) on the real servers: PostgreSQL 18, MySQL 8.4 and
 * MariaDB 11.4 in throwaway containers (no SQL mocks).
 *
 * For each server, with server-side cancel turned on: a long sleep aborted after 100 ms rejects
 * with `query_aborted` within a second, the statement is gone from the server's activity list, the
 * connection was destroyed, and the next query works; `timeout()` gives `query_timed_out`; an
 * abort inside a transaction refuses the COMMIT and leaves nothing behind; an abort inside
 * `session()` destroys the pinned connection. Either way: an abort while waiting in a full pool
 * rejects at once and the late connection goes back; an aborted statement keeps its pool slot
 * until it has ended on the server, so aborts in waves never take more server connections than
 * the pool plus `maxCancels`, and every statement ends by its server-side backstop.
 */
import { randomUUID } from 'node:crypto'
import { connect, createServer, type Server, Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { databaseSettings, openDatabase } from '../../../src/database/config.ts'
import {
  CANCEL_TIMEOUT_MS,
  CancelGate,
  cancellable,
  InFlight,
  pgCancelPacket,
  RELEASE_GRACE_MS,
  StatementCancelledError,
  StatementTimeLimitError,
  sendPgCancel,
  settleWithin,
} from '../../../src/database/db/cancel.ts'
import { statementTimeout } from '../../../src/database/db/connection.ts'
import type { DriverSession, Row } from '../../../src/database/db/driver.ts'
import {
  backstopStep,
  DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS,
  type KillerConnection,
  killQuery,
  limitInForce,
  planBackstop,
  planStatement,
  withBackstop,
} from '../../../src/database/db/mysql-driver.ts'
import {
  cancelTarget,
  type ProbeClient,
  probeClientCheck,
  withClientCheck,
} from '../../../src/database/db/pg-driver.ts'
import { ConnectionSlots } from '../../../src/database/db/slots.ts'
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

/** Extra driver options for one test. */
interface DriverChoice {
  readonly poolSize?: number
  readonly maxCancels?: number
  /** Server-side cancel; unset = the driver's default (off). */
  readonly cancel?: boolean
  /** PostgreSQL only: the pool's `statement_timeout` (the test pools have none otherwise). */
  readonly statementTimeoutMs?: number
  /** PostgreSQL only: a custom transport (`stream`), as cloud connectors configure. */
  readonly customStream?: boolean
  /**
   * MySQL/MariaDB only: the driver's server-side limit for a statement with a signal and no time
   * limit (`statementTimeoutMs`). `0` in the tests that prove a server cancel, so a long sleep
   * can only end early because the cancel landed.
   */
  readonly backstopMs?: number
  /** Connect through this proxy (see {@link SlowProxy}). */
  readonly proxy?: SlowProxy
  /** PostgreSQL only: node-postgres' client-side `query_timeout` (none otherwise). */
  readonly queryTimeoutMs?: number
  /** PostgreSQL only: the driver's `clientCheckIntervalMs` (unset = its default). */
  readonly clientCheckIntervalMs?: number
  /** The driver's `releaseCeilingMs` (unset = none). */
  readonly releaseCeilingMs?: number
}

/**
 * A TCP proxy in front of the test server that counts the server connections a pool really holds
 * and makes a discarded connection slow to go away, as on a busy server.
 *
 * A connection counts from the moment the proxy accepts it until the server side has closed. When
 * the client says goodbye (PostgreSQL's Terminate message, or the client closing its end of the
 * socket, which is how mysql2 discards a connection), the proxy passes that on only after
 * `closeDelayMs`, so the server keeps the connection that long. A pool that gave the connection's
 * place back as soon as it discarded it would open another one meanwhile: the peak shows it.
 */
class SlowProxy {
  #server: Server | undefined
  #port = 0
  #open = 0
  readonly #links = new Set<{ dropped: boolean }>()
  readonly #sockets = new Set<Socket>()
  #peak = 0
  readonly #target: URL
  readonly #closeDelayMs: number

  constructor(url: string, closeDelayMs: number) {
    this.#target = new URL(url)
    this.#closeDelayMs = closeDelayMs
  }

  /** The most server connections open at once through the proxy (since {@link restart}). */
  get peak(): number {
    return this.#peak
  }

  /** Server connections open through the proxy right now. */
  get open(): number {
    return this.#open
  }

  /**
   * From now on, every connection open right now gets no answer and passes nothing on, as when a
   * network path silently drops packets. New connections work normally.
   */
  blackHole(): void {
    for (const link of this.#links) link.dropped = true
  }

  /** Count the peak from now (after set-up connections such as MariaDB's version probe). */
  restart(): void {
    this.#peak = this.#open
  }

  /** The test database's URL, pointing at the proxy. */
  url(): string {
    const through = new URL(this.#target.toString())
    through.hostname = '127.0.0.1'
    through.port = String(this.#port)
    return through.toString()
  }

  async start(): Promise<void> {
    const delay = this.#closeDelayMs
    // Half-open on both sides: the client must see its socket close only once the server closed
    // the connection, as it would without the proxy.
    const server = createServer({ allowHalfOpen: true }, (client) => {
      const upstream = connect({
        host: this.#target.hostname,
        port: Number(this.#target.port),
        allowHalfOpen: true,
      })
      this.#open++
      this.#peak = Math.max(this.#peak, this.#open)
      const link = { dropped: false }
      this.#links.add(link)
      this.#sockets.add(client).add(upstream)
      client.once('close', () => this.#sockets.delete(client))
      upstream.once('close', () => this.#sockets.delete(upstream))
      upstream.once('close', () => {
        this.#open--
        this.#links.delete(link)
        client.destroy()
      })
      client.on('error', () => undefined)
      upstream.on('error', () => undefined)
      // A black-holed link answers nothing; once the client gives up on it, the server side goes.
      client.once('close', () => {
        if (link.dropped) upstream.destroy()
      })
      client.on('data', (chunk: Buffer) => {
        if (link.dropped) return
        // PostgreSQL's Terminate ('X', length 4) ends the backend: hold it back.
        const terminate = chunk.length >= 5 && chunk.subarray(-5).equals(TERMINATE)
        if (terminate) setTimeout(() => upstream.write(chunk), delay)
        else upstream.write(chunk)
      })
      client.on('end', () => {
        if (!link.dropped) setTimeout(() => upstream.end(), delay)
        else {
          // The client gave up on a black-holed link: drop both sides.
          client.destroy()
          upstream.destroy()
        }
      })
      upstream.on('data', (chunk: Buffer) => {
        if (!link.dropped && !client.destroyed) client.write(chunk)
      })
      upstream.on('end', () => {
        if (!client.destroyed) client.end()
      })
    })
    this.#server = server
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        this.#port = address !== null && typeof address !== 'string' ? address.port : 0
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    const server = this.#server
    // Whatever the test left open is not under test any more.
    for (const socket of this.#sockets) socket.destroy()
    if (server !== undefined) await new Promise((resolve) => server.close(resolve))
  }
}

/** PostgreSQL's Terminate message. */
const TERMINATE = Buffer.from([0x58, 0, 0, 0, 4])

/** A driver for the engine with the given extra options. */
async function driverFor(
  engine: ServerEngine,
  serverUrl: string,
  options: DriverChoice = {},
): Promise<Driver & { readonly activeCancels: number; readonly orphans: number }> {
  const cancel = {
    ...(options.maxCancels === undefined ? {} : { maxCancels: options.maxCancels }),
    ...(options.cancel === undefined ? {} : { cancel: options.cancel }),
    ...(options.backstopMs === undefined ? {} : { statementTimeoutMs: options.backstopMs }),
    ...(options.releaseCeilingMs === undefined
      ? {}
      : { releaseCeilingMs: options.releaseCeilingMs }),
  }
  const url = options.proxy?.url() ?? serverUrl
  if (engine === 'postgres')
    return pgDriver(
      {
        connectionString: url,
        ...(options.poolSize === undefined ? {} : { max: options.poolSize }),
        ...(options.statementTimeoutMs === undefined
          ? {}
          : { statement_timeout: options.statementTimeoutMs }),
        ...(options.queryTimeoutMs === undefined ? {} : { query_timeout: options.queryTimeoutMs }),
        // node-postgres calls `connect(port, host)` on what this returns.
        ...(options.customStream === true ? { stream: () => new Socket() } : {}),
      },
      {
        ...cancel,
        ...(options.clientCheckIntervalMs === undefined
          ? {}
          : { clientCheckIntervalMs: options.clientCheckIntervalMs }),
      },
    )
  const pool = {
    uri: url,
    ...(options.poolSize === undefined ? {} : { connectionLimit: options.poolSize }),
  }
  if (engine === 'mysql') return mysqlDriver(pool, { dialect: 'mysql' }, cancel)
  // MariaDB: the version decides the dialect, like an app configured as "mysql".
  const detected = await connectMysqlFamily(pool, cancel)
  return detected as Driver & { readonly activeCancels: number; readonly orphans: number }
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

/**
 * How long a server cancel may take to land in these tests. Opening the cancel connection (TCP,
 * TLS-free auth, KILL QUERY or CancelRequest) can take seconds when the machine runs other test
 * suites at full CPU; the sleeps those tests cancel are far longer (30 s, with the MySQL
 * per-statement limit off), so "gone before the deadline" still proves that the cancel did it.
 */
const CANCEL_DEADLINE_MS = 10_000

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

/**
 * Start a sleep of `seconds` and abort it once the server shows it running (a fixed delay is not
 * enough under load: opening a connection can take longer, and the statement is then never sent).
 * Returns the abort error, when the statement was sent and when the abort fired. Under load the
 * observer itself can be slow, so the statement may have run a while before the abort: measure how
 * long it held its slot from `sentAt` (it can't start earlier), never from the abort.
 */
async function abortOnceRunning(
  engine: ServerEngine,
  connection: Connection,
  observer: Connection,
  seconds: number,
  name: string,
): Promise<{ readonly error: unknown; readonly sentAt: number; readonly abortedAt: number }> {
  const controller = new AbortController()
  const sentAt = Date.now()
  const pending = errorOf(() =>
    connection.run(sleepFor(engine, seconds, name), { signal: controller.signal }),
  )
  if (!(await eventually(() => running(engine, observer, name)))) throw new Error('never ran')
  const abortedAt = Date.now()
  controller.abort()
  return { error: await pending, sentAt, abortedAt }
}

/** The ids of every server connection to this test's database, except the observer's own. */
async function sessions(
  engine: ServerEngine,
  observer: Connection,
): Promise<ReadonlyMap<number, string>> {
  const { rows } = await observer.run(
    engine === 'postgres'
      ? sql`SELECT pid AS id, CONCAT(state, ' ', LEFT(query, 30)) AS what FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`
      : sql`SELECT id, CONCAT(command, ' ', COALESCE(state, ''), ' ', COALESCE(LEFT(info, 30), '')) AS what FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID()`,
  )
  return new Map(rows.map((row) => [Number(row['id']), String(row['what'])]))
}

/**
 * Watch the server's connections to this database while `work` runs, and return the most that
 * were open at once that didn't exist before (the pool under test and its cancel connections).
 */
async function peakNewSessions(
  engine: ServerEngine,
  observer: Connection,
  work: () => Promise<void>,
): Promise<{ readonly peak: number; readonly seen: string }> {
  const before = await sessions(engine, observer)
  let peak = 0
  let seen = ''
  let watching = true
  const sampling = (async () => {
    while (watching) {
      const fresh = [...(await sessions(engine, observer))].filter(([id]) => !before.has(id))
      if (fresh.length > peak) {
        peak = fresh.length
        // What the busiest moment looked like, for the failure message.
        seen = fresh.map(([id, what]) => `${String(id)}: ${what}`).join(' | ')
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })()
  try {
    await work()
  } finally {
    watching = false
    await sampling
  }
  return { peak, seen }
}

/**
 * Aborts in waves: `waves` times, `size` sleeps of `seconds` start at once and are aborted after
 * `abortMs`; the next wave starts as soon as the previous one was rejected (the pool slots of the
 * aborted statements are the question). Returns every statement's marker.
 */
async function abortWaves(
  engine: ServerEngine,
  connection: Connection,
  options: {
    readonly waves: number
    readonly size: number
    readonly seconds: number
    readonly abortMs: number
    readonly timeoutMs?: number
  },
): Promise<string[]> {
  const names: string[] = []
  for (let wave = 0; wave < options.waves; wave++) {
    const batch = Array.from({ length: options.size }, () => marker())
    names.push(...batch)
    const errors = await Promise.all(
      batch.map((name) =>
        errorOf(() =>
          connection.run(sleepFor(engine, options.seconds, name), {
            signal: AbortSignal.timeout(options.abortMs),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          }),
        ),
      ),
    )
    for (const error of errors) expect(error).toBeInstanceOf(QueryAbortedError)
  }
  return names
}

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
    options: DriverChoice = {},
  ): Promise<{
    connection: Connection
    driver: Driver & { readonly activeCancels: number; readonly orphans: number }
  }> => {
    const driver = await driverFor(engine, url(), options)
    const connection = new Connection(driver)
    opened.push(connection)
    return { connection, driver }
  }
  /**
   * Close every pool earlier tests opened and wait until the database has no session left but
   * a fresh observer, before a test counts the sessions its own pool opens. An earlier pool is not
   * idle just because its test ended: an acquire whose caller was aborted can't be cancelled
   * (`Pool.connect()`), so on a slow machine it may still open a connection seconds later, inside
   * the next test's count (seen on CI: two late idle connections next to this pool's three).
   */
  const quiet = async (): Promise<void> => {
    for (const connection of opened.splice(0)) await connection.close()
    // The observer too: a test that held a transaction on it while querying it made it open a
    // second connection, and `sessions()` leaves out only the one it runs on.
    await observer?.close()
    observer = new Connection(await driverFor(engine, url()))
    const left = async (): Promise<boolean> => (await sessions(engine, watch())).size === 0
    if (!(await eventually(left, 15_000))) {
      const rest = [...(await sessions(engine, watch()))].map(([id, what]) => `${id}: ${what}`)
      throw new Error(`sessions of earlier tests are still open: ${rest.join(' | ')}`)
    }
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
    const { connection, driver } = await open({ cancel: true, backstopMs: 0 })
    const id = await backendId(engine, connection)
    const name = marker()
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('client went away')), 100)
    const started = Date.now()
    const error = await errorOf(() =>
      connection.run(sleepFor(engine, 30, name), { signal: controller.signal }),
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as QueryAbortedError).code).toBe('query_aborted')
    expect((error as Error).cause).toEqual(new Error('client went away'))
    // The statement is gone from the server, and its connection (the one idle before) was
    // destroyed rather than returned to the pool.
    expect(
      await eventually(async () => !(await running(engine, watch(), name)), CANCEL_DEADLINE_MS),
    ).toBe(true)
    expect(
      await eventually(async () => !(await backendAlive(engine, watch(), id)), CANCEL_DEADLINE_MS),
    ).toBe(true)
    expect(await eventually(async () => driver.activeCancels === 0, CANCEL_DEADLINE_MS)).toBe(true)
    const { rows } = await connection.run(sql`SELECT 1 AS one`)
    expect(Number(rows[0]?.['one'])).toBe(1)
  })

  test('a timeout signal gives query_timed_out', async () => {
    const { connection } = await open({ cancel: true, backstopMs: 0 })
    const name = marker()
    const error = await errorOf(() =>
      connection.run(sleepFor(engine, 30, name), { signal: AbortSignal.timeout(100) }),
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as QueryAbortedError).code).toBe('query_timed_out')
    expect((error as QueryAbortedError).timedOut).toBe(true)
    expect(
      await eventually(async () => !(await running(engine, watch(), name)), CANCEL_DEADLINE_MS),
    ).toBe(true)
  })

  test('a statement that finished before the abort is returned (rule 4)', async () => {
    const { connection } = await open()
    const controller = new AbortController()
    const { rows } = await connection.run(sql`SELECT 7 AS seven`, { signal: controller.signal })
    controller.abort()
    expect(Number(rows[0]?.['seven'])).toBe(7)
  })

  test('an abort inside a transaction refuses later statements and the COMMIT; nothing is kept', async () => {
    const { connection } = await open({ cancel: true, backstopMs: 0 })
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
            connection.run(sleepFor(engine, 30, name), { signal: controller.signal }),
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
    expect(
      await eventually(async () => !(await running(engine, watch(), name)), CANCEL_DEADLINE_MS),
    ).toBe(true)
  })

  test('an abort inside session() destroys the pinned connection', async () => {
    const { connection } = await open({ cancel: true, backstopMs: 0 })
    let pinnedId = 0
    const name = marker()
    await connection.session(async () => {
      pinnedId = await backendId(engine, connection)
      const error = await errorOf(() =>
        connection.run(sleepFor(engine, 30, name), { signal: AbortSignal.timeout(100) }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      await expect(connection.run(sql`SELECT 1 AS one`)).rejects.toBeInstanceOf(QueryAbortedError)
    })
    expect(
      await eventually(
        async () => !(await backendAlive(engine, watch(), pinnedId)),
        CANCEL_DEADLINE_MS,
      ),
    ).toBe(true)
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

  test('server-side cancel is off by default: the caller is freed at once, the pool slot only when the statement ended', async () => {
    const { connection, driver } = await open({ poolSize: 1 })
    const id = await backendId(engine, connection)
    const name = marker()
    const { error, sentAt, abortedAt } = await abortOnceRunning(
      engine,
      connection,
      watch(),
      4,
      name,
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect(Date.now() - abortedAt).toBeLessThan(1_000)
    expect(driver.activeCancels).toBe(0)
    // No cancel was sent: the statement still runs on the server (until it ends on its own).
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await running(engine, watch(), name)).toBe(true)
    // The only slot is still taken by the aborted statement: the next query waits for it to end,
    // then runs on a new connection (the aborted one was destroyed, never reused).
    const next = await backendId(engine, connection)
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(3_800)
    expect(next).not.toBe(id)
    expect(await running(engine, watch(), name)).toBe(false)
    expect(await eventually(async () => !(await backendAlive(engine, watch(), id)), 5_000)).toBe(
      true,
    )
  })

  test('DB_QUERY_CANCEL and DB_MAX_CANCELS reach the driver through openDatabase', async () => {
    const env = (extra: Record<string, string>) => ({
      DB_CONNECTION: engine === 'postgres' ? 'pgsql' : engine,
      DB_URL: url(),
      APP_ENV: 'local',
      ...extra,
    })
    const outcome = async (extra: Record<string, string>): Promise<boolean> => {
      const connection = await openDatabase(databaseSettings(env(extra), process.cwd()))
      opened.push(connection)
      const name = marker()
      const { error } = await abortOnceRunning(engine, connection, watch(), 4, name)
      expect(error).toBeInstanceOf(QueryAbortedError)
      // Cancelled on the server: gone a moment after the abort (a cancel lands within
      // milliseconds); without a cancel the 4 s sleep is still running then.
      await new Promise((resolve) => setTimeout(resolve, 300))
      return !(await running(engine, watch(), name))
    }
    expect(await outcome({ DB_QUERY_CANCEL: 'true' })).toBe(true)
    expect(await outcome({})).toBe(false)
    expect(await outcome({ DB_QUERY_CANCEL: 'true', DB_MAX_CANCELS: '0' })).toBe(false)
  })

  test('aborts in waves never take more server connections than the pool plus maxCancels (server cancel on)', async () => {
    const poolSize = 3
    const maxCancels = 1
    await quiet()
    const { connection, driver } = await open({ poolSize, maxCancels, cancel: true, backstopMs: 0 })
    let names: string[] = []
    const { peak, seen } = await peakNewSessions(engine, watch(), async () => {
      names = await abortWaves(engine, connection, {
        waves: 4,
        size: poolSize,
        seconds: 30,
        abortMs: 150,
      })
    })
    expect(peak, seen).toBeLessThanOrEqual(poolSize + maxCancels)
    // Every cancel was sent (queued past maxCancels, not skipped): all gone long before 30 s.
    for (const name of names)
      expect(
        await eventually(async () => !(await running(engine, watch(), name)), CANCEL_DEADLINE_MS),
      ).toBe(true)
    expect(await eventually(async () => driver.activeCancels === 0, CANCEL_DEADLINE_MS)).toBe(true)
    const { rows } = await connection.run(sql`SELECT 1 AS one`)
    expect(Number(rows[0]?.['one'])).toBe(1)
  })

  test('a discarded connection keeps its pool place until the server has closed it, however slowly', async () => {
    // Every discarded connection takes 1.5 s to go away; the pool of one must never open a second
    // server connection meanwhile (the server would hold two connections for a pool of one).
    const proxy = new SlowProxy(url(), 1_500)
    await proxy.start()
    const { connection } = await open({ poolSize: 1, proxy, statementTimeoutMs: 5_000 })
    const first = await backendId(engine, connection)
    // MariaDB is detected with a short-lived probe connection, closed slowly too: let it go.
    expect(await eventually(async () => proxy.open === 1)).toBe(true)
    proxy.restart()
    for (let round = 0; round < 3; round++) {
      const name = marker()
      const { error, sentAt } = await abortOnceRunning(engine, connection, watch(), 2, name)
      expect(error).toBeInstanceOf(QueryAbortedError)
      // Ask again only once the aborted statement has surely ended, while its connection is
      // still closing: a pool that already forgot it would open a new connection now.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, sentAt + 2_300 - Date.now())))
      expect(await backendId(engine, connection)).not.toBe(first)
    }
    expect(proxy.peak).toBe(1)
    await connection.close()
    await proxy.stop()
  })

  test('a held pool place comes back by its ceiling when the network stops answering', async () => {
    const proxy = new SlowProxy(url(), 0)
    await proxy.start()
    // PostgreSQL: the pool's statement_timeout is the limit the server stops statements by.
    const { connection, driver } = await open({ poolSize: 1, proxy, statementTimeoutMs: 500 })
    // A limited statement first: MySQL/MariaDB read (and cache) the session's own limit then, so
    // below it is the statement itself that gets no answer.
    await connection.run(sql`SELECT 1 AS one`, { signal: AbortSignal.timeout(60_000) })
    proxy.blackHole()
    const error = await errorOf(() =>
      connection.run(sql`SELECT 1 AS one`, { signal: AbortSignal.timeout(200), timeoutMs: 200 }),
    )
    expect(error).toBeInstanceOf(QueryAbortedError)
    const abortedAt = Date.now()
    // The only place is held by a statement that will never answer: it comes back by the ceiling
    // (the server's time limit + the cancel timeout + the grace), on a new connection.
    await backendId(engine, connection)
    expect(Date.now() - abortedAt).toBeLessThan(500 + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS + 3_000)
    // Counted (and logged) on every engine: the ceiling on PostgreSQL, the client-side timeout on
    // MySQL/MariaDB.
    expect(driver.orphans).toBe(1)
    await connection.close()
    await proxy.stop()
  })

  if (engine !== 'postgres')
    test('a connection that stops answering before the statement was sent is closed, not counted as an orphan', async () => {
      const proxy = new SlowProxy(url(), 0)
      await proxy.start()
      const { connection, driver } = await open({ poolSize: 1, proxy })
      await backendId(engine, connection)
      // The first limited statement reads the session's limit first; that read gets no answer.
      proxy.blackHole()
      const error = await errorOf(() =>
        connection.run(sql`SELECT 1 AS one`, { signal: AbortSignal.timeout(200), timeoutMs: 200 }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      const abortedAt = Date.now()
      await backendId(engine, connection)
      expect(Date.now() - abortedAt).toBeLessThan(CANCEL_TIMEOUT_MS + 3_000)
      // Nothing of the caller's reached the server, so nothing can still run there.
      expect(driver.orphans).toBe(0)
      await connection.close()
      await proxy.stop()
    })

  test('DB_RELEASE_CEILING_MS: an aborted statement with no known server limit keeps its place at most that long, counted as an orphan', async () => {
    // No server limit at all: PostgreSQL without statement_timeout, MySQL/MariaDB without a
    // backstop. Without a release ceiling the place would be held until the 8 s sleep ends.
    const { connection, driver } = await open({
      poolSize: 1,
      backstopMs: 0,
      releaseCeilingMs: 1_000,
    })
    await backendId(engine, connection)
    const name = marker()
    const { error, abortedAt } = await abortOnceRunning(engine, connection, watch(), 8, name)
    expect(error).toBeInstanceOf(QueryAbortedError)
    await backendId(engine, connection)
    expect(Date.now() - abortedAt).toBeLessThan(4_000)
    expect(driver.orphans).toBe(1)
    // Whatever the server still runs ends with its 8 s sleep (or, on PostgreSQL, once it sees the
    // closed connection); either way before the database is dropped.
    expect(await eventually(async () => !(await running(engine, watch(), name)), 10_000)).toBe(true)
  })

  if (engine === 'postgres') {
    test('PostgreSQL: with no server limit, a statement whose client gave up stops on the server', async () => {
      // The client-side query_timeout (1 s here, 30 s by default) gives up on the 30 s sleep; the
      // connection is closed, and client_connection_check_interval makes the backend notice.
      const { connection, driver } = await open({ poolSize: 1, queryTimeoutMs: 1_000 })
      const { rows } = await connection.run(sql`SHOW client_connection_check_interval`)
      expect(String(rows[0]?.['client_connection_check_interval'])).toBe('1s')
      const name = marker()
      const { error, abortedAt } = await abortOnceRunning(engine, connection, watch(), 30, name)
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect(await eventually(async () => !(await running(engine, watch(), name)), 6_000)).toBe(
        true,
      )
      expect(Date.now() - abortedAt).toBeLessThan(6_000)
      // The server closed the connection itself: nothing was given up on.
      await backendId(engine, connection)
      expect(driver.orphans).toBe(0)
    })

    test('PostgreSQL: with the check turned off, a close the server does not finish is counted as an orphan', async () => {
      const { connection, driver } = await open({
        poolSize: 1,
        queryTimeoutMs: 1_000,
        clientCheckIntervalMs: 0,
      })
      const { rows } = await connection.run(sql`SHOW client_connection_check_interval`)
      expect(String(rows[0]?.['client_connection_check_interval'])).toBe('0')
      const name = marker()
      const { error } = await abortOnceRunning(engine, connection, watch(), 30, name)
      expect(error).toBeInstanceOf(QueryAbortedError)
      // The place comes back after the query timeout and the close timeout (5 s) ...
      await backendId(engine, connection)
      // ... while the server still runs the statement: counted, never silent.
      expect(driver.orphans).toBe(1)
      expect(await running(engine, watch(), name)).toBe(true)
      await watch().run(
        sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE ${`%${name}%`} AND pid <> pg_backend_pid()`,
      )
    })
    test('PostgreSQL: a statement the client-side query_timeout gave up on never goes back to the pool', async () => {
      for (const clientCheckIntervalMs of [0, 1_000]) {
        const { connection, driver } = await open({
          poolSize: 1,
          queryTimeoutMs: 1_000,
          clientCheckIntervalMs,
        })
        const id = await backendId(engine, connection)
        const name = marker()
        // No signal and no time limit of its own: only node-postgres' query_timeout ends the wait.
        const error = await errorOf(() => connection.run(sleepFor(engine, 30, name)))
        expect(error).toBeInstanceOf(QueryAbortedError)
        expect((error as QueryAbortedError).timedOut).toBe(true)
        // The next statement runs on another backend: the old one was not handed out again.
        expect(await backendId(engine, connection)).not.toBe(id)
        // The driver itself never hands it out again either, even when its user releases it as if
        // nothing happened (the connection above discards it on its own).
        const session = await driver.acquire()
        const before = Number(
          (await session.run('SELECT pg_backend_pid() AS id', [])).rows[0]?.['id'],
        )
        const timedOut = await errorOf(() =>
          session.run('SELECT pg_sleep(30) AS sv_driver_level_timeout', []),
        )
        expect(timedOut).toBeInstanceOf(StatementTimeLimitError)
        session.release()
        const after = await driver.acquire()
        const next = Number((await after.run('SELECT pg_backend_pid() AS id', [])).rows[0]?.['id'])
        after.release()
        expect(next).not.toBe(before)
        await watch().run(
          sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE ${'%sv_driver_level_timeout%'} AND pid <> pg_backend_pid()`,
        )
        if (clientCheckIntervalMs === 0) {
          expect(driver.orphans).toBe(2)
          await watch().run(
            sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE ${`%${name}%`} AND pid <> pg_backend_pid()`,
          )
        } else {
          expect(driver.orphans).toBe(0)
          expect(await eventually(async () => !(await running(engine, watch(), name)), 5_000)).toBe(
            true,
          )
        }
      }
    })
  }

  if (engine !== 'postgres')
    test('mysql2 keep-alive starts after 30 s of silence unless the app says otherwise', async () => {
      const delays: unknown[] = []
      const original = Socket.prototype.setKeepAlive
      const spy = vi.spyOn(Socket.prototype, 'setKeepAlive').mockImplementation(function (
        this: Socket,
        enable?: boolean,
        delay?: number,
      ) {
        delays.push(delay)
        return original.call(this, enable, delay)
      })
      try {
        for (const options of [{}, { keepAliveInitialDelay: 5_000 }]) {
          const driver = mysqlDriver(
            { uri: url(), connectionLimit: 1, ...options },
            { dialect: engine },
          )
          const connection = new Connection(driver)
          opened.push(connection)
          await backendId(engine, connection)
        }
      } finally {
        spy.mockRestore()
      }
      expect(delays).toEqual([DEFAULT_KEEP_ALIVE_INITIAL_DELAY_MS, 5_000])
    })

  test('an aborted write behind a held row lock: its place comes back only when the server stopped it', async () => {
    // PostgreSQL stops it by the pool's statement_timeout, MariaDB by SET STATEMENT
    // max_statement_time; MySQL has no limit for writes (MAX_EXECUTION_TIME is SELECT only), so
    // without server cancel the write runs on until the lock goes, and then commits.
    const { connection } = await open({ poolSize: 1, statementTimeoutMs: 3_000 })
    await watch().run(
      sql`INSERT INTO ${sql.id('cancel_notes')} (${sql.id('id')}, ${sql.id('body')}) VALUES (${77}, ${'locked'})`,
    )
    let unlock: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      unlock = resolve
    })
    let locked = false
    const holding = watch().transaction(async () => {
      await watch().run(
        sql`SELECT ${sql.id('body')} FROM ${sql.id('cancel_notes')} WHERE ${sql.id('id')} = ${77} FOR UPDATE`,
      )
      locked = true
      await held
    })
    try {
      expect(await eventually(async () => locked)).toBe(true)
      // Abort only once the write waits on the lock (under load the driver may still be
      // preparing it after a fixed delay, and an abort then never sends it).
      const controller = new AbortController()
      const pending = errorOf(() =>
        connection.run(
          sql`UPDATE ${sql.id('cancel_notes')} SET ${sql.id('body')} = ${'changed'} WHERE ${sql.id('id')} = ${77}`,
          { signal: controller.signal, timeoutMs: 3_000 },
        ),
      )
      const waiting = engine === 'postgres' ? 'SET "body"' : 'SET `body`'
      expect(await eventually(() => running(engine, watch(), waiting), 10_000)).toBe(true)
      controller.abort()
      const error = await pending
      expect(error).toBeInstanceOf(QueryAbortedError)
      const abortedAt = Date.now()
      const next = backendId(engine, connection)
      if (engine === 'mysql') {
        // The write still runs on the server: its place stays taken while the lock is held.
        const early = await Promise.race([
          next.then(() => 'given back'),
          new Promise((resolve) => setTimeout(() => resolve('held'), 8_000)),
        ])
        expect(early).toBe('held')
        unlock()
        await next
        // The aborted write went through once the lock was released.
        const { rows } = await watch().run(
          sql`SELECT ${sql.id('body')} AS body FROM ${sql.id('cancel_notes')} WHERE ${sql.id('id')} = ${77}`,
        )
        expect(rows[0]?.['body']).toBe('changed')
      } else {
        await next
        expect(Date.now() - abortedAt).toBeLessThan(3_000 + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS)
      }
    } finally {
      unlock()
      await holding
      await watch().run(sql`DELETE FROM ${sql.id('cancel_notes')} WHERE ${sql.id('id')} = ${77}`)
    }
  })

  test('aborts while the server limit is longer than the ceiling would be: never more connections than the pool', async () => {
    // The pool's own limit (8 s) is longer than the statements' timeoutMs + 6 s: the places of
    // aborted statements must stay taken for as long as the server may still run them.
    const poolSize = 2
    await quiet()
    const { connection } = await open({ poolSize, statementTimeoutMs: 8_000, backstopMs: 8_000 })
    let names: string[] = []
    const { peak, seen } = await peakNewSessions(engine, watch(), async () => {
      names = await abortWaves(engine, connection, {
        waves: 60,
        size: poolSize,
        seconds: 7.5,
        abortMs: 150,
        ...(engine === 'postgres' ? { timeoutMs: 300 } : {}),
      })
    })
    expect(peak, seen).toBeLessThanOrEqual(poolSize)
    const allGone = async (): Promise<boolean> => {
      for (const name of names) if (await running(engine, watch(), name)) return false
      return true
    }
    expect(await eventually(allGone, 15_000)).toBe(true)
  })

  if (engine !== 'postgres') {
    test('a lower session limit set after the limit was read is read again', async () => {
      const { connection } = await open({ poolSize: 1 })
      const name = marker()
      const outcome = await connection.session(async () => {
        // A first limited statement reads (and caches) the session's limit: none.
        await connection.run(sql`SELECT 1 AS one`, { signal: AbortSignal.timeout(60_000) })
        await connection.run(
          engine === 'mysql'
            ? sql`SET SESSION max_execution_time = 1000`
            : sql`SET SESSION max_statement_time = 1`,
        )
        const started = Date.now()
        const error = await errorOf(() =>
          connection.run(sleepFor(engine, 3, name), {
            signal: AbortSignal.timeout(60_000),
            timeoutMs: 60_000,
          }),
        )
        return { error, took: Date.now() - started }
      })
      expect(outcome.took).toBeLessThan(2_500)
    })

    test('a failed release still gives the pool place back', async () => {
      const { connection } = await open({ poolSize: 1 })
      await backendId(engine, connection)
      // The promise wrapper mysql2 hands out for a pooled connection, shared by every connection.
      const mysql = await import('mysql2/promise')
      const probe = (mysql.default ?? mysql).createPool({ uri: url(), connectionLimit: 1 })
      const sample = await probe.getConnection()
      const prototype: object = Object.getPrototypeOf(sample)
      sample.release()
      await probe.end()
      const original: unknown = Reflect.get(prototype, 'release')
      Reflect.set(prototype, 'release', () => {
        throw new Error('release failed')
      })
      try {
        await backendId(engine, connection)
      } finally {
        Reflect.set(prototype, 'release', original)
      }
      // The first release threw; the only place came back anyway.
      const next = await Promise.race([
        backendId(engine, connection).then(() => 'given back'),
        new Promise((resolve) => setTimeout(() => resolve('lost'), 5_000)),
      ])
      expect(next).toBe('given back')
    })
  }

  if (engine !== 'postgres') {
    test('a time limit never raises the lower limit the session already has', async () => {
      const { connection } = await open({ poolSize: 1 })
      const name = marker()
      const outcome = await connection.session(async () => {
        await connection.run(
          engine === 'mysql'
            ? sql`SET SESSION max_execution_time = 1000`
            : sql`SET SESSION max_statement_time = 1`,
        )
        const started = Date.now()
        const error = await errorOf(() =>
          connection.run(sleepFor(engine, 3, name), {
            signal: AbortSignal.timeout(60_000),
            timeoutMs: 60_000,
          }),
        )
        return { error, took: Date.now() - started }
      })
      // The session's 1 s applied, not the caller's 60 s.
      expect(outcome.took).toBeLessThan(2_500)
      // MySQL ends an interrupted SLEEP() with a result; MariaDB (and any real work) with an
      // error, which is the caller's own timeout.
      if (outcome.error !== undefined) {
        expect(outcome.error).toBeInstanceOf(QueryAbortedError)
        expect((outcome.error as QueryAbortedError).timedOut).toBe(true)
      }
    })
  }

  test('aborts in waves with server cancel off: never more connections than the pool; every statement ends by its backstop', async () => {
    const poolSize = 3
    // PostgreSQL's backstop is the pool's statement_timeout; MySQL/MariaDB's is the statement's
    // own time limit (MAX_EXECUTION_TIME / max_statement_time).
    await quiet()
    const { connection, driver } = await open({ poolSize, statementTimeoutMs: 1_000 })
    let names: string[] = []
    const started = Date.now()
    const { peak, seen } = await peakNewSessions(engine, watch(), async () => {
      names = await abortWaves(engine, connection, {
        waves: 3,
        size: poolSize,
        seconds: 30,
        abortMs: 150,
        timeoutMs: 300,
      })
    })
    const wavesDone = Date.now()
    expect(peak, seen).toBeLessThanOrEqual(poolSize)
    expect(driver.activeCancels).toBe(0)
    // The 30 s sleeps end by their backstops (300 ms / 1 s): all gone well before 30 s, however
    // slowly the observer answers under load.
    expect(wavesDone - started).toBeLessThan(15_000)
    const allGone = async (): Promise<boolean> => {
      for (const name of names) if (await running(engine, watch(), name)) return false
      return true
    }
    expect(await eventually(allGone, CANCEL_DEADLINE_MS)).toBe(true)
  })

  test('an abort storm opens at most maxCancels cancel connections and leaks nothing', async () => {
    const { connection, driver } = await open({ poolSize: 6, maxCancels: 2, cancel: true })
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
    test('PostgreSQL: a tenant statement gets a transaction-local statement_timeout as a backstop', async () => {
      const { connection } = await open()
      const tenant = '0193a0b2-0000-7000-8000-00000000000a'
      const inside = await connection.run(sql`SHOW statement_timeout`, {
        tenantId: tenant,
        timeoutMs: 4_999.2,
        signal: AbortSignal.timeout(60_000),
      })
      expect(String(inside.rows[0]?.['statement_timeout'])).toBe('5s')
      // Only for the connection's own one-statement transaction: it can't outlive it.
      const after = await connection.run(sql`SHOW statement_timeout`)
      expect(String(after.rows[0]?.['statement_timeout'])).toBe('0')
    })

    test('PostgreSQL: a longer time limit never raises the pool statement_timeout', async () => {
      const { connection } = await open({ statementTimeoutMs: 5_000 })
      const tenant = '0193a0b2-0000-7000-8000-00000000000a'
      const limit = async (timeoutMs: number): Promise<string> => {
        const { rows } = await connection.run(sql`SHOW statement_timeout`, {
          tenantId: tenant,
          timeoutMs,
          signal: AbortSignal.timeout(60_000),
        })
        return String(rows[0]?.['statement_timeout'])
      }
      expect(await limit(60_000)).toBe('5s')
      expect(await limit(5_000)).toBe('5s')
      // A shorter one still lowers it.
      expect(await limit(300)).toBe('300ms')
      const after = await connection.run(sql`SHOW statement_timeout`)
      expect(String(after.rows[0]?.['statement_timeout'])).toBe('5s')
    })

    test('PostgreSQL: no CancelRequest through a custom transport; the statement ends at its timeout', async () => {
      const { connection, driver } = await open({
        cancel: true,
        customStream: true,
        statementTimeoutMs: 3_000,
      })
      // Warm the pool first, and abort only once the statement runs (under load, opening the
      // connection can take longer than a fixed delay, and an abort then never sends it).
      await backendId(engine, connection)
      const name = marker()
      const { error, sentAt, abortedAt } = await abortOnceRunning(
        engine,
        connection,
        watch(),
        8,
        name,
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect(Date.now() - abortedAt).toBeLessThan(1_000)
      expect(driver.activeCancels).toBe(0)
      // Not cancelled: still running a moment after the abort (a cancel lands within
      // milliseconds), then ended by statement_timeout (3 s) well before the 8 s sleep would end.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await running(engine, watch(), name)).toBe(true)
      expect(await eventually(async () => !(await running(engine, watch(), name)), 8_000)).toBe(
        true,
      )
      expect(Date.now() - sentAt).toBeLessThan(7_000)
    })

    test('PostgreSQL: the backstop alone stops a statement whose cancel was skipped', async () => {
      const { connection } = await open()
      const name = marker()
      const error = await errorOf(() =>
        connection.run(sleepFor(engine, 5, name), {
          tenantId: '0193a0b2-0000-7000-8000-00000000000a',
          // The signal fires well before the server limit, so the error is always the abort.
          timeoutMs: 600,
          signal: AbortSignal.timeout(150),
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
    expect(gate.submit(() => blocked)).toBe(true)
    expect(gate.submit(() => Promise.reject(new Error('cancel failed')))).toBe(true)
    expect(gate.submit(() => blocked)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(1)
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(0)
    // A task that throws synchronously frees its slot too.
    expect(
      gate.submit(() => {
        throw new Error('sync failure')
      }),
    ).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gate.active).toBe(0)
    expect(() => new CancelGate(-1)).toThrow(RangeError)
    expect(() => new CancelGate(65)).toThrow(RangeError)
    expect(() => new CancelGate(1.5)).toThrow(RangeError)
    expect(new CancelGate(0).submit(() => Promise.resolve())).toBe(false)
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
    expect(statementTimeout(4_999.2).params).toEqual(['5000', 5000])
    expect(statementTimeout(0).params).toEqual(['1', 1])
    expect(statementTimeout(1e12).params).toEqual(['86400000', 86_400_000])
    // Never interpolated: the values are parameters, and the statement only ever lowers the limit.
    expect(statementTimeout(5_000).sql).not.toContain('5000')
    expect(statementTimeout(5_000).sql).toContain('setting::bigint > $2::bigint')
    expect(() => statementTimeout(Number.NaN)).toThrow(RangeError)
  })

  test('a full gate queues cancels up to its limit, runs them as slots free, and drops ended ones', async () => {
    const gate = new CancelGate(1, 2)
    const order: string[] = []
    let finishFirst: () => void = () => undefined
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve
    })
    let secondNeeded = true
    expect(
      gate.submit(async () => {
        order.push('first')
        await first
      }),
    ).toBe(true)
    expect(
      gate.submit(
        async () => {
          order.push('second')
        },
        () => secondNeeded,
      ),
    ).toBe(true)
    expect(
      gate.submit(async () => {
        order.push('third')
      }),
    ).toBe(true)
    // The queue holds two: a fourth is refused rather than queued without bound.
    expect(gate.submit(async () => undefined)).toBe(false)
    expect(gate.active).toBe(1)
    expect(gate.queued).toBe(2)
    // The second statement ended meanwhile: its cancel is dropped, the third one is sent.
    secondNeeded = false
    finishFirst()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(order).toEqual(['first', 'third'])
    expect(gate.active).toBe(0)
    expect(gate.queued).toBe(0)
    expect(() => new CancelGate(1, -1)).toThrow(RangeError)
    expect(() => new CancelGate(1, 1.5)).toThrow(RangeError)
  })

  test('InFlight runs the release only once the running statement has settled', async () => {
    const inFlight = new InFlight()
    const released: string[] = []
    inFlight.whenIdle(() => released.push('idle'))
    expect(released).toEqual(['idle'])
    let finish: (value: string) => void = () => undefined
    const statement = inFlight.track(
      new Promise<string>((resolve) => {
        finish = resolve
      }),
    )
    expect(inFlight.busy).toBe(true)
    inFlight.whenIdle(() => released.push('after'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(released).toEqual(['idle'])
    finish('done')
    expect(await statement).toBe('done')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(released).toEqual(['idle', 'after'])
    expect(inFlight.busy).toBe(false)
    // A failing statement counts as settled too, and its rejection stays the caller's.
    const failing = inFlight.track(Promise.reject(new Error('boom')))
    await expect(failing).rejects.toThrow('boom')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(inFlight.busy).toBe(false)
  })

  test('settleWithin waits for the work or the time limit, never rejects', async () => {
    let late = 0
    await settleWithin(Promise.reject(new Error('x')), 1_000, () => late++)
    await settleWithin(new Promise(() => undefined), 20, () => late++)
    expect(late).toBe(1)
  })

  test('killQuery: a server that never answers the handshake is dropped at the time limit', async () => {
    const closed = new Promise<void>((resolve) => {
      const server = createServer((socket) => {
        socket.on('error', () => undefined)
        socket.on('close', () => {
          server.close()
          resolve()
        })
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address === null || typeof address === 'string') throw new Error('no port')
        void killQuery({ host: '127.0.0.1', port: address.port, user: 'app' }, 42, {
          timeoutMs: 150,
        })
      })
    })
    const started = Date.now()
    await closed
    // Bounded (it used to wait for the server forever); generous for a machine at full CPU.
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  test('killQuery: a KILL QUERY that never returns is bounded, and its connection destroyed', async () => {
    let destroyed = 0
    const stalled: KillerConnection = {
      query: () => new Promise(() => undefined),
      destroy: () => {
        destroyed++
      },
    }
    const started = Date.now()
    await killQuery({ uri: 'mysql://app@127.0.0.1/app' }, 42, {
      timeoutMs: 50,
      connect: async () => stalled,
    })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(destroyed).toBeGreaterThanOrEqual(1)
  })

  test('killQuery: a connection that opens after the time limit is destroyed at once', async () => {
    let destroyed = 0
    let queried = 0
    let open: (connection: KillerConnection) => void = () => undefined
    const opening = new Promise<KillerConnection>((resolve) => {
      open = resolve
    })
    await killQuery({ uri: 'mysql://app@127.0.0.1/app' }, 42, {
      timeoutMs: 20,
      connect: () => opening,
    })
    open({
      query: async () => {
        queried++
      },
      destroy: () => {
        destroyed++
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(queried).toBe(0)
    expect(destroyed).toBe(1)
  })

  test('killQuery sends KILL QUERY with the thread id and never the pool-only options', async () => {
    const sent: string[] = []
    let seen: Readonly<Record<string, unknown>> = {}
    await killQuery({ uri: 'mysql://app@127.0.0.1/app', connectionLimit: 5 }, 42, {
      connect: async (options) => {
        seen = options
        return {
          query: async (text: string) => {
            sent.push(text)
          },
          destroy: () => undefined,
        }
      },
    })
    expect(sent).toEqual(['KILL QUERY 42'])
    expect(seen['connectionLimit']).toBeUndefined()
    expect(seen['connectTimeout']).toBe(5_000)
  })

  test('killQuery closes the cancel connection with COM_QUIT and waits for the server to close it', async () => {
    const steps: string[] = []
    let onEnd: () => void = () => undefined
    await killQuery({ uri: 'mysql://app@127.0.0.1/app' }, 42, {
      connect: async () => ({
        query: async (text: string) => {
          steps.push(text)
        },
        end: async () => {
          steps.push('quit')
          setTimeout(() => {
            steps.push('closed by the server')
            onEnd()
          }, 20)
        },
        once: (_event: 'end', listener: () => void) => {
          onEnd = listener
        },
        destroy: () => {
          steps.push('destroy')
        },
      }),
    })
    expect(steps).toEqual(['KILL QUERY 42', 'quit', 'closed by the server', 'destroy'])
  })

  test('the pg CancelRequest is never sent unencrypted to another machine', () => {
    const keys = { port: 5432, processID: 7, secretKey: 9 }
    expect(
      cancelTarget({ ...keys, host: 'db.example.com', ssl: { rejectUnauthorized: true } }),
    ).toBe(undefined)
    expect(cancelTarget({ ...keys, host: '10.0.0.5', ssl: true })).toBeUndefined()
    // TLS to this machine, a socket, or no TLS at all: the request stays where the pool's traffic is.
    expect(cancelTarget({ ...keys, host: '127.0.0.1', ssl: true })).toEqual({
      host: '127.0.0.1',
      port: 5432,
      processId: 7,
      secretKey: 9,
    })
    expect(cancelTarget({ ...keys, host: '/var/run/postgresql', ssl: true })?.host).toBe(
      '/var/run/postgresql',
    )
    expect(cancelTarget({ ...keys, host: 'db.example.com', ssl: false })?.host).toBe(
      'db.example.com',
    )
    expect(cancelTarget({ ...keys, host: undefined })?.host).toBe('localhost')
    expect(cancelTarget({ host: 'localhost', port: 5432, processID: null, secretKey: 9 })).toBe(
      undefined,
    )
  })

  test('the MySQL backstop is rounded down to a few steps and only wraps the statements it can', () => {
    expect(backstopStep(1)).toBe(1)
    expect(backstopStep(0)).toBe(1)
    expect(backstopStep(300)).toBe(300)
    expect(backstopStep(4_999.2)).toBe(4_000)
    expect(backstopStep(5_001)).toBe(5_000)
    expect(backstopStep(1_250)).toBe(1_200)
    expect(backstopStep(60_000_000)).toBe(60_000_000)
    expect(backstopStep(86_400_001)).toBe(86_400_000)
    expect(backstopStep(Number.POSITIVE_INFINITY)).toBe(86_400_000)
    expect(backstopStep(Number.NaN)).toBe(1)
    // Never above what was asked for, and a bounded number of statement texts.
    const asked = Array.from({ length: 5_000 }, (_, i) => 1 + i * 17_283)
    for (const ms of asked) expect(backstopStep(ms)).toBeLessThanOrEqual(ms)
    expect(new Set(asked.map(backstopStep)).size).toBeLessThanOrEqual(80)
    expect(withBackstop('mysql', 'SELECT `id` FROM `posts`', 300)).toBe(
      'SELECT /*+ MAX_EXECUTION_TIME(300) */ `id` FROM `posts`',
    )
    expect(withBackstop('mysql', 'select 1', 20)).toBe('SELECT /*+ MAX_EXECUTION_TIME(20) */ 1')
    // A leading comment keeps its place; the hint goes right after SELECT.
    expect(withBackstop('mysql', '/* list */ SELECT 1', 300)).toBe(
      '/* list */ SELECT /*+ MAX_EXECUTION_TIME(300) */ 1',
    )
    // MySQL writes and WITH queries are bounded by the driver's client-side timeout instead.
    expect(withBackstop('mysql', 'UPDATE `posts` SET `a` = ?', 300)).toBe(
      'UPDATE `posts` SET `a` = ?',
    )
    expect(withBackstop('mysql', 'WITH t AS (SELECT 1) SELECT * FROM t', 300)).toBe(
      'WITH t AS (SELECT 1) SELECT * FROM t',
    )
    expect(withBackstop('mariadb', 'SELECT 1', 300)).toBe(
      'SET STATEMENT max_statement_time=0.3 FOR SELECT 1',
    )
    expect(withBackstop('mariadb', '-- note\nUPDATE t SET a = 1', 1_500)).toBe(
      'SET STATEMENT max_statement_time=1.5 FOR -- note\nUPDATE t SET a = 1',
    )
    expect(withBackstop('mariadb', 'WITH t AS (SELECT 1) SELECT * FROM t', 300)).toBe(
      'SET STATEMENT max_statement_time=0.3 FOR WITH t AS (SELECT 1) SELECT * FROM t',
    )
    expect(withBackstop('mariadb', 'DELETE FROM `posts`', 86_400_001)).toBe(
      'SET STATEMENT max_statement_time=86400 FOR DELETE FROM `posts`',
    )
    expect(withBackstop('mariadb', 'BEGIN', 300)).toBe('BEGIN')
    expect(withBackstop('mariadb', 'CREATE TABLE t (a INT)', 300)).toBe('CREATE TABLE t (a INT)')
  })

  test('the backstop never raises a lower limit already in force', () => {
    expect(planBackstop(60_000, 1_000)).toEqual({ limitMs: 1_000 })
    expect(planBackstop(1_000, 1_000)).toEqual({ limitMs: 1_000 })
    expect(planBackstop(300, 1_000)).toEqual({ hintMs: 300, limitMs: 300 })
    expect(planBackstop(300, 0)).toEqual({ hintMs: 300, limitMs: 300 })
    expect(planBackstop(4_999, 4_500)).toEqual({ hintMs: 4_000, limitMs: 4_000 })
  })

  test('InFlight: past the ceiling the connection is closed and the place given back', async () => {
    vi.useFakeTimers()
    try {
      const reports: string[] = []
      const inFlight = new InFlight((message) => reports.push(message))
      void inFlight.track(new Promise(() => undefined), 100)
      const steps: string[] = []
      inFlight.whenIdle(
        () => steps.push('release'),
        () => steps.push('close by force'),
      )
      await vi.advanceTimersByTimeAsync(100 + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS - 1)
      expect(steps).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(steps).toEqual(['close by force', 'release'])
      expect(reports).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('InFlight: a release that throws is reported, never an unhandled rejection', async () => {
    const reports: unknown[] = []
    const inFlight = new InFlight((_message, error) => reports.push(error))
    const failure = new Error('release failed')
    let finish: () => void = () => undefined
    void inFlight.track(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      inFlight.whenIdle(() => {
        throw failure
      })
      finish()
      await new Promise((resolve) => setTimeout(resolve, 20))
      // And when idle already: the same.
      new InFlight((_message, error) => reports.push(error)).whenIdle(() => {
        throw failure
      })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(reports).toEqual([failure, failure])
    expect(unhandled).toEqual([])
  })

  test('a time limit the driver gave a statement ends it as query_timed_out, never retried', async () => {
    const serverError = Object.assign(new Error('maximum statement execution time exceeded'), {
      errno: 3024,
    })
    for (const serverStopped of [true, false]) {
      const driver: Driver = {
        dialect: 'sqlite',
        async acquire(): Promise<DriverSession> {
          return {
            run: async () => {
              throw new StatementTimeLimitError(serverError, serverStopped)
            },
            release: () => undefined,
          }
        },
        async close() {},
      }
      const error = await errorOf(() =>
        new Connection(driver).run(sql`SELECT 1 AS one`, {
          signal: AbortSignal.timeout(60_000),
          timeoutMs: 60_000,
        }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect((error as QueryAbortedError).code).toBe('query_timed_out')
      expect((error as Error).cause).toBe(serverError)
    }
  })

  test('a driver error after the abort is kept as the cause of QueryAbortedError', async () => {
    const driverError = new Error('the server went away')
    const driverFailing = (cancelled: boolean): Driver => ({
      dialect: 'sqlite',
      async acquire(): Promise<DriverSession> {
        return {
          run: (_sql, _params, options) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                reject(
                  cancelled ? new StatementCancelledError(options.signal?.reason) : driverError,
                )
              })
            }),
          release: () => undefined,
        }
      },
      async close() {},
    })
    const reason = new Error('client went away')
    for (const cancelled of [false, true]) {
      const connection = new Connection(driverFailing(cancelled))
      const controller = new AbortController()
      setTimeout(() => controller.abort(reason), 10)
      const error = await errorOf(() =>
        connection.run(sql`SELECT 1 AS one`, { signal: controller.signal }),
      )
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect((error as Error).cause).toBe(cancelled ? reason : driverError)
    }
  })

  test('the MySQL driver refuses a negative or fractional statementTimeoutMs', () => {
    for (const statementTimeoutMs of [-1, 1.5, Number.NaN])
      expect(() =>
        mysqlDriver(
          { uri: 'mysql://app@127.0.0.1/app' },
          { dialect: 'mysql' },
          { statementTimeoutMs },
        ),
      ).toThrow(RangeError)
    expect(
      mysqlDriver(
        { uri: 'mysql://app@127.0.0.1/app' },
        { dialect: 'mysql' },
        { statementTimeoutMs: 0 },
      ).dialect,
    ).toBe('mysql')
  })

  test('which statements a server limit is known for (MySQL: SELECT only; MariaDB: all)', () => {
    expect(planStatement('mysql', 'SELECT 1', 300, 0)).toEqual({ hintMs: 300, serverLimitMs: 300 })
    expect(planStatement('mysql', 'SELECT 1', 60_000, 1_000)).toEqual({ serverLimitMs: 1_000 })
    // MySQL's MAX_EXECUTION_TIME (hint or session) never covers a write.
    expect(planStatement('mysql', 'UPDATE t SET a = 1', 300, 0)).toEqual({})
    expect(planStatement('mysql', 'UPDATE t SET a = 1', 300, 1_000)).toEqual({})
    expect(planStatement('mariadb', 'UPDATE t SET a = 1', 300, 0)).toEqual({
      hintMs: 300,
      serverLimitMs: 300,
    })
    // MariaDB's session limit covers what SET STATEMENT can't wrap.
    expect(planStatement('mariadb', 'CALL p()', 300, 2_000)).toEqual({ serverLimitMs: 2_000 })
    expect(planStatement('mariadb', 'CALL p()', 300, 0)).toEqual({})
    // An unknown session limit: no hint, no known limit.
    expect(planStatement('mariadb', 'SELECT 1', 300, undefined)).toEqual({})
  })

  test('a session limit the server won\'t report is "unknown": cached, warned once, no hint', async () => {
    let reads = 0
    const refused = {
      connection: {},
      query: async () => {
        reads++
        throw Object.assign(new Error('Unknown system variable'), { errno: 1193 })
      },
    }
    const warnings: unknown[] = []
    for (let i = 0; i < 3; i++)
      expect(
        await limitInForce(refused as never, 'mysql', (error) => warnings.push(error)),
      ).toBeUndefined()
    expect(reads).toBe(1)
    expect(warnings).toHaveLength(1)
    // A server that never answers is not "unknown": it is the statement's own failure.
    const silent = {
      connection: {},
      query: async () => {
        throw Object.assign(new Error('Query inactivity timeout'), {
          code: 'PROTOCOL_SEQUENCE_TIMEOUT',
        })
      },
    }
    await expect(limitInForce(silent as never, 'mysql', () => undefined)).rejects.toThrow(
      'inactivity',
    )
  })

  test('leading comments are matched in linear time', () => {
    // 26 comments and a statement the hint doesn't apply to: exponential before, instant now.
    const few = `${'/* x */'.repeat(26)} UPDATE t`
    let started = performance.now()
    expect(withBackstop('mysql', few, 300)).toBe(few)
    expect(performance.now() - started).toBeLessThan(100)
    const many = `${'/* x */'.repeat(5_000)} ${'/*'.repeat(5_000)} UPDATE t`
    started = performance.now()
    expect(withBackstop('mysql', many, 300)).toBe(many)
    expect(withBackstop('mariadb', many, 300)).toBe(many)
    expect(performance.now() - started).toBeLessThan(200)
  })

  test("the pool places keep mysql2's waitForConnections and queueLimit; an aborted waiter leaves", async () => {
    const strict = new ConnectionSlots(1, { wait: false })
    const held = await strict.take()
    await expect(strict.take()).rejects.toThrow('No connections available.')
    held()
    const queued = new ConnectionSlots(1, { queueLimit: 1 })
    const first = await queued.take()
    const second = queued.take()
    await expect(queued.take()).rejects.toThrow('Queue limit reached.')
    first()
    ;(await second)()
    const leaving = new ConnectionSlots(1)
    const only = await leaving.take()
    const controller = new AbortController()
    const waiter = leaving.take(controller.signal)
    expect(leaving.waiting).toBe(1)
    controller.abort(new Error('caller left'))
    await expect(waiter).rejects.toThrow('caller left')
    expect(leaving.waiting).toBe(0)
    only()
    expect(leaving.free).toBe(1)
    expect(() => new ConnectionSlots(1, { queueLimit: -1 })).toThrow(RangeError)
  })

  test('InFlight: no ceiling while no server limit is known; one once it is', async () => {
    vi.useFakeTimers()
    try {
      const inFlight = new InFlight(() => undefined)
      let finish: () => void = () => undefined
      void inFlight.track(
        new Promise<void>((resolve) => {
          finish = resolve
        }),
      )
      const steps: string[] = []
      inFlight.whenIdle(
        () => steps.push('release'),
        () => steps.push('close by force'),
      )
      // Far past any ceiling: still held, because the server may still be running it.
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(steps).toEqual([])
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(steps).toEqual(['release'])
      // Learned after the release began waiting: the ceiling starts to count then.
      const later = new InFlight(() => undefined)
      void later.track(new Promise(() => undefined))
      const laterSteps: string[] = []
      later.whenIdle(
        () => laterSteps.push('release'),
        () => laterSteps.push('close by force'),
      )
      await vi.advanceTimersByTimeAsync(60_000)
      expect(laterSteps).toEqual([])
      later.limitKnown(100)
      // The server's limit runs from when it became known (the statement is sent after the
      // driver read the session's limit), so the ceiling counts from then.
      await vi.advanceTimersByTimeAsync(100 + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS - 1)
      expect(laterSteps).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(laterSteps).toEqual(['close by force', 'release'])
    } finally {
      vi.useRealTimers()
    }
  })

  test('InFlight follows every statement on a session, not only the last', async () => {
    vi.useFakeTimers()
    try {
      const inFlight = new InFlight(() => undefined)
      let finishFirst: () => void = () => undefined
      void inFlight.track(
        new Promise<void>((resolve) => {
          finishFirst = resolve
        }),
      )
      let finishSecond: () => void = () => undefined
      void inFlight.track(
        new Promise<void>((resolve) => {
          finishSecond = resolve
        }),
        100,
      )
      const steps: string[] = []
      inFlight.whenIdle(
        () => steps.push('release'),
        () => steps.push('close by force'),
      )
      finishSecond()
      await vi.advanceTimersByTimeAsync(0)
      // The first statement (no known limit) still runs: no release, and no ceiling either.
      expect(inFlight.busy).toBe(true)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(steps).toEqual([])
      finishFirst()
      await vi.advanceTimersByTimeAsync(0)
      expect(steps).toEqual(['release'])
      expect(inFlight.busy).toBe(false)
      // With limits known for both, they run one after the other (a session runs its statements
      // in order): 100 ms, then 2 s.
      const both = new InFlight(() => undefined)
      void both.track(new Promise(() => undefined), 100)
      const later = both.open()
      void later.track(new Promise(() => undefined))
      const bothSteps: string[] = []
      both.whenIdle(
        () => bothSteps.push('release'),
        () => bothSteps.push('close by force'),
      )
      later.limitKnown(2_000)
      await vi.advanceTimersByTimeAsync(2_100 + CANCEL_TIMEOUT_MS + RELEASE_GRACE_MS - 1)
      expect(bothSteps).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(bothSteps).toEqual(['close by force', 'release'])
    } finally {
      vi.useRealTimers()
    }
  })

  test('InFlight: the release ceiling bounds the wait even with no known server limit', async () => {
    vi.useFakeTimers()
    try {
      const reports: string[] = []
      const inFlight = new InFlight((message) => reports.push(message), { releaseCeilingMs: 1_500 })
      void inFlight.track(new Promise(() => undefined))
      const steps: string[] = []
      inFlight.whenIdle(
        () => steps.push('release'),
        () => steps.push('close by force'),
      )
      await vi.advanceTimersByTimeAsync(1_499)
      expect(steps).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(steps).toEqual(['close by force', 'release'])
      expect(reports).toHaveLength(1)
      // Idle sessions are released at once; a statement that ends first wins over the ceiling.
      const quick = new InFlight(() => undefined, { releaseCeilingMs: 1_500 })
      let finish: () => void = () => undefined
      void quick.track(
        new Promise<void>((resolve) => {
          finish = resolve
        }),
      )
      const quickSteps: string[] = []
      quick.whenIdle(
        () => quickSteps.push('release'),
        () => quickSteps.push('close by force'),
      )
      finish()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(quickSteps).toEqual(['release'])
      for (const bad of [-1, 1.5, Number.NaN, 86_400_001])
        expect(() => new InFlight(() => undefined, { releaseCeilingMs: bad })).toThrow(RangeError)
      expect(() => pgDriver({}, { releaseCeilingMs: -1 })).toThrow(RangeError)
      expect(() => mysqlDriver({}, { dialect: 'mysql' }, { releaseCeilingMs: -1 })).toThrow(
        RangeError,
      )
      expect(() => pgDriver({}, { clientCheckIntervalMs: 1.5 })).toThrow(RangeError)
    } finally {
      vi.useRealTimers()
    }
  })

  test('an executable comment is never taken for a SELECT, nor stripped as a leading comment', () => {
    for (const lead of [
      '/*!50000 UPDATE t SET a = 1 */',
      '/*! STRAIGHT_JOIN */',
      '/*M!100500 x */',
    ]) {
      const text = `${lead} SELECT 1`
      expect(withBackstop('mysql', text, 300)).toBe(text)
      expect(withBackstop('mariadb', text, 300)).toBe(text)
      expect(planStatement('mysql', text, 300, 0)).toEqual({})
      expect(planStatement('mariadb', text, 300, 0)).toEqual({})
    }
    // Ordinary comments still lead a SELECT.
    expect(planStatement('mysql', '/* report */ SELECT 1', 300, 0)).toEqual({
      hintMs: 300,
      serverLimitMs: 300,
    })
  })

  test('a session-limit read: only "unknown variable" or "access denied" is cached as unknown', async () => {
    const failing = (error: object) => {
      let reads = 0
      return {
        get reads() {
          return reads
        },
        connection: {},
        query: async () => {
          reads++
          throw Object.assign(new Error('refused'), error)
        },
      }
    }
    for (const errno of [1193, 1238, 1044, 1142, 1227]) {
      const server = failing({ errno })
      const warnings: unknown[] = []
      expect(
        await limitInForce(server as never, 'mysql', (error) => warnings.push(error)),
      ).toBeUndefined()
      expect(
        await limitInForce(server as never, 'mysql', (error) => warnings.push(error)),
      ).toBeUndefined()
      expect(server.reads).toBe(1)
      expect(warnings).toHaveLength(1)
    }
    // Interrupted (KILL QUERY), fatal, or anything else: the statement's own failure, not cached.
    for (const error of [
      { errno: 1317 },
      { errno: 1193, fatal: true },
      { code: 'ECONNRESET', fatal: true },
      { errno: 1064 },
    ]) {
      const server = failing(error)
      const warnings: unknown[] = []
      await expect(
        limitInForce(server as never, 'mariadb', (failure) => warnings.push(failure)),
      ).rejects.toThrow('refused')
      await expect(
        limitInForce(server as never, 'mariadb', (failure) => warnings.push(failure)),
      ).rejects.toThrow('refused')
      expect(server.reads).toBe(2)
      expect(warnings).toEqual([])
    }
  })

  test('client_connection_check_interval is tried on a probe, transaction-locally, never fatally', async () => {
    const probe = (answer: () => Row[]) => {
      const sent: string[] = []
      let ended = 0
      const client: ProbeClient = {
        query: async (text: string, params?: unknown[]) => {
          sent.push(params === undefined ? text : `${text} ${JSON.stringify(params)}`)
          return { rows: text.includes('set_config') ? answer() : [] }
        },
        end: async () => {
          ended++
        },
      }
      return {
        sent,
        get ended() {
          return ended
        },
        connect: async () => client,
      }
    }
    const set = probe(() => [{ v: '1s' }])
    expect(await probeClientCheck(set.connect, 1_000)).toBe('set')
    // Transaction-local and rolled back: nothing outlives the probe; the probe is closed.
    expect(set.sent[0]).toBe('BEGIN')
    expect(set.sent[1]).toMatch(
      /set_config\('client_connection_check_interval', \$1, true\).*\["1000"\]$/,
    )
    expect(set.sent[2]).toBe('ROLLBACK')
    expect(set.ended).toBe(1)
    // PostgreSQL 13 and older: the setting isn't listed, so set_config never runs.
    const old = probe(() => [])
    expect(await probeClientCheck(old.connect, 1_000)).toBe('unavailable')
    // A platform without the kernel support refuses a non-zero value.
    const refusing = probe(() => {
      throw new Error('client_connection_check_interval must be set to 0 on this platform')
    })
    expect(await probeClientCheck(refusing.connect, 1_000)).toBe('refused')
    expect(refusing.sent.at(-1)).toBe('ROLLBACK')
    expect(refusing.ended).toBe(1)
    // A probe that can't connect: the pool couldn't either; the failure is the caller's.
    await expect(
      probeClientCheck(async () => {
        throw new Error('connect ECONNREFUSED')
      }, 1_000),
    ).rejects.toThrow('ECONNREFUSED')
  })

  test('the check is added to the startup options, next to the ones already there', () => {
    expect(withClientCheck({ max: 2 }, 1_000)).toEqual({
      max: 2,
      options: '-c client_connection_check_interval=1000',
    })
    expect(withClientCheck({ options: '-c lock_timeout=10000' }, 500)['options']).toBe(
      '-c lock_timeout=10000 -c client_connection_check_interval=500',
    )
    // node-postgres lets a URL's own options parameter win: the setting goes there.
    const url = 'postgres://u@127.0.0.1:5432/app?options=-c%20statement_timeout%3D0' // trufflehog:ignore
    const merged = withClientCheck({ connectionString: url }, 1_000)
    expect(merged['options']).toBeUndefined()
    expect(new URL(String(merged['connectionString'])).searchParams.get('options')).toBe(
      '-c statement_timeout=0 -c client_connection_check_interval=1000',
    )
    expect(withClientCheck({ connectionString: 'postgres://u@h/app' }, 1_000)['options']).toBe(
      '-c client_connection_check_interval=1000',
    )
  })

  test('InFlight: a limit too long for a timer counts as unknown; a second release is ignored', async () => {
    vi.useFakeTimers()
    try {
      const reports: string[] = []
      const inFlight = new InFlight((message) => reports.push(message))
      // 30 days: a Node timer would fire at once; it is treated as no known limit.
      void inFlight.track(new Promise(() => undefined), 30 * 86_400_000)
      const steps: string[] = []
      inFlight.whenIdle(
        () => steps.push('release'),
        () => steps.push('close by force'),
      )
      inFlight.whenIdle(() => steps.push('second release'))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(steps).toEqual([])
      expect(reports).toEqual([
        'A database connection was released twice; the second release was ignored.',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  test('settleWithin: a failing time-out callback is reported and the wait still ends', async () => {
    const unhandled: unknown[] = []
    const onUncaught = (error: unknown): void => {
      unhandled.push(error)
    }
    process.on('uncaughtException', onUncaught)
    try {
      await settleWithin(new Promise(() => undefined), 10, () => {
        throw new Error('close failed')
      })
    } finally {
      process.off('uncaughtException', onUncaught)
    }
    expect(unhandled).toEqual([])
  })
})
