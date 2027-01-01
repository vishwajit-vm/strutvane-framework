/**
 * `safeFetch`: one HTTP request to a URL that users (or webhooks, or imported data) control, with
 * an SSRF guard (ported from spike 12). It refuses private, loopback, link-local, cloud-metadata
 * and other special ranges (`ip.ts`), enforces a deadline, a response size cap and a redirect
 * limit. The `HttpClient` (`http.ts`) is the friendly, fakeable API on top of it.
 *
 * **DNS rebinding** is the subtle part: a name can resolve to a public address when checked and
 * to `127.0.0.1` a millisecond later when the socket connects. So the client resolves **once**,
 * checks **every** address, and then connects to the checked address itself (a pinned `lookup`),
 * keeping the real host name for the `Host` header and TLS (SNI and certificate checks). One bad
 * address blocks the name: the OS could pick it on a retry or a second connection.
 *
 * **The URL parser is an ally**: WHATWG URL turns `2130706433`, `0x7f.1` and `0177.0.0.1` into
 * `127.0.0.1` and strips tabs and newlines, so every check runs on the normalised host.
 *
 * **No connection reuse**: every request gets a fresh socket (`agent: false`). A pooled socket
 * is keyed by host and port, not by the address we checked, so a keep-alive connection opened
 * for an *allowed* internal address could otherwise be reused by a later request whose own
 * resolution said "public".
 *
 * **Allow lists** say what an app reaches on purpose (an internal service), with two kinds of entry
 * that are trusted differently:
 * - an **exact host name** (`billing.internal`) or a **CIDR range / address** (`10.20.0.0/16`) is
 *   one specific, deliberately named target, so its addresses are not checked against the
 *   special ranges: the name is reached whatever it resolves to, the range whatever name points
 *   into it.
 * - a **wildcard host** (`*.internal`) covers names the app does not list one by one, and whoever
 *   controls DNS under that suffix decides what they resolve to. So a wildcard only lets the name
 *   through the name checks; every address it resolves to is still checked like any other, and a
 *   private, loopback, link-local or metadata address is refused unless an allowed range covers
 *   it. To reach internal addresses under a wildcard, allow their range as well
 *   (`['*.internal', '10.20.0.0/16']`).
 *
 * **Redirects** are followed by hand, and every hop is checked again. Credentials
 * (`Authorization`, `Cookie`, `Proxy-Authorization`) are dropped when a redirect leaves the
 * origin, as browsers do, so a redirect can't carry an API token to another site.
 *
 * **Ports (RFC-0042 N1):** a request reaches ports 80 and 443 only, unless `ports` lists others
 * (or is `'any'`). A target named by an exact allow-list host, or reached inside an allowed range
 * (a literal address in it, or a name whose every address is in it), keeps every port: it is a
 * deliberately allowed target (`billing.internal:8080`). Names matched only by a wildcard entry
 * stay on the list, because whoever controls DNS under the suffix chooses the target. Faked
 * requests run the check too, without resolving (so a name on another port needs an exact entry
 * or `ports` there).
 *
 * **One deadline (RFC-0042 N1):** `timeoutMs` bounds the whole exchange: name resolution, every
 * connect attempt, TLS, every redirect and the body. A resolver that never answers ends in
 * `timeout`; an abandoned `'system'` lookup is left to finish in the background (the OS resolver
 * can't be cancelled) without holding the request. `resolver: 'dns'` asks DNS servers directly
 * (c-ares, no hosts file, one try per query, cancelled at the deadline), the safer choice for URLs
 * users supply.
 *
 * **Fallback across checked addresses (RFC-0042 N1):** after every address has passed the checks,
 * the client connects to them in RFC 8305 order (families interleaved, at most four attempts) and
 * moves on **only** when the TCP connection itself fails, before any request byte is written. It
 * never resolves again between attempts, so no unchecked address can slip in; a TLS or HTTP
 * failure is final, and a connection that drops after the request was written is never retried
 * (a POST is never sent twice).
 *
 * **Messages never describe a network:** every `HttpClientError` message names the URL's host and
 * the reason; resolved addresses and socket errors are only in `cause`, because add-ons store and
 * show these messages (delivery logs, admin screens).
 *
 * @module
 */
