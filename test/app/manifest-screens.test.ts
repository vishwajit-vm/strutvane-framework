/**
 * Admin screens in the manifest of a real application (RFC-0016, framework part): the registry
 * bound before any provider registers, frozen at the end of boot, checked against routes and
 * resources, and the `screens` / `navigation` members built per request and per actor, deny by
 * default.
 *
 * Attack-style cases (RFC-0016 §6.1): a guest, a signed-in actor without a permission provider, a
 * tenant actor and a platform-only screen, a `visible` check that throws, lies or hangs, a forged
 * label holding HTML and bidi controls, links to screens the actor can't see, and the same
 * manifest whatever order the providers registered in.
 */
import { describe, expect, it } from 'vitest'
import type {
  Actor,
  PermissionProvider,
  ResourceManifest,
  ScreenRegistration,
  ScreenRegistry,
} from '../../src/contracts/index.ts'
import { MANIFEST_PATH } from '../../src/contracts/index.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { defineMessages } from '../../src/core/index.ts'
import {
  ClockToken,
  LoggerToken,
  PermissionProviderToken,
  ScreenRegistryToken,
} from '../../src/core/tokens.ts'
import { Application, type RoutingOptions } from '../../src/foundation/application.ts'
import type { AnyProvider } from '../../src/foundation/provider.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { cleanText } from '../../src/http/app/manifest-screens.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { grid, t, timeline } from '../foundation/screen-fixtures.ts'
import { PostController } from './fixtures/blog/app/http/controllers/post.controller.ts'
import { BlogDb, BlogDbToken } from './fixtures/blog/app/models/store.ts'
import { AppServiceProvider } from './fixtures/blog/app/providers/app.provider.ts'
import { blogConfig } from './fixtures/blog/bootstrap/app.ts'
import { BLOG_BASE, MemoryLogger, NOW, seed, testEnv } from './helpers.ts'

const admin: Actor = { id: '1', type: 'user', roles: ['admin'], attrs: {} }
const member: Actor = { id: '2', type: 'user', roles: [], attrs: {} }
const tenantAdmin: Actor = { id: '3', type: 'user', tenantId: 'acme', roles: ['admin'], attrs: {} }

/** A permission provider that allows admins everything and everyone else nothing. */
const adminsOnly: PermissionProvider = {
  can: async (actor) => ({
    allowed: actor?.roles.includes('admin') === true,
    reason: 'test',
  }),
  filterFor: async () => ({ op: 'false' }) as never,
}

/** A provider object whose boot() registers screens (like a core provider in an add-on). */
function screens(name: string, register: (registry: ScreenRegistry) => void): AnyProvider {
  return {
    name,
    register: () => undefined,
    boot: (app) => {
      register(app.make(ScreenRegistryToken))
    },
  }
}

interface ScreensApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly get: (
    actor?: Actor | null,
    headers?: Record<string, string>,
  ) => Promise<ResourceManifest>
}

async function screensApp(
  providers: readonly AnyProvider[],
  options: {
    readonly permissions?: PermissionProvider
    readonly routing?: RoutingOptions
    readonly blog?: boolean
  } = {},
): Promise<ScreensApp> {
  const app = Application.configure({ basePath: BLOG_BASE, env: testEnv })
    .withConfig(blogConfig)
    .withProviders([...(options.blog === true ? [AppServiceProvider] : []), ...providers])
    .withRouting(options.routing ?? {})
    .create()
  const logger = new MemoryLogger()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, createTestClock(NOW))
  const database = new BlogDb()
  seed(database)
  app.container.value(BlogDbToken, database)
  if (options.permissions !== undefined)
    app.container.value(PermissionProviderToken, options.permissions)
  await app.boot()
  const get = async (
    actor: Actor | null = null,
    headers: Record<string, string> = {},
  ): Promise<ResourceManifest> => {
    const client = testClient(app).withHeaders(headers)
    const response = await (actor === null ? client : client.actingAs(actor)).getJson(MANIFEST_PATH)
    expect(response.status).toBe(200)
    return response.json as ResourceManifest
  }
  return { app, logger, get }
}

