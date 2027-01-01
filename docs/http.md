# The application core: bootstrap, routing, facades and commands

> Part of the [`@strutvane/framework` reference](../README.md#documentation). The generated CRUD API is in [crud-api.md](crud-api.md). On the docs site: [Routing](https://strutvane-docs.vercel.app/docs/latest/routing/), [Middleware](https://strutvane-docs.vercel.app/docs/latest/middleware/), [Controllers](https://strutvane-docs.vercel.app/docs/latest/controllers/), [Facades](https://strutvane-docs.vercel.app/docs/latest/facades/), [Console](https://strutvane-docs.vercel.app/docs/latest/strut-console/).

An app built Laravel's way has `bootstrap/app.ts`, routes files and `node strut`:

```ts
// bootstrap/app.ts
import { dirname } from 'node:path'
import { Application } from '@strutvane/framework'
import web from '../routes/web.ts'

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withRouting({ web, health: '/up' })
  .withMiddleware((m) => m.validateCsrfTokens({ except: ['webhooks/*'] }))
  .withCommands([sendReportsCommand])
  .create()
```

- **Exports.** `@strutvane/framework` exports `Application`, `Route`/`defineRoutes`, the `route()`, `config()`, `app()`, `now()` and `redirect()` helpers, middleware and protections (`csrf`, `auth`, `can`, `throttle`, `signed`, `idempotent`), `FormRequest`, `ResourceController`, the exception handler, the security kit (`Keyring`, `Encrypter`, `UrlSigner`, `HttpClient`, `safeFetch`, `HttpClientError` and the client's option types; `config/http.ts` sets the bound client's `allow`, `ports`, `resolver`, `timeoutMs` and `maxBytes`, see [security](security.md)), maintenance mode, the cache manager and the session store. `route` is callable (`route('posts.show', { post })`) and still carries the deprecated v1 `route.get/post/…` builders. For typed route names, config keys and `ctx.user`, it also exports `RoutesOf`, `ConfigOf` and the `RouteRegistry`, `ConfigRegistry` and `UserRegistry` interfaces an app augments once:

  ```ts
  // bootstrap/app.ts
  import type { ConfigOf, RoutesOf } from '@strutvane/framework'

  declare module '@strutvane/framework' {
    interface RouteRegistry extends RoutesOf<[typeof web, typeof api]> {}
    interface ConfigRegistry extends ConfigOf<typeof config> {}
    interface UserRegistry { user: User }
  }
  ```

- **Facades** live on `@strutvane/framework/facades` (`Log`, `Cache`, `DB`, `Route`, `Storage`, `Http`, `Event`, `Crypt`, `Url`, `Queue`, `Bus`, `Mail`, `Notification`; `Hash` is not available yet: every member throws `facade_not_available`). They resolve from the current app's container, so tests can swap them, and the `Route` facade never shadows the `Route` builder.
- **The database in requests:** models work in controllers, route closures, middleware, listeners and commands with no setup; see [The database in requests](database.md#the-database-in-requests).
- **Not found and OPTIONS (0.5.7, B-18).** Errors are problem+json. One exception: a browser navigation (`GET`/`HEAD` with `text/html` in `Accept`) to a page that does not exist, outside the API prefix and without `json` in `Accept`, gets a small HTML 404 page (status, title and trace id only; no script, its own strict CSP; the error's own headers kept). Because the same URL can answer either way, every `GET`/`HEAD` 404 carries `Vary: Accept`. The API prefix is matched on the path the router serves, so `/%61pi/…` is an API path too. `OPTIONS` on a path that has routes answers `204` with `Allow` (also a CORS preflight while CORS is off: no CORS headers, so the browser still blocks the request); `OPTIONS` on an unknown path is a 404, and other missing methods stay `405` with `Allow`.
- **Serving.** `node strut start` (and `dev`) boots `bootstrap/app.ts` before the port opens (`startApplication()`); a broken route or a weak key never starts serving. `--force-debug` starts anyway with `APP_DEBUG=true` in production (debug pages stay off), as the `debug_in_production` hint says. In production `APP_URL` must be https: the session, CSRF and maintenance-bypass cookies are `Secure` and `__Host-` only then. See [Production requires an https `APP_URL`](security.md#production-requires-an-https-app_url) for the rules (0.6 refuses to start; `APP_REQUIRE_HTTPS=false` is the opt-out). The Node adapter hands the app the socket peer and `waitUntil`, so deferred work runs after the response and a graceful stop waits for it.
- **Commands.** `node strut list` (`help` is an alias) shows the app commands: `optimize`, `config:cache`, `route:cache`, `event:cache` (and their `:clear`), `event:list`, `route:list [--security]` (`routes` is the same listing; paths a package answers from the `http.onRequest` hook before routing, such as `@strutvane/auth`'s `/api/auth/*`, are not routes, so it names those hooks under the table), `cache:clear`, `cache:forget`, `cache:table`, `cache:prune-stale`, `key:rotate`, `env:encrypt`/`env:decrypt`, `down`/`up`, `log:tail`, `log:list`, `log:clear`, `session:flush`, `security:check [--audit]`, `storage:link [--force]`, `storage:unlink`, the `queue:*` commands ([queues.md](queues.md)), `mail:test <to> [--mailer]`, `notifications:table`, `notifications:prune`, the scheduler's `schedule:*` ([scheduler.md](scheduler.md)), `make:command`, `make:rule`, `make:observer`, `make:controller [--resource] [--model=<Model>]`, `make:test <Name> [--unit] [--model=<Model>]` (a feature test in `tests/feature/` that boots the app in-process and sends requests to `app.handle()`, migrating the test database first through `tests/support/test-database.ts` when the app has it, or with `--unit` a test in `tests/unit/` that boots nothing; like Laravel's, `OrderTotalsTest` and `OrderTotals` name the same file, `order-totals.test.ts`, while `Latest` stays `latest.test.ts`), plus the commands the app registers with `withCommands()`. A `BootError` is reported with its hint and exit code 3.

## Error codes (lowercase since 0.2)

Every code is lowercase `snake_case` from 0.2 (CONSISTENCY #68, #123): HTTP problem codes (`NOT_FOUND` → `not_found`, `VALIDATION_FAILED` → `validation_failed`), CLI `--json` error codes (`PROJECT_NOT_FOUND` → `project_not_found`), devkit, container and model-DSL codes. Each new name is the old one in lower case; `LEGACY_ERROR_CODES` (from `@strutvane/framework/core`) is the full table. The old names still work, deprecated: `new StrutvaneError('NOT_FOUND')` carries `not_found`, the error registry finds an old name, and an app's own uppercase code is still accepted. Each prints one `DeprecationWarning` (code `STRUTVANE_UPPERCASE_ERROR_CODE`); a later release removes them. Clients that compare `problem.code` must switch to the lowercase names, and catalog keys become `errors.<new code>.title`.

Validation issues also carry `field`, the dotted path (`items.0.title`), next to `path` (CONSISTENCY #69).

## The URL `dev` and `start` print (framework#127, 0.6.1)

`node strut dev` and `node strut start` print the address that can sign in: `APP_URL` when it names this server (a wildcard bind in Docker, or a loopback bind on the same port, so `http://localhost:3000` rather than `http://127.0.0.1:3000`), else the listening URL. Two different addresses (`127.0.0.1` and `[::1]`) are never treated as one server; `localhost` in `APP_URL` matches either. When a local `APP_URL` (plain http, loopback) is not the printed address, for example `--port 3100` with `APP_URL` still on 3000, the "Server started" log adds a warning with the fix (`APP_URL=http://localhost:3100` in `.env`, or start on `APP_URL`'s port), because sign-in from a page that is not at `APP_URL` is refused. An https or non-loopback `APP_URL` is a proxy in front (production behind nginx binds `127.0.0.1` on purpose) and never gets that advice. With `APP_ENV=local`, `node strut dev --port 3100` does that for you, for that run only: a plain-http loopback `APP_URL` on another port becomes `http://localhost:3100` (same host form and path) in the server's environment, and one line says so; `.env` is not written. An https or custom-host `APP_URL`, a wildcard bind (a container) and every other environment keep today's behaviour.
