/**
 * Well-known container tokens (integration map §3). Packages resolve these instead of importing
 * each other: e.g. the application rebinds {@link LoggerToken} to its log manager, and every package that logs
 * through it automatically uses the full logger.
 *
 * @module
 */
import type {
  Logger,
  PermissionProvider,
  ResourceCatalog,
  ScreenRegistry,
  TenantDirectory,
} from '../contracts/index.ts'
import type { Clock } from './clock.ts'
import { type Token, token } from './container.ts'
import type { ErrorRegistry } from './errors/registry.ts'
import type { EventBus } from './events.ts'
import type { HookRegistry } from './hooks.ts'
import type { Messages } from './messages/catalog.ts'
import type { UuidGenerator } from './uuid.ts'

/** The application logger. Core binds a default; an application binds its log manager (ADR-0022). */
export const LoggerToken: Token<Logger> = token<Logger>('strutvane.logger')
/** The clock (inject a TestClock in tests). */
export const ClockToken: Token<Clock> = token<Clock>('strutvane.clock')
/** UUIDv7 id generator. */
export const IdGeneratorToken: Token<UuidGenerator> = token<UuidGenerator>('strutvane.ids')
/** Message catalogs (RFC-0003). */
export const MessagesToken: Token<Messages> = token<Messages>('strutvane.messages')
/** Error-code registry (RFC-0003). */
export const ErrorRegistryToken: Token<ErrorRegistry> = token<ErrorRegistry>('strutvane.errors')
/** The application event bus. Event names are open-ended at this level. */
export const EventBusToken: Token<EventBus<Record<string, unknown>>> =
  token<EventBus<Record<string, unknown>>>('strutvane.events')
/** The application hook registry. Hook names are open-ended at this level. */
export const HooksToken: Token<HookRegistry<Record<string, unknown>>> =
  token<HookRegistry<Record<string, unknown>>>('strutvane.hooks')
/** Decides permissions. Provided by `@strutvane/auth`; absent otherwise (see the integration map). */
export const PermissionProviderToken: Token<PermissionProvider> =
  token<PermissionProvider>('strutvane.permissions')
/**
 * Describes the resources the framework serves (their tenant and owner columns), so a
 * `PermissionProvider` can apply its role map to resources without a policy. Bound by the v2
 * application; read it lazily, after boot.
 *
 * @example
 * app.make(ResourceCatalogToken).describe('project')?.tenantColumn // 'tenant_id'
 */
export const ResourceCatalogToken: Token<ResourceCatalog> =
  token<ResourceCatalog>('strutvane.resources')
/**
 * The admin screen registry (RFC-0016). The v2 application binds it before any provider registers;
 * the v1 runtime doesn't, so an add-on checks `container.has(ScreenRegistryToken)` first.
 *
 * @example
 * app.make(ScreenRegistryToken).for('@strutvane/inspector').add(registration)
 */
export const ScreenRegistryToken: Token<ScreenRegistry> = token<ScreenRegistry>('strutvane.screens')
/**
 * Lists every tenant id, for console and queue maintenance that visits each tenant in turn
 * (RFC-0029 §8). Provided by `@strutvane/auth` (over its teams) or bound by the app; absent
 * otherwise, and then a command that needs every tenant requires `--tenant`. Never serve it over
 * HTTP: tenant ids are cross-tenant metadata.
 *
 * @example
 * if (app.container.has(TenantDirectoryToken)) {
 *   const { ids } = await app.make(TenantDirectoryToken).list({ limit: 100 })
 * }
 */
export const TenantDirectoryToken: Token<TenantDirectory> = token<TenantDirectory>(
  'strutvane.tenantDirectory',
)
