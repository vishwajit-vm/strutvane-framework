/**
 * Production PostgreSQL through node-postgres (`pg`, an optional peer dependency loaded on first
 * use), with the connection rules of ADR-0007:
 * - the tenant is set transaction-locally by the {@link Connection} (`set_config(…, true)`), never
 *   per session, so it can't leak through pooling;
 * - a client that emits `error` (the server went away mid-transaction) is **destroyed**, never
 *   handed back to the pool, and the process does not crash;
 * - every connection gets the pool's `statement_timeout` and a client-side query timeout (the same
 *   settings as v1's `pgPoolOptions`), so one runaway query can't hold a connection forever.
 *
 * **Cancel (RFC-0014 §4).** A statement run with a `signal` that fires mid-statement rejects at
 * once; its client is destroyed, but only once the statement has ended (the pool slot stays taken
 * until then, see `cancel.ts`). The statement ends at the pool's `statement_timeout` (or the
 * `SET LOCAL statement_timeout` the connection gives a tenant read with a time limit) unless
 * server-side cancel is turned on (`cancel: true`, `DB_QUERY_CANCEL=true`): then the protocol's
 * CancelRequest (backend id + secret key) is sent on a separate short-lived connection, at most
 * `maxCancels` at once per pool and the rest queued. It is **off by default**: behind PgBouncer
 * in transaction pooling, or any proxy, it must stay off until proven there.
 *
 * **A statement the server keeps running after its client left.** With no server-side limit
 * (`DB_STATEMENT_TIMEOUT_MS=0`), an aborted statement keeps its pool place until the client-side
 * `query_timeout` gives up on it; the connection is then closed, but a busy backend notices that
 * only when it next writes to the client. So on PostgreSQL 14+ every new connection gets
 * `client_connection_check_interval` ({@link DEFAULT_CLIENT_CHECK_INTERVAL_MS}, `clientCheckIntervalMs`,
 * `DB_CLIENT_CHECK_INTERVAL_MS`; `0` leaves the server's setting): the backend then checks the
 * socket while it works and stops the statement within that interval of the close. It is a
 * startup setting of each connection (`-c client_connection_check_interval=…`, like the pool's
 * other session settings), never a session-level `SET` (ADR-0007 rule 3). Because a server that
 * doesn't know the setting, or can't use it (a platform without the kernel support), would refuse
 * every connection with it, the pool asks the server once, when it opens: a short-lived probe
 * connection tries it with a transaction-local `set_config`, guarded by `pg_settings`, and rolls
 * back ({@link probeClientCheck}). Only when that works do the pool's connections get it. Where it
 * doesn't, the pool works as before, but a statement the client gave up on (`query_timeout`) is
 * counted in `orphans` and reported, so such statements are never silent. Behind a connection
 * pooler (PgBouncer) the server watches the pooler's connection, not the app's, so the check can't
 * see the app leave: set `DB_CLIENT_CHECK_INTERVAL_MS=0` there, and give-ups are counted.
 *
 * A statement whose promise rejected without a server error code (a client-side `query_timeout`,
 * a lost connection) always poisons its connection: it is closed, never handed to the next caller
 * while the old statement may still run. node-postgres' `query_timeout` becomes
 * `StatementTimeLimitError` (the ORM's `query_timed_out`, never retried: a write may still run).
 *
 * The CancelRequest is skipped, even when turned on, where it could leave this machine
 * unencrypted or reach the wrong place: when the pool uses TLS to a host that is not this machine,
 * or when a custom `stream`, `connection` or `Client` is configured (a cloud connector, a tunnel:
 * the host and port the client reports are not where its traffic goes). The statement then ends
 * at its timeout. There is deliberately no `pg_cancel_backend(pid)` fallback: behind PgBouncer in
 * transaction pooling a backend pid may already serve another client.
 *
 * Type parsing is pinned per pool (never through `pg.types`, which is process-global):
 * `DATE` stays the text the server sent (as a JS `Date` it would be local midnight and could show
 * the previous day), and timestamps are parsed exactly, including years 0001–0099.
 *
 * @module
 */
