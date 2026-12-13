/**
 * Reads the CSRF settings an app keeps in `config/session.ts` (`csrf: { except, origins }`), the
 * place the changelogs and `SessionConfig` document for them, so the application honours them the
 * same way the older `createHttpApp` runtime always did. Before 0.5.1 the application ignored this
 * key: a front end listed in `csrf.origins` still got 419.
 *
 * Why a strict reader instead of a cast: config values are written by hand and often built from
 * `.env`, so a typo (`origin:`), a string where a list belongs, or `csrf: false` would otherwise
 * be silently dropped. Each is reported at boot instead, with the file and key in the message.
 * The entries themselves go through the one rule in `http/csrf.ts` ({@link csrfOptionProblems}):
 * exact origins only, never `*`, `null`, a path or credentials.
 *
 * `csrf: false` is refused rather than obeyed: the application has no app-wide off switch (a
 * route opts out with `.withoutMiddleware('csrf')`, a third-party callback goes in
 * `csrf.except`), and silently ignoring it would let the author believe CSRF is off.
 *
 * @module
 */
import { type CsrfOptions, csrfOptionProblems } from '../http/csrf.ts'
import { failIfAny, SecuritySettingError } from './setting-error.ts'

/** Where the settings live, for every message. */
const LABEL = "config('session.csrf')"

/** The keys `csrf` may hold. */
const KEYS: ReadonlySet<string> = new Set(['except', 'origins'])

/**
 * The CSRF options in `config('session.csrf')`, checked. `undefined` (no `csrf` key) gives `{}`.
 * Throws a `SecuritySettingError` listing every problem, which the security settings collector
 * reports with the others in one boot error (`insecure_configuration`).
 *
 * @example
 * csrfFromConfig({ origins: ['https://spa.example.com'] }) // { origins: ['https://spa.example.com'] }
 * csrfFromConfig({ origins: ['*'] }) // throws: config('session.csrf').origins: "*" must be an exact origin …
 */
export function csrfFromConfig(value: unknown): CsrfOptions {
  if (value === undefined) return {}
  if (value === false)
    throw new SecuritySettingError([
      `${LABEL} is false, but CSRF protection can't be switched off app-wide. List callback paths a third party posts to in csrf.except, or opt one route out with .withoutMiddleware('csrf').`,
    ])
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new SecuritySettingError([
      `${LABEL} must be an object such as { origins: ['https://spa.example.com'], except: ['webhooks/*'] }, not ${describe(value)}.`,
    ])
  const settings = value as Readonly<Record<string, unknown>>
  const problems: string[] = []
  for (const key of Object.keys(settings))
    if (!KEYS.has(key))
      problems.push(
        `${LABEL}.${key} is not a CSRF setting; the settings are "except" and "origins".`,
      )
  const except = listAt(settings, 'except', problems)
  const origins = listAt(settings, 'origins', problems)
  const options: CsrfOptions = {
    ...(except === undefined ? {} : { except }),
    ...(origins === undefined ? {} : { origins }),
  }
  problems.push(...csrfOptionProblems(options, LABEL))
  failIfAny(problems)
  return options
}

/** The list at `key`, `undefined` when absent; anything but an array is a problem. */
function listAt(
  settings: Readonly<Record<string, unknown>>,
  key: 'except' | 'origins',
  problems: string[],
): readonly string[] | undefined {
  const list = settings[key]
  if (list === undefined) return undefined
  if (!Array.isArray(list)) {
    problems.push(`${LABEL}.${key} must be a list of strings, not ${describe(list)}.`)
    return undefined
  }
  // Non-strings stay in, so csrfOptionProblems names each one.
  return list as readonly string[]
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a list'
  if (typeof value === 'string') return `the text "${value}"`
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}
