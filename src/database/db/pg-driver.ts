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
  CancelGate,
  cancellable,
  DEFAULT_MAX_CANCELS,
  InFlight,
  type PgCancelTarget,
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
}

interface PgPool {
  connect(): Promise<PgClient>
  end(): Promise<void>
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** Postgres type OIDs parsed specially. */
const DATE_OID = 1082
const TIMESTAMP_OID = 1114
const TIMESTAMPTZ_OID = 1184

/** How long closing a discarded connection may take before its socket is closed by force. */
const CLOSE_TIMEOUT_MS = 5_000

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
  // A custom transport: the client's host and port are not where its traffic goes.
  const customTransport = ['stream', 'connection', 'Client'].some(
    (key) => settings[key] !== undefined && settings[key] !== null,
  )

  const open = (): Promise<PgPool> => {
    pool ??= import('pg').then((module) => {
      const pg = module.default ?? module
      const created = new pg.Pool({
        ...settings,
        types: typeParsers((oid, format) =>
          pg.types.getTypeParser(oid, format === 'binary' ? 'binary' : 'text'),
        ),
      }) as unknown as PgPool
      // An idle client erroring must not crash the process (ADR-0007 rule 5); the pool drops it.
      created.on('error', () => undefined)
      return created
    })
    return pool
  }

  return {
    dialect: 'postgres',
    /** Cancel connections open right now (bounded by `maxCancels`). */
    get activeCancels(): number {
      return gate.active
    },
    /** Connections closed by force because a cancelled statement did not end in time. */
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
      const inFlight = new InFlight()
      return {
        async run(sql, params, statement): Promise<QueryResult> {
          const result = await cancellable(
            () =>
              // Only the pool's statement_timeout is a limit the server surely applies to this
              // statement (a statement's own timeoutMs becomes one only for a tenant read); with
              // none, the place is held until the statement ends (see InFlight).
              inFlight.track(client.query(sql, [...params]), poolStatementTimeout),
            statement?.signal,
            () => {
              poisoned = true
              const target = customTransport ? undefined : cancelTarget(client)
              if (target !== undefined)
                gate.submit(
                  () => sendPgCancel(target),
                  () => inFlight.busy,
                )
            },
          )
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
              // `release(err)` destroys the connection, but node-postgres' pool frees its place at
              // once, before the server has closed the backend, so a new connection could be opened
              // while the old one still exists. Close it first and release only once the server
              // closed it (the backend leaves pg_stat_activity before its socket closes), bounded
              // by CLOSE_TIMEOUT_MS; then the pool's own end() is a no-op.
              void settleWithin(client.end(), overdue ? 0 : CLOSE_TIMEOUT_MS, () => {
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
