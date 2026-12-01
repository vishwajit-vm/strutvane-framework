/**
 * The in-app bell's HTTP API: the signed-in user's notifications from the `database` channel.
 *
 * ```ts
 * // routes/api.ts
 * export default defineRoutes([notificationRoutes(), …])
 * ```
 *
 * | Route | Answers |
 * |---|---|
 * | `GET /notifications?status=all\|unread\|read&limit=20&cursor=…` | `{ data: [notification], meta: { nextCursor } }`, newest first |
 * | `GET /notifications/count` | `{ data: { unread, capped } }` |
 * | `POST /notifications/read-all` | `{ data: { updated } }` |
 * | `POST /notifications/{id}/read`, `POST /notifications/{id}/unread` | `{ data: notification }` |
 * | `DELETE /notifications/{id}` | 204 |
 *
 * **Deny by default.** Nothing is served unless the app adds these routes; every route needs a
 * signed-in user (`auth`: 401 for guests) and carries its own CSRF check for cookie sessions
 * (`csrf`) and the `api` rate limit (`throttle:api`), so the routes stay protected wherever they
 * are mounted, even outside the `api` group (a package's `app.addRoutes()` without a group).
 * Inside the `api` group, which adds the same two, each still runs once per request: the router
 * drops repeated middleware references, and the CSRF check leaves a `csrf:verified` marker that
 * the kernel's early check and a second run both honour. The owner is **only** the signed-in user: there is no
 * parameter naming another one. Another user's or tenant's notification, a missing one and a
 * malformed id all answer the same 404, so the API is no existence oracle. With tenancy on, a
 * request without a tenant gets 403. Service actors (API keys) have no inbox: 403.
 *
 * Responses carry `Cache-Control: no-store`: they are personal.
 *
 * **The `data` a bell shows is text.** It is the app's own `toDatabase()` payload, returned as
 * JSON (never HTML). A UI renders every value as text (React's default), never as HTML; the only
 * values it may use as a link are the reserved link keys (`url`, `link`, `href`, `action_url`,
 * `actionUrl`, and `url` inside an `action` object), which the database channel accepts only as
 * `http(s)` URLs or app-relative paths (see `checkNotificationLinks`).
 *
 * @module
 */
import { ForbiddenError, NotFoundError, ValidationError } from '../core/errors/errors.ts'
import { currentTenant } from '../database/orm/tenancy.ts'
import { tenantColumn } from '../database/orm/tenant-scope.ts'
import { currentApplication } from '../foundation/current.ts'
import type { HttpContext } from '../http/app/context.ts'
import { Route, type RouteGroup } from '../routing/route.ts'
import { NotificationsConfigToken, type ResolvedNotificationsConfig } from './config.ts'
import { NotificationManagerToken } from './manager.ts'
import { checkKey, type NotifiableKey, notificationKeyOf } from './notifiable.ts'
import {
  NotificationCursorError,
  type NotificationStore,
  type ReadStatus,
  type StoredNotification,
} from './store.ts'

/**
 * Options for {@link notificationRoutes}.
 *
 * @example
 * notificationRoutes({ prefix: 'me/notifications', name: 'me.notifications.' })
 */
export interface NotificationRoutesOptions {
  /** The path prefix inside the routes file (default `notifications`). */
  readonly prefix?: string
  /** The route-name prefix (default `notifications.`). */
  readonly name?: string
}

/**
 * The bell's routes, as one group to put in `routes/api.ts`.
 *
 * @example
 * export default defineRoutes([notificationRoutes()])
 */
export function notificationRoutes(options: NotificationRoutesOptions = {}): RouteGroup<unknown> {
  return Route.group(
    {
      prefix: options.prefix ?? 'notifications',
      name: options.name ?? 'notifications.',
      // Its own protections, not only the surrounding group's (see the module docs).
      middleware: ['auth', 'csrf', 'throttle:api'],
    },
    [
      Route.get('/', listNotifications).name('index'),
      Route.get('/count', countNotifications).name('count'),
      Route.post('/read-all', markAllNotificationsRead).name('read-all'),
      Route.post('/{id}/read', (ctx) => setRead(ctx, true)).name('read'),
      Route.post('/{id}/unread', (ctx) => setRead(ctx, false)).name('unread'),
      Route.delete('/{id}', deleteNotification).name('destroy'),
    ],
  ) as RouteGroup<unknown>
}

const NO_STORE: Readonly<Record<string, string>> = Object.freeze({ 'Cache-Control': 'no-store' })
const STATUSES: readonly ReadStatus[] = ['all', 'unread', 'read']
const LIST_PARAMETERS: ReadonlySet<string> = new Set(['status', 'limit', 'cursor'])

/**
 * `GET /notifications`.
 *
 * @example
 * Route.get('/inbox', listNotifications).middleware('auth')
 */
