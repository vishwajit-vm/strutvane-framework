/**
 * The admin guard (hub RFC-0030 §4): the admin screens are never served to someone who has not
 * signed in outside local development.
 *
 * "Sign-in is installed" means a `PermissionProvider` is bound (`PermissionProviderToken`, which
 * `@strutvane/auth` binds). Without one there are no accounts, so nobody can sign in, and:
 *
 * | `APP_ENV` | A UI is served (`serveUi`: `dist/web` in `node strut start`, Vite in `dev`) |
 * |---|---|
 * | `local`, `testing` | served only to a browser on this machine ({@link isLocalRequest}); everyone else gets a 404 for the UI and the manifest, also when the address is unknown (fail closed) |
 * | anything else (`staging`, `production`, unset = production) | **the boot stops** with `admin_requires_auth`. There is no override: an admin without accounts is reachable by anyone who finds the URL |
 *
 * Limits: only a UI served through `serveUi` (or `createHttpApp`'s `staticFiles` /
 * `uiFallthrough`) counts; a UI an app serves from its own route is the app's business. Vite's
 * HMR websocket in `node strut dev` is answered by Vite itself. In Docker dev the browser's
 * address is the bridge gateway, so the UI is a 404 there until sign-in is installed (fail safe).
 *
 * With sign-in nothing changes: the UI shell is static, the manifest and every API call are
 * authorised per actor (deny by default), and the UI shows sign-in to anyone without a session.
 * An app that serves no UI is not affected either (the API's own rules apply).
 *
 * RFC-0030 names `local` / `development`; `development` is not an `APP_ENV` here
 * (`APP_ENVIRONMENTS`), and `testing` is the other environment that runs on a developer's or a CI
 * machine (browser tests of the UI), so it gets the same loopback-only rule.
 *
 * Why the framework: it is the only party that serves the built UI, mounts Vite, answers the
 * manifest and knows whether a `PermissionProvider` is bound. The UI runs in the browser, where it
 * can hide things but cannot enforce anything (security model §1.4).
 *
 * @module
 */
import { BootError } from '../../foundation/boot-error.ts'

/** Where the admin may be served without sign-in, on this machine only. */
export const ADMIN_WITHOUT_SIGN_IN_ENVIRONMENTS: readonly string[] = Object.freeze([
  'local',
  'testing',
])

/** What the guard looks at. */
export interface AdminGuardInput {
  /** `APP_ENV`. */
  readonly environment: string
  /** A UI is configured to be served next to the API (`serveUi`). */
  readonly servesUi: boolean
  /** A `PermissionProvider` is bound (sign-in is installed). */
  readonly signIn: boolean
}

/**
 * Who may get the UI and the manifest: everyone (the API's own rules apply), or only clients on
 * this machine.
 */
export type AdminExposure = 'everyone' | 'loopback-only'

/**
 * Apply the guard at boot (after every provider registered, so auth's binding is seen).
 *
 * Failure scenarios: a UI served without sign-in outside `local` → `BootError`
 * `admin_requires_auth`, and the app never serves a request.
 *
 * @example
 * adminExposure({ environment: 'local', servesUi: true, signIn: false }) // 'loopback-only'
 * adminExposure({ environment: 'production', servesUi: true, signIn: true }) // 'everyone'
 */
export function adminExposure(input: AdminGuardInput): AdminExposure {
  if (!input.servesUi || input.signIn) return 'everyone'
  if (ADMIN_WITHOUT_SIGN_IN_ENVIRONMENTS.includes(input.environment)) return 'loopback-only'
  throw new BootError(
    'admin_requires_auth',
    `The app refuses to start: it would serve the admin screens without sign-in (APP_ENV=${shownEnvironment(input.environment)}, and no PermissionProvider is bound).`,
    'Install sign-in (npm install @strutvane/auth, then node strut install:auth), or stop serving the UI: delete dist/web (or start with the UI off). Without sign-in the admin runs only with APP_ENV=local or testing, on this machine.',
  )
}

/** `APP_ENV` as the message shows it: a short, plain word, never an arbitrary string. */
function shownEnvironment(environment: string): string {
  return /^[a-z][a-z0-9_-]{0,31}$/i.test(environment) ? environment : '(not a plain name)'
}

/** IPv4 loopback (127.0.0.0/8), alone or IPv4-mapped in IPv6 (`::ffff:127.0.0.1`). */
const LOOPBACK_V4 = /^(?:::ffff:)?127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/i
/** IPv6 loopback in its usual spellings. */
const LOOPBACK_V6 = new Set(['::1', '0:0:0:0:0:0:0:1', '[::1]'])

/**
 * Is this client address this machine? `undefined`, `'unknown'` and anything that is not a
 * loopback address are not (fail closed): a host name never counts, because the address must
 * come from the socket (or a trusted proxy), never from what a client claims.
 *
 * @example
 * isLoopbackClient('127.0.0.1') // true
 * isLoopbackClient('::ffff:127.0.0.1') // true
 * isLoopbackClient('192.168.1.20') // false
 * isLoopbackClient(undefined) // false
 */
export function isLoopbackClient(address: string | undefined): boolean {
  if (address === undefined) return false
  const value = address.trim().toLowerCase()
  return LOOPBACK_V4.test(value) || LOOPBACK_V6.has(value)
}

/** Host names that only resolve to this machine: `localhost`, `*.localhost` (RFC 6761), loopback IPs. */
function isLocalHostName(host: string): boolean {
  const name = host.toLowerCase()
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    LOOPBACK_V4.test(name) ||
    LOOPBACK_V6.has(name)
  )
}

/** The host name of a `Host` header without its port (`[::1]:3000` → `[::1]`). */
function hostNameOf(header: string): string {
  const value = header.trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? value : value.slice(0, end + 1)
  }
  const colon = value.lastIndexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/** Headers a proxy, tunnel or forwarder adds: a request that carries one came from elsewhere. */
const FORWARDING_HEADERS: readonly string[] = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'via',
]

/**
 * Is this request from a browser on this machine? All three must hold (fail closed):
 * - the TCP peer from the socket is loopback (never an address from a header, so `trustProxy`
 *   cannot widen it);
 * - no forwarding header: a tunnel (ngrok, `ssh -R`, port forwarding) or a local reverse proxy
 *   also connects from 127.0.0.1, but carries what it forwarded;
 * - the `Host` names this machine (`localhost`, `*.localhost`, a loopback IP): a page that
 *   re-points its own domain at 127.0.0.1 (DNS rebinding) still sends its own name.
 *
 * @example
 * isLocalRequest('127.0.0.1', new Headers({ host: 'localhost:3000' })) // true
 * isLocalRequest('127.0.0.1', new Headers({ host: 'evil.example:3000' })) // false
 */
export function isLocalRequest(peer: string | undefined, headers: Headers): boolean {
  if (!isLoopbackClient(peer)) return false
  if (FORWARDING_HEADERS.some((name) => headers.has(name))) return false
  const host = headers.get('host')
  return host !== null && isLocalHostName(hostNameOf(host))
}