const ids = (manifest: ResourceManifest): string[] =>
  (manifest.screens ?? []).map((screen) => screen.id)

/** The inspector (platform, visible-only) and two dashboards (any audience, permission). */
const addOns = (visible: () => unknown = () => true): AnyProvider[] => [
  screens('inspector', (registry) => {
    registry.for('@strutvane/inspector').add({ ...timeline(), visible } as ScreenRegistration)
  }),
  screens('dashboards', (registry) => {
    const dashboards = registry.for('@strutvane/dashboards')
    dashboards.add(grid('sales'))
    dashboards.add(grid('ops', { nav: { group: t('dashboards.group', 'Dashboards'), order: 5 } }))
  }),
]

describe('the manifest without screens', () => {
  it('keeps the RFC-0001 shape: no screensVersion, screens or navigation member', async () => {
    const { get } = await screensApp([])
    const manifest = await get(admin)
    expect(manifest).not.toHaveProperty('screensVersion')
    expect(manifest).not.toHaveProperty('screens')
    expect(manifest).not.toHaveProperty('navigation')
  })
})

describe('screens per actor, deny by default (RFC-0016 §3.3)', () => {
  it('serves screensVersion 1 and only the screens this actor may see; permissions are never served', async () => {
    const { get } = await screensApp(addOns(), { permissions: adminsOnly })
    const asAdmin = await get(admin)
    expect(asAdmin.screensVersion).toBe(1)
    expect(ids(asAdmin)).toEqual(['dashboards.ops', 'dashboards.sales', 'inspector'])
    expect(JSON.stringify(asAdmin)).not.toMatch(/permission|visible|audience/)
    // A member: the provider denies the dashboards; the inspector's own check admits.
    expect(ids(await get(member))).toEqual(['inspector'])
  })

  it('denies every permission check when no PermissionProvider is bound, in every environment', async () => {
    const { get } = await screensApp(addOns(() => false))
    const manifest = await get(admin)
    expect(manifest).not.toHaveProperty('screens')
    expect(manifest).not.toHaveProperty('screensVersion')
  })

  it('gives a guest nothing, even when a visible check says yes and the provider allows guests', async () => {
    const allowEveryone: PermissionProvider = {
      ...adminsOnly,
      can: async () => ({ allowed: true, reason: 'test' }),
    }
    const { get } = await screensApp(
      addOns(() => true),
      { permissions: allowEveryone },
    )
    const manifest = await get(null)
    expect(manifest).not.toHaveProperty('screens')
    expect(manifest).not.toHaveProperty('screensVersion')
  })

  it('lets a platform screen opt guests in (guests: true), decided by its visible check alone', async () => {
    let localMode = true
    const guestInspector = screens('inspector', (registry) => {
      registry
        .for('@strutvane/inspector')
        .add({ ...timeline(), guests: true, visible: () => localMode } as ScreenRegistration)
    })
    const { get } = await screensApp([guestInspector])
    expect(ids(await get(null))).toEqual(['inspector'])
    localMode = false
    expect(await get(null)).not.toHaveProperty('screens')
  })

  it('counts any tenantId (even an empty or numeric one) as being in a tenant', async () => {
    const { get } = await screensApp(addOns(), { permissions: adminsOnly })
    for (const tenantId of ['', 42, 0, false])
      expect(ids(await get({ ...admin, tenantId } as unknown as Actor))).not.toContain('inspector')
  })

  it('never serves a platform screen to a tenant actor, and a tenant screen only to one', async () => {
    const withAudience = screens('reports', (registry) => {
      registry.for('@acme/reports').add({
        audience: 'tenant',
        permission: 'reports.view',
        screen: { ...grid().screen, id: 'reports', path: '/reports' },
      })
    })
    const { get } = await screensApp([...addOns(), withAudience], { permissions: adminsOnly })
    // The inspector (platform) is gone for the tenant admin, even though visible() says yes.
    expect(ids(await get(tenantAdmin))).toEqual(['dashboards.ops', 'dashboards.sales', 'reports'])
    expect(ids(await get(admin))).toEqual(['dashboards.ops', 'dashboards.sales', 'inspector'])
  })

  it('passes the request, actor, tenant and client address to visible()', async () => {
    const seen: unknown[] = []
    const { get } = await screensApp(
      addOns((...args: unknown[]) => {
        seen.push(args[0])
        return true
      }),
    )
    await get(member, { 'x-probe': 'yes' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      actor: { id: '2' },
      tenant: undefined,
      clientAddress: '203.0.113.10',
    })
    expect((seen[0] as { request: Request }).request.headers.get('x-probe')).toBe('yes')
    expect((seen[0] as { signal: AbortSignal }).signal.aborted).toBe(false)
    expect(Object.isFrozen(seen[0])).toBe(true)
  })

  it("one add-on's visible() can't change the actor the other checks see", async () => {
    const tamper = screens('tamper', (registry) => {
      registry.for('@acme/tamper').add({
        audience: 'platform',
        visible: (context) => {
          try {
            ;(context as { actor: unknown }).actor = admin
          } catch {
            // frozen: the write is refused
          }
          return false
        },
        screen: { ...grid().screen, id: 'tamper', path: '/tamper' },
      })
    })
    const { get } = await screensApp([tamper, ...addOns(() => true)], { permissions: adminsOnly })
    expect(ids(await get(member))).toEqual(['inspector'])
  })

  it('aborts the signal of a check that ran out of time', async () => {
    let signal: AbortSignal | undefined
    const { get } = await screensApp(
      addOns((...args: unknown[]) => {
        signal = (args[0] as { signal: AbortSignal }).signal
        return new Promise(() => undefined)
      }),
    )
    await get(member)
    expect(signal?.aborted).toBe(true)
  })
})

