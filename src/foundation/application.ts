/**
 * The application: Laravel's `bootstrap/app.php`, as a fluent builder over the framework's core.
 *
 * ```ts
 * export default Application.configure({ basePath: dirname(import.meta.dirname) })
 *   .withConfig(config)
 *   .withProviders([AppServiceProvider])
 *   .withRouting({ web, api, bindings: { post: Post } })
 *   .withMiddleware((m) => m.validateCsrfTokens({ except: ['api/webhooks/*'] }))
 *   .withExceptions((e) => e.dontReport(PaymentDeclined))
 *   .create()
 * ```
 *
 * **One core, not two.** The application wraps a core application (`core/application.ts`:
 * container with typed tokens, logger, clock, ids, messages, error registry, events, hooks) and
 * runs every provider through it: core `Provider` objects and Laravel-style `ServiceProvider`
 * classes alike, every `register()` before any `boot()`, and shutdown in reverse through the core.
 *
 * `create()` is cheap and does no I/O. The work happens in `boot()` (lazy and idempotent: the
 * first request or command calls it): config and env are validated, the boot guards run,
 * providers register then boot, routes are compiled and *every* route is checked (middleware
 * aliases, abilities, bindings, policies, internal tables), so a mistake fails at start-up and in
 * `node strut route:list`, not on the first request.
 *
 * @module
 */

import type { Policy } from '../auth/gate.ts'
import { PolicyRegistry, PolicyRegistryToken } from '../auth/policies.ts'
import { CacheManagerToken } from '../cache/contract.ts'
import { CacheDriverRegistry, CacheDriverRegistryToken } from '../cache/drivers.ts'
import { CacheToken, ManagedCacheService } from '../cache/service.ts'
import { cacheValueLimits, createCacheManager } from '../cache/store.ts'
import type { AnyCommand } from '../console/framework/command.ts'
import type { Actor } from '../contracts/actor.ts'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type HttpResponseHookPayload,
} from '../contracts/http-hooks.ts'
import type { Logger } from '../contracts/logger.ts'
import { MANIFEST_PATH } from '../contracts/manifest.ts'
import type { ScreenRegistry } from '../contracts/screens.ts'
import {
  type AppState,
  type Application as CoreApplication,
  createApp,
  type Provider,
  ProviderError,
  type ShutdownReport,
} from '../core/application.ts'
import { type Clock, systemClock } from '../core/clock.ts'
import type { DeepReadonly } from '../core/config.ts'
import type { Container, Token } from '../core/container.ts'
import { currentContext, runWithContext } from '../core/context.ts'
import { NotFoundError, StrutvaneError } from '../core/errors/errors.ts'
import { createMessages, type MessageCatalog } from '../core/messages/catalog.ts'
import { negotiateLocale } from '../core/messages/locale.ts'
import {
  ClockToken,
  ErrorRegistryToken,
  EventBusToken,
  HooksToken,
  IdGeneratorToken,
  LoggerToken,
  MessagesToken,
  PermissionProviderToken,
  ResourceCatalogToken,
  ScreenRegistryToken,
} from '../core/tokens.ts'
import type { Connection } from '../database/db/connection.ts'
import { runWithConnections } from '../database/db/manager.ts'
import { configureOrm, ormConfig } from '../database/orm/config.ts'
import { OrmUsageError } from '../database/orm/errors.ts'
import { type ModelEventDispatcher, runWithModelEvents } from '../database/orm/events.ts'
import { maxListPageSize } from '../database/orm/resource.ts'
import { leaveTenantFreeScope, runWithTenant } from '../database/orm/tenancy.ts'
import { runWithoutTenant } from '../database/orm/tenant-scope.ts'
import { ExceptionHandler, ExceptionsConfig } from '../exceptions/handler.ts'
import { ExceptionHandlerToken } from '../exceptions/report.ts'
import { type AdminExposure, adminExposure, isLocalRequest } from '../http/app/admin-guard.ts'
import { type HttpContext as Ctx, HttpContext, runWithHttpContext } from '../http/app/context.ts'
import { cspReportRoutes } from '../http/app/csp-report.ts'
import { checkCsrf } from '../http/app/csrf.ts'
import type { ExceptionRenderer, ExceptionRequestInfo } from '../http/app/errors.ts'
import { GeneratedResourcesToken, readGeneratedResources } from '../http/app/generated-resources.ts'
import {
  corsPreflightStage,
  decorateResponse,
  type KernelStage,
  MaintenanceCheckToken,
  maintenanceStage,
  runStages,
  timeoutStage,
  trustedHostStage,
} from '../http/app/kernel.ts'
import {
  apiVersionOf,
  buildAppManifest,
  type ManifestResource,
  readAppMetadata,
} from '../http/app/manifest.ts'
import { buildManifestScreens, ScreenFailureLog } from '../http/app/manifest-screens.ts'
import { MemoryCacheStore } from '../http/app/memory-cache.ts'
import {
  buildMiddleware,
  type Middleware,
  MiddlewareConfig,
  MiddlewareConfigToken,
  type MiddlewareReference,
} from '../http/app/middleware.ts'
import { CORE_ALIASES } from '../http/app/protections.ts'
import type { RequestState } from '../http/app/request-state.ts'
import { ambiguousResourceTypes, createResourceCatalog } from '../http/app/resource-catalog.ts'
import { checkResourceAccess, ResourceController } from '../http/app/resource-controller.ts'
import {
  isInternalResource,
  type ResourceModel,
  type ResourceRecord,
} from '../http/app/resource-model.ts'
import {
  type ResolvedRouteMiddleware,
  resolveRouteMiddleware,
} from '../http/app/route-middleware.ts'
import { type RouteSecurityProfile, securityProfile } from '../http/app/security-profile.ts'
import { isRouteGate, ServedPoliciesToken, type ServedPolicy } from '../http/app/served-policies.ts'
import { RateLimitStoreToken, resolveLimiter } from '../http/app/throttle.ts'
import { type WebUiAnswer, type WebUiOptions, webUiResponder } from '../http/app/web-ui.ts'
import { matchesPathPattern } from '../http/csrf.ts'
import { IdempotencyStoreToken, MemoryIdempotencyStore } from '../http/idempotency.ts'
import { forwardedClient } from '../http/proxy.ts'
import { routerPath } from '../http/router-path.ts'
import { acceptRequestId } from '../http/security.ts'
import {
  type SessionCookie,
  SessionCookieToken,
  sessionCookieName,
} from '../http/session-cookie.ts'
import { UI_FALLTHROUGH_HEADER } from '../http/ui-paths.ts'
import { appLoggingConfig, asLoggingBootError, createAppLogManager } from '../logging/app.ts'
import { type LoggingConfigResult, resolveLoggingConfig } from '../logging/config.ts'
import { runWithLogContext } from '../logging/context.ts'
import type { LogManager } from '../logging/manager.ts'
import { LogManagerToken } from '../logging/token.ts'
import { MailDriverRegistry, MailDriverRegistryToken } from '../mail/drivers.ts'
import { checkMaintenance } from '../maintenance/maintenance.ts'
import { applicationMessages, registerApplicationErrors } from '../messages.ts'
import {
  NotificationChannelRegistry,
  NotificationChannelRegistryToken,
} from '../notifications/channels.ts'
import { bindQueue, QueueManagerToken } from '../queue/config.ts'
import { warnJobTimeouts } from '../queue/manager.ts'
import { extraBase } from '../routing/resource-extras.ts'
import {
  defineRoutes,
  Route,
  type RouteEntry,
  type RoutesSource,
  routeEntries,
} from '../routing/route.ts'
import {
  actionLabel,
  allowedMethods,
  type CompiledFallback,
  type CompiledRoute,
  compileRoutes,
  fallbackFor,
  matchRoute,
} from '../routing/router.ts'
import type { ControllerClass } from '../routing/types.ts'
import { UrlGenerator, UrlGeneratorToken } from '../routing/url.ts'
import { type AppFilesystemsConfig, storageFromConfig } from '../runtime/storage-config.ts'
import type { ScheduleDefinition } from '../schedule/schedule.ts'
import type { AppMetadata } from '../schema/generate/metadata.ts'
import { isHttpsAppUrl } from '../security/app-url.ts'
import { checkBootGuards } from '../security/boot-guards.ts'
import { Encrypter, EncrypterToken } from '../security/encrypter.ts'
import { HttpClient, HttpClientToken } from '../security/http.ts'
import { httpClientOptionsFromConfig } from '../security/http-config.ts'
import { inCidr, parseIp } from '../security/ip.ts'
import { type Keyring, KeyringToken } from '../security/keyring.ts'
import { createCspNonce } from '../security/secure-headers.ts'
import { type ResolvedSecurity, SecurityToken } from '../security/settings.ts'
import {
  MemoryUsedSignatureStore,
  UrlSigner,
  UrlSignerToken,
  UsedSignatureStoreToken,
} from '../security/signer.ts'
import { SessionStoreToken } from '../session/contract.ts'
import { FileSessionStore } from '../session/file-store.ts'
import { StorageDriverRegistry, StorageDriverRegistryToken } from '../storage/drivers.ts'
import { createStorageManager } from '../storage/manager.ts'
import { type PublicMount, publicMounts, servePublicFile } from '../storage/public-files.ts'
import {
  type SignedFileOptions,
  serveSignedFileFrom,
  signedFileMounts,
} from '../storage/serve-signed.ts'
import { closestMatch } from '../support/str.ts'
import { StorageManagerToken } from '../tokens.ts'
import { BootError, isBootError } from './boot-error.ts'
import type { CacheUse } from './bootstrap-cache.ts'
import {
  fingerprintOnce,
  loadConfigWithCache,
  loadListeners,
  routeCacheUse,
  routeManifest,
} from './cached-boot.ts'
import {
  type ConfigFiles,
  type ConfigRepository,
  ConfigRepositoryToken,
  loadConfig,
} from './config.ts'
import { runInApplication } from './current.ts'
import {
  bindDatabase,
  bindDatabaseManager,
  configureTenancy,
  DatabaseConnectionToken,
  databaseEnv,
  loadRelationAllowList,
  loadSchemaSnapshot,
  registerGlobalFrameworkTables,
} from './database.ts'
import { DatabaseManagerToken } from './database-connections.ts'
import { defaultDatabaseSettings } from './database-safety.ts'
import { type EnvSource, loadEnvSource } from './env.ts'
import { configuredFrameworkTables, queueFrameworkTables } from './framework-tables.ts'
import { buildUnchecked } from './inject.ts'
import { ListenerRegistry } from './listeners.ts'
import { bindMail } from './mail.ts'
import { spoofedMethod } from './method-spoofing.ts'
import { AppModelCatalog, ModelCatalogToken } from './model-catalog.ts'
import { NavigationRegistry } from './navigation.ts'
import { bindNotifications } from './notifications.ts'
import { PackageMessages } from './package-messages.ts'
import { type AnyProvider, isProviderClass, type ServiceProvider } from './provider.ts'
import { bindNotificationQueue } from './queued-notifications.ts'
import { AppScreenRegistry } from './screens.ts'

/**
 * A model class route model binding can use: `{post}` → `Post.resolveRouteBinding(value)`, a 404
 * when it returns `null`.
 *
 * @example
 * const bindings: Record<string, BindableModel> = { post: Post }
 */
export interface BindableModel {
  readonly name: string
  resolveRouteBinding(
    value: string,
    field?: string,
    options?: { readonly withTrashed?: boolean },
  ): Promise<object | null>
}

/**
 * `withRouting` options, Laravel's `withRouting(web:, api:, health:)`.
 *
 * @example
 * .withRouting({ web, api, health: '/up', bindings: { post: Post } })
 */
