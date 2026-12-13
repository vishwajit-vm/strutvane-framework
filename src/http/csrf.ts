/**
 * CSRF protection for every unsafe request, on by default (blueprint §5.2; ported from spike 12).
 *
 * CSRF only matters when the browser attaches the credential by itself, which means the session
 * cookie. So the rule is: every POST, PUT, PATCH or DELETE that carries the session cookie must
 * prove it comes from the app's own pages, with **both**:
 *
 * 1. a valid token in `X-XSRF-TOKEN` / `X-CSRF-TOKEN`, or in a urlencoded form's `_token` field
 *    (security model: CSRF tokens for every unsafe method; blueprint §5.2: "a plain form post
 *    without a token is rejected"). A same-origin `Origin` or `Sec-Fetch-Site` is not enough on
 *    its own: any other page on the same origin sends them too;
 * 2. no browser signal that it comes from elsewhere: an `Origin` header that is present must be
 *    the app's own (`APP_URL`, or the request's allowlisted host) or a configured trusted origin
 *    (`csrf.origins`), the same origins the auth endpoints accept; without an `Origin`,
 *    `Sec-Fetch-Site: cross-site` or `same-site` (a sibling subdomain) is refused. Either is
 *    refused even with a valid token.
 *
 * Otherwise the answer is 419 with problem code `csrf_token_mismatch` (CONSISTENCY #30).
 *
 * **The token** is an HMAC of the session cookie's value under the keyring's `csrf` subkey
 * (`keyring.derive('csrf')`, CONSISTENCY #66: HKDF-SHA256 of `APP_KEY`). Tokens made with a key in
 * `APP_PREVIOUS_KEYS` are still accepted (`deriveAll`), so `key:rotate` never makes open forms
 * fail; the `XSRF-TOKEN` cookie is reissued with the current key on the next response. The framework hands it to front-end code in the `XSRF-TOKEN` cookie
 * (readable by scripts, `SameSite=Lax`; CONSISTENCY #17), refreshed whenever the session cookie
 * changes, so `@strutvane/ui` and the generated client can echo it in `X-XSRF-TOKEN`. A page on
 * another site can neither read that cookie nor compute the HMAC.
 *
 * **Bearer tokens** skip the check, because browsers never attach them by themselves: a request
 * without the session cookie is not checked. A request that carries the session cookie *is*
 * checked even when it also sends `Authorization`: the framework cannot know which credential the
 * auth layer will accept, and a junk bearer next to the cookie must not switch the check off.
 *
 * **The session cookie's name** comes from one source (`session-cookie.ts`, CONSISTENCY #105),
 * and both spellings (`strutvane_session`, `__Host-strutvane_session`) count, so a renamed or
 * prefixed cookie can never make the check skip.
 *
 * `Referer` is never used: it is often stripped, and a same-site page can shape it. The HTTP
 * method is the real one: no `X-HTTP-Method-Override` or `_method` field turns a POST into a GET.
 *
 * @module
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import { StrutvaneError } from '../core/index.ts'
import { Keyring, parseAppKey } from '../security/keyring.ts'
import { routerPath } from './router-path.ts'
import {
  cookieValues,
  type SessionCookie,
  sessionCookieValue,
  XSRF_COOKIE,
} from './session-cookie.ts'

/** The problem code of a refused request (CONSISTENCY #30). */
export const CSRF_ERROR_CODE = 'csrf_token_mismatch'

/** Methods that never change state, so they are never checked. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE'])

/** Forms are small; a `_token` lookup never buffers more than this. */
const FORM_TOKEN_READ_LIMIT = 64 * 1024

/**
 * CSRF options. An app sets them in `config/session.ts` `csrf` or with
 * `withMiddleware((m) => m.validateCsrfTokens({ … }))` in `bootstrap/app.ts`; both are honoured
 * and merged (the application read only the second before 0.5.1). The older runtime takes them as
 * `createHttpApp({ csrf })`. Every entry is checked at boot by {@link csrfOptionProblems}.
 *
 * @example
 * const csrf: CsrfOptions = { except: ['webhooks/*', 'oauth/callback'], origins: ['https://admin.example.com'] }
 */
export interface CsrfOptions {
  /**
   * Paths that are never checked, for callbacks a third party posts to (OAuth, payment
   * providers). Laravel's format: no leading slash needed, `*` matches anything (slashes
   * included), matched against the whole path as the router decodes it (`api/v1/payments/webhook`).
   */
  readonly except?: readonly string[]
  /** Extra origins (`scheme://host[:port]`) trusted like the app's own. Never `null` or `*`. */
  readonly origins?: readonly string[]
}

