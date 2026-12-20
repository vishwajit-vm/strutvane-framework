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
 *
 * @module
 */
import { BootError } from '../foundation/boot-error.ts'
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
 * The finding for a production app whose `APP_URL` is not https, or `undefined` when there is
 * none (not production, or an https URL). One text for `start`/`dev`, `security:check` and
 * `doctor`, so the three never disagree (acceptance B-11).
 *
 * Why it matters: the session, CSRF and maintenance-bypass cookies get `Secure` and the
 * `__Host-` prefix from an https `APP_URL`; with an http one they are sent without `Secure`.
 * Behind a TLS-terminating proxy `APP_URL` is still the https address people open (and
 * `TRUST_PROXY` tells the app about the proxy), so the proxy case needs no exception.
 *
 * Only the URL's origin is shown: user info, path and query are dropped, so a credential pasted
 * into `APP_URL` is never printed or logged.
 *
 * @example
 * insecureAppUrl('production', 'http://app.example.com') // { message: 'APP_ENV=production …', hint: 'Set APP_URL …' }
 * insecureAppUrl('production', 'https://app.example.com') // undefined
 */
export function insecureAppUrl(
  environment: string,
  appUrl: string,
): { readonly message: string; readonly hint: string } | undefined {
  if (environment !== 'production') return undefined
  const parsed = URL.canParse(appUrl) ? new URL(appUrl) : undefined
  if (parsed?.protocol === 'https:') return undefined
  const shown = parsed === undefined ? 'not a URL' : parsed.origin
  return Object.freeze({
    message: `APP_ENV=production with an APP_URL that is not https (${shown}): session and CSRF cookies can't be Secure.`,
    hint: 'Set APP_URL to the public https URL people open; behind a TLS-terminating proxy that is still the https URL (and set TRUST_PROXY to the number of proxies). From 0.6 the server refuses to start like this; set APP_REQUIRE_HTTPS=true to get that refusal now.',
  })
}

/** Values of `APP_REQUIRE_HTTPS` that mean "off". Any other non-empty value turns it on. */
const OFF = new Set(['false', '0', 'no', 'off'])

/**
 * Is `APP_REQUIRE_HTTPS` on? Unset or empty, or one of false/0/no/off (any case), is off; any
 * other value is on, so a typo (`ture`, `yes please`) fails closed.
 *
 * @example
 * requiresHttps('true') // true
 * requiresHttps(undefined) // false
 */
export function requiresHttps(value: string | undefined): boolean {
  const text = (value ?? '').trim().toLowerCase()
  return text !== '' && !OFF.has(text)
}

/**
 * What the serving guard looks at.
 *
 * @example
 * const input: ServeGuardInput = { environment: 'production', appUrl: 'https://app.example.com', requireHttps: false }
 */
export interface ServeGuardInput {
  /** `APP_ENV`. */
  readonly environment: string
  /** `config('app.url')` (`APP_URL`): the address people open, which decides `Secure` cookies. */
  readonly appUrl: string
  /** `APP_REQUIRE_HTTPS=true`: refuse instead of logging. Default `false` (in 0.5.x). */
  readonly requireHttps?: boolean
}

/**
 * The guard `node strut start` (and `dev`) runs before the port opens: in production the app's
 * address (`APP_URL`) should be https (see {@link insecureAppUrl} for why).
 *
 * In 0.5.x a patch must not stop a running deployment from starting after `npm update`, so the
 * finding is returned for the caller to log at error level; `APP_REQUIRE_HTTPS=true` opts in to
 * the refusal now. From 0.6 the refusal is the default.
 *
 * Failure scenarios: production with a non-https or unparsable `APP_URL` → one error line (or,
 * with `requireHttps`, a `BootError` `insecure_configuration`, and the port never opens). Other
 * environments are not checked (development serves http on purpose).
 *
 * @returns Error lines to log through the `Logger`.
 * @example
 * for (const line of checkServeGuards({ environment, appUrl })) logger.error(line)
 */
export function checkServeGuards(input: ServeGuardInput): readonly string[] {
  const finding = insecureAppUrl(input.environment, input.appUrl)
  if (finding === undefined) return []
  if (input.requireHttps === true)
    throw new BootError(
      'insecure_configuration',
      `The app refuses to start (APP_REQUIRE_HTTPS=true): ${finding.message}`,
      finding.hint,
    )
  return Object.freeze([`${finding.message} ${finding.hint}`])
}
