/**
 * One rule for "is the app served over https?", read from `APP_URL` (`config('app.url')`).
 *
 * Why one helper: the session cookie's `Secure` flag and `__Host-` prefix, the production start
 * check, `security:check` and `doctor` all ask this question. When they spelled it differently
 * (`startsWith('https:')` in one place, a parsed URL in another), `APP_URL=HTTPS://app.example.com`
 * made the checks pass while the session cookie went out without `Secure`. The URL parser
 * lower-cases the scheme, so every spelling of https is recognised the same way everywhere.
 *
 * Failure scenario: a value that is not a URL at all is "not https" (fail closed).
 *
 * @module
 */

/**
 * `true` when `url` parses as a URL whose scheme is https (any letter case).
 *
 * @example
 * isHttpsAppUrl('HTTPS://app.example.com') // true
 * isHttpsAppUrl('http://app.example.com')  // false
 * isHttpsAppUrl('app.example.com')         // false (no scheme: not a URL)
 */
export function isHttpsAppUrl(url: string): boolean {
  return URL.canParse(url) && new URL(url).protocol === 'https:'
}