/** The checked settings {@link csrfProtection} runs with. */
export interface ResolvedCsrf {
  /** Normalised `except` patterns (no leading slash). */
  readonly except: readonly string[]
  /** The app's origin (when `APP_URL` is set) and the extra trusted origins, normalised. */
  readonly origins: readonly string[]
  /** The 32-byte key new tokens are made with: the keyring's current `csrf` subkey. */
  readonly key: Buffer
  /** Every key a token is accepted under, current first (previous keys after `key:rotate`). */
  readonly keys: readonly Buffer[]
  readonly cookie: SessionCookie
}

/**
 * Validate the options and derive the token keys through the keyring. Throws a `TypeError`
 * listing every bad pattern or origin, so a typo fails at boot instead of silently trusting (or
 * excepting) too much, and a `BootError` (`invalid_app_key`) for a short or malformed key.
 *
 * The keys come from `where.keyring` when the app already built one, else from `appKey` (plus
 * `previousKeys`, `APP_PREVIOUS_KEYS`). Without any key a random one is used for the life of the
 * process: tokens then stop matching after a restart (a reload fixes it), which is acceptable in
 * development and fails closed everywhere else.
 *
 * @example
 * resolveCsrf({ except: ['webhooks/*'] }, { appKey: env.APP_KEY, publicUrl, cookie })
 */
export function resolveCsrf(
  options: CsrfOptions,
  where: {
    readonly appKey: string | undefined
    /** `APP_PREVIOUS_KEYS` (comma-separated), accepted for tokens made before `key:rotate`. */
    readonly previousKeys?: string | undefined
    /** The app's keyring; wins over `appKey` when given. */
    readonly keyring?: Keyring | undefined
    readonly publicUrl: URL | undefined
    readonly cookie: SessionCookie
  },
): ResolvedCsrf {
  const problems = csrfOptionProblems(options)
  if (problems.length > 0) throw new TypeError(problems.join('\n'))
  const origins = where.publicUrl ? [where.publicUrl.origin] : []
  for (const origin of options.origins ?? []) {
    const normalised = exactOrigin(origin)
    if (normalised !== undefined) origins.push(normalised)
  }
  const keyring =
    where.keyring ??
    (where.appKey !== undefined && where.appKey !== ''
      ? Keyring.from(where.appKey, where.previousKeys ?? '')
      : new Keyring(parseAppKey(randomBytes(32).toString('base64url'))))
  const keys = keyring.deriveAll('csrf')
  return Object.freeze({
    except: (options.except ?? []).map((p) => p.replace(/^\/+/, '')),
    origins: [...new Set(origins)],
    key: keyring.derive('csrf'),
    keys,
    cookie: where.cookie,
  })
}

/**
 * Every bad `except` pattern and `origins` entry in `options`, one line each, named with `label`
 * (where the developer wrote them). The one rule for both places CSRF options come from
 * (`withMiddleware`'s `validateCsrfTokens()` and `config/session.ts` `csrf`), and the rule the
 * auth endpoints apply to their trusted origins: an origin is exactly `scheme://host[:port]` over
 * http or https, never `*`, `null`, a path, a query or credentials, because each of those means
 * something broader or narrower than the author wrote, and guessing would trust too much.
 *
 * @example
 * csrfOptionProblems({ origins: ['*'] })
 * // ['csrf.origins: "*" must be an exact origin such as https://admin.example.com (no path, no "*", never "null")']
 */
export function csrfOptionProblems(options: CsrfOptions, label = 'csrf'): string[] {
  const problems: string[] = []
  for (const pattern of options.except ?? []) {
    if (typeof pattern !== 'string' || pattern.trim() === '' || /\s/.test(pattern))
      problems.push(
        `${label}.except: "${String(pattern)}" is not a path pattern (e.g. "webhooks/*")`,
      )
  }
  for (const origin of options.origins ?? []) {
    if (exactOrigin(origin) === undefined)
      problems.push(
        `${label}.origins: "${String(origin)}" must be an exact origin such as https://admin.example.com (no path, no "*", never "null")`,
      )
  }
  return problems
}

/**
 * The CSRF token for a session cookie value: base64url HMAC-SHA256 under the derived key. Bound
 * to the session, so a token taken from another session is useless.
 *
 * @example
 * csrfToken(settings.key, sessionValue) // 'k1Yq…'
 */
export function csrfToken(key: Buffer, sessionValue: string): string {
  return createHmac('sha256', key).update(sessionValue).digest('base64url')
}

/**
 * The normalised origin of `value`, or `undefined` unless it is exactly `scheme://host[:port]`
 * over http or https.
 *
 * @example
 * exactOrigin('https://Admin.Example.com') // 'https://admin.example.com'
 * exactOrigin('https://example.com/path')  // undefined
 */