import { Resolver as CaresResolver, lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { BootError } from '../foundation/boot-error.ts'
import { hasControlCharacter } from './control-characters.ts'
import {
  blockedReason,
  type Cidr,
  formatIp,
  inCidr,
  type ParsedIp,
  parseCidr,
  parseIp,
} from './ip.ts'
import { parseJsonSafely } from './safe-json.ts'

/**
 * Resolves a host name to addresses for a guarded request. It receives the request's deadline as
 * an `AbortSignal` (aborted when the time is up) and should stop when it fires; whether it does or
 * not, the client stops waiting at the deadline. Tests and custom resolvers pass one as
 * `resolver`.
 *
 * @example
 * const resolver: DnsResolver = async (_host, signal) => {
 *   signal.throwIfAborted()
 *   return ['93.184.216.34']
 * }
 */
export type DnsResolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>

/**
 * How host names are resolved for a guarded request:
 * - `'system'` (default): the OS resolver (hosts file, mDNS), raced against the deadline;
 * - `'dns'`: DNS servers only (c-ares), A and AAAA in parallel, one try per query, cancelled at
 *   the deadline. Recommended for URLs that users supply: no hosts-file names, and no use of the
 *   process's shared worker pool (which the OS resolver ties up while it waits);
 * - a {@link DnsResolver} function: tests and custom resolvers.
 *
 * @example
 * await safeFetch(userUrl, { resolver: 'dns' })
 */
export type ResolverSetting = 'system' | 'dns' | DnsResolver

/**
 * The resolver function type of 0.6 and earlier.
 *
 * @deprecated Use {@link DnsResolver} (it also receives the deadline's `AbortSignal`). A function
 *   of this shape is still accepted, and is raced against the deadline like `'system'`.
 *
 * @example
 * const resolver: Resolver = async () => ['93.184.216.34']
 */
export type Resolver = DnsResolver

/**
 * The ports a request may reach: a list, or `'any'` to switch the port check off.
 *
 * @example
 * const ports: PortSetting = [443, 8443]
 */
export type PortSetting = readonly number[] | 'any'

/** The ports reached by default: plain HTTP and HTTPS. */
export const DEFAULT_PORTS: readonly number[] = Object.freeze([80, 443])

/** Connect attempts per request, across the checked addresses (RFC-0042 §2.2). */
const MAX_CONNECT_ATTEMPTS = 4

/**
 * What a request may reach despite the SSRF guard: CIDR ranges and host names (exact, or
 * `*.example.com` for subdomains). Empty by default.
 *
 * Exact host names and ranges skip the address checks for what they name. A wildcard host only
 * passes the name checks: the addresses it resolves to are still checked, and an internal one is
 * refused unless a range in the same list covers it (see the module docs for why).
 *
 * @example
 * const allow: AllowList = parseAllowList(['10.20.0.0/16', 'billing.internal', '*.svc.internal'])
 */
export interface AllowList {
  readonly ranges: readonly Cidr[]
  readonly hosts: readonly string[]
}

/** Nothing allowed beyond public addresses. */
export const ALLOW_NOTHING: AllowList = Object.freeze({ ranges: [], hosts: [] })

const HOST =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Check an allow list: each entry is a CIDR range, an address, a host name or `*.domain`.
 * Throws a `BootError` (`invalid_http_allow`) naming every bad entry (`*` alone is refused: it
 * would switch the guard off). A `*.domain` entry still has its resolved addresses checked; see
 * {@link AllowList}.
 *
 * @example
 * parseAllowList(['10.0.0.0/8', 'internal.example.com'])
 */
export function parseAllowList(entries: readonly string[]): AllowList {
  const ranges: Cidr[] = []
  const hosts: string[] = []
  const bad: string[] = []
  for (const entry of entries) {
    const text = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    const cidr = parseCidr(text)
    if (cidr !== undefined) ranges.push(cidr)
    else if (HOST.test(text)) hosts.push(text)
    else bad.push(`"${String(entry)}"`)
  }
  if (bad.length > 0)
    throw new BootError(
      'invalid_http_allow',
      `allow(): ${bad.join(', ')} ${bad.length === 1 ? 'is not' : 'are not'} a CIDR range or host name.`,
      'List internal services by address range (10.20.0.0/16) or exact host name; "*" alone is never allowed.',
    )
  return Object.freeze({ ranges, hosts })
}

/**
 * Options for {@link safeFetch}.
 *
 * @example
 * await safeFetch(url, { timeoutMs: 5000, maxBytes: 1024 * 1024 })
 */
export interface SafeFetchOptions {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array
  /** The whole exchange, every redirect included. Default 10 s. */
  readonly timeoutMs?: number
  /** The largest response body read. Default 5 MiB. */
  readonly maxBytes?: number
  /** Default 3; each hop is checked like the first. */
  readonly maxRedirects?: number
  /** How host names are resolved. Default `'system'` (see {@link ResolverSetting}). */
  readonly resolver?: ResolverSetting
  /**
   * Ports the request may reach. Default `[80, 443]`; `'any'` turns the check off. Targets named
   * by an exact allow-list host or by an address inside an allowed range keep every port.
   */
  readonly ports?: PortSetting
  /**
   * Ranges and hosts you deliberately allow (an internal service). Empty by default. Exact hosts
   * and ranges skip the address checks; `*.domain` entries keep them (see {@link AllowList}).
   */
  readonly allow?: AllowList | readonly string[]
}

/**
 * A response, already read (bounded by `maxBytes`).
 *
 * @example
 * const response = await safeFetch('https://example.com/feed.json')
 * if (response.ok) use(response.json())
 */
export interface SafeResponse {
  readonly status: number
  /** `true` for a 2xx status. */
  readonly ok: boolean
  readonly headers: Headers
  /** The final URL after redirects. */
  readonly url: string
  readonly body: Buffer
  /** The body as UTF-8 text. */
  text(): string
  /** The body as JSON, parsed with the prototype-pollution guard and limits. `unknown`: validate it. */
  json(): unknown
}

/**
 * Why a request failed (lowercase snake_case, CONSISTENCY #68).
 *
 * @example
 * const code: HttpClientErrorCode = 'ssrf_blocked'
 */
export type HttpClientErrorCode =
  | 'ssrf_blocked'
  | 'invalid_url'
  | 'invalid_header'
  | 'timeout'
  | 'response_too_large'
  | 'too_many_redirects'
  | 'dns_failed'
  | 'connection_failed'
  | 'stray_request'
  | 'port_not_allowed'

/**
 * Options for an {@link HttpClientError}: the `cause` (addresses and socket errors live there,
 * never in the message) and the response status when one arrived.
 *
 * @example
 * new HttpClientError('response_too_large', 'Too large.', { status: 200 })
 */
export interface HttpClientErrorOptions extends ErrorOptions {
  readonly status?: number
}

/**
 * Thrown by {@link safeFetch} and the `HttpClient`. `ssrf_blocked`, `port_not_allowed`,
 * `invalid_url`, `invalid_header` and `stray_request` mean nothing was sent at all. Not a
 * client-facing error: left uncaught it becomes a plain 500. The message names the URL's host and
 * the reason only; resolved addresses and the underlying socket error are in `cause`.
 *
 * @example
 * try { await safeFetch(url) } catch (error) { if (error instanceof HttpClientError && error.code === 'ssrf_blocked') … }
 */
export class HttpClientError extends Error {
  readonly code: HttpClientErrorCode
  /**
   * The response status, when headers arrived before the failure (`response_too_large`), so a
   * large `2xx` can still count as delivered.
   */
  readonly status?: number

  constructor(code: HttpClientErrorCode, message: string, options?: HttpClientErrorOptions) {
    super(message, options)
    this.name = 'HttpClientError'
    this.code = code
    if (options?.status !== undefined) this.status = options.status
  }
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const BODY_HEADERS = ['content-type', 'content-length']
/**
 * The only request headers a redirect to another origin keeps. Everything else (credentials, API
 * keys, signatures, custom headers) was meant for the origin the caller named, not wherever it
 * redirects to.
 */
const CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'pragma',
  'user-agent',
])
/**
 * Headers that describe the connection or the message framing. Node sets them itself from the URL
 * and the body; a caller-supplied value could make the server read the message differently.
 */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