export async function listNotifications(ctx: HttpContext): Promise<Response> {
  const { store, owner, config } = resolve(ctx)
  const query = ctx.query
  const issues: { path: string[]; code: string; params?: Record<string, string | number> }[] = []
  for (const name of new Set(query.keys())) {
    if (!LIST_PARAMETERS.has(name))
      issues.push({ path: ['query', name], code: 'unknown_parameter', params: { name } })
    else if (query.getAll(name).length > 1)
      issues.push({ path: ['query', name], code: 'duplicate_parameter', params: { name } })
  }
  const status = query.get('status') ?? 'all'
  if (!(STATUSES as readonly string[]).includes(status))
    issues.push({
      path: ['query', 'status'],
      code: 'not_in_list',
      params: { attribute: 'status', options: STATUSES.join(', ') },
    })
  const rawLimit = query.get('limit')
  const limit = rawLimit === null ? config.bell.perPage : Number(rawLimit)
  if (
    rawLimit !== null &&
    (!/^\d{1,4}$/.test(rawLimit) || limit < 1 || limit > config.bell.maxPerPage)
  )
    issues.push({
      path: ['query', 'limit'],
      code: 'invalid_page_size',
      params: { max: config.bell.maxPerPage },
    })
  if (issues.length > 0) throw new ValidationError(issues)
  const cursor = query.get('cursor')
  try {
    const page = await store.list(owner, {
      status: status as ReadStatus,
      limit,
      ...(cursor === null ? {} : { cursor }),
    })
    return ctx.json(
      { data: page.items.map(present), meta: { nextCursor: page.nextCursor ?? null } },
      200,
      NO_STORE,
    )
  } catch (error) {
    if (error instanceof NotificationCursorError)
      throw new ValidationError([{ path: ['query', 'cursor'], code: 'invalid_cursor' }])
    throw error
  }
}

/**
 * `GET /notifications/count`.
 *
 * @example
 * Route.get('/inbox/count', countNotifications).middleware('auth')
 */
export async function countNotifications(ctx: HttpContext): Promise<Response> {
  const { store, owner, config } = resolve(ctx)
  const { count, capped } = await store.countUnread(owner, config.bell.countCap)
  return ctx.json({ data: { unread: count, capped } }, 200, NO_STORE)
}

/**
 * `POST /notifications/read-all`.
 *
 * @example
 * Route.post('/inbox/read-all', markAllNotificationsRead).middleware('auth')
 */
export async function markAllNotificationsRead(ctx: HttpContext): Promise<Response> {
  const { store, owner } = resolve(ctx)
  const updated = await store.markAllRead(owner)
  return ctx.json({ data: { updated } }, 200, NO_STORE)
}

/**
 * `DELETE /notifications/{id}`.
 *
 * @example
 * Route.delete('/inbox/{id}', deleteNotification).middleware('auth')
 */
export async function deleteNotification(ctx: HttpContext): Promise<Response> {
  const { store, owner } = resolve(ctx)
  if (!(await store.delete(owner, ctx.param('id')))) throw new NotFoundError('notification')
  return new Response(null, { status: 204, headers: NO_STORE })
}

async function setRead(ctx: HttpContext, read: boolean): Promise<Response> {
  const { store, owner } = resolve(ctx)
  const id = ctx.param('id')
  const row = read ? await store.markRead(owner, id) : await store.markUnread(owner, id)
  if (row === undefined) throw new NotFoundError('notification')
  return ctx.json({ data: present(row) }, 200, NO_STORE)
}

/**
 * One notification as the bell sees it: no owner fields (the caller is the owner), ISO times.
 *
 * @example
 * present(row) // { id, type, data, readAt: null, createdAt: '2026-11-29T10:00:00.000Z' }
 */
export function present(row: StoredNotification): Readonly<Record<string, unknown>> {
  return {
    id: row.id,
    type: row.type,
    data: row.data,
    readAt: row.readAt === null ? null : new Date(row.readAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
  }
}

/** The store, the signed-in owner and the config; 401/403 before anything is read. */
function resolve(ctx: HttpContext): {
  readonly store: NotificationStore
  readonly owner: NotifiableKey
  readonly config: ResolvedNotificationsConfig
} {
  const { container } = currentApplication('notification routes')
  const config = container.make(NotificationsConfigToken)
  const owner = ownerOf(ctx.requireUser(), config.bell.userType)
  // Tenancy on and no tenant on the request: no inbox to show (fail closed).
  if (tenantColumn() !== undefined && currentTenant() === undefined) throw new ForbiddenError()
  return { store: container.make(NotificationManagerToken).store, owner, config }
}

/**
 * The signed-in user's notifiable key: its own key (a model, or `notificationKey()`), else the
 * configured user type for an actor of type `user`. Anything else has no inbox (403).
 *
 * @example
 * ownerOf({ id: '42', type: 'user', roles: [], attrs: {} }, 'users') // { type: 'users', id: '42' }
 */
export function ownerOf(user: object, userType: string): NotifiableKey {
  const hooks = user as {
    readonly notificationKey?: unknown
    readonly type?: unknown
    readonly id?: unknown
  }
  const kind = user.constructor as { readonly '~strutvane.model'?: unknown } | undefined
  if (typeof hooks.notificationKey === 'function' || kind?.['~strutvane.model'] === true) {
    const key = notificationKeyOf(user)
    if (key !== undefined) return key
  }
  if (hooks.type === 'user' && (typeof hooks.id === 'string' || typeof hooks.id === 'number')) {
    try {
      return checkKey({ type: userType, id: hooks.id })
    } catch {
      // An id no notifiable key can hold (too long, spaces): no inbox, never a 500.
      throw new ForbiddenError()
    }
  }
  throw new ForbiddenError()
}