export interface RoutingOptions {
  /** `routes/web.ts`: a routes list or a `(router) => { … }` callback. Gets the `web` group. */
  readonly web?: RoutesSource
  /** `routes/api.ts`: gets the `api` group and the `apiPrefix`. */
  readonly api?: RoutesSource
  /** Prefix for API routes. Default `/api`. */
  readonly apiPrefix?: string
  /** The liveness route answering `{"status":"ok"}` (CONSISTENCY #45). Default `/up`. */
  readonly health?: string
  /** Route model binding: a `{post}` parameter is resolved through `Post`, or a 404. */
  readonly bindings?: Readonly<Record<string, BindableModel>>
}

/**
 * What `app.handle()` may know about the connection.
 *
 * @example
 * await app.handle(request, { ip: socket.remoteAddress })
 */
export interface RequestInfo {
  /** The peer address from the socket (never from headers). */
  readonly ip?: string
  /**
   * Run work that must not delay the response (deferred tasks, terminable middleware) after it
   * is sent: the Node adapter passes a function that keeps the promise alive. Without it, that
   * work finishes before `handle()` resolves (deterministic tests).
   */
  readonly waitUntil?: (work: Promise<void>) => void
  /**
   * Test-only switches set by the test client (never by a request): refused unless
   * APP_ENV=testing, so they can never weaken a real deployment.
   */
  readonly testing?: { readonly withoutCsrf?: boolean; readonly actor?: Actor | object }
}

/** Everything the builder collected. */
interface Blueprint {
  readonly basePath: string
  readonly env: EnvSource | undefined
  config: ConfigFiles
  providers: AnyProvider[]
  routing: RoutingOptions
  readonly middleware: ((config: MiddlewareConfig) => void)[]
  readonly exceptions: ((config: ExceptionsConfig) => void)[]
  readonly commands: AnyCommand[]
  readonly schedules: ScheduleDefinition[]
}

/**
 * The fluent builder returned by {@link Application.configure}.
 *
 * @example
 * Application.configure({ basePath }).withRouting({ api }).create()
 */
export class ApplicationBuilder {
  readonly #blueprint: Blueprint

  constructor(basePath: string, env: EnvSource | undefined) {
    this.#blueprint = {
      basePath,
      env,
      config: {},
      providers: [],
      routing: {},
      middleware: [],
      exceptions: [],
      commands: [],
      schedules: [],
    }
  }

  /**
   * The config files (`config/index.ts` exports them as one object).
   *
   * @example
   * .withConfig({ app, database })
   */
  withConfig(files: ConfigFiles): this {
    this.#blueprint.config = { ...this.#blueprint.config, ...files }
    return this
  }

  /**
   * The service providers (`bootstrap/providers.ts`): classes and core provider objects.
   *
   * @example
   * .withProviders([AppServiceProvider])
   */
  withProviders(providers: readonly AnyProvider[]): this {
    this.#blueprint.providers = [...this.#blueprint.providers, ...providers]
    return this
  }

  /**
   * Routes files, the health route and model bindings.
   *
   * @example
   * .withRouting({ web, api, bindings: { post: Post } })
   */
  withRouting(options: RoutingOptions): this {
    this.#blueprint.routing = { ...this.#blueprint.routing, ...options }
    return this
  }

  /**
   * Configure middleware aliases, groups, rate limiters, abilities and app-wide security.
   *
   * @example
   * .withMiddleware((m) => m.alias({ admin: EnsureAdmin }).rateLimiter('api', { maxAttempts: 120, decaySeconds: 60 }))
   */
  withMiddleware(configure: (middleware: MiddlewareConfig) => void): this {
    this.#blueprint.middleware.push(configure)
    return this
  }

  /**
   * Configure exception reporting and rendering.
   *
   * @example
   * .withExceptions((e) => e.dontReport(PaymentDeclined))
   */
  withExceptions(configure: (exceptions: ExceptionsConfig) => void): this {
    this.#blueprint.exceptions.push(configure)
    return this
  }

  /**
   * App commands for `node strut` (Laravel's `routes/console.php` / `withCommands`).
   *
   * @example
   * .withCommands([inspire])
   */
  withCommands(commands: readonly AnyCommand[]): this {
    this.#blueprint.commands.push(...commands)
    return this
  }

  /**
   * The scheduled tasks (Laravel's `routes/console.php` schedule / `withSchedule`): the default
   * export of `routes/console.ts`, made with `defineSchedule`. `node strut schedule:run` runs it.
   *
   * @example
   * import schedule from '../routes/console.ts'
   * Application.configure({ basePath }).withSchedule(schedule).create()
   */
  withSchedule(definition: ScheduleDefinition): this {
    if (typeof definition !== 'function')
      throw new BootError(
        'invalid_schedule',
        'withSchedule() needs a schedule definition.',
        'Export defineSchedule((schedule) => { … }) from routes/console.ts and pass it: .withSchedule(schedule).',
      )
    this.#blueprint.schedules.push(definition)
    return this
  }

  /**
   * Build the application. No I/O happens here.
   *
   * @example
   * export default Application.configure({ basePath }).withRouting({ api }).create()
   */
  create(): Application {
    return new Application(this.#blueprint)
  }
}

/** What exists once the app has booted. */
interface BootedState {
  readonly config: ConfigRepository
  readonly environment: string
  readonly showDetails: boolean
  readonly routes: readonly CompiledRoute[]
  readonly fallbacks: readonly CompiledFallback[]
  readonly middleware: ReadonlyMap<CompiledRoute, ResolvedRouteMiddleware>
  readonly security: ResolvedSecurity
  readonly sessionCookie: SessionCookie
  readonly renderer: ExceptionRenderer
  readonly stages: readonly KernelStage[]
  readonly logger: Logger
  readonly apiPrefix: string
  /** The web UI for unmatched `GET`/`HEAD` requests ({@link Application.serveUi}). */
  readonly ui: ((request: Request) => Promise<WebUiAnswer>) | undefined
}

/** Per-request bookkeeping the kernel needs after the response is built. */
interface RequestRun {
  hookHeaders: Headers | undefined
  route: CompiledRoute | undefined
  readonly terminables: { readonly middleware: Middleware; readonly ctx: Ctx }[]
}

const KERNEL = 'strutvane.kernel'
const KERNEL_CHECKS = 'strutvane.kernel.checks'
const DEFAULT_HEALTH = '/up'
/** How long shutdown waits for queued log records to be written (bounded: a hung disk never hangs the exit). */
const LOG_SHUTDOWN_MS = 2_000

/**
 * A Strutvane application. One per process normally; tests create as many as they like.
 *
 * @example
 * const response = await app.handle(new Request('http://localhost/up'))
 */