/** The bounds `safeFetch` and the `HttpClient` accept for their numeric options. */
export const MAX_TIMEOUT_MS: number = 10 * 60 * 1000
export const MAX_RESPONSE_BYTES: number = 1024 * 1024 * 1024
export const MAX_REDIRECTS: number = 20
/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i

/**
 * Parse and check a target URL: http or https only, no credentials. Throws `invalid_url`.
 *
 * @example
 * parseFetchTarget('https://example.com/feed') // URL
 */
export function parseFetchTarget(target: string | URL): URL {
  const text = typeof target === 'string' ? target : target.href
  if (!URL.canParse(text)) throw new HttpClientError('invalid_url', 'The URL could not be parsed.')
  const url = new URL(text)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new HttpClientError(
      'invalid_url',
      `Only http and https URLs are fetched (got ${url.protocol}).`,
    )
  if (url.username !== '' || url.password !== '')
    throw new HttpClientError('invalid_url', 'URLs with credentials are not fetched.')
  return url
}

/**
 * The checks that need no DNS: a literal address in a blocked range, or a `localhost` name.
 * Returns the literal address (or `undefined` for a name). Used by the fakes too, so a test
 * still sees `ssrf_blocked` for `http://169.254.169.254/`.
 *
 * @example
 * checkLiteralTarget(new URL('http://127.0.0.1/'), ALLOW_NOTHING) // throws ssrf_blocked
 */
