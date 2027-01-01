/**
 * RFC-0046 extra resource routes, without HTTP: which routes each extra registers, in which
 * order (no collection extra is ever captured by the member route), how `only`/`except` and
 * `middlewareFor` carry over from the action an extra extends, and the refusal of unknown names.
 */
import { describe, expect, it } from 'vitest'
import type { HttpContext } from '../../src/http/app/context.ts'
import { checkedExtras, extraBase, RESOURCE_EXTRAS } from '../../src/routing/resource-extras.ts'
import { Route } from '../../src/routing/route.ts'
import { compileRoutes, matchRoute } from '../../src/routing/router.ts'

/** Every API action and every extra action. */
class OrderController {
  index(ctx: HttpContext): Response {
    return ctx.json('index')
  }
  store(ctx: HttpContext): Response {
    return ctx.json('store')
  }
  show(ctx: HttpContext): Response {
    return ctx.json('show')
  }
  update(ctx: HttpContext): Response {
    return ctx.json('update')
  }
  destroy(ctx: HttpContext): Response {
    return ctx.json('destroy')
  }
  options(ctx: HttpContext): Response {
    return ctx.json('options')
  }
  count(ctx: HttpContext): Response {
    return ctx.json('count')
  }
  export(ctx: HttpContext): Response {
    return ctx.json('export')
  }
  trashed(ctx: HttpContext): Response {
    return ctx.json('trashed')
  }
  bulkStore(ctx: HttpContext): Response {
    return ctx.json('bulkStore')
  }
  bulkUpdate(ctx: HttpContext): Response {
    return ctx.json('bulkUpdate')
  }
  bulkDestroy(ctx: HttpContext): Response {
    return ctx.json('bulkDestroy')
  }
  bulkRestore(ctx: HttpContext): Response {
    return ctx.json('bulkRestore')
  }
  forceDestroy(ctx: HttpContext): Response {
    return ctx.json('forceDestroy')
  }
}

const compiled = (entries: Parameters<typeof compileRoutes>[0]) => compileRoutes(entries)
/** `[methods, uri without the /api prefix, name]` per route. */
const rows = (entries: Parameters<typeof compileRoutes>[0]) =>
  compiled(entries).routes.map((route) => [
    route.methods.join('|'),
    route.uri.replace(/^\/api/, ''),
    route.name,
  ])