export function exactOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  // A path, query or credentials mean the author meant something narrower than an origin;
  // refuse rather than silently widen it to the whole origin.
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/' ||
    url.hostname.includes('*') ||
    /[?#]$/.test(value) ||
    !/^https?:\/\/[^/]+\/?$/i.test(value)
  )
    return undefined
  return url.origin
}

/**
 * Does a request path match a Laravel-style pattern? Leading slashes are ignored and `*`
 * matches any run of characters (slashes included).
 *
 * @example
 * matchesPathPattern('webhooks/*', '/webhooks/stripe') // true
 * matchesPathPattern('webhooks', '/webhooks/stripe')   // false
 */
export function matchesPathPattern(pattern: string, path: string): boolean {
  const source = pattern
    .replace(/^\/+/, '')
    .split('*')
    .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(path.replace(/^\/+/, ''))
}

/** Options for {@link csrfProtection} that depend on the request (scheme, own origin). */
export interface CsrfRequestInfo {
  /** The origin the client used to reach this app (`https://app.example.com`), when known. */
  readonly ownOrigin: (c: Context) => string | undefined
  /** `true` when the client connection is https (the `XSRF-TOKEN` cookie is then `Secure`). */
  readonly isHttps: (c: Context) => boolean
}

/**
 * What {@link verifyCsrf} needs to know about the request beyond its headers.
 *
 * @example
 * const where: CsrfVerifyInfo = { ownOrigin: 'https://app.example.com' }
 */
export interface CsrfVerifyInfo {
  /** The origin the client used to reach this app (`https://app.example.com`), when known. */
  readonly ownOrigin: string | undefined
  /** The path the router serves (`routerPath(request)`); computed from the request when omitted. */
  readonly path?: string
}

/**
 * The CSRF check itself, with no framework around it: `true` when the request may proceed (a
 * safe method, no session cookie, an excepted path, or a valid token from a page that no browser signal places on another site),
 * `false` when it must be refused with 419 `csrf_token_mismatch`. Both the Hono middleware below
 * and the application kernel's `csrf` middleware call it, so there is one implementation.
 *
 * @example
 * if (!(await verifyCsrf(request, settings, { ownOrigin }))) throw new StrutvaneError(CSRF_ERROR_CODE, { status: 419 })
 */
export async function verifyCsrf(
  request: Request,
  settings: ResolvedCsrf,
  info: CsrfVerifyInfo,
): Promise<boolean> {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return true
  const session = sessionCookieValue(request.headers.get('cookie'), settings.cookie)
  // No session cookie: the browser attached no credential by itself, so nothing can be forged.
  if (session === undefined) return true
  if (excepted(settings, info.path ?? routerPath(request))) return true
  // Two layers, both required: the browser's own signals must not say "another site", and the
  // request must carry the session's token. Headers alone never pass: a same-origin Origin or
  // `Sec-Fetch-Site: same-origin` also comes from any other page served on the same origin.
  if (foreignSignals(request.headers, settings, info.ownOrigin)) return false
  return validToken(request, settings, session)
}

/**
 * The CSRF middleware: checks unsafe requests that carry the session cookie, and keeps the
 * `XSRF-TOKEN` cookie in step with the session cookie on every response.
 *
 * @example
 * http.use('*', csrfProtection(resolveCsrf({}, { appKey, publicUrl, cookie }), info))
 */
export function csrfProtection(settings: ResolvedCsrf, info: CsrfRequestInfo): MiddlewareHandler {
  return async (c, next) => {
    const cookieHeader = c.req.header('cookie')
    const passes = await verifyCsrf(c.req.raw, settings, {
      ownOrigin: info.ownOrigin(c),
      path: routerPath(c.req.raw),
    })
    if (!passes) throw new StrutvaneError(CSRF_ERROR_CODE, { status: 419 })
    await next()
    const cookie = xsrfCookieFor(
      settings,
      cookieHeader,
      c.res.headers.getSetCookie(),
      info.isHttps(c),
    )
    if (cookie === undefined) return
    try {
      c.res.headers.append('set-cookie', cookie)
    } catch {
      // Immutable headers (a Response passed through untouched): the token cookie is issued on
      // the next response instead. Until then front ends keep the token they already hold.
    }
  }
}

/** Matched on the router's own path, so an exception covers exactly the routes it names. */
function excepted(settings: ResolvedCsrf, path: string): boolean {
  return settings.except.some((p) => matchesPathPattern(p, path))
}

/**
 * `true` when the browser itself says the request comes from somewhere else, which refuses it even
 * with a valid token:
 * - an `Origin` header that is not one the app trusts (its own, `APP_URL`, `csrf.origins`):
 *   another site, a sibling subdomain, another scheme or port, `null` (sandboxed frames,
 *   `data:` URLs) or a value that isn't an origin at all. This is the rule the auth endpoints
 *   apply to sign-in and sign-out, so every cookie-authenticated write follows one rule;
 * - without an `Origin`: `Sec-Fetch-Site: cross-site` or `same-site`.
 *
 * A trusted `Origin` clears the fetch-metadata signal (a configured admin origin on a sibling
 * subdomain is `same-site`). A request without these headers (an older browser, a non-browser
 * client) is decided by the token alone. Behind a proxy that rewrites `Host`, set `APP_URL` to
 * the address the browser uses, or list it in `csrf.origins`.
 */