export function checkLiteralTarget(url: URL, allow: AllowList): ParsedIp | undefined {
  const host = url.hostname
  const literal = parseIp(host)
  if (literal === undefined) {
    if ((host === 'localhost' || host.endsWith('.localhost')) && !loopbackNameAllowed(host, allow))
      throw new HttpClientError('ssrf_blocked', `${host} is a loopback name.`)
    return undefined
  }
  checkAddress(host, literal, allow)
  return literal
}

/**
 * Check a ports setting: `'any'`, or a non-empty list of whole numbers from 1 to 65535. Throws a
 * `BootError` (`invalid_http_option`) that says what to pass.
 *
 * @example
 * parsePorts([443, 8443]) // [443, 8443]
 */
export function parsePorts(value: unknown): PortSetting {
  if (value === 'any') return 'any'
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((port) => Number.isInteger(port) && port >= 1 && port <= 65_535)
  )
    return Object.freeze([...(value as readonly number[])])
  throw new BootError(
    'invalid_http_option',
    `ports must be 'any' or a non-empty list of port numbers from 1 to 65535 (got ${describeValue(value)}).`,
    "Pass the ports the request may reach, for example [443, 8443], or 'any' to switch the check off.",
  )
}

/**
 * The port check (RFC-0042 §2.3). A request may use a port in `ports`; a target named by an exact
 * allow-list host, a literal address inside an allowed range, or a name whose **every** resolved
 * address lies inside an allowed range, keeps every port (each is a deliberately allowed target).
 * Names matched only by a wildcard entry get no exemption: whoever controls DNS under the suffix
 * chooses the target. Throws `port_not_allowed`.
 *
 * Without `addresses` (before resolving, and always for faked requests, which never resolve) a
 * name on another port is refused unless an exact entry names it: stricter, never looser, than
 * after resolving.
 *
 * @example
 * checkTargetPort(new URL('https://example.com:8443/'), ALLOW_NOTHING, [80, 443]) // throws
 */
export function checkTargetPort(
  url: URL,
  allow: AllowList,
  ports: PortSetting,
  addresses?: readonly ParsedIp[],
): void {
  if (portExempt(url, allow, ports)) return
  if (
    addresses !== undefined &&
    addresses.length > 0 &&
    addresses.every((ip) => allow.ranges.some((range) => inCidr(ip, range)))
  )
    return
  const port = targetPort(url)
  throw new HttpClientError(
    'port_not_allowed',
    `${url.hostname} on port ${port} is not reached: only ports ${ports === 'any' ? 'any' : ports.join(', ')} are allowed. Pass ports (or allow the exact host) to reach it.`,
  )
}

/** The port the URL connects to (the scheme's default when none is written). */
function targetPort(url: URL): number {
  return url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
}

/** The answers that need no DNS: an allowed port, an exact host, or a literal inside a range. */
function portExempt(url: URL, allow: AllowList, ports: PortSetting): boolean {
  if (ports === 'any' || ports.includes(targetPort(url))) return true
  if (exactHostAllowed(url.hostname, allow)) return true
  const literal = parseIp(url.hostname)
  return literal !== undefined && allow.ranges.some((range) => inCidr(literal, range))
}

/**
 * Options for {@link checkFetchTarget}: the parts of {@link SafeFetchOptions} that decide whether
 * a URL may be reached.
 *
 * @example
 * await checkFetchTarget(url, { resolver: 'dns', timeoutMs: 3_000 })
 */
export type CheckTargetOptions = Pick<
  SafeFetchOptions,
  'allow' | 'ports' | 'resolver' | 'timeoutMs'
>

/**
 * Check a URL the way a request would (scheme, credentials, port, host name, every resolved
 * address), without sending anything. Resolves, or throws {@link HttpClientError}:
 * `invalid_url`, `ssrf_blocked`, `port_not_allowed`, `dns_failed` or `timeout`.
 *
 * **Advisory:** DNS can change between this check and a later request, so every request checks
 * again. Use it to refuse a URL when it is saved (a webhook endpoint), never instead of the
 * request's own checks.
 *
 * @example
 * await checkFetchTarget(form.url, { resolver: 'dns' }) // throws for http://10.0.0.5/ or :22
 */