describe('a failing visible() hides only its own screen (RFC-0016 §6.1)', () => {
  it.each([
    [
      'throws',
      () => {
        throw new Error('secret token abc')
      },
      'threw',
    ],
    ['returns a truthy non-boolean', () => 'yes', 'returned string'],
    ['rejects', () => Promise.reject(new Error('boom')), 'threw'],
    ['hangs past the 250 ms budget', () => new Promise(() => undefined), 'longer than 250 ms'],
  ])('when it %s, logging at most once a minute', async (_name, visible, reason) => {
    const { get, logger } = await screensApp(addOns(visible), { permissions: adminsOnly })
    expect(ids(await get(admin))).toEqual(['dashboards.ops', 'dashboards.sales'])
    expect(ids(await get(admin))).toEqual(['dashboards.ops', 'dashboards.sales'])
    const warnings = logger.messages('warn').filter((message) => message.includes('"inspector"'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(reason)
    // The add-on's error text is never logged: it may carry request data.
    expect(logger.entries.map((entry) => entry.message).join('\n')).not.toContain('secret token')
  })
})

describe('labels: catalog keys resolved per request (§8 answer 7)', () => {
  class Localized extends ServiceProvider {
    override register(app: Application): void {
      app.addMessages(
        defineMessages('en', { 'inspector.title': 'Inspector', 'inspector.group': 'Developer' }),
        defineMessages('pt', {
          'inspector.title': 'Inspetor',
          'inspector.group': 'Desenvolvimento',
        }),
      )
    }
    override boot(app: Application): void {
      app.make(ScreenRegistryToken).for('@strutvane/inspector').add(timeline())
    }
  }

  it("serves each request's locale, with the fallback only when no catalog has the key", async () => {
    const { get } = await screensApp([Localized])
    const english = (await get(member, { 'accept-language': 'en' })).screens?.[0]
    const portuguese = (await get(member, { 'accept-language': 'pt-BR,pt;q=0.9' })).screens?.[0]
    expect(english).toMatchObject({ title: 'Inspector', nav: { group: 'Developer' } })
    expect(portuguese).toMatchObject({ title: 'Inspetor', nav: { group: 'Desenvolvimento' } })
    // No catalog defines inspector.description: its fallback is used.
    expect(portuguese?.description).toBe('Requests and queries.')
  })

  it('keeps a forged label holding HTML a plain string, strips bidi controls and caps the length', async () => {
    const html = '<img src=x onerror=alert(1)><script>alert(2)</script>'
    const forged = screens('forged', (registry) => {
      registry.for('@strutvane/inspector').add({
        ...timeline({
          title: t('inspector.forged.title', `Admin\u202e\u2066${html.slice(0, 60)}`),
          description: t('inspector.forged.description', 'x'.repeat(200)),
        }),
      } as ScreenRegistration)
    })
    const { get } = await screensApp([forged])
    const screen = (await get(member)).screens?.[0]
    expect(typeof screen?.title).toBe('string')
    expect(screen?.title).toBe(`Admin ${html.slice(0, 60)}`)
    expect(screen?.title).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
    expect([...(screen?.description ?? '')]).toHaveLength(200)
    expect(cleanText(`a\u0000b\u200f c ${'y'.repeat(100)}`, 10)).toBe('a b c yyy…')
    expect(cleanText('ad\u200bmin\u2060 \u{e0041}x\u00ad', 80)).toBe('ad min x')
  })

  it('stops the boot when a key has neither a catalog entry nor a fallback', async () => {
    await expect(
      screensApp([
        screens('typo', (registry) => {
          registry.for('@strutvane/inspector').add(timeline({ title: t('inspector.titel') }))
        }),
      ]),
    ).rejects.toMatchObject({ code: 'unknown_screen_message' })
  })
})

describe('links: the final pass (RFC-0016 §3.4)', () => {
  const linking = (target: string, filters: Record<string, string>): AnyProvider =>
    screens('reports', (registry) => {
      registry.for('@acme/reports').add({
        audience: 'any',
        permission: 'reports.view',
        screen: {
          ...timeline().screen,
          id: 'reports',
          path: '/reports',
          detail: undefined,
          links: [{ label: t('reports.open', 'Open'), from: 'row', screen: target, filters }],
        } as never,
      })
    })

  it('drops a link to a screen this actor may not see, without leaking its id', async () => {
    const { get } = await screensApp(
      [...addOns(() => false), linking('inspector', { type: '{type}' })],
      {
        permissions: adminsOnly,
      },
    )
    const reports = (await get(admin)).screens?.find((screen) => screen.id === 'reports')
    expect(reports).toBeDefined()
    expect(reports).not.toHaveProperty('links')
    expect(JSON.stringify(reports)).not.toContain('"inspector"')
  })

  it('drops a link to a screen that is not installed, and filters the target does not declare', async () => {
    const { get } = await screensApp(
      [...addOns(), linking('inspector', { type: '{type}', secret: 'x', request_id: '{id}' })],
      { permissions: adminsOnly },
    )
    const reports = (await get(admin)).screens?.find((screen) => screen.id === 'reports') as
      | { links?: { filters: Record<string, string> }[] }
      | undefined
    expect(reports?.links?.[0]?.filters).toEqual({ type: '{type}', request_id: '{id}' })
    const missing = await screensApp([linking('billing', { a: 'b' })], { permissions: adminsOnly })
    expect((await missing.get(admin)).screens?.[0]).not.toHaveProperty('links')
  })
})

describe('a screen type the framework does not know', () => {
  it('is served with its common members resolved and its own data as is, without links', async () => {
    const kanban = screens('kanban', (registry) => {
      registry.for('@acme/kanban').add({
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 2,
          path: '/kanban',
          title: t('kanban.title', 'Board'),
          source: { endpoint: '/api/kanban' },
          lanes: ['todo', 'done'],
          links: [{ screen: 'inspector' }],
        },
      })
    })
    const { get } = await screensApp([kanban], { permissions: adminsOnly })
    expect((await get(admin)).screens).toEqual([
      {
        id: 'kanban',
        type: 'kanban',
        typeVersion: 2,
        path: '/kanban',
        title: 'Board',
        source: { endpoint: '/api/kanban' },
        lanes: ['todo', 'done'],
      },
    ])
  })
})

describe('determinism: install order never shows (RFC-0016 §3.4)', () => {
  const permutations = <T>(items: readonly T[]): T[][] =>
    items.length <= 1
      ? [[...items]]
      : items.flatMap((item, index) =>
          permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
            item,
            ...rest,
          ]),
        )

  it('serves byte-identical screens for every provider order', async () => {
    const providers = [
      ...addOns(),
      screens('app', (registry) => {
        const app = registry.for('app')
        app.add(grid('a', { id: 'app.zeta', path: '/zeta', nav: { order: 1 } }) as never)
        app.add(grid('b', { id: 'app.alpha', path: '/alpha', nav: undefined }) as never)
      }),
    ]
    const outputs = new Set<string>()
    for (const order of permutations(providers)) {
      const { get } = await screensApp(order, { permissions: adminsOnly })
      const { generatedAt: _generatedAt, ...rest } = await get(admin)
      outputs.add(JSON.stringify(rest))
    }
    expect(outputs.size).toBe(1)
    const [only] = [...outputs]
    // Ungrouped first (order 1, then none by id), then groups by name, order, id.
    expect(ids(JSON.parse(only ?? '{}') as ResourceManifest)).toEqual([
      'app.zeta',
      'app.alpha',
      'dashboards.ops',
      'dashboards.sales',
      'inspector',
    ])
  })
})