export class Application implements CoreApplication<object> {
  /** The project root (`bootstrap/..`). */
  readonly basePath: string
  /** Navigation entries from the app and packages, for the sidebar. */
  readonly navigation: NavigationRegistry = new NavigationRegistry()
  /** Admin screens from add-ons (RFC-0016), bound to `ScreenRegistryToken`. */
  readonly #screens = new AppScreenRegistry()
  /**
   * What providers get from `ScreenRegistryToken`: `for()` only. Freezing, checking and reading
   * the entries stay with the application, so no add-on can freeze the registry early or read
   * another package's registrations.
   */
  readonly #screensFacade: ScreenRegistry = Object.freeze({
    for: (packageName: string) => this.#screens.for(packageName),
  })
  /** Logs failing screen checks at most once a minute (created on the first manifest). */
  #screenFailures: ScreenFailureLog | undefined
  /** Listeners (discovered in app/listeners, or from bootstrap/cache/events.json). */
  readonly events: ListenerRegistry
  /** What boot did with each bootstrap cache: used, ignored (stale, other key, tampered) or none. */
  cacheStatus: Readonly<Record<'config' | 'routes' | 'events', CacheUse>> = {
    config: 'none',
    routes: 'none',
    events: 'none',
  }
  readonly #blueprint: Blueprint
  /** `#implicitBinding` answers, per controller class. */
  readonly #implicitModels = new Map<unknown, BindableModel | undefined>()
  readonly #core: CoreApplication<object>
  readonly #middleware = new MiddlewareConfig()
  readonly #exceptions = new ExceptionsConfig()
  readonly #extraRoutes: {
    readonly source: RoutesSource
    readonly prefix: string
    readonly group: string | undefined
  }[] = []
  readonly #commands = new Map<string, AnyCommand>()
  readonly #schedules: ScheduleDefinition[] = []
  #config: ConfigRepository | undefined
  #state: BootedState | undefined
  #booting: Promise<void> | undefined
  #registering = false
  #forceDebug = false
  #webUi: WebUiOptions | undefined
  /**
   * The admin guard's answer at boot (RFC-0030 §4, `http/app/admin-guard.ts`): `loopback-only` when
   * a UI is served without sign-in in local development.
   */
  #adminExposure: AdminExposure = 'everyone'
  /** The resources the manifest describes, collected on the first manifest request. */
  #manifestResources: Promise<ManifestResource[]> | undefined
  /** `.strutvane/resources.json`, read on the first manifest request. */
  #appMetadata: { readonly value: AppMetadata | undefined } | undefined
  /** The ORM's tenant column once boot read the tenancy switch; `undefined` = single-tenant. */
  #tenantColumn: string | undefined
  /** The clock this app gave the ORM for timestamps at boot (RFC-0042 E2), put back at shutdown. */
  #ormClock: Clock | undefined
  /** The merged environment (process env, `.env`, the `env` option), read once at boot. */
  #env: EnvSource | undefined
  /** The env the default connection is built from (set when the kernel boots; see databaseEnv()). */
  #databaseEnv: (() => EnvSource) | undefined
  /** The app's model classes by table (RFC-0029 §6), bound to `ModelCatalogToken`. */
  readonly #modelCatalog: AppModelCatalog = new AppModelCatalog({
    served: () => this.#servedOnce(),
    assertBooted: () => {
      this.#booted('the model catalog')
    },
    warn: (message) => this.make(LoggerToken).warn(message),
    discover: (model) => this.make(PolicyRegistryToken).discover(model),
  })
  /** Message catalogs packages added with {@link Application.addMessages}. */
  readonly #packageMessages = new PackageMessages()
  /** Model events (`post.created`, …) go to this app's event bus, after commit. */
  readonly #modelEvents: ModelEventDispatcher = {
    wants: (type) => this.make(EventBusToken).listenerCount(type) > 0,
    dispatch: async (type, payload, tenantId) => {
      const actor = currentContext()?.actor
      await this.make(EventBusToken).emit(type, payload, {
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(actor !== null &&
        actor !== undefined &&
        typeof actor.id === 'string' &&
        typeof actor.type === 'string'
          ? { actor: { id: actor.id, type: actor.type } }
          : {}),
      })
    },
  }

  constructor(blueprint: Blueprint) {
    this.#blueprint = blueprint
    this.basePath = blueprint.basePath
    this.events = new ListenerRegistry(blueprint.basePath)
    for (const command of blueprint.commands) this.#commands.set(command.name, command)
    this.#schedules.push(...blueprint.schedules)
    this.#core = createApp({
      config: {},
      providers: [
        {
          name: KERNEL,
          // Before every other provider's register(), so each one can reach the screen
          // registry from register() or boot() with app.make(ScreenRegistryToken) (RFC-0016).
          register: () => {
            this.container.value(ScreenRegistryToken, this.#screensFacade)
          },
          boot: () => this.#bootKernel(),
          // The kernel shuts down last (providers stop in reverse).
          shutdown: () => {
            this.#releaseOrmClock()
          },
        },
        ...blueprint.providers.map((provider) => this.#adapt(provider)),
        { name: KERNEL_CHECKS, register: () => undefined, boot: () => this.#bootChecks() },
      ],
    })
    // Before any provider runs, so both can be used (or rebound) in register().
    this.#core.container.singleton(MessagesToken, () =>
      this.#packageMessages.over(createMessages()),
    )
    this.#core.container.value(CacheDriverRegistryToken, new CacheDriverRegistry())
    // RFC-0029 §6: before any provider's register(), the only place app code may register models.
    this.#core.container.value(ModelCatalogToken, this.#modelCatalog)
    this.#core.container.value(MailDriverRegistryToken, new MailDriverRegistry())
    // framework#204: packages add storage drivers (s3, gcs, …) in register(), before storage boots.
    this.#core.container.value(StorageDriverRegistryToken, new StorageDriverRegistry())
    this.#core.container.value(NotificationChannelRegistryToken, new NotificationChannelRegistry())
    // Logging (ADR-0022): the log manager replaces core's stdout fallback as the app's Logger. It
    // is built on first use (the kernel resolves it at boot, after config/logging.ts is loaded),
    // a provider or a test may still rebind LoggerToken, and it is closed (drained, bounded) when
    // the container is disposed: the very last step of shutdown, after every provider stopped,
    // so their shutdown messages are written too.
    this.#core.container
      .singleton(LogManagerToken, () => this.#createLogManager(), {
        dispose: async (manager) => {
          await manager.close(LOG_SHUTDOWN_MS)
        },
      })
      .singleton(LoggerToken, (resolver) => resolver.make(LogManagerToken))
  }

  /**
   * The resolved `config/logging.ts` (channels with every `.env` default applied) and the `.env`
   * problems found, without booting the app. The log commands (`log:tail`, `log:list`,
   * `log:clear`) use it, so they work even when the app can't boot.
   *
   * @example
   * app.loggingConfig().config.channels.daily // { driver: 'daily', dir: '/srv/blog/storage/logs', … }
   */
  loggingConfig(): LoggingConfigResult {
    const config = this.#config ?? this.loadFreshConfig()
    const env = this.#env ?? loadEnvSource(this.basePath, this.#blueprint.env)
    const logging = config.has('logging') ? config.get('logging') : undefined
    const appEnv = config.string('app.env', env['APP_ENV'] ?? 'production')
    try {
      return resolveLoggingConfig(appLoggingConfig(logging), {
        env: { ...env, APP_ENV: appEnv },
        root: this.basePath,
      })
    } catch (error) {
      throw asLoggingBootError(error)
    }
  }

  /** The app's log manager, from `config/logging.ts` and the app's environment. */
  #createLogManager(): LogManager {
    const env = this.#env ?? loadEnvSource(this.basePath, this.#blueprint.env)
    const config = this.#config
    const appEnv = config?.string('app.env', env['APP_ENV'] ?? 'production')
    return createAppLogManager({
      config: config?.has('logging') === true ? config.get('logging') : undefined,
      env,
      root: this.basePath,
      ...(appEnv === undefined ? {} : { appEnv }),
    })
  }

  /**
   * Start building an app, Laravel's `Application::configure(basePath: …)`.
   *
   * @example
   * Application.configure({ basePath: '/srv/blog', env: { APP_ENV: 'testing' } })
   */
  static configure(options: {
    readonly basePath: string
    readonly env?: EnvSource
  }): ApplicationBuilder {
    return new ApplicationBuilder(options.basePath, options.env)
  }

  /** The container (the core application's). Bind test doubles here before boot. */
  get container(): Container {
    return this.#core.container
  }

  /** The core lifecycle state: created, booting, booted, failed, shutting-down, stopped. */
  get state(): AppState {
    return this.#core.state
  }

  /** The whole (frozen) config tree. Throws before boot. */
  get settings(): DeepReadonly<object> {
    return this.configRepository.all
  }

  /**
   * Read a config value by dot path (the core's `app.config()`); unknown paths throw. Use the
   * typed `config()` helper in app code.
   *
   * @example
   * app.config('app.name') // 'Blog'
   */
  config(path: string): unknown {
    return this.configRepository.get(path)
  }

  /** The loaded config repository. Throws before boot. */
  get configRepository(): ConfigRepository {
    if (this.#config !== undefined) return this.#config
    throw notBooted('app.configRepository')
  }

  /**
   * Resolve from the container.
   *
   * @example
   * const logger = app.make(LoggerToken)
   */
  make<TValue>(key: Token<TValue>): TValue {
    return this.#core.container.make(key)
  }

  /** The URL generator. Throws before boot. */
  get url(): UrlGenerator {
    this.#booted('app.url')
    return this.make(UrlGeneratorToken)
  }

  /** The compiled route table, in match order. Throws before boot. */
  get routes(): readonly CompiledRoute[] {
    return this.#booted('app.routes').routes
  }

  /** The fallback routes (one per routes file at most). Throws before boot. */
  get fallbacks(): readonly CompiledRoute[] {
    return this.#booted('app.fallbacks').fallbacks.map((fallback) => fallback.route)
  }

  /** The middleware configuration (aliases, groups, limiters, abilities). */
  get middleware(): MiddlewareConfig {
    return this.#middleware
  }

  /** The checked security settings. Throws before boot. */
  get security(): ResolvedSecurity {
    return this.#booted('app.security').security
  }

  /**
   * The middleware a route runs after every style was applied, plus the opt-outs that shaped it.
   * `route:list --security` prints this.
   *
   * @example
   * app.routeMiddleware(app.routes[0]).optOuts // [{ alias: 'csrf', source: 'route' }]
   */
  routeMiddleware(route: CompiledRoute): ResolvedRouteMiddleware {
    const resolved = this.#booted('app.routeMiddleware()').middleware.get(route)
    if (resolved !== undefined) return resolved
    throw new BootError(
      'unknown_route',
      `${route.uri} is not one of this app's routes.`,
      'Pass a route from app.routes.',
    )
  }

  /**
   * The security view of a route: protections, opt-outs (with where they were written) and
   * warnings, for `route:list --security`.
   *
   * @example
   * app.securityProfile(app.routes[0]).warnings // ['unsafe method with no CSRF check']
   */
  securityProfile(route: CompiledRoute): RouteSecurityProfile {
    return securityProfile(route, this.routeMiddleware(route), this.security)
  }

  /** `APP_ENV`: `local`, `testing`, `staging` or `production`. Throws before boot. */
  get environment(): string {
    return this.#booted('app.environment').environment
  }

  /** `true` when debug details may be shown: APP_DEBUG and a local or testing environment. */
  get showsDebugDetails(): boolean {
    return this.#booted('app.showsDebugDetails').showDetails
  }

  /**
   * Every console command the app and its packages added. Each runs inside
   * `runWithoutTenant('node strut <name>')`: a console command is an operator's tool with no
   * tenant, so its hand-written SQL may name tenant tables (builder queries still need a tenant,
   * `runWithTenant`, or `.unsafeWithoutTenancy(reason)`).
   */
  get commands(): readonly AnyCommand[] {
    return [...this.#commands.values()].map(
      (command): AnyCommand => ({
        ...command,
        run: (ctx) => runWithoutTenant(`node strut ${command.name}`, () => command.run(ctx)),
      }),
    )
  }

  /**
   * Add routes from a package's provider (call it in `register()`). They get their own prefix and
   * middleware group. Without a group they still get the `csrf` middleware (unsafe methods with
   * the session cookie need the session's token); a route that must take
   * cross-site posts (a webhook) opts out with `.withoutMiddleware('csrf')`.
   *
   * @example
   * app.addRoutes(billingRoutes, { prefix: '/api/billing', group: 'api' })
   */
  addRoutes(
    source: RoutesSource,
    options: { readonly prefix?: string; readonly group?: string } = {},
  ): void {
    if (this.#state !== undefined || (this.#booting !== undefined && !this.#registering))
      throw new BootError(
        'routes_after_boot',
        'Routes were added after the app compiled its routes, so they would never be matched.',
        "Call app.addRoutes() in a provider's register() method.",
      )
    this.#extraRoutes.push({ source, prefix: options.prefix ?? '', group: options.group })
  }

  /**
   * Add a console command from a package's provider.
   *
   * @example
   * app.addCommand(billingSyncCommand)
   */
  addCommand(command: AnyCommand): void {
    this.#commands.set(command.name, command)
  }

  /**
   * Every schedule definition: the app's (`withSchedule`) first, then packages' in the order
   * their providers added them. `node strut schedule:*` builds the schedule from these.
   */
  get schedules(): readonly ScheduleDefinition[] {
    return [...this.#schedules]
  }

  /**
   * Add scheduled tasks from a package's provider (`register()` or `boot()`). They join the
   * app's own tasks when a `schedule:*` command builds the schedule.
   *
   * @example
   * app.addSchedule((schedule) => schedule.command('billing:sync').hourly().onOneServer())
   */
  addSchedule(definition: ScheduleDefinition): void {
    if (typeof definition !== 'function')
      throw new BootError(
        'invalid_schedule',
        'addSchedule() needs a schedule definition.',
        'Pass a function: app.addSchedule((schedule) => { schedule.command(…).daily() }).',
      )
    this.#schedules.push(definition)
  }

  /**
   * Run code with this app as the current one, so `route()`, `config()` and the facades work
   * (tests and scripts use it; requests and commands get it automatically).
   *
   * @example
   * const link = await app.run(() => route('posts.index'))
   */
  run<TResult>(work: () => TResult): TResult {
    return this.#scope(work)
  }

  /**
   * Run `work` as this app: helpers and facades find it, and models use its database connection
   * (opened on the first query), never another app's in the same process.
   */
  #scope<TResult>(work: () => TResult): TResult {
    return runInApplication(this, () =>
      runWithConnections(
        { default: () => this.#connection(), named: (name) => this.#namedConnection(name) },
        () => runWithModelEvents(this.#modelEvents, work),
      ),
    )
  }

  /** The app's connection, for the ORM; a friendly error before the kernel bound it. */
  #connection(): Connection {
    if (this.container.has(DatabaseConnectionToken)) return this.make(DatabaseConnectionToken)
    throw new OrmUsageError(
      'no_connection',
      "The database connection is bound when the app boots, so models can't query before that (for example in a provider's register()). Query from boot(), a request or a command; `await app.boot()` first in scripts and tests.",
    )
  }

  /** An extra connection from `config/database.ts` (CONSISTENCY #132), checked on first use. */
  #namedConnection(name: string): Connection {
    if (this.container.has(DatabaseManagerToken))
      return this.make(DatabaseManagerToken).connection(name)
    throw new OrmUsageError(
      'no_connection',
      `The "${name}" database connection is bound when the app boots, so models can't query it before that. Query from boot(), a request or a command; \`await app.boot()\` first in scripts and tests.`,
    )
  }

  /**
   * Read an environment variable: the merged environment the config files saw (process
   * environment, `.env`, and the `env` option of `Application.configure`). Works from the start of
   * boot, so a provider can read a secret in `register()` without putting it in the config tree
   * (where `config:cache` would write it to disk). `undefined` when unset.
   *
   * @example
   * override register(app: Application): void {
   *   const password = app.env('REDIS_PASSWORD')
   * }
   */
  env(name: string): string | undefined {
    const env = this.#env
    if (env === undefined) throw notBooted('app.env()')
    return Object.hasOwn(env, name) ? env[name] : undefined
  }

  /**
   * The env the app's default database connection is built from: the merged environment, then
   * `config/database.ts` over the `DB_*` keys, then the test database when `APP_ENV=testing`. The
   * same values, by the same code path, that the app's own connection uses, so a package that
   * opens its own connection (backup's `BACKUP_DB_*`, which inherit `DB_*`) never maps the config
   * differently and never targets the wrong database (RFC-0029 §5.1).
   *
   * It holds every secret `app.env()` holds (`DB_PASSWORD`, `APP_KEY`): never log it;
   * `describeDatabase()` is the safe form. Throws `not_booted` before the app boots.
   *
   * @example
   * const settings = databaseSettings(app.databaseEnv(), app.basePath, { prefix: 'BACKUP_DB_' })
   */
  databaseEnv(): Readonly<Record<string, string | undefined>> {
    const read = this.#databaseEnv
    if (read === undefined) throw notBooted('app.databaseEnv()')
    return Object.freeze({ ...read() })
  }

  /**
   * Add a package's message catalogs (RFC-0003): its error titles and texts in every language it
   * ships. Call it in a provider's `register()` or `boot()`. Package messages only fill keys the
   * app and the framework don't define, so an app can always reword them in its own catalog.
   *
   * @example
   * override register(app: Application): void {
   *   app.addMessages(REDIS_MESSAGES_EN, REDIS_MESSAGES_PT)
   * }
   */
  addMessages(...catalogs: readonly MessageCatalog[]): void {
    this.#packageMessages.add(catalogs)
  }

  /**
   * Allow booting with APP_DEBUG=true in production (the `--force-debug` flag). Without it the boot
   * guard refuses that combination (CONSISTENCY #19). Call it before the app boots.
   *
   * @example
   * app.forceDebug()
   */
  forceDebug(): this {
    if (this.#booting !== undefined)
      throw new BootError(
        'force_debug_after_boot',
        'forceDebug() was called after the app started booting.',
        'Call it before the first request or command (node strut does it for --force-debug).',
      )
    this.#forceDebug = true
    return this
  }

  /**
   * Serve a web UI next to the API, on the same port: for `GET`/`HEAD` requests that no route and
   * no request hook answered, outside the API base path and the framework's own paths. Files come
   * from a built folder (`node strut start` passes `dist/web`), or the request falls through to the
   * Node adapter's fallback (`node strut dev` passes Vite). Routes always win; an unknown API path
   * stays a problem+json 404. Call it before the app boots.
   *
   * @example
   * app.serveUi({ files: join(app.basePath, 'dist', 'web') })
   */
  serveUi(options: WebUiOptions): this {
    if (this.#booting !== undefined)
      throw new BootError(
        'ui_after_boot',
        'serveUi() was called after the app started booting.',
        'Call it before the first request (node strut start and node strut dev do this for you).',
      )
    this.#webUi = options
    return this
  }

  /**
   * Boot once: config, guards, providers, routes and every start-up check. Safe to call many
   * times (the first call's outcome is shared).
   *
   * @example
   * await app.boot()
   */
  async boot(): Promise<void> {
    this.#booting ??= this.#boot()
    await this.#booting
  }

  /**
   * Build the config from the config files and the environment, ignoring any config cache.
   * `config:cache` uses it, so a cache is always built from the real files.
   *
   * @example
   * const fresh = app.loadFreshConfig()
   */
  loadFreshConfig(): ConfigRepository {
    return loadConfig(this.#blueprint.config, loadEnvSource(this.basePath, this.#blueprint.env))
  }

  /**
   * Stop: providers shut down in reverse, then the container is disposed (the core's shutdown,
   * bounded by a timeout).
   *
   * @example
   * await app.shutdown()
   */
  shutdown(options?: { readonly timeoutMs?: number }): Promise<ShutdownReport> {
    return this.#core.shutdown(options)
  }

  /**
   * Give the ORM the system clock back, unless another app booted since and set its own (two
   * test apps in one worker): a later app's clock must not be undone by an earlier one's shutdown.
   */
  #releaseOrmClock(): void {
    if (this.#ormClock !== undefined && ormConfig().clock === this.#ormClock)
      configureOrm({ clock: systemClock })
    this.#ormClock = undefined
  }

  // -------------------------------------------------------------------------------------------
  // Boot.

  async #boot(): Promise<void> {
    const source = loadEnvSource(this.basePath, this.#blueprint.env)
    this.#env = source
    const fingerprint = fingerprintOnce(this.basePath)
    // Warnings wait in a buffer: resolving the logger now would stop a provider from replacing it.
    const pending: string[] = []
    const buffer = { warn: (message: string): void => void pending.push(message) }
    const loaded = loadConfigWithCache(
      this.basePath,
      this.#blueprint.config,
      source,
      buffer,
      fingerprint,
    )
    const config = loaded.config
    this.#config = config
    const environment = config.string('app.env', source['APP_ENV'] ?? 'production')
    const debug = config.boolean('app.debug', false)
    const guards = checkBootGuards({
      environment,
      debug,
      appKey: configText(config, 'app.key') ?? source['APP_KEY'],
      previousKeys: configText(config, 'app.previous_keys') ?? source['APP_PREVIOUS_KEYS'] ?? '',
      forceDebug: this.#forceDebug,
    })
    pending.push(...guards.warnings)
    const showDetails = debug && (environment === 'local' || environment === 'testing')
    if (debug && !showDetails)
      pending.push(
        'APP_DEBUG=true is ignored outside local and testing environments; errors stay plain.',
      )
    const container = this.container
    container.value(ConfigRepositoryToken, config)
    if (!container.has(KeyringToken)) container.value(KeyringToken, guards.keyring)
    container.value(MiddlewareConfigToken, this.#middleware)
    for (const configure of this.#blueprint.middleware) configure(this.#middleware)
    for (const configure of this.#blueprint.exceptions) configure(this.#exceptions)
    this.#registerCoreMiddleware()
    this.#pending = {
      pending,
      fingerprint,
      config,
      environment,
      showDetails,
      loaded: loaded.use,
      env: source,
    }
    try {
      this.#registering = true
      await this.#scope(() => this.#core.boot())
    } catch (error) {
      throw unwrapProviderError(error)
    } finally {
      this.#registering = false
      this.#pending = undefined
    }
  }

  #pending:
    | {
        readonly pending: readonly string[]
        readonly fingerprint: () => string
        readonly config: ConfigRepository
        readonly environment: string
        readonly showDetails: boolean
        readonly loaded: CacheUse
        readonly env: EnvSource
      }
    | undefined

  /** The first boot step, after every provider registered: defaults, security, routes. */
  async #bootKernel(): Promise<void> {
    this.#registering = false
    // Every provider's register() ran: the model catalog's classes are fixed from here on.
    this.#modelCatalog.freeze()
    const boot = this.#pending
    if (boot === undefined) throw notBooted('kernel boot')
    const { config, environment, showDetails } = boot
    const container = this.container
    const logger = container.make(LoggerToken)
    for (const warning of boot.pending) logger.warn(warning)
    const keyring = container.make(KeyringToken)
    const clock = container.make(ClockToken)
    this.#bindDefaults(keyring)
    const { publicFiles, signedFiles } = this.#bindStorage(config, boot.env)
    // The data layer: the schema and tenancy for the ORM now, the connection on the first query.
    // Configured framework table names are treated as internal (see framework-tables.ts).
    loadSchemaSnapshot(
      this.basePath,
      configuredFrameworkTables({
        queue: config.has('queue') ? config.get('queue') : undefined,
        cache: this.#cacheConfig(),
        notifications: config.has('notifications') ? config.get('notifications') : undefined,
      }),
    )
    // RFC-0009: the relations `migrate` allow-listed; skipped ones are logged once, here.
    loadRelationAllowList(this.basePath, logger)
    this.#tenantColumn = await configureTenancy(this.basePath, config)
    // The queue's tables are shared framework tables under tenancy (hub RFC-0042 §3.4): marked
    // global here, so a `queue:table` migration written before the flag still works.
    registerGlobalFrameworkTables(
      queueFrameworkTables(config.has('queue') ? config.get('queue') : undefined),
      this.#tenantColumn,
      (message, fields) => logger.warn(message, fields),
    )
    // RFC-0042 E2: ORM timestamps come from the app's clock, read after every register(), so a
    // provider (or a test) that rebinds ClockToken is honoured. Process-wide, see OrmConfig.clock.
    configureOrm({ clock })
    this.#ormClock = clock
    // Who may use a policy-less generated resource (config/auth.ts generatedResources; 0.5.6).
    container.value(GeneratedResourcesToken, await readGeneratedResources(this.basePath, config))
    for (const { type, tables } of ambiguousResourceTypes())
      logger.warn(
        `The tables ${tables.join(' and ')} share the resource name "${type}", so the role map of config/auth.ts applies to neither (admins only) and a PermissionProvider is never asked about them. Rename one of the tables, or give each model a policy file (node strut make:policy).`,
      )
    container.value(ServedPoliciesToken, {
      policyFor: (model) => this.#servedPolicy(model),
      listedAlike: async (table) => {
        await this.#servedOnce()
        return this.#listedAlike.has(table)
      },
    })
    // Every connection checks its settings on first use and its runtime role when it opens
    // (CONSISTENCY #132): production refuses, elsewhere the log says what production would refuse.
    const databaseSafety = {
      environment,
      tenantColumn: () => this.#tenantColumn,
      warn: (message: string) => logger.warn(message),
    }
    const defaultDatabase = (): EnvSource => databaseEnv(config, boot.env, environment)
    this.#databaseEnv = defaultDatabase
    bindDatabase(container, { basePath: this.basePath, env: defaultDatabase, ...databaseSafety })
    bindDatabaseManager(container, {
      basePath: this.basePath,
      env: () => boot.env,
      connections: () =>
        config.has('database.connections') ? config.get('database.connections') : undefined,
      defaultSettings: () => defaultDatabaseSettings(defaultDatabase(), this.basePath, environment),
      ...databaseSafety,
    })
    // The queue (RFC-0006): built now so a bad config/queue.ts stops boot; drivers, the failed
    // store and the lock store open the database only on first use.
    bindQueue(container, {
      config: config.has('queue') ? config.get('queue') : undefined,
      env: boot.env,
      environment,
      keys: keyring.deriveAll('queue'),
      clock,
      logger,
      database: () => container.make(DatabaseConnectionToken),
      scope: (work) => this.#scope(work),
    })
    container.make(QueueManagerToken)
    const appUrl = config.string('app.url', 'http://localhost')
    bindMail(container, {
      config,
      env: boot.env,
      environment,
      basePath: this.basePath,
      appUrl,
    })
    bindNotifications(container, { config, environment, tenantColumn: this.#tenantColumn })
    // Queued notifications ride on the queue (job strutvane.notification.send), unless a provider
    // bound its own NotificationQueueToken.
    bindNotificationQueue(container)
    const sessionCookie = container.has(SessionCookieToken)
      ? container.make(SessionCookieToken)
      : sessionCookieName({
          ...(config.has('session.cookie') ? { base: String(config.get('session.cookie')) } : {}),
          // The one https rule (isHttpsAppUrl): `HTTPS://…` gets Secure + __Host- too.
          secure: isHttpsAppUrl(appUrl),
        })
    if (!container.has(SessionCookieToken)) container.value(SessionCookieToken, sessionCookie)
    // TRUST_PROXY (config/app.ts `trustProxy`): the proxy count the generated config documents.
    // withMiddleware's own trustProxies() wins; a value that is not a number stops the boot.
    const trustProxy = config.has('app.trustProxy') ? config.get('app.trustProxy') : undefined
    if (trustProxy !== undefined && typeof trustProxy !== 'number')
      throw new BootError(
        'insecure_configuration',
        `config('app.trustProxy') is ${JSON.stringify(trustProxy)}, not a number of proxies.`,
        'Set TRUST_PROXY in .env to how many proxies run in front of the app (0 to 32; 0 = none), read with env.integer() in config/app.ts.',
      )
    // config/session.ts `csrf` ({ except, origins }), the place the changelogs and SessionConfig
    // document: merged with withMiddleware's validateCsrfTokens(), checked (and refused when
    // malformed) by the security settings. Before 0.5.1 it was ignored here.
    const configuredCsrf = config.has('session.csrf') ? config.get('session.csrf') : undefined
    const security = this.#middleware.security.resolve({
      appUrl,
      environment,
      keyring,
      sessionCookie,
      ...(trustProxy === undefined ? {} : { configuredProxyHops: trustProxy }),
      ...(configuredCsrf === undefined ? {} : { configuredCsrf }),
    })
    container.value(SecurityToken, security)
    const errors = container.make(ErrorRegistryToken)
    registerApplicationErrors(errors)
    const messages = applicationMessages(container.make(MessagesToken))
    const renderer = new ExceptionHandler(this.#exceptions, {
      showDetails,
      environment,
      basePath: this.basePath,
      logger,
      messages,
      errors,
      now: () => clock.now(),
    })
    container.value(ExceptionHandlerToken, renderer)
    const apiPrefix = this.#blueprint.routing.apiPrefix ?? '/api'
    const { routes, fallbacks } = this.#compileRoutes(apiPrefix)
    const middleware = new Map<CompiledRoute, ResolvedRouteMiddleware>()
    for (const route of [...routes, ...fallbacks.map((fallback) => fallback.route)])
      middleware.set(route, resolveRouteMiddleware(route, this.#middleware))
    container.value(
      UrlGeneratorToken,
      new UrlGenerator(routes, {
        appUrl,
        signer: () => container.make(UrlSignerToken),
        now: () => clock.now(),
      }),
    )
    const stages: KernelStage[] = [trustedHostStage(security)]
    // Signed links of private disks (`temporaryUrl()`, #131) before the public disks: the
    // skeleton's private `local` disk signs under `/storage/local`, inside the public disk's
    // `/storage`. Only requests that carry a signature are taken; the signature and its expiry are
    // the authorisation, so like public files they never reach the router or its middleware.
    if (signedFiles.length > 0)
      stages.push(
        async (ctx, next) => (await serveSignedFileFrom(ctx.request, signedFiles)) ?? next(),
      )
    // Public disks (`/storage/…`) right after the host check: like files a web server serves,
    // they stay readable during maintenance, and never reach the router or its middleware.
    if (publicFiles.length > 0)
      stages.push(async (ctx, next) => (await servePublicFile(ctx.request, publicFiles)) ?? next())
    if (container.has(MaintenanceCheckToken))
      stages.push(
        maintenanceStage(container.make(MaintenanceCheckToken), {
          basePath: this.basePath,
          keyring,
          healthPath: this.#blueprint.routing.health ?? DEFAULT_HEALTH,
          now: () => clock.now(),
          secureCookies: environment === 'production',
        }),
      )
    stages.push(corsPreflightStage(security), timeoutStage(this.#middleware.timeoutMs))
    this.#state = {
      config,
      environment,
      showDetails,
      routes,
      fallbacks,
      middleware,
      security,
      sessionCookie,
      renderer,
      stages,
      logger,
      apiPrefix,
      ui: this.#webUi === undefined ? undefined : webUiResponder(this.#webUi, apiPrefix),
    }
    warnUnmatchedCsrfExceptions(security, routes, logger)
    const routeUse = routeCacheUse(
      this.basePath,
      keyring,
      logger,
      routeManifest(routes, (route) => this.routeMiddleware(route)).hash,
      boot.fingerprint,
    )
    const listeners = await loadListeners(this.basePath, keyring, logger, boot.fingerprint)
    this.events.useDiscovered(listeners.entries)
    this.events.attach(container.make(EventBusToken), container)
    this.cacheStatus = { config: boot.loaded, routes: routeUse, events: listeners.use }
  }

  /** The last boot step, after every provider booted: the route checks (unless a route cache vouches). */
  async #bootChecks(): Promise<void> {
    // First: a UI without sign-in outside local development stops the boot, whatever else is
    // cached. After every provider registered, so auth's PermissionProviderToken is seen.
    this.#adminExposure = adminExposure({
      environment: this.#booted('the admin guard').environment,
      servesUi: this.#webUi !== undefined,
      signIn: this.container.has(PermissionProviderToken),
    })
    await this.#checkScreens()
    // Every provider booted, so every package job is registered: one whose timeout its
    // connection's retryAfter can't hold would be refused at each dispatch (media-library#14).
    if (this.container.has(QueueManagerToken))
      warnJobTimeouts(this.make(QueueManagerToken), this.make(LoggerToken))
    if (this.cacheStatus.routes === 'used') return
    await this.#checkRoutes()
  }

  /**
   * Freeze the screen registry (RFC-0016 §3.3) and check what needs the whole app: label keys
   * exist in a catalog, and no screen path collides with a route, the API, the manifest or a
   * resource page (§3.4). The registry must still be the framework's own: a provider that rebinds
   * `ScreenRegistryToken` would skip every check, so that stops the boot.
   */
  async #checkScreens(): Promise<void> {
    const registry = this.#screens
    registry.freeze()
    // Served in the manifest too (RFC-0016 §8 answer 4): fixed from here on, like the screens.
    this.navigation.freeze()
    if (this.make(ScreenRegistryToken) !== this.#screensFacade)
      throw new BootError(
        'screen_registry_rebound',
        'A provider rebound ScreenRegistryToken.',
        "Don't rebind it: add screens with app.make(ScreenRegistryToken).for('<package>').add(…).",
      )
    if (registry.entries().length === 0) return
    const booted = this.#booted('screen checks')
    const apiPrefix = booted.apiPrefix.replace(/\/+$/, '').toLowerCase()
    const resources = await this.#manifestResourcesOnce(booted)
    const within = (path: string, base: string): boolean =>
      base !== '' && (path === base || path.startsWith(`${base}/`))
    registry.check(this.make(MessagesToken), (path) => {
      const lower = path.toLowerCase()
      if (within(lower, apiPrefix)) return `is under the API base path ${booted.apiPrefix}`
      if (within(lower, '/.well-known')) return 'is under /.well-known'
      for (const resource of resources)
        if (within(lower, `/${resource.path.toLowerCase()}`))
          return `is the page of the ${resource.metadata.model} resource (/${resource.path})`
      // The server answers its own routes first, so the UI would never draw the screen there.
      const route = matchRoute(booted.routes, 'GET', path)?.route
      if (route !== undefined) return `is served by the route GET ${route.uri}`
      return undefined
    })
  }

  /** {@link Application.#collectManifestResources}, collected once and shared with the manifest. */
  #manifestResourcesOnce(booted: BootedState): Promise<ManifestResource[]> {
    this.#manifestResources ??= this.#collectManifestResources(booted).catch((error: unknown) => {
      this.#manifestResources = undefined
      throw error
    })
    return this.#manifestResources
  }

  /** Bindings every app has. Defaults only fill gaps: a provider's binding wins. */
  #bindDefaults(keyring: Keyring): void {
    const container = this.container
    const clock = container.make(ClockToken)
    const fill = <TValue>(key: Token<TValue>, make: () => TValue): void => {
      if (!container.has(key)) container.singleton(key, make)
    }
    fill(EncrypterToken, () => new Encrypter(keyring))
    fill(UsedSignatureStoreToken, () => new MemoryUsedSignatureStore({ now: () => clock.now() }))
    fill(
      UrlSignerToken,
      () => new UrlSigner(keyring, { usedSignatures: container.make(UsedSignatureStoreToken) }),
    )
    // config/http.ts (optional, RFC-0042 N1) is checked now, so a bad value stops the boot even
    // when the client is first used much later (or a provider binds its own).
    const httpOptions = httpClientOptionsFromConfig(
      this.configRepository.has('http') ? this.configRepository.get('http') : undefined,
    )
    fill(HttpClientToken, () => new HttpClient(httpOptions))
    fill(MaintenanceCheckToken, () => checkMaintenance)
    fill(CacheManagerToken, () => {
      const drivers = container.make(CacheDriverRegistryToken)
      drivers.seal()
      return createCacheManager({
        basePath: this.basePath,
        clock,
        config: this.#cacheConfig(),
        drivers: drivers.factories,
        // The `database` store uses the app's connection, looked up (and opened) on first use.
        connection: () => {
          if (!container.has(DatabaseConnectionToken))
            throw new BootError(
              'cache_database_unavailable',
              'A database cache store was used, but this app has no database connection.',
              'Configure config/database.ts and DB_* in .env, or use the file store (CACHE_STORE=file).',
            )
          return container.make(DatabaseConnectionToken)
        },
      })
    })
    // Repositories over whatever manager is bound (a package's included): tenant scoping, JSON
    // checks, tags, locks and flexible for every store.
    fill(
      CacheToken,
      () =>
        new ManagedCacheService({
          manager: () => container.make(CacheManagerToken),
          clock,
          logger: container.make(LoggerToken),
          valueLimits: cacheValueLimits(this.#cacheConfig()),
        }),
    )
    fill(SessionStoreToken, () => new FileSessionStore(this.basePath))
    fill(IdempotencyStoreToken, () => new MemoryIdempotencyStore())
    fill(RateLimitStoreToken, () =>
      container.has(CacheManagerToken)
        ? container.make(CacheManagerToken).store()
        : new MemoryCacheStore({ clock }),
    )
    fill(PolicyRegistryToken, () => new PolicyRegistry(this.basePath, container))
    // What a PermissionProvider needs to apply its role map to resources without a policy
    // (their tenant and owner columns; acceptance B-02). Read from the schema on each call.
    fill(ResourceCatalogToken, () => createResourceCatalog())
  }

  /** The `cache` config tree, or `undefined` without `config/cache.ts`. */
  #cacheConfig(): unknown {
    return this.configRepository.has('cache') ? this.configRepository.get('cache') : undefined
  }

  /**
   * The storage disks from `config/filesystems.ts` (a default private `local` disk without it),
   * unless a provider bound its own manager (`@strutvane/storage`), the public disks to serve, and
   * the private disks whose signed links to serve. A provider's own manager serves its own signed
   * links, so none are mounted then. A bad disk config stops the boot, naming the setting.
   */
  #bindStorage(
    config: ConfigRepository,
    env: EnvSource,
  ): {
    readonly publicFiles: readonly PublicMount[]
    readonly signedFiles: readonly SignedFileOptions[]
  } {
    const container = this.container
    const raw = config.has('filesystems') ? config.get('filesystems') : undefined
    if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw)))
      throw new BootError(
        'invalid_filesystems_config',
        'config/filesystems.ts must export an object such as { default, disks }.',
        "Example: defineConfig((env) => ({ default: env.string('FILESYSTEM_DISK', 'local'), disks: { local: { driver: 'local', root: 'storage/app/private' } } }))",
      )
    const settings = raw as AppFilesystemsConfig | undefined
    let signed: readonly SignedFileOptions[] = []
    if (!container.has(StorageManagerToken)) {
      let storage: ReturnType<typeof storageFromConfig>
      const drivers = container.make(StorageDriverRegistryToken)
      drivers.seal()
      try {
        storage = storageFromConfig(settings, {
          root: this.basePath,
          appKey: configText(config, 'app.key') ?? env['APP_KEY'],
          drivers: drivers.factories,
        })
      } catch (error) {
        throw new BootError(
          'invalid_filesystems_config',
          error instanceof Error ? error.message : String(error),
          'Fix the disk in config/filesystems.ts: built-in drivers are local, memory, scoped and read-through (cloud disks come from @strutvane/storage: node strut add storage), and default must name a disk.',
        )
      }
      container.value(StorageManagerToken, createStorageManager(storage))
      signed = storage.signedFiles
    }
    const manager = container.make(StorageManagerToken)
    const disks =
      typeof settings?.disks === 'object' && settings.disks !== null ? settings.disks : {}
    // Only disks configured public are mounted; resolving just those leaves disks built on a
    // package's disk (scoped, read-through) to be made when first used.
    const publicFiles = publicMounts(
      disks,
      manager
        .names()
        .filter((name) => Object.hasOwn(disks, name) && disks[name]?.visibility === 'public')
        .map((name) => manager.disk(name)),
    )
    const publicDisks = new Set(publicFiles.map((mount) => mount.disk.name))
    return { publicFiles, signedFiles: signedFileMounts(signed, disks, publicDisks) }
  }

  /** The core aliases and groups. App aliases can't take a core name (that would swap a protection). */
  #registerCoreMiddleware(): void {
    for (const [alias, middlewareClass] of Object.entries(CORE_ALIASES)) {
      const existing = this.#middleware.resolveAlias(alias)
      if (existing !== undefined && existing !== middlewareClass)
        throw new BootError(
          'reserved_middleware_alias',
          `"${alias}" is a framework middleware alias and can't be replaced.`,
          'Give your middleware another alias; the framework protections keep their names so route:list --security stays true.',
        )
    }
    this.#middleware.alias(CORE_ALIASES)
    this.#middleware.prependToGroup('web', 'csrf')
    this.#middleware.prependToGroup('api', 'csrf', 'throttle:api')
  }

  #compileRoutes(apiPrefix: string): ReturnType<typeof compileRoutes> {
    const { web, api, health } = this.#blueprint.routing
    // A route in no middleware group (a package's `addRoutes(routes)` without `group`, and the
    // framework's own routes) still gets the CSRF check: a POST a package forgot to group must not
    // be forgeable from another site. It opts out the usual way, `.withoutMiddleware('csrf')`,
    // which `route:list --security` shows.
    const ungrouped = ['csrf'] as const
    const extra: {
      entries: readonly RouteEntry[]
      prefix: string
      group: string | undefined
      ungrouped: readonly string[]
    }[] = this.#extraRoutes.map((route) => ({
      entries: routeEntries(route.source),
      prefix: route.prefix,
      group: route.group,
      ungrouped,
    }))
    extra.push({ entries: cspReportRoutes().entries, prefix: '', group: undefined, ungrouped })
    extra.push({
      ungrouped,
      entries: defineRoutes([
        Route.get(health ?? DEFAULT_HEALTH, (ctx) => ctx.json({ status: 'ok' })),
        // The UI's resource manifest (ADR-0014), at the origin's well-known path whatever the
        // API base path is: the UI finds it before it knows anything else about the app.
        Route.get(MANIFEST_PATH, (ctx) => this.#manifest(ctx)).name('strutvane.manifest'),
      ]).entries,
      prefix: '',
      group: undefined,
    })
    return compileRoutes({
      ...(web === undefined ? {} : { web: routeEntries(web) }),
      ...(api === undefined ? {} : { api: routeEntries(api) }),
      apiPrefix,
      extra,
    })
  }

  /**
   * The start-up checks (security review F-01, F-11): abilities and limiters exist, signed routes
   * are named, every `{param:field}` has a binding, every controller action exists, resource
   * controllers have a policy and never serve an internal table.
   */
  async #checkRoutes(): Promise<void> {
    const { routes, middleware, fallbacks } = this.#booted('checkRoutes')
    const bindings = this.#blueprint.routing.bindings ?? {}
    for (const route of [...routes, ...fallbacks.map((fallback) => fallback.route)]) {
      const where = `${route.methods.join('|')} ${route.uri}`
      for (const reference of middleware.get(route)?.references ?? [])
        this.#checkReference(reference, route, where)
      for (const parameter of route.parameters) {
        if (parameter.field !== undefined && bindings[parameter.name] === undefined)
          throw new BootError(
            'missing_binding',
            `${route.uri} binds {${parameter.name}:${parameter.field}}, but no model is bound to "${parameter.name}".`,
            `Add it in bootstrap/app.ts: withRouting({ bindings: { ${parameter.name}: YourModel } }).`,
          )
      }
      if (route.action.kind === 'controller') await this.#checkController(route, where)
    }
  }

  #checkReference(reference: MiddlewareReference, route: CompiledRoute, where: string): void {
    if (reference.alias === 'can') {
      const ability = reference.params[0]
      if (ability !== undefined && this.#middleware.ability(ability) !== undefined) return
      const suggestion =
        ability === undefined ? undefined : closestMatch(ability, this.#middleware.abilityNames)
      throw new BootError(
        'unknown_ability',
        `${where} uses can:${ability ?? ''}, but no such ability is defined.`,
        suggestion === undefined
          ? `Define it in bootstrap/app.ts: withMiddleware((m) => m.defineAbility('${ability ?? 'name'}', (user) => …)).`
          : `Did you mean "${suggestion}"?`,
      )
    }
    if (reference.alias === 'throttle') resolveLimiter(reference.params, this.#middleware)
    if (reference.alias === 'signed' && route.name === undefined)
      throw new BootError(
        'signed_route_without_name',
        `${where} uses the signed middleware but has no name.`,
        "Name the route (.name('downloads.show')): signed links are bound to the route name.",
      )
  }

  async #checkController(route: CompiledRoute, where: string): Promise<void> {
    if (route.action.kind !== 'controller') return
    const { controller: controllerClass, method } = route.action
    const controller = this.#scope(() => buildUnchecked(this.container, controllerClass)) as Record<
      string,
      unknown
    >
    if (typeof controller[method] !== 'function')
      throw new BootError(
        'missing_action',
        `${actionLabel(route.action)} doesn't exist (${where}).`,
        `Add a ${method}(ctx: HttpContext) method to ${controllerClass.name}.`,
      )
    if (!(controller instanceof ResourceController)) {
      if (route.resourceAction !== undefined && typeof controller['policy'] !== 'object')
        throw new BootError(
          'resource_without_policy',
          `${controllerClass.name} serves resource routes but has no policy.`,
          'Give it a `protected readonly policy = new PostPolicy()` and call authorize() in every action, or extend ResourceController.',
        )
      return
    }
    assertExtraKeepsOverride(controllerClass, route.resourceAction, where)
    const resource = controller.resourceMetadata()
    if (isInternalResource(resource))
      throw new BootError(
        'internal_table_exposed',
        `${controllerClass.name} would serve the internal "${resource.table}" table over the API.`,
        'Framework and identity tables (sessions, tokens, roles, jobs, users…) are never auto resources. Write a purpose-built controller with explicit fields instead.',
      )
    const model = controller.resourceModel()
    const bindings = this.#blueprint.routing.bindings ?? {}
    // The last parameter is the controller's own model (implicit binding); parents need a binding.
    for (const parameter of route.parameters.slice(0, -1))
      if (bindings[parameter.name] === undefined)
        throw new BootError(
          'missing_binding',
          `${route.uri} needs the {${parameter.name}} parameter bound to a model.`,
          `Add it in bootstrap/app.ts: withRouting({ bindings: { ${parameter.name}: ${model.name} } }).`,
        )
    const policy =
      controller.explicitPolicy() ??
      (await this.make(PolicyRegistryToken).discover(model)) ??
      this.#scope(() => controller.fallbackPolicy())
    if (policy === undefined)
      throw new BootError(
        'missing_policy',
        `${controllerClass.name} serves ${model.name} but no policy was found for it.`,
        `Create app/policies/${model.name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}.policy.ts (node strut make:policy ${model.name}), or set \`protected readonly policy\` on the controller.`,
      )
    checkResourceAccess(controllerClass.name, model, resource, policy)
  }

  /** Adapt a provider class or core provider object to the core lifecycle. */
  #adapt(provider: AnyProvider): Provider {
    if (isProviderClass(provider)) {
      const instance: ServiceProvider = new provider()
      return {
        name: provider.name,
        register: () => {
          const result: unknown = instance.register(this)
          if (result instanceof Promise) {
            result.catch(() => undefined)
            throw new BootError(
              'async_register',
              `${provider.name}.register() returned a Promise.`,
              'register() only binds services and must be synchronous; do asynchronous work in boot().',
            )
          }
        },
        boot: () => instance.boot(this),
        shutdown: () => instance.shutdown(this),
      }
    }
    if (
      typeof provider === 'object' &&
      provider !== null &&
      typeof provider.register === 'function'
    ) {
      return {
        name: provider.name,
        register: () => provider.register(this),
        ...(provider.boot === undefined ? {} : { boot: () => provider.boot?.(this) }),
        ...(provider.shutdown === undefined ? {} : { shutdown: () => provider.shutdown?.(this) }),
      }
    }
    throw new BootError(
      'invalid_provider',
      `${String(provider)} is not a service provider.`,
      'List ServiceProvider classes or core provider objects ({ name, register, boot? }) in bootstrap/providers.ts.',
    )
  }

  // -------------------------------------------------------------------------------------------
  // Requests.

  /**
   * Handle one HTTP request: the app's `fetch` handler (the Node adapter, tests, any runtime).
   *
   * @example
   * const response = await app.handle(new Request('http://localhost/up'))
   */
  async handle(request: Request, info: RequestInfo = {}): Promise<Response> {
    await this.boot()
    const booted = this.#booted('app.handle()')
    const state = this.#requestState(request, info, booted)
    const ctx = new HttpContext({ request, state, sessionCookie: booted.sessionCookie })
    const run: RequestRun = { hookHeaders: undefined, route: undefined, terminables: [] }
    // A fresh log scope per request: `Log.withContext()` adds to this request only (ADR-0022 §7).
    // The request id is in the core context from the first stage on, so a record written before
    // routing (a maintenance stage, a hook, the error report of an early failure) carries it; the
    // router later adds the actor and the tenant.
    const ids = { requestId: state.requestId, traceId: state.requestId }
    // A request never inherits a console command's tenant-free scope (`node strut serve` starts
    // the server inside one): a tenant-less request's raw SQL on tenant tables is refused.
    return leaveTenantFreeScope(() =>
      runWithLogContext({}, () =>
        runWithContext(ids, () => this.#handleIn(ctx, request, info, run, booted)),
      ),
    )
  }

  #handleIn(
    ctx: Ctx,
    request: Request,
    info: RequestInfo,
    run: RequestRun,
    booted: BootedState,
  ): Promise<Response> {
    return this.#scope(() =>
      runWithHttpContext(ctx, async () => {
        let response: Response
        try {
          response = await runStages(booted.stages, ctx, () => this.#route(ctx, run, info, booted))
        } catch (error) {
          response = await booted.renderer.render(error, this.#errorInfo(ctx, run))
        }
        response = decorateResponse(response, ctx, booted.security, {
          environment: booted.environment,
          hookHeaders: run.hookHeaders,
        })
        if (request.method === 'HEAD') response = new Response(null, response)
        await this.#reportResponse(ctx, response, run, booted)
        const after = this.#afterResponse(ctx, response, run, booted.logger)
        if (info.waitUntil === undefined) await after
        else info.waitUntil(after)
        return response
      }),
    )
  }

  #requestState(request: Request, info: RequestInfo, booted: BootedState): RequestState {
    const testing = info.testing
    if (
      (testing?.withoutCsrf === true || testing?.actor !== undefined) &&
      booted.environment !== 'testing'
    )
      throw new BootError(
        'testing_only',
        `withoutCsrf()/actingAs() was used with APP_ENV=${booted.environment}.`,
        'They are test helpers: they only work when APP_ENV=testing, so they can never weaken a real deployment.',
      )
    const client = forwardedClient(info.ip, request, booted.security.proxies)
    const messages = this.make(MessagesToken)
    const ids = this.make(IdGeneratorToken)
    return {
      ip: client.ip ?? 'unknown',
      peer: info.ip,
      secure: client.secure,
      host: client.host,
      nonce: createCspNonce(),
      limits: booted.security.limits,
      skipCsrf: testing?.withoutCsrf === true,
      requestId: acceptRequestId(
        request.headers.get('x-request-id') ?? undefined,
        () => ids(),
        trustsPeer(info.ip, booted.security),
      ),
      locale: negotiateLocale(
        request.headers.get('accept-language') ?? undefined,
        messages.locales(),
      ),
      method: request.method.toUpperCase(),
      apiPrefix: booted.apiPrefix,
    }
  }

  /** Spoofing, matching, the early CSRF check, the request hooks, then the route or a 404/405. */
  async #route(
    ctx: Ctx,
    run: RequestRun,
    info: RequestInfo,
    booted: BootedState,
  ): Promise<Response> {
    const method = await spoofedMethod(ctx.request)
    const path = routerPath(ctx.request)
    const matched = matchRoute(booted.routes, method, path)
    const allowed = matched === undefined ? allowedMethods(booted.routes, path) : []
    const fallback =
      matched === undefined && allowed.length === 0 && (method === 'GET' || method === 'HEAD')
        ? fallbackFor(booted.fallbacks, path)
        : undefined
    const route = matched?.route ?? fallback?.route
    const resolved = route === undefined ? undefined : booted.middleware.get(route)
    run.route = route
    // Before the hooks: a route a hook answers itself (sign-in) is covered too (CONSISTENCY #125).
    if (
      resolved === undefined ||
      resolved.references.some((reference) => reference.alias === 'csrf')
    )
      await checkCsrf(ctx, booted.security)
    const hooks = this.make(HooksToken)
    const testingActor = (info.testing?.actor ?? null) as Actor | null
    const initial: HttpRequestHookPayload = {
      request: ctx.request,
      actor: testingActor,
      tenant: undefined,
      ...(ctx.ip === 'unknown' ? {} : { clientAddress: ctx.ip }),
    }
    const hooked = ((await hooks.run(HTTP_HOOKS.request, initial)) ??
      initial) as HttpRequestHookPayload
    run.hookHeaders = hooked.headers
    const actor = hooked.actor ?? testingActor
    ctx.user = actor as Ctx['user']
    if (hooked.tenant !== undefined) ctx.tenant = hooked.tenant
    if (hooked.response instanceof Response)
      return new Response(hooked.response.body, hooked.response)
    return runWithContext(
      {
        requestId: ctx.state.requestId,
        traceId: ctx.state.requestId,
        locale: ctx.state.locale,
        actor,
        ...(hooked.tenant === undefined ? {} : { tenant: hooked.tenant }),
      },
      () =>
        this.#asTenant(hooked.tenant?.id, async () => {
          if (route === undefined || resolved === undefined) {
            // OPTIONS on a path that exists (RFC 9110 §9.3.7), e.g. a CORS preflight while CORS
            // is off (B-18): say which methods it has, with no CORS headers, so the browser still
            // blocks the cross-origin request. A 405 there read as a server fault.
            if (method === 'OPTIONS' && allowed.length > 0)
              return new Response(null, {
                status: 204,
                headers: { Allow: [...allowed, 'OPTIONS'].join(', ') },
              })
            if (allowed.length > 0)
              throw new StrutvaneError('method_not_allowed', {
                status: 405,
                headers: { Allow: allowed.join(', ') },
              })
            // Without sign-in the UI is for this machine only (RFC-0030 §4): elsewhere a 404.
            const ui = this.#adminAllowed(ctx) ? await booted.ui?.(ctx.request) : undefined
            if (ui instanceof Response) return ui
            if (ui === 'fallthrough') return this.#uiFallthrough(ctx, run, booted)
            throw new NotFoundError()
          }
          const routed = ctx.forRoute(
            {
              name: route.name,
              method,
              uri: route.uri,
              action: actionLabel(route.action),
              ...(route.relation === undefined ? {} : { relation: route.relation }),
            },
            matched?.params ?? { fallbackPlaceholder: path },
            { ...ctx.state, method },
          )
          // The routed context becomes current: `Route.current()` and `report()` see the route.
          return runWithHttpContext(routed, () =>
            this.#dispatch(route, resolved.references, routed, run),
          )
        }),
    )
  }

  /** May this request get the UI and the manifest (the admin guard, RFC-0030 §4)? */
  #adminAllowed(ctx: Ctx): boolean {
    return this.#adminExposure === 'everyone' || isLocalRequest(ctx.state.peer, ctx.request.headers)
  }

  /**
   * `GET /.well-known/strutvane.json`: the resources this actor may use, built from the app's
   * resource routes and `.strutvane/resources.json` (`http/app/manifest.ts`). Per actor, so never
   * cached by a shared cache.
   */
  async #manifest(ctx: Ctx): Promise<Response> {
    // Without sign-in the manifest (what the admin draws) is for this machine only (RFC-0030 §4).
    if (!this.#adminAllowed(ctx)) throw new NotFoundError()
    const booted = this.#booted('the manifest')
    const resources = await this.#manifestResourcesOnce(booted)
    this.#appMetadata ??= { value: readAppMetadata(this.basePath) }
    const clock = this.make(ClockToken)
    const manifest = await buildAppManifest({
      app: {
        name: booted.config.string('app.name', 'Strutvane'),
        apiVersion: apiVersionOf(booted.apiPrefix),
      },
      resources,
      metadata: this.#appMetadata.value,
      user: ctx.user,
      now: () => new Date(clock.now()),
      // What the list APIs accept as `page[size]`, so the admin pages links without a 422.
      maxPerPage: maxListPageSize(),
      // `manifest.build` handlers adapt it to the actor (auth's field rules, framework#44).
      hooks: this.make(HooksToken),
      // RFC-0046 §5: a related list tab only where the related route follows the target's policy.
      listedAlike: async (table) => {
        await this.#servedOnce()
        return this.#listedAlike.has(table)
      },
    })
    // RFC-0016: the screens and sidebar links this actor may see (deny by default).
    const container = this.container
    this.#screenFailures ??= new ScreenFailureLog(container.make(LoggerToken), () => clock.now())
    const screens = await buildManifestScreens({
      screens: this.#screens.entries(),
      navigation: this.navigation.items,
      context: {
        actor: (ctx.user ?? null) as Actor | null,
        tenant: ctx.tenant,
        request: ctx.request,
        clientAddress: ctx.ip === 'unknown' ? undefined : ctx.ip,
      },
      permissions: container.has(PermissionProviderToken)
        ? container.make(PermissionProviderToken)
        : undefined,
      messages: container.make(MessagesToken),
      locale: ctx.state.locale,
      failures: this.#screenFailures,
    })
    return ctx.json({ ...manifest, ...screens }, 200, {
      'cache-control': 'private, no-store',
      vary: 'Cookie, Authorization',
    })
  }

  /**
   * The policy `model` is served under, from the app's routes (built once, on first use; see
   * `served-policies.ts`). Each controller class that serves a model resolves its policy like
   * boot does: its own `policy`, else `app/policies`, else its `fallbackPolicy()`. Two classes
   * with different policies, one without any, or a route gate (`can:…`) in front of any serving
   * route, give `null` (admins only for related checks). A failed build is not kept: the next
   * related check tries again instead of failing for the life of the process.
   */
  async #servedPolicy(model: object): Promise<ServedPolicy> {
    const served = await this.#servedOnce()
    return served.has(model) ? (served.get(model) ?? null) : undefined
  }

  /**
   * The served-model → policy map, built once and shared by the related-policy check and the
   * model catalog (RFC-0029 §6), so the two can never disagree. A failed build is not kept.
   */
  #servedOnce(): Promise<Map<object, Policy<unknown> | null>> {
    this.#served ??= this.#collectServedPolicies().catch((error: unknown) => {
      this.#served = undefined
      throw error
    })
    return this.#served
  }

  #served: Promise<Map<object, Policy<unknown> | null>> | undefined
  /** Tables whose own API lists them under their policy alone (filled with {@link #served}). */
  #listedAlike: ReadonlySet<string> = new Set()

  async #collectServedPolicies(): Promise<Map<object, Policy<unknown> | null>> {
    const booted = this.#booted('related policies')
    const registry = this.make(PolicyRegistryToken)
    const byModel = new Map<object, Policy<unknown> | null>()
    // The model each controller class serves (`null`: not a ResourceController).
    const models = new Map<ControllerClass, object | null>()
    const gated = new Set<object>()
    // RFC-0046 §5: tables some controller lists (`index`), and tables a controller narrows.
    const tables = new Map<ControllerClass, string>()
    const indexed = new Set<string>()
    const narrowed = new Set<string>()
    for (const route of [...booted.routes, ...booted.fallbacks.map((fallback) => fallback.route)]) {
      const action = route.action
      if (action.kind !== 'controller') continue
      let model = models.get(action.controller)
      if (model === undefined) {
        const controller: unknown = this.#scope(() =>
          buildUnchecked(this.container, action.controller),
        )
        model = controller instanceof ResourceController ? controller.resourceModel() : null
        models.set(action.controller, model)
        if (controller instanceof ResourceController && model !== null) {
          const policy =
            (controller.explicitPolicy() as Policy<unknown> | undefined) ??
            (await registry.discover(controller.resourceModel())) ??
            (this.#scope(() => controller.fallbackPolicy()) as Policy<unknown> | undefined) ??
            null
          // A second controller class for the same model must agree, or neither decides.
          byModel.set(model, byModel.has(model) && byModel.get(model) !== policy ? null : policy)
          const table = controller.resourceMetadata().table
          tables.set(action.controller, table)
          if (!controller.listsUnderPolicyAlone()) narrowed.add(table)
        }
      }
      const table = tables.get(action.controller)
      if (table !== undefined && route.resourceAction === 'index') indexed.add(table)
      // A route gate can't be replayed for a related check: admins only there (fail closed).
      if (
        model !== null &&
        this.routeMiddleware(route).references.some((reference) => isRouteGate(reference.alias))
      )
        gated.add(model)
    }
    for (const model of gated) byModel.set(model, null)
    this.#listedAlike = new Set([...indexed].filter((table) => !narrowed.has(table)))
    return byModel
  }

  /**
   * Every resource a `ResourceController` serves under the API base path, with the actions that
   * have a route and the policy in force (the controller's, else the registered or discovered
   * one). Nested resources (`/posts/{post}/comments`) are left out: the manifest has no parent.
   */
  async #collectManifestResources(booted: BootedState): Promise<ManifestResource[]> {
    const prefix = `${booted.apiPrefix.replace(/\/+$/, '')}/`
    const found = new Map<
      ControllerClass,
      {
        readonly controller: ResourceController<ResourceModel<ResourceRecord>>
        readonly actions: Set<string>
        readonly relationRoutes: Set<string>
        path: string | undefined
      }
    >()
    for (const route of booted.routes) {
      const action = route.action
      if (action.kind !== 'controller') continue
      // The restore route is a plain `Route.post('/posts/{post}/restore', [PostController,
      // 'restore'])` (what resources.gen.ts writes for a soft-deleting table), not part of
      // apiResource: count it as the controller's `restore` action, so the manifest can offer the
      // button (A-16: it always said restore: false).
      const resourceAction =
        route.resourceAction ??
        (action.method === 'restore' && route.uri.endsWith('}/restore') ? 'restore' : undefined)
      if (resourceAction === undefined) continue
      if (!route.uri.startsWith(prefix)) continue
      let entry = found.get(action.controller)
      if (entry === undefined) {
        const controller: unknown = this.#scope(() =>
          buildUnchecked(this.container, action.controller),
        )
        if (!(controller instanceof ResourceController)) continue
        entry = { controller, actions: new Set(), relationRoutes: new Set(), path: undefined }
        found.set(action.controller, entry)
      }
      if (resourceAction === 'related') {
        if (route.relation !== undefined) entry.relationRoutes.add(route.relation)
        continue
      }
      entry.actions.add(resourceAction)
      if (resourceAction === 'index' || resourceAction === 'store')
        entry.path = route.uri.slice(prefix.length)
    }
    const registry = this.make(PolicyRegistryToken)
    const resources: ManifestResource[] = []
    for (const { controller, actions, relationRoutes, path } of found.values()) {
      if (path === undefined || path.includes('{') || path.includes('/')) continue
      const metadata = controller.resourceMetadata()
      if (isInternalResource(metadata)) continue
      // The same order the controller uses to authorize (and boot to check): its own policy,
      // else app/policies, else its fallback (admins only, or the role map with the opt-in, for generated controllers). Leaving the
      // fallback out hid every policy-less resource from admins whom the API serves
      // (acceptance F-02, 2026-12-01). Deny by default still holds: without one of the three the
      // resource is listed for nobody.
      const policy =
        (controller.explicitPolicy() as Policy<unknown> | undefined) ??
        (await registry.discover(controller.resourceModel())) ??
        (this.#scope(() => controller.fallbackPolicy()) as Policy<unknown> | undefined)
      resources.push({ path, actions, relationRoutes, metadata, policy })
    }
    return resources
  }

  /**
   * The app's own 404 problem, marked for the Node adapter to hand to its fallback (Vite in
   * `node strut dev`) instead; it is sent as is when the fallback passes. The marker header is
   * stripped by the adapter, and a client can't forge it (it is a response header).
   */
  async #uiFallthrough(ctx: Ctx, run: RequestRun, booted: BootedState): Promise<Response> {
    const rendered = await booted.renderer.render(new NotFoundError(), this.#errorInfo(ctx, run))
    const response = new Response(rendered.body, rendered)
    response.headers.set(UI_FALLTHROUGH_HEADER, '1')
    return response
  }

  /**
   * With tenancy on, run `work` as the request's tenant, so every model query in it is scoped to
   * that tenant (and, on PostgreSQL, row-level security sees it). A request without a tenant runs
   * unscoped: tenant tables then refuse to be queried (fail closed, the ORM's rule).
   */
  #asTenant<TResult>(tenantId: string | undefined, work: () => TResult): TResult {
    if (this.#tenantColumn === undefined || tenantId === undefined) return work()
    return runWithTenant(tenantId, work)
  }

  async #dispatch(
    route: CompiledRoute,
    references: readonly MiddlewareReference[],
    ctx: Ctx,
    run: RequestRun,
  ): Promise<Response> {
    const next = async (index: number): Promise<Response> => {
      const reference = references[index]
      if (reference === undefined) {
        // Binding runs after middleware (Laravel's SubstituteBindings): a guest gets 401 before
        // learning whether a record exists.
        await this.#bindModels(route, ctx)
        return this.#invoke(route, ctx)
      }
      const middlewareClass = this.#middleware.resolveAlias(reference.alias)
      if (middlewareClass === undefined)
        throw this.#middleware.unknownAlias(reference.alias, route.uri)
      const instance = buildMiddleware(this.container, middlewareClass)
      // Recorded so a withCsrf()-style wrapper on the action knows the router already ran it.
      ctx.markApplied(reference.alias)
      if (typeof instance.terminate === 'function')
        run.terminables.push({ middleware: instance, ctx })
      return instance.handle(ctx, () => next(index + 1), ...reference.params)
    }
    return next(0)
  }

  async #bindModels(route: CompiledRoute, ctx: Ctx): Promise<void> {
    const bindings = this.#blueprint.routing.bindings ?? {}
    const implicit = this.#implicitBinding(route)
    const options = route.withTrashed === true ? { withTrashed: true } : undefined
    for (const parameter of route.parameters) {
      const last = parameter === route.parameters.at(-1)
      const model =
        (Object.hasOwn(bindings, parameter.name) ? bindings[parameter.name] : undefined) ??
        (last ? implicit : undefined)
      if (model === undefined) continue
      // A resource route that binds trashed rows (RFC-0046's force delete) binds them for its own
      // record only: a trashed parent stays a 404, as on the resource's other nested routes.
      const found = await model.resolveRouteBinding(
        ctx.param(parameter.name),
        parameter.field,
        last || route.resourceAction === undefined ? options : undefined,
      )
      if (found === null || found === undefined) throw new NotFoundError(parameter.name)
      ctx.bindModel(parameter.name, found)
    }
  }

  /**
   * Implicit route model binding (Laravel binds by the controller's type hint): a
   * `ResourceController` route binds its last parameter to the controller's own model, so
   * `Route.apiResource('customers', CustomerController)` needs no `bindings` entry. An explicit
   * binding always wins. Resolved once per controller class.
   */
  #implicitBinding(route: CompiledRoute): BindableModel | undefined {
    if (route.action.kind !== 'controller') return undefined
    const controllerClass = route.action.controller
    if (this.#implicitModels.has(controllerClass)) return this.#implicitModels.get(controllerClass)
    let model: BindableModel | undefined
    if (controllerClass.prototype instanceof ResourceController) {
      const controller = this.#scope(() => buildUnchecked(this.container, controllerClass))
      if (controller instanceof ResourceController) model = controller.resourceModel()
    }
    this.#implicitModels.set(controllerClass, model)
    return model
  }

  async #invoke(route: CompiledRoute, ctx: Ctx): Promise<Response> {
    const action = route.action
    let result: unknown
    if (action.kind === 'closure') result = await action.handler(ctx)
    else {
      // A new controller per request: no state can leak from one request to the next.
      const controller = buildUnchecked(this.container, action.controller) as Record<
        string,
        unknown
      >
      const handler = controller[action.method]
      if (typeof handler !== 'function')
        throw new BootError(
          'missing_action',
          `${actionLabel(action)} is not a method.`,
          `Add ${action.method}(ctx: HttpContext) to ${action.controller.name}.`,
        )
      result = await (handler as (ctx: Ctx) => unknown).call(controller, ctx)
    }
    if (result instanceof Response) return result
    throw new BootError(
      'not_a_response',
      `${actionLabel(action)} returned ${result === undefined ? 'nothing' : typeof result} instead of a Response.`,
      'Return ctx.json(...), ctx.html(...) or ctx.noContent().',
    )
  }

  #errorInfo(ctx: Ctx, run: RequestRun): ExceptionRequestInfo {
    return {
      request: ctx.request,
      nonce: ctx.nonce,
      requestId: ctx.state.requestId,
      locale: ctx.state.locale,
      wantsJson: ctx.wantsJson(),
      ...(run.route === undefined
        ? {}
        : {
            route: {
              ...(run.route.name === undefined ? {} : { name: run.route.name }),
              uri: run.route.uri,
              action: actionLabel(run.route.action),
            },
          }),
    }
  }

  async #reportResponse(
    ctx: Ctx,
    response: Response,
    run: RequestRun,
    booted: BootedState,
  ): Promise<void> {
    const payload: HttpResponseHookPayload = {
      request: ctx.request,
      status: response.status,
      requestId: ctx.state.requestId,
      ...(run.route === undefined || run.route.fallback === true ? {} : { route: run.route.uri }),
    }
    try {
      await this.make(HooksToken).run(HTTP_HOOKS.response, payload)
    } catch (error) {
      // Observe-only: a failing response hook never changes the response.
      booted.logger.error('An http.onResponse hook failed', { error: describeError(error) })
    }
  }

  /** Terminable middleware and deferred work: after the response, errors logged, never thrown. */
  async #afterResponse(
    ctx: Ctx,
    response: Response,
    run: RequestRun,
    logger: Logger,
  ): Promise<void> {
    for (const { middleware, ctx: routed } of run.terminables) {
      try {
        await middleware.terminate?.(routed, response)
      } catch (error) {
        logger.error('Terminable middleware failed', {
          requestId: ctx.state.requestId,
          error: describeError(error),
        })
      }
    }
    for (const task of ctx.deferredTasks()) {
      try {
        await task()
      } catch (error) {
        logger.error('Deferred work failed', {
          requestId: ctx.state.requestId,
          error: describeError(error),
        })
      }
    }
  }

  #booted(what: string): BootedState {
    if (this.#state !== undefined) return this.#state
    throw notBooted(what)
  }
}

