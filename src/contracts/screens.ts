/**
 * The screen registry contract (RFC-0016 §3.3): how an add-on declares its admin pages.
 *
 * An add-on describes each page as a screen entry (a generic screen type plus the JSON endpoints
 * it reads) and registers it at boot through the registry bound to `ScreenRegistryToken`
 * (`@strutvane/framework/core`). The framework serves, in the manifest, only the entries the
 * requesting actor may see (deny by default), and `@strutvane/ui` draws them. No add-on ships UI
 * code, and no package imports another: the registry is a container token, the served entries go
 * over HTTP + manifest (integration map mechanisms 2 and 6).
 *
 * @module
 */
import type { Actor, Permission } from './actor.ts'
import type { ScreenDescriptor } from './manifest.ts'
import type { TenantContext } from './tenancy.ts'

/**
 * A label in a registration: a message catalog key (RFC-0003), resolved per request in the
 * request's locale (RFC-0016 §8 answer 7). `fallback` is used only when no catalog defines the
 * key; without one, a missing key stops the boot.
 *
 * @example
 * const title: ScreenText = { key: 'inspector.screen.title' }
 * const label: ScreenText = { key: 'dashboards.sales.title', fallback: 'Sales' }
 */
export interface ScreenText {
  /** Catalog key, `^[A-Za-z][A-Za-z0-9_.-]{0,127}$`. Register it with `app.addMessages(…)`. */
  readonly key: string
  /** Plain text used when no catalog defines the key (for text the app supplies). */
  readonly fallback?: string
}

/**
 * Who a screen is for.
 * - `platform`: only actors outside any tenant (operators of the whole app);
 * - `tenant`: only actors acting in a tenant;
 * - `any`: both.
 */
export type ScreenAudience = 'platform' | 'tenant' | 'any'

/**
 * What a `visible` check receives: the request as the `http.onRequest` hook resolved it.
 *
 * @example
 * const visible = (context: ScreenVisibilityContext): boolean => context.actor?.roles.includes('admin') === true
 */
export interface ScreenVisibilityContext {
  /** The actor in the form `http.onRequest` handlers receive (`HttpRequestHookPayload.actor`). */
  readonly actor: Actor | null
  readonly tenant: TenantContext | undefined
  readonly request: Request
  /**
   * The directly connected peer, when known (see `HttpRequestHookPayload.clientAddress`).
   *
   * **Warning:** never decide a local or guest mode on a loopback address (`127.0.0.1`, `::1`)
   * alone. Behind a reverse proxy on the same host, and without `trustProxy`, every request
   * arrives from loopback, so such a check would admit the whole internet. Also require the app
   * environment to be local (`APP_ENV=local`, config `app.env`), read when the provider boots.
   *
   * @example
   * const local = app.config('app.env') === 'local' // read once, in the provider's boot()
   * const visible = ({ clientAddress }: ScreenVisibilityContext): boolean =>
   *   local && (clientAddress === '127.0.0.1' || clientAddress === '::1')
   */
  readonly clientAddress: string | undefined
  /**
   * Aborted when the check's 250 ms budget runs out: pass it to any I/O the check does, so a
   * check that lost the race stops working instead of piling up.
   */
  readonly signal: AbortSignal
}

/**
 * One screen as an add-on registers it.
 *
 * **Deny by default:** a registration needs a `permission`, a `visible` check, or both. A
 * `visible`-only registration is allowed for `audience: 'platform'` only (RFC-0016 §8 answer 5):
 * a tenant-facing screen always names a permission. A guest (no actor) never sees a screen unless
 * the registration opts in with `guests: true` (a platform screen with a `visible` check, for an
 * add-on's local mode without sign-in).
 *
 * `audience: 'platform'` means "outside any tenant context": it is NOT a role. An operator-only
 * screen still needs a permission or a `visible` check that looks at the actor.
 *
 * @example
 * const sales: ScreenRegistration = {
 *   audience: 'any',
 *   permission: 'dashboards.sales',
 *   screen: {
 *     id: 'dashboards.sales', type: 'widget-grid', typeVersion: 1, path: '/dashboards/sales',
 *     title: { key: 'dashboards.sales.title', fallback: 'Sales' },
 *     layout: { endpoint: '/api/_dashboards/sales' },
 *   },
 * }
 */