describe('resource extras (RFC-0046)', () => {
  it('register nothing extra without the option, so existing route tables are unchanged', () => {
    expect(rows({ api: [Route.apiResource('orders', OrderController)] })).toEqual([
      ['GET', '/orders', 'orders.index'],
      ['POST', '/orders', 'orders.store'],
      ['GET', '/orders/{order}', 'orders.show'],
      ['PUT|PATCH', '/orders/{order}', 'orders.update'],
      ['DELETE', '/orders/{order}', 'orders.destroy'],
    ])
  })

  it('register every extra, collection routes before the member routes', () => {
    expect(
      rows({ api: [Route.apiResource('orders', OrderController, { extras: RESOURCE_EXTRAS })] }),
    ).toEqual([
      ['GET', '/orders', 'orders.index'],
      ['POST', '/orders', 'orders.store'],
      ['GET', '/orders/options', 'orders.options'],
      ['GET', '/orders/count', 'orders.count'],
      ['GET', '/orders/export', 'orders.export'],
      ['GET', '/orders/trashed', 'orders.trashed'],
      ['POST', '/orders/bulk', 'orders.bulkStore'],
      ['PATCH', '/orders/bulk', 'orders.bulkUpdate'],
      ['POST', '/orders/bulk/delete', 'orders.bulkDestroy'],
      ['POST', '/orders/bulk/restore', 'orders.bulkRestore'],
      ['GET', '/orders/{order}', 'orders.show'],
      ['PUT|PATCH', '/orders/{order}', 'orders.update'],
      ['DELETE', '/orders/{order}', 'orders.destroy'],
      ['DELETE', '/orders/{order}/force', 'orders.forceDestroy'],
    ])
  })

  it('are never captured by show, update or destroy (attack: route capture)', () => {
    const table = compiled({
      api: [Route.apiResource('orders', OrderController, { extras: RESOURCE_EXTRAS })],
    })
    const cases: [string, string, string][] = [
      ['GET', '/orders/options', 'options'],
      ['GET', '/orders/count', 'count'],
      ['GET', '/orders/export', 'export'],
      ['GET', '/orders/trashed', 'trashed'],
      ['POST', '/orders/bulk', 'bulkStore'],
      ['PATCH', '/orders/bulk', 'bulkUpdate'],
      ['POST', '/orders/bulk/delete', 'bulkDestroy'],
      ['POST', '/orders/bulk/restore', 'bulkRestore'],
      ['DELETE', '/orders/7/force', 'forceDestroy'],
      ['GET', '/orders/7', 'show'],
      ['PATCH', '/orders/7', 'update'],
      ['DELETE', '/orders/7', 'destroy'],
    ]
    for (const [method, path, action] of cases) {
      const found = matchRoute(table.routes, method, `/api${path}`)
      expect(found?.route.resourceAction, `${method} ${path}`).toBe(action)
    }
  })

  it('follow except and only: no bulk or force delete without destroy', () => {
    const names = rows({
      api: [
        Route.apiResource('orders', OrderController, {
          except: ['destroy'],
          extras: ['bulk', 'trash'],
        }),
      ],
    }).map((row) => row[2])
    expect(names).toContain('orders.bulkStore')
    expect(names).toContain('orders.bulkUpdate')
    expect(names).not.toContain('orders.bulkDestroy')
    expect(names).not.toContain('orders.forceDestroy')
    const readOnly = rows({
      api: [
        Route.apiResource('orders', OrderController, {
          only: ['index', 'show'],
          extras: RESOURCE_EXTRAS,
        }),
      ],
    }).map((row) => row[2])
    expect(readOnly).toEqual([
      'orders.index',
      'orders.options',
      'orders.count',
      'orders.export',
      'orders.trashed',
      'orders.show',
    ])
  })

  it('get the middlewareFor() middleware of the action they extend, before their own', () => {
    const table = compiled({
      api: [
        Route.apiResource('orders', OrderController, { extras: ['bulk', 'trash'] })
          .middleware('auth')
          .middlewareFor(['destroy'], 'password.confirm'),
      ],
    }).routes
    // Without the `api` group middleware every API route has first.
    const middleware = (name: string) =>
      (table.find((route) => route.name === name)?.middleware ?? []).filter(
        (alias) => alias !== 'api',
      )
    expect(middleware('orders.destroy')).toEqual(['auth', 'password.confirm'])
    expect(middleware('orders.bulkDestroy')).toEqual([
      'auth',
      'password.confirm',
      'idempotent:optional',
    ])
    expect(middleware('orders.forceDestroy')).toEqual(['auth', 'password.confirm'])
    expect(middleware('orders.bulkStore')).toEqual(['auth', 'idempotent:optional'])
  })

  it('bind trashed rows only on the force route', () => {
    const table = compiled({
      api: [Route.apiResource('orders', OrderController, { extras: RESOURCE_EXTRAS })],
    }).routes
    expect(table.filter((route) => route.withTrashed === true).map((route) => route.name)).toEqual([
      'orders.forceDestroy',
    ])
  })

  it('work on shallow nested resources (collection under the parent, force on the member)', () => {
    expect(
      rows({
        api: [
          Route.apiResource('customers.orders', OrderController, {
            shallow: true,
            extras: ['count', 'trash'],
          }),
        ],
      }),
    ).toEqual([
      ['GET', '/customers/{customer}/orders', 'customers.orders.index'],
      ['POST', '/customers/{customer}/orders', 'customers.orders.store'],
      ['GET', '/customers/{customer}/orders/count', 'customers.orders.count'],
      ['GET', '/customers/{customer}/orders/trashed', 'customers.orders.trashed'],
      ['POST', '/customers/{customer}/orders/bulk/restore', 'customers.orders.bulkRestore'],
      ['GET', '/orders/{order}', 'customers.orders.show'],
      ['PUT|PATCH', '/orders/{order}', 'customers.orders.update'],
      ['DELETE', '/orders/{order}', 'customers.orders.destroy'],
      ['DELETE', '/orders/{order}/force', 'customers.orders.forceDestroy'],
    ])
  })

  it('refuse an unknown extra at boot, naming the ones that exist', () => {
    expect(() =>
      Route.apiResource('orders', OrderController, { extras: ['exports' as never] }),
    ).toThrow(/doesn't exist/)
    expect(() =>
      checkedExtras(
        'bulk' as unknown as readonly unknown[],
        'orders',
        (message) => new Error(message),
      ),
    ).toThrow(/must be a list/)
  })

  it('refuse a hand-written route on a path an extra already answers (duplicate_route)', () => {
    expect(() =>
      compileRoutes({
        api: [
          Route.apiResource('orders', OrderController, { extras: ['count'] }),
          Route.get('/orders/count', [OrderController, 'count']),
        ],
      }),
    ).toThrow(/orders\/count/)
  })

  it('name the base action of every extra', () => {
    expect(extraBase('count')).toBe('index')
    expect(extraBase('bulkDestroy')).toBe('destroy')
    expect(extraBase('forceDestroy')).toBe('destroy')
    expect(extraBase('bulkRestore')).toBe('update')
    expect(extraBase('show')).toBeUndefined()
  })
})