export async function checkFetchTarget(
  target: string | URL,
  options: CheckTargetOptions = {},
): Promise<void> {
  const allow = allowListOf(options.allow)
  const ports = options.ports === undefined ? DEFAULT_PORTS : parsePorts(options.ports)
  const timeoutMs = boundedOption('timeoutMs', options.timeoutMs ?? 10_000, 1, MAX_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs
  await vetTarget(parseFetchTarget(target), {
    allow,
    ports,
    resolver: options.resolver ?? 'system',
    deadline,
  })
}

/**
 * Fetch a URL with the SSRF guard, a port list, one deadline and a size cap. Throws
 * {@link HttpClientError}.
 *
 * @example
 * const response = await safeFetch('https://example.com/webhook', { method: 'POST', body: JSON.stringify(event) })
 */
export async function safeFetch(
  target: string | URL,
  options: SafeFetchOptions = {},
): Promise<SafeResponse> {
  const allow = allowListOf(options.allow)
  const ports = options.ports === undefined ? DEFAULT_PORTS : parsePorts(options.ports)
  const resolver = options.resolver ?? 'system'
  const headers = checkedHeaders(options.headers ?? {})
  const timeoutMs = boundedOption('timeoutMs', options.timeoutMs ?? 10_000, 1, MAX_TIMEOUT_MS)
  const maxBytes = boundedOption(
    'maxBytes',
    options.maxBytes ?? 5 * 1024 * 1024,
    1,
    MAX_RESPONSE_BYTES,
  )
  const maxRedirects = boundedOption('maxRedirects', options.maxRedirects ?? 3, 0, MAX_REDIRECTS)
  const deadline = Date.now() + timeoutMs
  let url = parseFetchTarget(target)
  let method = (options.method ?? 'GET').toUpperCase()
  let body = options.body
  for (let hop = 0; ; hop++) {
    const addresses = await vetTarget(url, { allow, ports, resolver, deadline })
    const response = await send(url, addresses, {
      method,
      headers,
      body,
      deadline,
      maxBytes,
    })
    const next = response.headers.get('location')
    if (!REDIRECTS.has(response.status) || next === null) return response
    if (hop >= maxRedirects)
      throw new HttpClientError('too_many_redirects', `More than ${maxRedirects} redirects.`)
    const nextUrl = parseFetchTarget(URL.canParse(next, url) ? new URL(next, url) : next)
    if (nextUrl.origin !== url.origin) {
      // 307/308 would resend the body to the other origin: hand the redirect back instead, so the
      // caller decides whether that origin should get it.
      if ((response.status === 307 || response.status === 308) && body !== undefined)
        return response
      for (const name of Object.keys(headers))
        if (!CROSS_ORIGIN_HEADERS.has(name)) delete headers[name]
    }
    url = nextUrl
    // 303 (and, as browsers do, 301/302 after POST) continues as a GET without a body.
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      method = 'GET'
      body = undefined
      for (const name of BODY_HEADERS) delete headers[name]
    }
  }
}

function allowListOf(allow: SafeFetchOptions['allow']): AllowList {
  return isAllowList(allow) ? allow : parseAllowList(allow ?? [])
}

function isAllowList(value: SafeFetchOptions['allow']): value is AllowList {
  return value !== undefined && !Array.isArray(value)
}

/**
 * Lower-cased copies of the headers, refusing names and values that could split a request, and
 * the connection and framing headers Node sets itself.
 */
function checkedHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name) || typeof value !== 'string' || hasControlCharacter(value))
      throw new HttpClientError(
        'invalid_header',
        `The header "${name.slice(0, 64)}" has an invalid name or a control character (such as a line break) in its value.`,
      )
    const lower = name.toLowerCase()
    if (CONNECTION_HEADERS.has(lower))
      throw new HttpClientError(
        'invalid_header',
        `The header "${lower}" is set by the client from the URL and the body; leave it out.`,
      )
    out[lower] = value
  }
  return out
}

/**
 * A numeric option, checked: a whole number from `min` to `max`. `NaN`, `Infinity` or a fraction
 * would otherwise turn a cap into no cap (every comparison with `NaN` is false). Shared by
 * `safeFetch` and the `HttpClient`, so both refuse the same values.
 *
 * @throws {@link BootError} `invalid_http_option`, naming the option and the range.
 * @example
 * boundedOption('maxRedirects', 3, 0, MAX_REDIRECTS) // 3
 */
export function boundedOption(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new BootError(
      'invalid_http_option',
      `${name} must be a whole number from ${min} to ${max} (got ${String(value)}).`,
      `Pass a value in range as ${name}.`,
    )
  return value
}

/** `'system'`: the OS resolver, every address in the OS's order. Can't be cancelled. */
async function systemResolver(hostname: string): Promise<readonly string[]> {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)
}

/**
 * A `'dns'` resolver: DNS servers only (c-ares; never the hosts file), A and AAAA in parallel, one
 * try per query, cancelled when the signal aborts. `servers` is for tests (a local stub); by
 * default the system's configured DNS servers are asked. Internal: the public setting is `'dns'`.
 *
 * @example
 * const resolve = dnsServerResolver(['127.0.0.1:5353'])
 */