export interface ScreenRegistration {
  /** The entry, with catalog keys for every label. */
  readonly screen: ScreenDescriptor<ScreenText>
  /**
   * Checked with the bound `PermissionProvider`: `can(actor, permission)`. With no provider bound
   * it denies, in every environment.
   */
  readonly permission?: Permission
  /**
   * The add-on's own check (for example the inspector's gate). Runs after `permission`. Only
   * `true` shows the screen; a throw, any other value, or more than 250 ms hides it for that
   * request (and is logged at most once a minute).
   */
  readonly visible?: (context: ScreenVisibilityContext) => boolean | Promise<boolean>
  readonly audience: ScreenAudience
  /**
   * Also decide the screen for guests (requests without an actor). Default `false`: guests get no
   * screen. Allowed only with `audience: 'platform'` and a `visible` check, which then decides
   * alone (for example the inspector's local mode, RFC-0012 §6).
   *
   * **Warning:** the `visible` check of a guest screen must not admit guests on a loopback
   * {@link ScreenVisibilityContext.clientAddress} alone: behind a same-host reverse proxy without
   * `trustProxy` every request looks local. Require `APP_ENV=local` too (see `clientAddress`).
   */
  readonly guests?: boolean
}

/**
 * The registry, scoped to one package: every id it adds must be the package's prefix (the last
 * segment of its name: `@strutvane/inspector` → `inspector`) or start with it and a dot
 * (`inspector.queries`). Ids are namespaced this way so that two add-ons never pick the same id by
 * accident, and so that a collision names a package (RFC-0016 §8 answer 1).
 *
 * **This is not a trust boundary between add-ons.** The package name is whatever the caller
 * passes to {@link ScreenRegistry.for}: the app lists its providers in `bootstrap/providers.ts`
 * and the kernel does not know which package a provider came from, so it cannot check the name.
 * Every provider runs with the app's full privileges and could register screens under any
 * package's prefix; only install providers you trust. What the registry does guarantee: a second
 * screen with an id or path already taken stops the boot, whichever provider adds it first.
 *
 * @example
 * app.make(ScreenRegistryToken).for('@strutvane/dashboards').add(sales)
 */
export interface ScreenRegistrar {
  /** The package this registrar adds screens for. */
  readonly packageName: string
  /** The id prefix the package owns. */
  readonly prefix: string
  /**
   * Add a screen. Call it in a provider's `boot()` (or `register()`). Throws a `BootError` on an
   * invalid entry, a duplicate id or path, an id outside the package's prefix, or after boot.
   *
   * @example
   * screens.add({ audience: 'platform', visible: ({ actor }) => actor?.roles.includes('operator') === true, screen })
   */
  add(registration: ScreenRegistration): void
}

/**
 * The application's screen registry, bound to `ScreenRegistryToken`. Frozen once the app has
 * booted, so the set of screens never depends on timing or on requests.
 *
 * @example
 * override boot(app: Application): void {
 *   if (!app.container.has(ScreenRegistryToken)) return // an older framework
 *   app.make(ScreenRegistryToken).for('@strutvane/inspector').add(registration)
 * }
 */
export interface ScreenRegistry {
  /**
   * The registrar for one package (its npm name, or `app` for the app's own screens). Two
   * different packages that map to one prefix are a `BootError`. Pass your own package's name: the
   * name is a namespace, not a credential, and is not verified (see {@link ScreenRegistrar}).
   *
   * @example
   * const screens = registry.for('@strutvane/inspector') // prefix "inspector"
   */
  for(packageName: string): ScreenRegistrar
}
