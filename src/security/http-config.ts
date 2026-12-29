/**
 * `config/http.ts`: the app-wide settings of the bound `HttpClient` (RFC-0042 N1, DX level L1).
 *
 * Before 0.7 the application bound `new HttpClient()` with no options, so an app that needed an
 * internal host, another port or a shorter deadline everywhere had to bind its own client. The
 * optional file is read into that binding instead:
 *
 * ```ts
 * // config/http.ts
 * export default {
 *   allow: ['billing.internal'],   // exact hosts, CIDR ranges, *.domain (address-checked)
 *   ports: [80, 443, 8443],        // or 'any'
 *   resolver: 'dns',               // or 'system' (the default)
 *   timeoutMs: 5_000,
 *   maxBytes: 2 * 1024 * 1024,
 * }
 * ```
 *
 * Every key is optional. A wrong value, or a key the client doesn't know (a typo would otherwise
 * silently keep a default, such as the port list), stops the boot with `invalid_http_config`
 * naming the key. A resolver function can't be configured here (config is data); bind your own
 * client for that, as before.
 *
 * These settings apply to every request through the bound client and the `Http` facade: an
 * allowed host or range is reached on any port. They are for the app's own services, so a URL a
 * user supplied goes through `Http.untrusted()` (no allow list, default ports, `'dns'`), never
 * through the client as it is.
 *
 * @module
 */
import { BootError } from '../foundation/boot-error.ts'
import type { HttpClientOptions } from './http.ts'
import { parseAllowList, parsePorts } from './http-client.ts'

const KEYS: ReadonlySet<string> = new Set(['allow', 'ports', 'resolver', 'timeoutMs', 'maxBytes'])
const MAX_TIMEOUT_MS = 10 * 60 * 1000
const MAX_BYTES = 1024 * 1024 * 1024

/**
 * Turn the `http` config tree (or `undefined` without `config/http.ts`) into `HttpClient`
 * options. Throws a `BootError` (`invalid_http_config`) naming the first bad key and how to fix
 * it.
 *
 * @example
 * httpClientOptionsFromConfig({ ports: [443], resolver: 'dns' }) // { ports: [443], resolver: 'dns' }
 */
export function httpClientOptionsFromConfig(raw: unknown): HttpClientOptions {
  if (raw === undefined) return {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw invalid('', 'must export an object (export default { ports: [80, 443] }).')
  const config = raw as Readonly<Record<string, unknown>>
  for (const key of Object.keys(config))
    if (!KEYS.has(key))
      throw invalid(key, `is not a setting of the HTTP client. Use ${[...KEYS].join(', ')}.`)
  let options: HttpClientOptions = {}
  const { allow, ports, resolver, timeoutMs, maxBytes } = config
  if (allow !== undefined) {
    if (!Array.isArray(allow) || !allow.every((entry) => typeof entry === 'string'))
      throw invalid('allow', "must be a list of host names or CIDR ranges (['billing.internal']).")
    rethrowAs('allow', () => parseAllowList(allow))
    options = { ...options, allow: [...allow] }
  }
  if (ports !== undefined)
    options = { ...options, ports: rethrowAs('ports', () => parsePorts(ports)) }
  if (resolver !== undefined) {
    if (resolver !== 'system' && resolver !== 'dns')
      throw invalid('resolver', "must be 'system' (the OS resolver) or 'dns' (DNS servers only).")
    options = { ...options, resolver }
  }
  if (timeoutMs !== undefined)
    options = { ...options, timeoutMs: wholeNumber('timeoutMs', timeoutMs, MAX_TIMEOUT_MS) }
  if (maxBytes !== undefined)
    options = { ...options, maxBytes: wholeNumber('maxBytes', maxBytes, MAX_BYTES) }
  return Object.freeze(options)
}

function wholeNumber(key: string, value: unknown, max: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max)
    return value
  throw invalid(key, `must be a whole number from 1 to ${max}.`)
}

/** Run a parser that throws a BootError, and report its problem under this config key. */
function rethrowAs<T>(key: string, parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof BootError) throw invalid(key, error.message, error)
    throw error
  }
}

function invalid(key: string, problem: string, cause?: unknown): BootError {
  const where = key === '' ? 'config/http.ts' : `config/http.ts: ${key}`
  return new BootError(
    'invalid_http_config',
    `${where} ${problem}`,
    'Fix the value in config/http.ts (every key is optional; delete the file to use the defaults).',
    ...(cause === undefined ? [] : [{ cause }]),
  )
}