export function dnsServerResolver(servers?: readonly string[]): DnsResolver {
  return async (hostname, signal) => {
    signal.throwIfAborted()
    // `timeout` is c-ares' per-query timeout; the request's deadline cancels earlier when shorter.
    const resolver = new CaresResolver({ timeout: 5_000, tries: 1 })
    if (servers !== undefined) resolver.setServers([...servers])
    const cancel = (): void => resolver.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      // IPv6 first (RFC 8305 §3): the interleaving in vetTarget alternates from here.
      const [v6, v4] = await Promise.allSettled([
        resolver.resolve6(hostname),
        resolver.resolve4(hostname),
      ])
      const addresses = [
        ...(v6.status === 'fulfilled' ? v6.value : []),
        ...(v4.status === 'fulfilled' ? v4.value : []),
      ]
      if (addresses.length > 0) return addresses
      const failure =
        v6.status === 'rejected' ? v6.reason : v4.status === 'rejected' ? v4.reason : undefined
      throw failure instanceof Error ? failure : new Error(`no A or AAAA records for ${hostname}`)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}

const DNS_RESOLVER: DnsResolver = dnsServerResolver()

/**
 * Resolve `host` within the deadline. Every resolver, built in or a function, is raced against
 * the deadline: at the deadline the signal aborts and the request fails with `timeout`, whether or
 * not the resolver stops. A late answer or failure of an abandoned resolver is ignored.
 */
function resolveWithin(
  host: string,
  setting: ResolverSetting,
  deadline: number,
): Promise<readonly string[]> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(timeoutError(host))
  const resolve: DnsResolver =
    setting === 'system'
      ? systemResolver
      : setting === 'dns'
        ? DNS_RESOLVER
        : typeof setting === 'function'
          ? setting
          : unknownResolver(setting)
  const controller = new AbortController()
  return new Promise<readonly string[]>((settle, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      controller.abort()
      reject(timeoutError(host))
    }, remaining)
    const finish = (run: () => void): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      run()
    }
    let work: Promise<readonly string[]>
    try {
      work = Promise.resolve(resolve(host, controller.signal))
    } catch (error) {
      work = Promise.reject(error)
    }
    work.then(
      (addresses) => finish(() => settle(addresses)),
      (error: unknown) =>
        finish(() =>
          reject(
            new HttpClientError('dns_failed', `${host} could not be resolved.`, { cause: error }),
          ),
        ),
    )
  })
}

/** Fail closed on a resolver setting this version doesn't know (a typo in plain JavaScript). */
function unknownResolver(setting: unknown): never {
  throw new BootError(
    'invalid_http_option',
    `resolver must be 'system', 'dns' or a function (got ${describeValue(setting)}).`,
    "Use resolver: 'dns' for URLs that users supply, or leave it out for the OS resolver.",
  )
}

function timeoutError(host: string): HttpClientError {
  return new HttpClientError('timeout', `The request to ${host} timed out.`)
}

/** Whether an entry (exact or `*.domain`) names the host. Used for the name checks only. */
function hostAllowed(host: string, allow: AllowList): boolean {
  return allow.hosts.some((pattern) =>
    pattern.startsWith('*.')
      ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
      : host === pattern,
  )
}

const LOOPBACK = ['127.0.0.1', '::1'].flatMap((text) => parseIp(text) ?? [])

/**
 * Whether a `localhost` name may be used. An exact entry allows it. A `*.localhost` entry allows
 * it only when an allowed range also covers the loopback address it stands for, the same answer
 * the address checks give after resolving, so faked requests (which never resolve) agree with
 * real ones.
 */
function loopbackNameAllowed(host: string, allow: AllowList): boolean {
  if (exactHostAllowed(host, allow)) return true
  return (
    hostAllowed(host, allow) &&
    LOOPBACK.some((ip) => allow.ranges.some((range) => inCidr(ip, range)))
  )
}

/**
 * Whether an exact (non-wildcard) entry names the host. Only these skip the address checks: a
 * wildcard covers names nobody listed, whose DNS answers the app does not control.
 */
function exactHostAllowed(host: string, allow: AllowList): boolean {
  return allow.hosts.some((pattern) => !pattern.startsWith('*.') && host === pattern)
}

function checkAddress(host: string, ip: ParsedIp, allow: AllowList): void {
  if (allow.ranges.some((range) => inCidr(ip, range))) return
  const reason = blockedReason(ip)
  if (reason !== undefined)
    // The address itself goes in `cause` only: messages are stored and shown by add-ons.
    throw new HttpClientError(
      'ssrf_blocked',
      `${host} resolves to a ${reason} address, which this client never connects to.`,
      { cause: new Error(`${host} → ${formatIp(ip)} (${reason})`) },
    )
}

