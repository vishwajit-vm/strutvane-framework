/**
 * Boot guards (ported from spike 12): settings so dangerous that the app refuses to start with
 * them, instead of starting and hoping nobody notices.
 *
 * 1. `APP_DEBUG=true` with `APP_ENV=production` (CONSISTENCY #19). The debug page is impossible
 *    in production anyway, but the combination almost always means a development `.env` was
 *    deployed, with its development keys and passwords. `--force-debug` starts anyway, with a
 *    logged warning, for a deliberate short investigation.
 * 2. A missing, short or malformed `APP_KEY` (or entry in `APP_PREVIOUS_KEYS`). Everything signed
 *    or encrypted depends on it; a weak key is a forgeable key. The message names the variable,
 *    never the value.
 * 3. A production `APP_URL` that is not https, checked by `start`/`dev` before the port opens
 *    (`checkServeGuards`, framework#61): the cookies could not be `Secure`. Refused by default
 *    since 0.6; `APP_REQUIRE_HTTPS=false` is the explicit opt-out.
 *
 * @module
 */
import { BootError } from '../foundation/boot-error.ts'
import type { ConfigRepository } from '../foundation/config.ts'
import { isHttpsAppUrl } from './app-url.ts'
import { Keyring } from './keyring.ts'

/**
 * What the guards look at.
 *
 * @example
 * const input: BootGuardInput = { environment: 'production', debug: false, appKey: env.APP_KEY, previousKeys: '', forceDebug: false }
 */
export interface BootGuardInput {
  /** `APP_ENV`. */
  readonly environment: string
  /** `APP_DEBUG`, already parsed. */
  readonly debug: boolean
  /** `APP_KEY`. */
  readonly appKey: string | undefined
  /** `APP_PREVIOUS_KEYS` (comma-separated). Default none. */
  readonly previousKeys?: string | undefined
  /** `--force-debug` was given. Default `false`. */
  readonly forceDebug?: boolean
}

/**
 * What the guards hand back when the app may start.
 *
 * @example
 * const { keyring, warnings }: BootGuardResult = checkBootGuards(input)
 */
export interface BootGuardResult {
  /** The parsed keys (parsed once, here). */
  readonly keyring: Keyring
  /** Warnings to log through the `Logger` (never `console`). */
  readonly warnings: readonly string[]
}

/**
 * Run the guards. Returns the keyring and any warnings to log; throws a friendly `BootError`
 * (`debug_in_production`, `invalid_app_key`) when the app must not start.
 *
 * @example
 * const { keyring, warnings } = checkBootGuards({ environment, debug, appKey, previousKeys, forceDebug })
 * for (const warning of warnings) logger.warn(warning)
 */
export function checkBootGuards(input: BootGuardInput): BootGuardResult {
  const warnings: string[] = []
  if (input.debug && input.environment === 'production') {
    if (input.forceDebug !== true)
      throw new BootError(
        'debug_in_production',
        'The app refuses to start: APP_DEBUG=true with APP_ENV=production.',
        'Set APP_DEBUG=false in the production environment. To start anyway for a short investigation, pass --force-debug (debug pages stay off in production either way).',
      )
    warnings.push(
      'Started with --force-debug: APP_DEBUG=true in production. Debug pages stay off; turn APP_DEBUG off again as soon as possible.',
    )
  }
  return {
    keyring: Keyring.from(input.appKey, input.previousKeys ?? ''),
    warnings: Object.freeze(warnings),
  }
}

/**
 * The finding for a production app whose `APP_URL` is not https.
 *
 * @example
 * const finding: InsecureAppUrl | undefined = insecureAppUrl('production', 'http://app.example.com')
 */
export interface InsecureAppUrl {
  /** What is wrong, naming the URL's origin (never its user info, path or query). */
  readonly message: string
  /** How to fix it, including the explicit opt-out for a proxy that rewrites the scheme. */
  readonly hint: string
  /**
   * The safe-to-print form of `APP_URL` used in `message`: its origin, `not set`, `empty`, or
   * `not a URL`. It is the `origin` parameter of the CLI catalog entry `app_url_not_https`.
   */
  readonly origin: string
}

