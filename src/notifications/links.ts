/**
 * Link values in stored and broadcast notification data.
 *
 * **Why:** the bell (and any UI an app writes) turns a notification's `url` or `link` into an
 * `href`. Data under those keys comes from the app's `toDatabase()` / `toBroadcast()`, which often
 * copies values a user typed (a comment's link, a profile's website). A `javascript:` or `data:`
 * value there would run in the reader's session when clicked. So the `database` and `broadcast`
 * channels check every **link key** at any depth and accept only:
 *
 * - an absolute `https:` URL without credentials (`http:` only in `local` and `testing`), the
 *   same rule as a mail action link; or
 * - an app path that starts with a single `/` (`/invoices/1`), never `//host` or `/\host`, which
 *   browsers treat as another origin.
 *
 * A **link key** is `url`, `uri`, `href`, `link` (or their plurals), `src`, `action` or `redirect`
 * (any case), or a name that ends in one of them after `_`/`-` or in camel case (`action_url`,
 * `actionUrl`, `invoice-link`, `avatarSrc`). A list under a link key is a list of links. Only string values are checked; `null` means "no link". Every other
 * value stays text: a UI renders notification data as text, never as HTML.
 *
 * @module
 */
import type { NotificationData } from './data.ts'
import { invalidNotification } from './errors.ts'

const LINK_NAME = /^(?:urls?|uris?|hrefs?|links?|src|action|redirect)$/i
const LINK_SUFFIX = /[_-](?:urls?|uris?|hrefs?|links?|src)$/i
const LINK_CAMEL = /[a-z0-9](?:Urls?|URLs?|Uris?|URIs?|Hrefs?|Links?|Src)$/
/** An app path: one leading `/`, then no second `/` or `\`, whitespace or control characters. */
const APP_PATH = /^\/(?![/\\])[^\s\\\p{Cc}]*$/u

/**
 * `true` when `key` names a value a UI may use as a link.
 *
 * @example
 * isLinkKey('actionUrl') // true
 * isLinkKey('title')     // false
 */
export function isLinkKey(key: string): boolean {
  return LINK_NAME.test(key) || LINK_SUFFIX.test(key) || LINK_CAMEL.test(key)
}

/**
 * An absolute link that is safe to put in an `href`: `https:` (or `http:` in `local`/`testing`),
 * no user or password. Returns the normalised URL, or `undefined` when it is not safe.
 *
 * @example
 * safeAbsoluteUrl('https://app.example.com/a', 'production') // 'https://app.example.com/a'
 * safeAbsoluteUrl('javascript:alert(1)', 'production')        // undefined
 */
export function safeAbsoluteUrl(url: string, environment: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const plainAllowed = environment === 'local' || environment === 'testing'
  const scheme = parsed.protocol
  if (scheme !== 'https:' && !(plainAllowed && scheme === 'http:')) return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  return parsed.href
}

/**
 * Check every link key in `data` (see the module docs); throws `notification_invalid`
 * (`invalid_action_url`) naming the path of the first bad value.
 *
 * @example
 * checkNotificationLinks({ url: '/invoices/1' }, 'toDatabase()', 'production') // passes
 * checkNotificationLinks({ url: 'javascript:alert(1)' }, 'toDatabase()', 'production') // throws
 */
export function checkNotificationLinks(
  data: NotificationData,
  path: string,
  environment: string,
): void {
  walk(data, path, false, environment)
}

function walk(value: unknown, path: string, link: boolean, environment: string): void {
  if (typeof value === 'string') {
    if (link && !APP_PATH.test(value) && safeAbsoluteUrl(value, environment) === undefined)
      throw invalidNotification(
        'invalid_action_url',
        `${path} is used as a link, so it must be an absolute https:// URL without credentials (http:// only in local and testing) or an app path such as /invoices/1. Build it with url() or route(), use null for "no link", or rename the key if it is not a link.`,
        { path },
      )
    return
  }
  if (Array.isArray(value)) {
    // A list under a link key (`links: [...]`) is a list of links.
    value.forEach((item: unknown, index) => {
      walk(item, `${path}[${index}]`, link, environment)
    })
    return
  }
  if (typeof value === 'object' && value !== null)
    for (const [key, item] of Object.entries(value))
      walk(item, `${path}.${key}`, isLinkKey(key), environment)
}