function notBooted(what: string): BootError {
  return new BootError(
    'not_booted',
    `${what} was used before the app booted.`,
    'Call `await app.boot()` first (requests and commands do it for you).',
  )
}

/**
 * A config value as text, or `undefined` when the key is absent **or holds no value**. An
 * `env.optional('APP_PREVIOUS_KEYS')` that is unset yields `undefined`; `String(undefined)` would
 * turn that into the key list "undefined" and the keyring would refuse to boot.
 */
function configText(config: ConfigRepository, path: string): string | undefined {
  if (!config.has(path)) return undefined
  const value = config.get(path)
  return value === undefined || value === null ? undefined : String(value)
}

/** A friendly boot error from a provider is shown as itself, not wrapped. */
function unwrapProviderError(error: unknown): unknown {
  if (error instanceof ProviderError && isBootError(error.cause)) return error.cause
  if (
    error instanceof ProviderError &&
    (error.provider === KERNEL || error.provider === KERNEL_CHECKS)
  )
    return error.cause
  return error
}

/** A client-sent request id is believed only from a trusted proxy. */
function trustsPeer(peer: string | undefined, security: ResolvedSecurity): boolean {
  if (security.proxies.hops > 0) return true
  const ip = peer === undefined ? undefined : parseIp(peer)
  return ip !== undefined && security.proxies.ranges.some((range) => inCidr(ip, range))
}