/**
 * The safe-to-print form of an `APP_URL`: the origin only, so a credential, path or token pasted
 * into it never reaches a log or a terminal. A URL with an opaque origin (`javascript:…`,
 * `data:…`) is shown by its scheme alone.
 */
function shownAppUrl(appUrl: string | undefined): string {
  if (appUrl === undefined) return 'not set'
  if (appUrl.trim() === '') return 'empty'
  if (!URL.canParse(appUrl)) return 'not a URL'
  const url = new URL(appUrl)
  return url.origin === 'null' ? `a ${url.protocol} URL` : url.origin
}

/**
 * The fix-it hint, worded once for `start`, `security:check` and `doctor` (and mirrored by the
 * CLI catalog's `cli.hint.app_url_not_https`; a test keeps the two identical).
 */
const APP_URL_HINT =
  'Set APP_URL to the public https URL people open. Behind a TLS-terminating proxy that is still the https URL (and set TRUST_PROXY to the number of proxies). Only if a proxy in front rewrites the scheme and makes the cookies Secure itself, set APP_REQUIRE_HTTPS=false to start anyway.'

/**
 * The finding for a production app whose `APP_URL` is not https, or `undefined` when there is
 * none (not production, or an https URL). One text for `start`/`dev`, `security:check` and
 * `doctor`, so the three never disagree (acceptance B-11).
 *
 * **Production** is `APP_ENV=production` exactly, the value the application resolves (an unset
 * or blank `APP_ENV` already resolves to `production` there, so a missing `APP_ENV` is checked
 * too). Every other environment serves http on purpose and is not checked.
 *
 * **https** is decided by {@link isHttpsAppUrl}, the rule the session cookie's `Secure` flag
 * uses: the parsed scheme in any letter case; surrounding spaces are ignored like the URL parser
 * ignores them; anything that is not a URL is not https. `ws://`, `wss://` and every other
 * scheme are not https: `APP_URL` is the address of the pages and the API.
 *
 * **Loopback and `*.localhost` get no exception.** `APP_ENV=production` with
 * `http://localhost`, `http://127.0.0.1`, `http://[::1]` or `http://app.localhost` is almost
 * always a development `.env` that was deployed, and the cookies are still not `Secure`. A
 * production build tried on a laptop can use an `https://localhost` URL, or the opt-out.
 *
 * Why it matters: the session, CSRF and maintenance-bypass cookies get `Secure` and the
 * `__Host-` prefix from an https `APP_URL`; with an http one they are sent without `Secure`.
 * Behind a TLS-terminating proxy `APP_URL` is still the https address people open (and
 * `TRUST_PROXY` tells the app about the proxy), so the usual proxy case needs no exception.
 *
 * Only the URL's origin is shown: user info, path and query are dropped, so a credential pasted
 * into `APP_URL` is never printed or logged.
 *
 * @param appUrl `config('app.url')`, or `undefined` when the app configures none.
 * @example
 * insecureAppUrl('production', 'http://app.example.com') // { message: 'APP_ENV=production …', hint: 'Set APP_URL …', origin: 'http://app.example.com' }
 * insecureAppUrl('production', 'https://app.example.com') // undefined
 */
export function insecureAppUrl(
  environment: string,
  appUrl: string | undefined,
): InsecureAppUrl | undefined {
  if (environment !== 'production' || (appUrl !== undefined && isHttpsAppUrl(appUrl)))
    return undefined
  const origin = shownAppUrl(appUrl)
  return Object.freeze({
    message: `APP_ENV=production with an APP_URL that is not https (${origin}): session and CSRF cookies can't be Secure.`,
    hint: APP_URL_HINT,
    origin,
  })
}