import { parsePgTimestamp } from '../drivers.ts'
import { isLoopbackHost } from '../loopback.ts'
import {
  assertReleaseCeiling,
  CancelGate,
  cancellable,
  DEFAULT_MAX_CANCELS,
  InFlight,
  MAX_DURATION_MS,
  type PgCancelTarget,
  StatementTimeLimitError,
  sendPgCancel,
  settleWithin,
} from './cancel.ts'
import type { AcquireOptions, Driver, DriverSession, QueryResult, Row } from './driver.ts'
import { reportDriverProblem } from './report.ts'

/** The node-postgres pool options this driver passes through (structural, so `pg` stays optional). */
export type PgPoolSettings = Readonly<Record<string, unknown>>

interface PgClient {
  query(sql: string, params: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
  release(error?: Error | boolean): void
  /** Terminate + close; resolves once the server closed the socket (the backend has exited). */
  end(): Promise<void>
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
  // Set by node-postgres from the connection parameters and the server's BackendKeyData; not
  // documented API (pg 8.23.1 lib/client.js, read 2026-12-12), so each is checked before use.
  readonly host?: unknown
  readonly port?: unknown
  readonly processID?: unknown
  readonly secretKey?: unknown
  /** The TLS settings the client connected with (`false` without TLS; pg 8.23.1, read 2026-12-13). */
  readonly ssl?: unknown
  /** The client's protocol connection; its socket is closed by force if a close hangs. */
  readonly connection?: { readonly stream?: { destroy(): void } }
}

/**
 * Options of the driver itself (next to the node-postgres pool settings).
 *
 * @example
 * pgDriver({ connectionString }, { cancel: true, maxCancels: 4 })
 */
export interface PgDriverOptions {
  /**
   * Send a CancelRequest for a statement whose signal fired mid-statement. Default `false`
   * (`DB_QUERY_CANCEL`): the caller is still rejected at once and the connection destroyed, and
   * the statement ends at its `statement_timeout`. Keep it off behind PgBouncer in transaction
   * pooling, or any proxy, until it is proven there.
   */
  readonly cancel?: boolean
  /**
   * Concurrent CancelRequest connections this pool may open (RFC-0014 §4 rule 7), 0–64. Default
   * 2 (`DB_MAX_CANCELS`). Further cancels wait in a queue no longer than the pool, so the pool
   * never holds more than `max + maxCancels` server connections.
   */
  readonly maxCancels?: number
  /**
   * PostgreSQL 14+ `client_connection_check_interval` for every new connection, in milliseconds
   * (`DB_CLIENT_CHECK_INTERVAL_MS`): how often a busy backend checks that its client is still
   * there, so a statement whose connection was closed stops on the server. Default
   * {@link DEFAULT_CLIENT_CHECK_INTERVAL_MS}; `0` sets nothing (the server's own setting stays).
   */
  readonly clientCheckIntervalMs?: number
  /**
   * The longest a released connection waits for its aborted statement, in milliseconds, whatever
   * the server limits are (`DB_RELEASE_CEILING_MS`); past it the connection is closed and counted
   * in `orphans`. Default: none (see `InFlight`).
   */
  readonly releaseCeilingMs?: number
}

/** The default `client_connection_check_interval`: one second. */
export const DEFAULT_CLIENT_CHECK_INTERVAL_MS = 1_000

interface PgPool {
  connect(): Promise<PgClient>
  end(): Promise<void>
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** The connection {@link probeClientCheck} asks (structural: a node-postgres `Client`). */
export interface ProbeClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>
  end(): Promise<void>
}

/**
 * Ask the server, on a short-lived probe connection, whether `client_connection_check_interval`
 * can be given to the pool's connections:
 *
 * - `set`: the server has it and accepts the value;
 * - `unavailable`: the server has no such setting (PostgreSQL 13 or older, or a server that
 *   doesn't list it): `set_config` never runs;
 * - `refused`: the server refused the value (a platform without the kernel support).
 *
 * The value is tried with a **transaction-local** `set_config` inside `BEGIN … ROLLBACK`, so nothing
 * outlives the probe. The probe connection is always closed. A failure to connect (`connect`
 * rejects) is thrown: the pool would not connect either.
 *
 * @example
 * await probeClientCheck(async () => connected, 1_000) // 'set' on PostgreSQL 14+ on Linux
 */
export async function probeClientCheck(
  connect: () => Promise<ProbeClient>,
  intervalMs: number,
): Promise<'set' | 'unavailable' | 'refused'> {
  const client = await connect()
  try {
    await client.query('BEGIN')
    try {
      const { rows } = await client.query(
        // The WHERE keeps set_config from running at all where the setting doesn't exist.
        "SELECT pg_catalog.set_config('client_connection_check_interval', $1, true) AS v " +
          "FROM pg_catalog.pg_settings WHERE name = 'client_connection_check_interval'",
        [String(intervalMs)],
      )
      return rows.length > 0 ? 'set' : 'unavailable'
    } catch {
      return 'refused'
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
    }
  } catch {
    return 'refused'
  } finally {
    await client.end().catch(() => undefined)
  }
}

/**
 * The pool settings with `-c client_connection_check_interval=<ms>` added to the startup options,
 * next to any the settings already have. node-postgres lets a connection string's own `options`
 * parameter win over the `options` setting, so when the URL has one, the setting goes there.
 *
 * @example
 * withClientCheck({ options: '-c lock_timeout=10000' }, 1_000).options
 * // '-c lock_timeout=10000 -c client_connection_check_interval=1000'
 */
export function withClientCheck(settings: PgPoolSettings, intervalMs: number): PgPoolSettings {
  const setting = `-c client_connection_check_interval=${String(intervalMs)}`
  const join = (existing: unknown): string =>
    typeof existing === 'string' && existing.trim() !== '' ? `${existing} ${setting}` : setting
  const connectionString = settings['connectionString']
  if (typeof connectionString === 'string') {
    try {
      const url = new URL(connectionString)
      if (url.searchParams.has('options')) {
        url.searchParams.set('options', join(url.searchParams.get('options')))
        return { ...settings, connectionString: url.toString() }
      }
    } catch {
      // Not a URL node-postgres' parser shares with ours: the options setting below.
    }
  }
  return { ...settings, options: join(settings['options']) }
}

/** Postgres type OIDs parsed specially. */
const DATE_OID = 1082
const TIMESTAMP_OID = 1114
const TIMESTAMPTZ_OID = 1184

/** How long closing a discarded connection may take before its socket is closed by force. */
const CLOSE_TIMEOUT_MS = 5_000

/** The message of node-postgres' client-side `query_timeout` error (pg 8.23.1 lib/client.js). */
const PG_READ_TIMEOUT = 'Query read timeout'

/** Did the server answer with an error of its own (a five-character SQLSTATE `code`)? */
function hasSqlState(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
}

/** node-postgres' own default pool size, when the settings don't say. */
const PG_DEFAULT_MAX = 10

/** Per-pool type parsers (see the module notes). */
function typeParsers(builtin: (oid: number, format?: string) => unknown): {
  getTypeParser(oid: number, format?: string): unknown
} {
  return {
    getTypeParser(oid, format) {
      if (format !== 'binary') {
        if (oid === DATE_OID) return (text: string) => text
        if (oid === TIMESTAMP_OID || oid === TIMESTAMPTZ_OID)
          return (text: string) => parsePgTimestamp(text)
      }
      return builtin(oid, format)
    },
  }
}

/**
 * Open a pooled PostgreSQL driver. `settings` are node-postgres `Pool` options (use
 * `pgPoolOptions(config)` to build them from `config/database.ts`).
 *
 * @example
 * const connection = new Connection(pgDriver({ connectionString: process.env.DB_URL }))
 */
export function pgDriver(
  settings: PgPoolSettings,
  options: PgDriverOptions = {},
): Driver & { readonly activeCancels: number; readonly orphans: number } {
  let pool: Promise<PgPool> | undefined
  let closed = false
  const max = settings['max']
  const gate = new CancelGate(
    options.cancel === true ? (options.maxCancels ?? DEFAULT_MAX_CANCELS) : 0,
    typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : PG_DEFAULT_MAX,
  )
  // The pool's own statement_timeout: the server-side limit of a statement without its own.
  const configured = settings['statement_timeout']
  const poolStatementTimeout =
    typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : undefined
  let orphans = 0
  const checkInterval = options.clientCheckIntervalMs ?? DEFAULT_CLIENT_CHECK_INTERVAL_MS
  if (!Number.isSafeInteger(checkInterval) || checkInterval < 0 || checkInterval > MAX_DURATION_MS)
    throw new RangeError(
      `clientCheckIntervalMs must be a whole number of milliseconds from 0 to ${String(MAX_DURATION_MS)}; got ${String(checkInterval)}.`,
    )
  // Checked now, not at the first release: a bad value must fail where it is configured.
  const inFlightOptions = {
    releaseCeilingMs: assertReleaseCeiling(options.releaseCeilingMs ?? 0),
  }
  // The pool's connections are checked for a closed client (client_connection_check_interval).
  let checked = false
  // A custom transport: the client's host and port are not where its traffic goes.
  const customTransport = ['stream', 'connection', 'Client'].some(
    (key) => settings[key] !== undefined && settings[key] !== null,
  )

  const create = async (): Promise<PgPool> => {
    const module = await import('pg')
    const pg = module.default ?? module
    let pooled = settings
    if (checkInterval > 0) {
      const Probe = (settings['Client'] ?? pg.Client) as new (
        config: Record<string, unknown>,
      ) => ProbeClient & { connect(): Promise<void>; on(event: 'error', fn: () => void): unknown }
      const outcome = await probeClientCheck(async () => {
        const probe = new Probe({ ...settings })
        // A probe that fails while closing must not crash the process.
        probe.on('error', () => undefined)
        await probe.connect()
        return probe
      }, checkInterval)
      if (outcome === 'set') {
        checked = true
        pooled = withClientCheck(settings, checkInterval)
      } else if (poolStatementTimeout === undefined)
        // Only worth saying when nothing else stops a statement on the server.
        reportDriverProblem(
          'This PostgreSQL server does not check for closed client connections (client_connection_check_interval needs PostgreSQL 14+ and kernel support) and the pool has no statement_timeout: an aborted statement keeps running on the server until it ends. Set DB_STATEMENT_TIMEOUT_MS for a connection that serves requests.',
        )
    }
    const created = new pg.Pool({
      ...pooled,
      types: typeParsers((oid, format) =>
        pg.types.getTypeParser(oid, format === 'binary' ? 'binary' : 'text'),
      ),
    }) as unknown as PgPool
    // An idle client erroring must not crash the process (ADR-0007 rule 5); the pool drops it.
    created.on('error', () => undefined)
    return created
  }
  const open = (): Promise<PgPool> => {
    // A probe that could not connect is not remembered: the next statement tries again.
    pool ??= create().catch((error: unknown) => {
      pool = undefined
      throw error
    })
    return pool
  }

  return {
    dialect: 'postgres',
    /** Cancel connections open right now (bounded by `maxCancels`). */
    get activeCancels(): number {
      return gate.active
    },
    /**
     * Connections closed by force while the server may still have been running their statement: a
     * cancelled statement that did not end by its ceiling, a statement the client-side
     * `query_timeout` gave up on while the server doesn't check for closed clients, or a close the
     * server did not finish.
     */
    get orphans(): number {
      return orphans
    },
    // The acquire signal is not used here: `Pool.connect()` can't be cancelled, and the
    // connection races the wait and gives a late client straight back (rule 2).
    async acquire(_options?: AcquireOptions): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This PostgreSQL connection is closed. Create a new connection instead of reusing a closed one.',
        )
      const client = await (await open()).connect()
      let broken: Error | undefined
      // Kept until the client is really released: a checked-out client that emits `error` with
      // no listener would crash the process, and an aborted statement may still be running.
      const onError = (error: Error): void => {
        broken = error
      }
      client.on('error', onError)
      let released = false
      // Set once a statement was aborted mid-flight: destroy on release, whatever happens (rule 3).
      let poisoned = false
      // Set when node-postgres' client-side query_timeout gave up on a statement: the server may
      // still be running it, and node-postgres closes the socket at once on end().
      let gaveUp = false
      const inFlight = new InFlight(reportDriverProblem, inFlightOptions)
      return {
        async run(sql, params, statement): Promise<QueryResult> {
          const send = (): Promise<{ rows: Row[]; rowCount: number | null }> => {
            const query = client.query(sql, [...params])
            void query.then(undefined, (error: unknown) => {
              // Fail closed: anything but the server's own answer (an error with a SQLSTATE) means
              // the connection's state is unknown, so it never serves another statement.
              if (!hasSqlState(error)) poisoned = true
              if (error instanceof Error && error.message === PG_READ_TIMEOUT) gaveUp = true
            })
            // Only the pool's statement_timeout is a limit the server surely applies to this
            // statement (a statement's own timeoutMs becomes one only for a tenant read); with
            // none, the place is held until the statement ends (see InFlight).
            return inFlight.track(query, poolStatementTimeout).catch((error: unknown) => {
              // The client gave up; the server may still run it: never a retryable failure.
              if (error instanceof Error && error.message === PG_READ_TIMEOUT)
                throw new StatementTimeLimitError(error, false)
              throw error
            })
          }
          const result = await cancellable(send, statement?.signal, () => {
            poisoned = true
            const target = customTransport ? undefined : cancelTarget(client)
            if (target !== undefined)
              gate.submit(
                () => sendPgCancel(target),
                () => inFlight.busy,
              )
          })
          return { rows: result.rows, rowsAffected: result.rowCount ?? result.rows.length }
        },
        release(destroy = false) {
          if (released) return
          released = true
          // The slot is given back only once the statement has ended on the server, or at the
          // ceiling (InFlight): then the socket is closed by force first.
          let overdue = false
          inFlight.whenIdle(
            () => {
              const discard =
                broken ?? (destroy || poisoned ? new Error('connection discarded') : undefined)
              if (discard === undefined) {
                client.off('error', onError)
                client.release(false)
                return
              }
              const gaveUpUnchecked = gaveUp && !overdue && !checked
              if (gaveUpUnchecked) {
                // node-postgres closes the socket at once, but without the server's check for
                // closed clients the backend runs the statement to its end: counted, not silent.
                orphans++
                reportDriverProblem(
                  'A PostgreSQL statement reached the client-side query timeout; its connection was closed, and the server may still be running it (client_connection_check_interval is not in force).',
                )
              }
              // `release(err)` destroys the connection, but node-postgres' pool frees its place at
              // once, before the server has closed the backend, so a new connection could be opened
              // while the old one still exists. Close it first and release only once the server
              // closed it (the backend leaves pg_stat_activity before its socket closes), bounded
              // by CLOSE_TIMEOUT_MS; then the pool's own end() is a no-op.
              void settleWithin(client.end(), overdue ? 0 : CLOSE_TIMEOUT_MS, () => {
                if (!overdue && !gaveUpUnchecked) {
                  // The server did not close the session in time. Counted only when a statement
                  // may still run there (an aborted or abandoned one); an idle discard is reported.
                  if (poisoned) orphans++
                  reportDriverProblem(
                    poisoned
                      ? 'A discarded PostgreSQL connection was not closed by the server in time; it was closed by force, and the server may still be running its statement.'
                      : 'A discarded PostgreSQL connection was not closed by the server in time; it was closed by force.',
                  )
                }
                client.connection?.stream?.destroy()
              }).then(() => {
                try {
                  client.off('error', onError)
                  client.release(discard)
                } catch (error) {
                  reportDriverProblem('Releasing a PostgreSQL connection failed.', error)
                }
              })
            },
            () => {
              overdue = true
              orphans++
              poisoned = true
              client.connection?.stream?.destroy()
            },
          )
        },
      }
    },
    async close() {
      if (closed) return
      closed = true
      if (pool !== undefined) await (await pool).end()
    },
  }
}

