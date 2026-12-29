# For package authors: extension points and admin screens

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Providers](https://strutvane-docs.vercel.app/docs/latest/providers/), [Contributions](https://strutvane-docs.vercel.app/docs/latest/contributions/).

Add-ons (redis, search, health, log-viewer, social-login, import-export…) depend on the published framework as a peer and plug in only through these (integration map: tokens, hooks, domain events):

- **`app.env(name)`** reads the merged environment (process env, `.env`, the `env` option) from the start of boot, so a provider can read a secret in `register()` without putting it in the config tree. `app.config(path)` also works in `register()`.
- **`app.addMessages(...catalogs)`** registers a package's message catalogs (`defineMessages` from `/core`) in `register()` or `boot()`. They fill keys nobody else defines: an app's own catalog and the built-in messages always win.
- **Cache drivers:** `app.make(CacheDriverRegistryToken).extend('redis', (store, { store: name, basePath, clock }) => cacheStore)` in `register()`; any `config/cache.ts` store may then use `{ driver: 'redis', ... }` (its whole entry is passed to the factory). A store only has to implement `CacheStore`; `Cache` adds tenant scoping, JSON checks, tags and `flexible` on top. Optional capabilities it may add: `forTenant(id)` (`TenantScopableCacheStore`, so tenant flushes work), `acquireLock`/`releaseLock`/`forceReleaseLock`/`lockOwner` (`CacheLockStore`, each one atomic step, so `Cache.lock()` works) and `pruneStale()` (`PrunableCacheStore`). `test/cache/store-contract.test.ts` is the contract a store must pass.
- **Shared stores:** bind `RateLimitStoreToken` (rate-limit counters) and `UsedSignatureStoreToken` (one-time signed URLs) to share them across servers; `MemoryCacheStore` and `MemoryUsedSignatureStore` are the defaults.
- **Secrets (0.7, RFC-0042 K1):** `compareSecret(presented, expected)` (`/core`) checks a token a client presents (a metrics or tool token) in constant time: both sides are hashed, so neither length nor content leaks, and it answers `false` (never throws) for a non-string, an ill-formed string or an **empty expected value**, so an unset token never opens the endpoint. `await replaceEnvSecret(app.basePath, 'INSPECTOR_TOKEN')` (`/devkit`) is for token commands: it writes a new random secret (32 bytes base64url by default, `bytes` 16–128) over the key in `.env`, atomically, keeping every other line, and returns it to show once; it refuses a symbolic link, a non-regular or hard-linked `.env`, or one owned by another account it can't hand the file back to (`unsafe_env_path`), a file that is not valid UTF-8 (`invalid_env_value`) and a missing `.env` unless `{ create: true }`, never touches `.env.example` (your `install:<name>` step adds the empty placeholder there) and never logs the value. `encrypter.decryptStringWithKeyInfo(payload, options)` returns `{ value, stale }`; `stale` is `true` when a previous key (`APP_PREVIOUS_KEYS`) opened it, so you re-seal lazily instead of shipping a "reseal everything" command. It is reported only after the payload is authenticated; anything forged throws `DecryptError`.
- **Authorization:** `allows`, `authorize`, `hasAdminRole`, `Policy`, `AuthUser`, and `PolicyRegistryToken`, whose `registry.allows(Post, 'view', user, post)` / `authorize(...)` use the app's own policy (explicit or discovered in `app/policies`) and deny when there is none.
- **Model events** (`@strutvane/framework/database`): `save()`, `delete()`, `forceDelete()` and `restore()` emit `post.created`, `post.updated` (`payload.changed`), `post.deleted` (`payload.soft`) and `post.restored` on the app's event bus **after commit** (dropped on rollback), with the tenant and actor; `modelEventName(Post, 'created')` gives the name. The payload is the model's `toJSON()` (no hidden or secret columns) plus `table`, `model` and `key`. Query-builder mass updates emit nothing, as in Eloquent. `afterCommit(fn)` / `connection.afterCommit(fn)` runs any work after the outermost commit.
- **Installers:** `context.app.addProvider({ specifier: '@strutvane/health/provider', name: 'HealthServiceProvider' })` and `context.app.addConfig({ specifier: './health.ts', name: 'health' })` (and `remove*`) edit `bootstrap/providers.ts` and `config/index.ts` (`createAppPatcher` from `/devkit` outside an installer). Idempotent and reversible; a file in an unfamiliar shape is left alone and the lines to add are printed instead.
- **Scheduled tasks:** `app.addSchedule((schedule) => schedule.command('billing:sync').hourly().onOneServer())` in `register()` or `boot()`; bind `ScheduleLockStoreToken` (from `/schedule`) to keep the scheduler's locks somewhere else than the `schedule_locks` table (the Redis add-on).
- **Tests:** `testClient(app)` from `@strutvane/framework/testing` (`actingAs`, `withoutCsrf`, `getJson`…; its classes are exported as `AppTestClient` / `AppTestResponse`).
- **Admin screens (RFC-0016):** an add-on ships no UI code. It describes each admin page as a **screen entry** (a generic type `@strutvane/ui` draws, plus the JSON endpoints the page reads) and registers it in `boot()` through `ScreenRegistryToken` (from `/core`). See [Admin screens](#admin-screens-rfc-0016) below.

## Admin screens (RFC-0016)

The registry is namespaced per package: `registry.for('@strutvane/dashboards')` may only add ids `dashboards` and `dashboards.*`, so two add-ons never pick the same id by accident and a collision names a package. Pass your own package's name: it is not verified (the kernel doesn't know which package a provider came from), so it is not a trust boundary between add-ons; every provider runs with the app's privileges. Labels are **catalog keys**, resolved in each request's locale; register the texts with `app.addMessages`. Types for the entries are in `/contracts` (`TableTimelineScreen`, `WidgetGridScreen`, `ScreenRegistration`, `ScreenText`).

```ts
import { defineMessages, ScreenRegistryToken } from '@strutvane/framework/core'

export class DashboardsProvider extends ServiceProvider {
  override register(app: Application): void {
    app.addMessages(defineMessages('en', { 'dashboards.sales.title': 'Sales', 'dashboards.group': 'Dashboards' }))
  }
  override boot(app: Application): void {
    if (!app.container.has(ScreenRegistryToken)) return // a framework older than 0.5
    app.make(ScreenRegistryToken).for('@strutvane/dashboards').add({
      audience: 'any', // 'platform' (no tenant), 'tenant' or 'any'
      permission: 'dashboards.sales', // checked with the bound PermissionProvider
      screen: {
        id: 'dashboards.sales', type: 'widget-grid', typeVersion: 1, path: '/dashboards/sales',
        title: { key: 'dashboards.sales.title' },
        nav: { group: { key: 'dashboards.group' }, icon: 'layout-dashboard', order: 100 },
        layout: { endpoint: '/api/_dashboards/sales' },
        refresh: { seconds: 60 },
      },
    })
  }
}
```

The manifest (`/.well-known/strutvane.json`) then gains `screensVersion: 1` and `screens`, **built per request and per actor, deny by default**:

- **Access rules.** A registration needs a `permission`, a `visible(context)` check, or both, or the boot stops. A `visible`-only screen must be `audience: 'platform'`; tenant-facing screens always name a permission. A `permission` is asked of the bound `PermissionProvider`; **with none bound it denies, in every environment**. `visible` gets a frozen `{ actor, tenant, request, clientAddress, signal }` and only `true` shows the screen; a throw, any other value or more than 250 ms hides that screen only (logged at most once a minute) and aborts `signal`, never the whole manifest. `audience: 'platform'` means "outside any tenant" (any `tenantId` on the actor, or a resolved tenant, keeps it away); it is not a role, so an operator screen still checks the actor. **Guests get no screen** unless the registration sets `guests: true` (a platform screen whose `visible` check then decides alone, for an add-on's local mode without sign-in). The permission and the check are never served, and every endpoint must still check access itself: the manifest only decides what the UI shows.
- **Checked at boot.** Every endpoint is a same-origin path (one leading `/`, plain segments, no `.`/`..`, `?`, `#`, `\`, `%` or host), ids, params, data keys and icons match strict patterns, the two known types are checked member by member (a typo fails), and a type the framework doesn't know is accepted when its common shape is valid and the rest is plain JSON of at most 64 KB with no URL-like string (its `links` are not served). Providers get only `for()` from the token. A duplicate id or path (whatever the provider order, naming both packages), a path inside a resource page, under the API base path or `/.well-known`, or served by a `GET` route, a label key no catalog defines (and without `fallback`), a rebound `ScreenRegistryToken`, and `add()` after boot (screens or `app.navigation`) all stop the boot with a `BootError` that says how to fix it.
- **Served.** Labels are plain text in the request's locale, with control and invisible format characters (bidi, zero-width) removed and lengths capped; they are never HTML, and ui draws them as text. Links to a screen this actor can't see (or that isn't installed) are dropped, and so are link filters the target doesn't declare. Screens are sorted by sidebar group (ungrouped first), `order`, then id, so install order never changes the manifest.
- **Navigation.** The `app.navigation` entries are served too, as `navigation` (`NavigationLink[]`): an entry with a `permission` needs the provider to allow it, one with `permission: null` is shown to every signed-in actor (guests get none), and an entry whose name is not an id or whose path is not a same-origin path is dropped and logged. `app.navigation.add()` after boot throws `navigation_frozen`.
- **Additive.** `manifestVersion` stays `1`. An app without screens or links serves no `screensVersion`, `screens` or `navigation` member, and older clients ignore them.