/**
 * `config('app.url')` as the https guard reads it: the string the app configured, or `undefined`
 * when there is none (no key, or a value that is not a string, such as an `env.optional()` that
 * was not set). The session cookie then falls back to `http://localhost` and is not `Secure`, so
 * "not set" is refused in production like any other non-https URL, but named plainly.
 *
 * @example
 * configuredAppUrl(app.configRepository) // 'https://app.example.com' or undefined
 */
export function configuredAppUrl(
  config: Pick<ConfigRepository, 'has' | 'get'>,
): string | undefined {
  if (!config.has('app.url')) return undefined
  const value = config.get('app.url')
  return typeof value === 'string' ? value : undefined
}

/** Values of `APP_REQUIRE_HTTPS` that mean "off". Any other value, or none, means on. */
const OFF = new Set(['false', '0', 'no', 'off'])

/**
 * Is `APP_REQUIRE_HTTPS` on? **On by default since 0.6** (unset or empty is on). Only one of
 * false/0/no/off (any case, surrounding spaces ignored) turns it off, so the opt-out is always
 * explicit, and a typo (`flase`, `nope`) fails closed: the app keeps refusing.
 *
 * @example
 * requiresHttps(undefined) // true
 * requiresHttps('false') // false
 * requiresHttps('flase') // true
 */
export function requiresHttps(value: string | undefined): boolean {
  return !OFF.has((value ?? '').trim().toLowerCase())
}

/**
 * What the serving guard looks at.
 *
 * @example
 * const input: ServeGuardInput = { environment: 'production', appUrl: 'https://app.example.com' }
 */
export interface ServeGuardInput {
  /** `APP_ENV`, as the application resolved it. */
  readonly environment: string
  /**
   * `config('app.url')` (`APP_URL`): the address people open, which decides `Secure` cookies.
   * `undefined` when the app configures no URL.
   */
  readonly appUrl: string | undefined
  /**
   * `APP_REQUIRE_HTTPS` (see {@link requiresHttps}). Default `true` since 0.6: refuse. `false`
   * is the explicit opt-out: start, and return a warning to log.
   */
  readonly requireHttps?: boolean
}

/**
 * The guard `node strut start` (and `dev`) runs before the port opens: in production the app's
 * address (`APP_URL`) must be https (see {@link insecureAppUrl} for why and for exactly what is
 * checked).
 *
 * **Since 0.6 it refuses by default** (framework#61; 0.5.7 only logged an error line). Failing
 * closed is the point: an http `APP_URL` in production means cookies without `Secure`, and a log
 * line on a busy server is easy to miss. Only `start` and `dev` refuse: commands such as
 * `migrate` set no cookies and keep working, and `security:check` / `doctor` report the same
 * finding as a failure.
 *
 * Failure scenarios:
 * - production with a non-https, empty, missing or unparsable `APP_URL` → `BootError`
 *   `app_url_not_https` (message and hint from the CLI catalog, `params.origin`), and the port
 *   never opens;
 * - the same with `APP_REQUIRE_HTTPS=false` → the app starts, and one warning line is returned
 *   for the caller to log through the `Logger` on every start, so the opt-out stays visible;
 * - any other environment → nothing (development serves http on purpose).
 *
 * @returns Warning lines to log through the `Logger` (only with the opt-out).
 * @example
 * for (const line of checkServeGuards({ environment, appUrl, requireHttps })) logger.warn(line)
 */
export function checkServeGuards(input: ServeGuardInput): readonly string[] {
  const finding = insecureAppUrl(input.environment, input.appUrl)
  if (finding === undefined) return []
  if (input.requireHttps !== false)
    throw new BootError(
      'app_url_not_https',
      `The app refuses to start: ${finding.message}`,
      finding.hint,
      { params: { origin: finding.origin } },
    )
  return Object.freeze([
    `Started with APP_REQUIRE_HTTPS=false: ${finding.message} Remove APP_REQUIRE_HTTPS=false once APP_URL is the https address.`,
  ])
}
