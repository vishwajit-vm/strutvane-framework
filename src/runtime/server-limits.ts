/**
 * How long, and how many, the Node server lets clients take: the limits that keep slow or
 * numerous clients from holding the server's sockets (docs/12 §3.2, denial of service).
 *
 * | Limit | Default | Env | What it stops |
 * |---|---|---|---|
 * | `headersTimeoutMs` | 15 s | `SERVER_HEADERS_TIMEOUT_MS` | a client sending its request headers a byte at a time |
 * | `requestTimeoutMs` | 130 s | `SERVER_REQUEST_TIMEOUT_MS` | a client trickling the body; the default is the uploads' own deadline (120 s) plus margin, so a slow but progressing upload is never cut short |
 * | `maxHeadersCount` | 100 | `SERVER_MAX_HEADERS` | requests with thousands of headers (the extra ones are dropped, never parsed) |
 * | `maxConnections` | 1024 | `SERVER_MAX_CONNECTIONS` | connections beyond the limit are closed at once, so a flood fails cleanly instead of exhausting file descriptors |
 *
 * `0` turns a limit off (for a server behind a reverse proxy that enforces its own). Node checks
 * the two timeouts every `timeoutCheckIntervalMs` (1 s; Node's own default is 30 s, which would
 * let a 15 s limit stretch to 45 s).
 *
 * Values come from `config('app.server')` (`{ headersTimeoutMs, requestTimeoutMs,
 * maxHeadersCount, maxConnections }`), else the environment variables above, else the defaults.
 * A value that is not a whole number stops the start with a message naming the key: a typo must
 * not silently remove a limit.
 *
 * @module
 */
import { UPLOAD_REQUEST_TIMEOUT_MS } from '../http/request-timeout.ts'

/**
 * Slow-client and connection limits of the Node server.
 *
 * @example
 * const limits: ServerLimits = { headersTimeoutMs: 10_000, maxConnections: 4096 }
 */
export interface ServerLimits {
  /** Time to receive the request headers (ms). Default 15 s; `0` off. */
  readonly headersTimeoutMs?: number
  /** Time to receive the whole request, headers and body (ms). Default 130 s; `0` off. */
  readonly requestTimeoutMs?: number
  /** Most request headers parsed; the rest are dropped. Default 100; `0` no limit. */
  readonly maxHeadersCount?: number
  /** Most open connections; more are closed at once. Default 1024; `0` no limit. */
  readonly maxConnections?: number
  /** How often the two timeouts are checked (ms). Default 1 s. */
  readonly timeoutCheckIntervalMs?: number
}

/** {@link ServerLimits} with every value filled in. */
export type ResolvedServerLimits = Required<ServerLimits>

/** The defaults (see the module table for why each value). */
export const DEFAULT_SERVER_LIMITS: ResolvedServerLimits = Object.freeze({
  headersTimeoutMs: 15_000,
  requestTimeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
  maxHeadersCount: 100,
  maxConnections: 1024,
  timeoutCheckIntervalMs: 1_000,
})

/**
 * The environment variable behind each limit an app may set (the check interval has none: it is
 * an implementation detail of the two timeouts).
 *
 * @example
 * SERVER_LIMIT_ENV.maxConnections // 'SERVER_MAX_CONNECTIONS'
 */
export const SERVER_LIMIT_ENV: Readonly<
  Record<Exclude<keyof ServerLimits, 'timeoutCheckIntervalMs'>, string>
> = Object.freeze({
  headersTimeoutMs: 'SERVER_HEADERS_TIMEOUT_MS',
  requestTimeoutMs: 'SERVER_REQUEST_TIMEOUT_MS',
  maxHeadersCount: 'SERVER_MAX_HEADERS',
  maxConnections: 'SERVER_MAX_CONNECTIONS',
})

/**
 * A server limit that is not a whole number, or that contradicts another. A `RangeError` rather
 * than a `BootError`, because `serve()` is used without an application too; the start paths
 * (`startApplication`, `startServer`) turn it into `BootError('invalid_server_limit')`.
 *
 * @example
 * try {
 *   resolveServerLimits({ maxConnections: 1.5 })
 * } catch (error) {
 *   if (error instanceof ServerLimitError) error.code // 'invalid_server_limit'
 * }
 */
export class ServerLimitError extends RangeError {
  override readonly name = 'ServerLimitError'
  readonly code = 'invalid_server_limit'
}

const LIMIT_KEYS = Object.keys(DEFAULT_SERVER_LIMITS) as (keyof ServerLimits)[]

/**
 * Fill in the defaults and check every value: whole numbers, `0` or more (the check interval at
 * least 1), and headers no slower than the whole request. Throws a {@link ServerLimitError}.
 *
 * @example
 * resolveServerLimits({ maxConnections: 0 }) // { …defaults, maxConnections: 0 }
 */
export function resolveServerLimits(limits: ServerLimits = {}): ResolvedServerLimits {
  const resolved = { ...DEFAULT_SERVER_LIMITS }
  for (const key of LIMIT_KEYS) {
    const value: unknown = limits[key]
    if (value === undefined) continue
    const min = key === 'timeoutCheckIntervalMs' ? 1 : 0
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)
      throw new ServerLimitError(
        `Server limit ${key} must be a whole number of at least ${String(min)} (got ${String(value)}).`,
      )
    resolved[key] = value
  }
  const { headersTimeoutMs, requestTimeoutMs } = resolved
  if (requestTimeoutMs > 0 && (headersTimeoutMs === 0 || headersTimeoutMs > requestTimeoutMs))
    throw new ServerLimitError(
      `Server limit headersTimeoutMs (${String(headersTimeoutMs)}) must be set and no longer than requestTimeoutMs (${String(requestTimeoutMs)}): the headers are part of the request.`,
    )
  return Object.freeze(resolved)
}

/**
 * The limits an app configured: `config('app.server')` first, then the environment variables in
 * {@link SERVER_LIMIT_ENV}. Only the keys that were set are returned; {@link resolveServerLimits}
 * adds the defaults. An environment value that is not a whole number throws a
 * {@link ServerLimitError} naming the variable.
 *
 * @example
 * configuredServerLimits(undefined, (name) => process.env[name]) // { maxConnections: 4096 } with SERVER_MAX_CONNECTIONS=4096
 */
export function configuredServerLimits(
  config: unknown,
  env: (name: string) => string | undefined,
): ServerLimits {
  const fromConfig =
    typeof config === 'object' && config !== null ? (config as Record<string, unknown>) : {}
  const limits: Record<string, number> = {}
  for (const [key, variable] of Object.entries(SERVER_LIMIT_ENV)) {
    const configured = fromConfig[key]
    if (configured !== undefined) {
      if (typeof configured !== 'number')
        throw new ServerLimitError(
          `config('app.server.${key}') must be a number (got ${typeof configured}).`,
        )
      limits[key] = configured
      continue
    }
    const raw = env(variable)?.trim()
    if (raw === undefined || raw === '') continue
    if (!/^\d+$/.test(raw))
      throw new ServerLimitError(
        `${variable} must be a whole number (got "${raw.slice(0, 32)}"); 0 turns the limit off.`,
      )
    limits[key] = Number(raw)
  }
  return limits as ServerLimits
}