function foreignSignals(
  headers: Headers,
  settings: ResolvedCsrf,
  ownOrigin: string | undefined,
): boolean {
  const origin = headers.get('origin')
  if (origin !== null) {
    const normalised = exactOrigin(origin)
    return !(
      normalised !== undefined &&
      (settings.origins.includes(normalised) || normalised === ownOrigin)
    )
  }
  const fetchSite = headers.get('sec-fetch-site')
  return fetchSite === 'cross-site' || fetchSite === 'same-site'
}

async function validToken(
  request: Request,
  settings: ResolvedCsrf,
  session: string,
): Promise<boolean> {
  const sent =
    request.headers.get('x-xsrf-token') ??
    request.headers.get('x-csrf-token') ??
    (await formToken(request))
  if (sent === undefined || sent === '') return false
  // Every key is tried (no early exit), so timing doesn't reveal which one matched.
  let valid = false
  for (const key of settings.keys)
    if (constantTimeEqual(sent, csrfToken(key, session))) valid = true
  return valid
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  // Constant-time comparison, so the token can't be guessed byte by byte from timings.
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * The `_token` field of a urlencoded form body, read from a clone (the handler can still read
 * the body) and capped in size. Multipart and JSON bodies use the header instead.
 */
async function formToken(request: Request): Promise<string | undefined> {
  const essence = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (essence !== 'application/x-www-form-urlencoded' || request.body === null) return undefined
  try {
    const text = await readLimited(request.clone(), FORM_TOKEN_READ_LIMIT)
    return text === undefined ? undefined : (new URLSearchParams(text).get('_token') ?? undefined)
  } catch {
    // An aborted or unreadable body: treat as "no token" (the request is then refused).
    return undefined
  }
}

/** Read at most `limit` bytes of a body as text; `undefined` when it is bigger. */
async function readLimited(request: Request, limit: number): Promise<string | undefined> {
  const reader = request.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      // Not awaited: cancelling one branch of a cloned (tee'd) body settles only once the other
      // branch is cancelled too, so awaiting it here would hang the request.
      void reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** One `Set-Cookie` header's name, value and whether it deletes the cookie. */
function parseSetCookie(header: string): { name: string; value: string; expired: boolean } {
  const [pair = '', ...attributes] = header.split(';')
  const eq = pair.indexOf('=')
  const name = (eq === -1 ? pair : pair.slice(0, eq)).trim()
  const value = eq === -1 ? '' : pair.slice(eq + 1).trim()
  const expired = attributes.some((a) => {
    const [key = '', raw = ''] = a.split('=')
    const k = key.trim().toLowerCase()
    if (k === 'max-age') return Number(raw.trim()) <= 0
    if (k === 'expires') return Date.parse(raw.trim()) <= Date.now()
    return false
  })
  return { name, value, expired: expired || value === '' }
}

/**
 * The `Set-Cookie` value that keeps `XSRF-TOKEN` in step with the session, or `undefined` when
 * the browser's copy is already right. The response's own new session cookie wins (a sign-in
 * rotates it), else the request's. When the session ends, the token cookie goes too. The cookie
 * is readable by scripts and `SameSite=Lax` (CONSISTENCY #17).
 *
 * @example
 * const cookie = xsrfCookieFor(settings, request.headers.get('cookie'), response.headers.getSetCookie(), true)
 */
export function xsrfCookieFor(
  settings: ResolvedCsrf,
  cookieHeader: string | null | undefined,
  responseCookies: readonly string[],
  secure: boolean,
): string | undefined {
  let session = sessionCookieValue(cookieHeader, settings.cookie)
  for (const header of responseCookies) {
    const set = parseSetCookie(header)
    if (
      set.name !== settings.cookie.name &&
      set.name !== settings.cookie.base &&
      set.name !== `__Host-${settings.cookie.base}`
    )
      continue
    session = set.expired ? undefined : set.value
  }
  const current = cookieValues(cookieHeader, XSRF_COOKIE)[0]
  const attributes = `Path=/; SameSite=Lax${secure ? '; Secure' : ''}`
  if (session === undefined)
    return current === undefined ? undefined : `${XSRF_COOKIE}=; Max-Age=0; ${attributes}`
  const token = csrfToken(settings.key, session)
  return current === token ? undefined : `${XSRF_COOKIE}=${token}; ${attributes}`
}
