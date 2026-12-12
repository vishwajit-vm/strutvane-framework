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
 * **Cancel (RFC-0014 §4).** A statement run with a `signal` that fires mid-statement is cancelled
 * on the server with the protocol's CancelRequest (backend id + secret key, see `cancel.ts`), on a
 * separate short-lived connection, at most `maxCancels` at once per pool; the session is destroyed
 * on release whatever the outcome. There is deliberately no `pg_cancel_backend(pid)` fallback:
 * behind PgBouncer in transaction pooling a backend pid may already serve another client.
 *
 * Type parsing is pinned per pool (never through `pg.types`, which is process-global):
 * `DATE` stays the text the server sent (as a JS `Date` it would be local midnight and could show
 * the previous day), and timestamps are parsed exactly, including years 0001–0099.
 *
 * @module
 */
import { parsePgTimestamp } from '../drivers.ts'
import { CancelGate, cancellable, DEFAULT_MAX_CANCELS, sendPgCancel } from './cancel.ts'
import type { AcquireOptions, Driver, DriverSession, QueryResult, Row } from './driver.ts'

/** The node-postgres pool options this driver passes through (structural, so `pg` stays optional). */
export type PgPoolSettings = Readonly<Record<string, unknown>>

interface PgClient {
  query(sql: string, params: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
  release(error?: Error | boolean): void
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
  // Set by node-postgres from the connection parameters and the server's BackendKeyData; not
  // documented API (pg 8.23.1 lib/client.js, read 2026-12-12), so each is checked before use.
  readonly host?: unknown
  readonly port?: unknown
  readonly processID?: unknown
  readonly secretKey?: unknown
}

/**
 * Options of the driver itself (next to the node-postgres pool settings).
 *
 * @example
 * pgDriver({ connectionString }, { maxCancels: 4 })
 */
export interface PgDriverOptions {
  /**
   * Concurrent CancelRequest connections this pool may open (RFC-0014 §4 rule 7), 0–64. Default
   * 2. `0` never cancels on the server: an aborted statement's connection is destroyed and the
   * statement runs until `statement_timeout`.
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
): Driver & { readonly activeCancels: number } {
  let pool: Promise<PgPool> | undefined
  let closed = false
  const gate = new CancelGate(options.maxCancels ?? DEFAULT_MAX_CANCELS)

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
    // The acquire signal is not used here: `Pool.connect()` can't be cancelled, and the
    // connection races the wait and gives a late client straight back (rule 2).
    async acquire(_options?: AcquireOptions): Promise<DriverSession> {
      if (closed)
        throw new Error(
          'This PostgreSQL connection is closed. Create a new connection instead of reusing a closed one.',
        )
      const client = await (await open()).connect()
      let broken: Error | undefined
      const onError = (error: Error): void => {
        broken = error
      }
      client.on('error', onError)
      let released = false
      // Set once a statement was aborted mid-flight: destroy on release, whatever happens (rule 3).
      let poisoned = false
      return {
        async run(sql, params, statement): Promise<QueryResult> {
          const result = await cancellable(
            () => client.query(sql, [...params]),
            statement?.signal,
            () => {
              poisoned = true
              const target = cancelTarget(client)
              if (target !== undefined) gate.tryRun(() => sendPgCancel(target))
            },
          )
          return { rows: result.rows, rowsAffected: result.rowCount ?? result.rows.length }
        },
        release(destroy = false) {
          if (released) return
          released = true
          client.off('error', onError)
          // `release(err)` destroys the connection instead of returning it to the pool.
          client.release(
            broken ?? (destroy || poisoned ? new Error('connection discarded') : false),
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
 * Where to send a CancelRequest for this client's backend, or `undefined` when node-postgres
 * didn't expose what is needed (then the cancel is skipped and the connection is only destroyed).
 */
function cancelTarget(client: PgClient): Parameters<typeof sendPgCancel>[0] | undefined {
  const { host, port, processID, secretKey } = client
  if (
    typeof port !== 'number' ||
    typeof processID !== 'number' ||
    typeof secretKey !== 'number' ||
    !Number.isInteger(processID) ||
    !Number.isInteger(secretKey)
  )
    return undefined
  return {
    host: typeof host === 'string' && host !== '' ? host : 'localhost',
    port,
    processId: processID,
    secretKey,
  }
}
