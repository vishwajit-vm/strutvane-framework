/**
 * The extra resource routes of RFC-0046 as a table: which group registers which action, at which
 * method and path, and which of the five API actions each one is a batch or a view of.
 *
 * **Why every extra has a base action:** an extra must never escape what the app said about the
 * action it extends (architecture review of RFC-0046, finding 4). `except: ['destroy']` must not
 * leave `POST /posts/bulk/delete` or `DELETE /posts/{post}/force` behind, and
 * `middlewareFor(['destroy'], 'password.confirm')` must guard them too. So the route builder
 * registers an extra only when its base action is registered, and the route compiler gives it
 * the base action's per-action middleware before its own.
 *
 * **Why the order matters:** the router matches in registration order. Every collection extra
 * (`/posts/count`, `/posts/bulk`, …) is registered before the member routes (`/posts/{post}`),
 * so `GET /posts/count` never reaches `show` with the id "count".
 *
 * @module
 */
import type { HttpMethod } from './route.ts'
import type { ResourceAction, ResourceExtra, ResourceExtraAction } from './types.ts'

/**
 * Every extra group, in the order the docs list them: what `extras` accepts. Pass it to opt in to
 * all of them.
 *
 * @example
 * Route.apiResource('orders', OrderController, { extras: RESOURCE_EXTRAS })
 */
export const RESOURCE_EXTRAS: readonly ResourceExtra[] = Object.freeze([
  'options',
  'count',
  'export',
  'bulk',
  'trash',
])

/** One extra route: its group, action, methods, where it lives and the action it extends. */
export interface ExtraRoute {
  readonly extra: ResourceExtra
  readonly action: ResourceExtraAction
  readonly methods: readonly HttpMethod[]
  /** `true`: under the member path (`/posts/{post}/force`); else under the collection path. */
  readonly member: boolean
  readonly suffix: string
  /** The API action this one is a batch or a view of (registration and middleware follow it). */
  readonly base: ResourceAction
  /** Route model binding also finds soft-deleted rows (only `force`). */
  readonly withTrashed?: true
}

/** The extra routes, in registration order (collection routes first). */
export const EXTRA_ROUTES: readonly ExtraRoute[] = Object.freeze([
  {
    extra: 'options',
    action: 'options',
    methods: ['GET'],
    member: false,
    suffix: '/options',
    base: 'index',
  },
  {
    extra: 'count',
    action: 'count',
    methods: ['GET'],
    member: false,
    suffix: '/count',
    base: 'index',
  },
  {
    extra: 'export',
    action: 'export',
    methods: ['GET'],
    member: false,
    suffix: '/export',
    base: 'index',
  },
  {
    extra: 'trash',
    action: 'trashed',
    methods: ['GET'],
    member: false,
    suffix: '/trashed',
    base: 'index',
  },
  {
    extra: 'bulk',
    action: 'bulkStore',
    methods: ['POST'],
    member: false,
    suffix: '/bulk',
    base: 'store',
  },
  {
    extra: 'bulk',
    action: 'bulkUpdate',
    methods: ['PATCH'],
    member: false,
    suffix: '/bulk',
    base: 'update',
  },
  {
    extra: 'bulk',
    action: 'bulkDestroy',
    methods: ['POST'],
    member: false,
    suffix: '/bulk/delete',
    base: 'destroy',
  },
  {
    extra: 'trash',
    action: 'bulkRestore',
    methods: ['POST'],
    member: false,
    suffix: '/bulk/restore',
    base: 'update',
  },
  {
    extra: 'trash',
    action: 'forceDestroy',
    methods: ['DELETE'],
    member: true,
    suffix: '/force',
    base: 'destroy',
    withTrashed: true,
  },
] satisfies readonly ExtraRoute[])

const BASES: ReadonlyMap<string, ResourceAction> = new Map(
  EXTRA_ROUTES.map((route) => [route.action, route.base]),
)

/**
 * The API action an extra action extends (`bulkDestroy` → `destroy`), or `undefined` for one of
 * the seven resource actions themselves.
 *
 * @example
 * extraBase('count') // 'index'
 * extraBase('show') // undefined
 */
export function extraBase(action: string): ResourceAction | undefined {
  return BASES.get(action)
}

/**
 * Bulk writes accept an `Idempotency-Key` (optional): a retried batch replays the first answer
 * instead of writing twice (RFC-0046 §4.4).
 */
export const BULK_MIDDLEWARE: readonly string[] = Object.freeze(['idempotent:optional'])

/** `true` for the bulk write actions, which get {@link BULK_MIDDLEWARE}. */
export function isBulkAction(action: string): boolean {
  return action.startsWith('bulk')
}

/**
 * The extras a routes file asked for, checked: every name must be a known group. A typo fails at
 * boot instead of silently registering less.
 *
 * @example
 * checkedExtras(['options', 'bulk'], 'orders') // the same list
 */
export function checkedExtras(
  extras: readonly unknown[] | undefined,
  resource: string,
  invalid: (message: string, fix: string) => Error,
): ReadonlySet<ResourceExtra> {
  const accepted = new Set<ResourceExtra>()
  if (extras === undefined) return accepted
  if (!Array.isArray(extras))
    throw invalid(
      `The extras of resource "${resource}" must be a list.`,
      `Write extras: [${RESOURCE_EXTRAS.map((name) => `'${name}'`).join(', ')}] (or any of them).`,
    )
  for (const extra of extras) {
    if (typeof extra !== 'string' || !(RESOURCE_EXTRAS as readonly string[]).includes(extra))
      throw invalid(
        `Resource "${resource}" asks for the extra ${JSON.stringify(extra)}, which doesn't exist.`,
        `Use any of ${RESOURCE_EXTRAS.map((name) => `'${name}'`).join(', ')}.`,
      )
    accepted.add(extra as ResourceExtra)
  }
  return accepted
}