/**
 * Log a warning for every CSRF exception pattern that can never match a registered route
 * (CONSISTENCY #18): patterns match the full path, so `webhooks/*` misses `/api/webhooks/x`.
 */
function warnUnmatchedCsrfExceptions(
  security: ResolvedSecurity,
  routes: readonly CompiledRoute[],
  logger: Logger,
): void {
  for (const pattern of security.csrf.except) {
    const sample = `/${pattern.replaceAll('*', 'x')}`
    const matches = routes.some(
      (route) => matchesPathPattern(pattern, route.uri) || route.pattern.test(sample),
    )
    if (!matches)
      logger.warn(
        `The CSRF exception "${pattern}" matches no route. Patterns match the full path without the leading slash (for example "api/webhooks/*").`,
      )
  }
}

function describeError(error: unknown): Record<string, string> {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: typeof error, message: String(error) }
}

/**
 * RFC-0046 §3.10, enforced at boot: an extra route (bulk delete, export…) calls the controller's
 * protected steps, not its public `destroy()` or `index()`. A controller that overrides the base
 * action to add a rule (`if (invoice.locked) throw …`) would have that rule skipped by the extra,
 * so boot refuses unless the controller overrides the extra too. The fix is to move the rule where
 * both run: the policy, `indexConstraints()` or `prepareForStore()` / `prepareForUpdate()`.
 */
function assertExtraKeepsOverride(
  controllerClass: ControllerClass,
  action: string | undefined,
  where: string,
): void {
  const base = action === undefined ? undefined : extraBase(action)
  if (action === undefined || base === undefined) return
  const definedBelow = (name: string): boolean => {
    for (
      let prototype: unknown = controllerClass.prototype;
      prototype !== null && prototype !== ResourceController.prototype;
      prototype = Object.getPrototypeOf(prototype)
    )
      if (Object.hasOwn(prototype as object, name)) return true
    return false
  }
  if (definedBelow(base) && !definedBelow(action))
    throw new BootError(
      'extra_skips_override',
      `${controllerClass.name} overrides ${base}() but not ${action}(), which the "${action}" extra route calls instead (${where}).`,
      `Move the rule from ${base}() into the policy, indexConstraints() or prepareForStore()/prepareForUpdate(), where the extra routes apply it too; or override ${action}() as well; or leave this extra out.`,
    )
}