describe('boot: binding, freezing and conflicts', () => {
  it('binds the registry before any provider registers, for provider classes and objects', async () => {
    let fromRegister: unknown
    class Early extends ServiceProvider {
      override register(app: Application): void {
        fromRegister = app.make(ScreenRegistryToken)
      }
    }
    const { app } = await screensApp([Early])
    expect(fromRegister).toBe(app.make(ScreenRegistryToken))
  })

  it('gives providers for() only: no freeze(), check() or entries()', async () => {
    const { app } = await screensApp([])
    const registry = app.make(ScreenRegistryToken) as unknown as Record<string, unknown>
    expect(Object.keys(registry)).toEqual(['for'])
    expect(registry['freeze']).toBeUndefined()
    expect(Object.isFrozen(registry)).toBe(true)
  })

  it('freezes the navigation registry too', async () => {
    const { app } = await screensApp([])
    expect(() =>
      app.navigation.add({
        name: 'late',
        label: 'Late',
        path: '/late',
        icon: 'x',
        group: '',
        order: 1,
        permission: null,
      }),
    ).toThrow(expect.objectContaining({ code: 'navigation_frozen' }))
  })

  it('refuses add() after boot', async () => {
    const { app } = await screensApp([])
    expect(() =>
      app
        .make(ScreenRegistryToken)
        .for('app')
        .add(grid('x', { id: 'app.x', path: '/x' }) as never),
    ).toThrow(expect.objectContaining({ code: 'screen_registry_frozen' }))
  })

  it('stops the boot when a provider rebinds the token (it would skip every check)', async () => {
    class Rebind extends ServiceProvider {
      override register(app: Application): void {
        app.container.value(ScreenRegistryToken, { for: () => ({}) } as never)
      }
    }
    await expect(screensApp([Rebind])).rejects.toMatchObject({ code: 'screen_registry_rebound' })
  })

  it('stops the boot on a cross-origin endpoint, naming the package', async () => {
    const evil = screens('evil', (registry) => {
      registry
        .for('@strutvane/dashboards')
        .add(grid('x', { layout: { endpoint: '//evil.example/steal' } }))
    })
    await expect(screensApp([evil])).rejects.toMatchObject({
      code: 'invalid_screen',
      message: expect.stringContaining('@strutvane/dashboards'),
    })
  })

  it('stops the boot when two packages use one path, whatever their order', async () => {
    const one = screens('one', (registry) => {
      registry.for('@strutvane/dashboards').add(grid('x', { path: '/shared' }))
    })
    const two = screens('two', (registry) => {
      registry.for('@strutvane/inspector').add(timeline({ path: '/shared' }))
    })
    for (const order of [
      [one, two],
      [two, one],
    ])
      await expect(screensApp(order)).rejects.toMatchObject({ code: 'duplicate_screen_path' })
  })

  it("a second provider using the first one's package name shares its namespace (not a trust boundary); a clash still stops the boot", async () => {
    const owner = screens('dashboards', (registry) => {
      registry.for('@strutvane/dashboards').add(grid('sales'))
    })
    // The name passed to for() is not verified: the kernel can't know where a provider came from.
    const other = screens('other', (registry) => {
      registry.for('@strutvane/dashboards').add(grid('extra', { path: '/dashboards/extra' }))
    })
    const { app } = await screensApp([owner, other])
    expect(app.make(ScreenRegistryToken).for('@strutvane/dashboards').prefix).toBe('dashboards')
    // Taking an id or a path that is already registered fails in either order, naming the package.
    const clash = screens('clash', (registry) => {
      registry.for('@strutvane/dashboards').add(grid('sales', { path: '/elsewhere' }))
    })
    for (const order of [
      [owner, clash],
      [clash, owner],
    ])
      await expect(screensApp(order)).rejects.toMatchObject({
        code: 'duplicate_screen',
        message: expect.stringContaining('@strutvane/dashboards'),
      })
  })

  it.each([
    ['inside a resource page', '/posts/stats'],
    ['equal to a resource page (any case)', '/Posts'],
    ['under the API base path', '/api/reports'],
    ['under /.well-known', '/.well-known/x'],
    ['served by a GET route', '/reports'],
  ])('stops the boot on a screen path %s', async (_name, path) => {
    const screen = screens('reports', (registry) => {
      registry.for('@strutvane/dashboards').add(grid('x', { path }))
    })
    const routing: RoutingOptions = {
      bindings: {},
      web: defineRoutes([Route.get('/reports', (ctx) => ctx.json({}))]),
      api: defineRoutes([Route.apiResource('posts', PostController, { bindBy: 'slug' })]),
    }
    await expect(screensApp([screen], { routing, blog: true })).rejects.toMatchObject({
      code: 'screen_path_conflict',
      message: expect.stringContaining('"dashboards.x"'),
    })
  })
})