/** What {@link vetTarget} needs: the request's allow list, ports, resolver and deadline. */
interface VetContext {
  readonly allow: AllowList
  readonly ports: PortSetting
  readonly resolver: ResolverSetting
  readonly deadline: number
}

/**
 * Every check before a socket is opened, in one order shared by requests and
 * {@link checkFetchTarget} (so the two agree): the literal-address and loopback-name checks, one
 * resolution within the deadline, **every** address, then the port. Returns the checked
 * addresses in connect order (families interleaved, RFC 8305 §4), at most four. Literal
 * addresses arrive already normalised by the URL parser.
 */
async function vetTarget(url: URL, context: VetContext): Promise<readonly ParsedIp[]> {
  // The address checks come first (an internal target is the graver refusal and names its
  // reason); the port check is last, with the addresses, and still before any socket is opened.
  const host = url.hostname
  const literal = checkLiteralTarget(url, context.allow)
  if (literal !== undefined) {
    checkTargetPort(url, context.allow, context.ports, [literal])
    return [literal]
  }
  const resolved = await resolveWithin(host, context.resolver, context.deadline)
  const addresses: ParsedIp[] = []
  for (const entry of Array.isArray(resolved) ? resolved : []) {
    const ip = typeof entry === 'string' ? parseIp(entry) : undefined
    if (ip === undefined)
      throw new HttpClientError('dns_failed', `${host} did not resolve to valid addresses.`)
    addresses.push(ip)
  }
  if (addresses.length === 0) throw new HttpClientError('dns_failed', `${host} did not resolve.`)
  // An exactly allowed host name is trusted for whatever it resolves to. Every other name,
  // including one matched only by a `*.domain` entry, has each address checked (allowed ranges
  // still pass inside checkAddress). One bad address blocks the name.
  if (!exactHostAllowed(host, context.allow))
    for (const ip of addresses) checkAddress(host, ip, context.allow)
  checkTargetPort(url, context.allow, context.ports, addresses)
  return interleaveFamilies(addresses).slice(0, MAX_CONNECT_ATTEMPTS)
}

/**
 * RFC 8305 §4 ordering: keep the resolver's order within each family, starting with the family of
 * the first address, and alternate families. Duplicates are dropped. Exported for the tests.
 *
 * @example
 * interleaveFamilies([v6a, v6b, v4a]) // [v6a, v4a, v6b]
 */