/**
 * Where to send a CancelRequest for this client's backend, or `undefined` when it must not be
 * sent (then the statement ends at its timeout):
 * - node-postgres didn't expose what is needed;
 * - the client uses TLS to a host that is not this machine: the CancelRequest is unencrypted, and
 *   the pool asked for its traffic to that host to be encrypted.
 *
 * @example
 * cancelTarget({ host: 'localhost', port: 5432, processID: 7, secretKey: 9, ssl: false })
 * // { host: 'localhost', port: 5432, processId: 7, secretKey: 9 }
 */
export function cancelTarget(client: {
  readonly host?: unknown
  readonly port?: unknown
  readonly processID?: unknown
  readonly secretKey?: unknown
  readonly ssl?: unknown
}): PgCancelTarget | undefined {
  const { host, port, processID, secretKey, ssl } = client
  if (
    typeof port !== 'number' ||
    typeof processID !== 'number' ||
    typeof secretKey !== 'number' ||
    !Number.isInteger(processID) ||
    !Number.isInteger(secretKey)
  )
    return undefined
  const where = typeof host === 'string' && host !== '' ? host : 'localhost'
  const onThisMachine = where.startsWith('/') || isLoopbackHost(where)
  if (ssl !== undefined && ssl !== null && ssl !== false && !onThisMachine) return undefined
  return { host: where, port, processId: processID, secretKey }
}