describe('navigation: the NavigationRegistry served per actor (§8 answer 4)', () => {
  const links = screens('links', () => undefined)
  class Navigation extends ServiceProvider {
    override boot(app: Application): void {
      app.navigation.add({
        name: 'billing',
        label: 'Billing',
        path: '/billing',
        icon: 'credit-card',
        group: 'Account',
        order: 50,
        permission: 'billing.view',
      })
      app.navigation.add({
        name: 'help',
        label: 'Help\u202e',
        path: '/help',
        icon: '<svg>',
        group: '',
        order: 1,
        permission: null,
        badge: 3,
      })
      app.navigation.add({
        name: 'evil',
        label: 'Evil',
        path: 'https://evil.example/',
        icon: 'x',
        group: 'Account',
        order: 1,
        permission: null,
      })
    }
  }

  it('serves public entries to signed-in actors only, and permission entries through the provider', async () => {
    const { get, logger } = await screensApp([links, Navigation], { permissions: adminsOnly })
    expect(await get(null)).not.toHaveProperty('navigation')
    const asMember = await get(member)
    expect(asMember.screensVersion).toBe(1)
    expect(asMember.navigation).toEqual([
      { name: 'help', label: 'Help', path: '/help', order: 1, badge: 3 },
    ])
    const asAdmin = await get(admin)
    expect(asAdmin.navigation?.map((item) => item.name)).toEqual(['help', 'billing'])
    expect(JSON.stringify(asAdmin.navigation)).not.toContain('billing.view')
    expect(logger.messages('warn').some((message) => message.includes('"evil"'))).toBe(true)
  })

  it('drops an entry whose name is not an id', async () => {
    class Odd extends ServiceProvider {
      override boot(app: Application): void {
        app.navigation.add({
          name: '<b>x</b>',
          label: 'X',
          path: '/x',
          icon: 'x',
          group: '',
          order: 1,
          permission: null,
        })
      }
    }
    const { get } = await screensApp([Odd])
    expect(await get(member)).not.toHaveProperty('navigation')
  })

  it('denies permission entries without a provider', async () => {
    const { get } = await screensApp([Navigation])
    expect((await get(admin)).navigation?.map((item) => item.name)).toEqual(['help'])
  })
})