export function interleaveFamilies(addresses: readonly ParsedIp[]): ParsedIp[] {
  const seen = new Set<string>()
  const unique = addresses.filter((ip) => {
    const key = `${ip.version}:${ip.value}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const first = unique[0]?.version ?? 6
  const primary = unique.filter((ip) => ip.version === first)
  const secondary = unique.filter((ip) => ip.version !== first)
  const ordered: ParsedIp[] = []
  for (let index = 0; index < Math.max(primary.length, secondary.length); index++) {
    const a = primary[index]
    const b = secondary[index]
    if (a !== undefined) ordered.push(a)
    if (b !== undefined) ordered.push(b)
  }
  return ordered
}

interface SendOptions {
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | Uint8Array | undefined
  readonly deadline: number
  readonly maxBytes: number
}

/** How one connect attempt ended. */
type Attempt =
  | { readonly kind: 'response'; readonly response: SafeResponse }
  /** The TCP connection failed before any byte was written: the next address may be tried. */
  | { readonly kind: 'connect_failed'; readonly error: unknown }
  /** Final: TLS, HTTP, the deadline, the size cap, or a failure after the request was written. */
  | { readonly kind: 'failed'; readonly error: HttpClientError }

/**
 * Send to the checked addresses in order, moving on only when an attempt's TCP connection fails
 * (refused, unreachable, or its slice of the deadline passes) before anything was written. Never
 * resolves again, so only checked addresses are ever tried.
 */
async function send(
  url: URL,
  addresses: readonly ParsedIp[],
  options: SendOptions,
): Promise<SafeResponse> {
  let lastError: unknown
  for (let index = 0; index < addresses.length; index++) {
    const address = addresses[index]
    if (address === undefined) break
    const remaining = options.deadline - Date.now()
    if (remaining <= 0) throw timeoutError(url.hostname)
    const left = addresses.length - index
    // Each remaining address gets an equal slice of what's left to connect in; the last one gets
    // everything. Once connected, only the overall deadline applies.
    const connectWithinMs = left > 1 ? Math.max(1, Math.floor(remaining / left)) : remaining
    const outcome = await attempt(url, address, options, remaining, connectWithinMs)
    if (outcome.kind === 'response') return outcome.response
    if (outcome.kind === 'failed') throw outcome.error
    lastError = outcome.error
  }
  throw new HttpClientError(
    'connection_failed',
    `The connection to ${url.hostname} failed (${errorCode(lastError) ?? 'no checked address answered'}).`,
    { cause: lastError },
  )
}

/** One request to one pinned address, with the deadline and the byte cap enforced. */
function attempt(
  url: URL,
  address: ParsedIp,
  options: SendOptions,
  remaining: number,
  connectWithinMs: number,
): Promise<Attempt> {
  const pinned = formatIp(address)
  const family = address.version
  const host = url.hostname
  // Whatever name the socket layer asks for, it gets the address we checked.
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all === true) callback(null, [{ address: pinned, family }])
    else callback(null, pinned, family)
  }
  const requester = url.protocol === 'https:' ? httpsRequest : httpRequest
  const headers: Record<string, string> = { ...options.headers }
  if (options.body !== undefined)
    headers['content-length'] = String(Buffer.byteLength(options.body))
  return new Promise<Attempt>((resolve) => {
    let settled = false
    let connected = false
    let timedOut = false
    const settle = (outcome: Attempt): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(connectTimer)
      resolve(outcome)
    }
    const fail = (error: HttpClientError): void => settle({ kind: 'failed', error })
    const failed = (error: Error): void => {
      if (timedOut) fail(timeoutError(host))
      else if (!connected) settle({ kind: 'connect_failed', error })
      else
        fail(
          new HttpClientError(
            'connection_failed',
            `The connection to ${host} failed (${errorCode(error) ?? 'closed early'}).`,
            { cause: error },
          ),
        )
    }
    const tooLarge = (status: number | undefined): HttpClientError =>
      new HttpClientError(
        'response_too_large',
        `The response from ${host} is larger than ${options.maxBytes} bytes.`,
        status === undefined ? undefined : { status },
      )
    const request = requester(
      url,
      {
        method: options.method,
        headers,
        lookup,
        agent: false,
        ...(url.protocol === 'https:' && parseIp(url.hostname) === undefined
          ? { servername: url.hostname }
          : {}),
      },
      (response: IncomingMessage) => {
        if (Number(response.headers['content-length'] ?? '0') > options.maxBytes) {
          fail(tooLarge(response.statusCode))
          request.destroy()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          if (settled) return
          size += chunk.length
          if (size > options.maxBytes) {
            fail(tooLarge(response.statusCode))
            request.destroy()
            return
          }
          chunks.push(chunk)
        })
        response.on('error', failed)
        response.on('end', () =>
          settle({ kind: 'response', response: responseOf(response, url, Buffer.concat(chunks)) }),
        )
        response.on('close', () =>
          failed(new Error('the connection closed before the response ended')),
        )
      },
    )
    request.on('socket', (socket) => {
      // TCP connected: from here on a failure is final (bytes may have been written).
      const onConnect = (): void => {
        connected = true
        clearTimeout(connectTimer)
      }
      if (socket.connecting) socket.once('connect', onConnect)
      else onConnect()
    })
    const timer = setTimeout(() => {
      timedOut = true
      fail(timeoutError(host))
      request.destroy()
    }, remaining)
    // This address's slice of the deadline to connect in; past it, the next address is tried.
    const connectTimer =
      connectWithinMs < remaining
        ? setTimeout(() => {
            if (connected) return
            settle({
              kind: 'connect_failed',
              error: new Error(`connect timed out after ${connectWithinMs} ms`),
            })
            request.destroy()
          }, connectWithinMs)
        : undefined
    request.on('error', failed)
    request.end(options.body)
  })
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** A short description of a bad option value, for error messages (never the whole value). */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 40))
  if (Array.isArray(value))
    return `[${value
      .slice(0, 5)
      .map((item) => String(item))
      .join(', ')}${value.length > 5 ? ', …' : ''}]`
  return String(value)
}

function responseOf(response: IncomingMessage, url: URL, body: Buffer): SafeResponse {
  const headers = new Headers()
  for (const [name, value] of Object.entries(response.headers)) {
    if (typeof value === 'string') headers.set(name, value)
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item)
  }
  return bufferedResponse(response.statusCode ?? 0, headers, url.href, body)
}

/**
 * Build a {@link SafeResponse} from parts (what the fakes return too).
 *
 * @example
 * bufferedResponse(200, new Headers(), 'https://example.com/', Buffer.from('{}')).json() // {}
 */
export function bufferedResponse(
  status: number,
  headers: Headers,
  url: string,
  body: Buffer,
): SafeResponse {
  return Object.freeze({
    status,
    ok: status >= 200 && status < 300,
    headers,
    url,
    body,
    text: () => body.toString('utf8'),
    json: () => parseJsonSafely(body.toString('utf8')),
  })
}
