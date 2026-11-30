/**
 * The in-app bell end to end: an app folder with the migration `notifications:table` writes and
 * `config/tenancy.ts` on, migrated by `node strut migrate`, notifications sent with `notify()` and
 * the `Notification` facade, and the bell's routes over HTTP, attack-style:
 *
 * - guests get 401, service actors 403, a request without a tenant 403;
 * - another user's or another tenant's notification, a missing one and a malformed id all answer
 *   the same 404 (no existence oracle), and nothing of theirs changes;
 * - there is no parameter that names another owner; unknown and repeated query parameters, bad
 *   limits, statuses and cursors are 422 with catalog issue codes;
 * - responses are `no-store`, JSON only.
 *
 * On SQLite always, and on PostgreSQL 18 (row-level security in the request path) when Docker runs.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { HTTP_HOOKS, type HttpRequestHookPayload } from '../../src/contracts/http-hooks.ts'
import { HooksToken } from '../../src/core/tokens.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { Notification as Notifications } from '../../src/facades/index.ts'
import { Application } from '../../src/foundation/application.ts'
import { CSRF_ERROR_CODE, csrfToken } from '../../src/http/csrf.ts'
import { sessionCookieName } from '../../src/http/session-cookie.ts'
import { encodeCursor } from '../../src/notifications/cursor.ts'
import { notificationRoutes, ownerOf } from '../../src/notifications/http.ts'
import { NotificationManagerToken } from '../../src/notifications/manager.ts'
import { notifiable } from '../../src/notifications/notifiable.ts'
import { defineNotification } from '../../src/notifications/notification.ts'
import { notify, notifyNow } from '../../src/notifications/notify.ts'
import { notificationsTableMigration } from '../../src/notifications/tables.ts'
import { defineRoutes } from '../../src/routing/route.ts'
import { SecurityToken } from '../../src/security/settings.ts'
import { type TestClient, testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'
import { serverDatabase, skipReason } from '../helpers/server-database.ts'
import { Ping, TENANT_A, TENANT_B } from './helpers.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** An app folder with the notifications migration and tenancy on. */
function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-bell-'))
  folders.push(root)
  write(
    root,
    'database/migrations/2026_11_29_000000_create_notifications_table.ts',
    notificationsTableMigration({ table: 'notifications', tenantColumn: 'tenant_id' }),
  )
  write(root, 'config/tenancy.ts', "export default { enabled: true, column: 'tenant_id' }\n")
  return root
}

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

/** The actor and tenant a request names in headers, as an auth package's hook resolves them. */
const identityFromHeaders = {
  name: 'test.identity',
  register: () => undefined,
  boot: (app: Application) => {
    app.make(HooksToken).on(
      HTTP_HOOKS.request,
      (payload) => {
        const request = payload as HttpRequestHookPayload
        const user = request.request.headers.get('x-user')
        const type = request.request.headers.get('x-actor-type') ?? 'user'
        const tenant = request.request.headers.get('x-tenant')
        return {
          ...request,
          ...(user === null ? {} : { actor: { id: user, type, roles: [], attrs: {} } }),
          ...(tenant === null ? {} : { tenant: { id: tenant, strategy: 'shared' as const } }),
        }
      },
      { name: 'test.identity' },
    )
  },
}

function application(root: string, env: Readonly<Record<string, string>>): Application {
  return Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'true', APP_KEY, ...env },
  })
    .withProviders([identityFromHeaders])
    .withRouting({ api: defineRoutes([notificationRoutes()]) })
    .create()
}

interface EngineCase {
  readonly name: 'sqlite' | 'postgres'
  readonly skipped: string | undefined
  database(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }>
}

const ENGINES: readonly EngineCase[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    database: async () => ({
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' },
      drop: async () => undefined,
    }),
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    database: async () => {
      const db = await serverDatabase('postgres')
      return { env: { DB_CONNECTION: 'pgsql', DB_URL: db.url }, drop: () => db.drop() }
    },
  },
]

const user = (id: string) => notifiable({ type: 'users', id })

describe.each(ENGINES)('the bell API on $name', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title('lists, counts and marks only the signed-in user’s own notifications, per tenant'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env)
        await app.boot()
        const ids = await app.run(() =>
          runWithTenant(TENANT_A, async () => {
            const sent = await notify([user('1'), user('2')], new Ping({ n: 1 }))
            await Notifications.send(user('1'), new Ping({ n: 2 }))
            await notifyNow(user('1'), new Ping({ n: 3 }), ['database'])
            return sent.reports.map((report) => report.id)
          }),
        )
        const otherTenant = await app.run(() =>
          runWithTenant(
            TENANT_B,
            async () => (await notify(user('1'), new Ping({ n: 99 }))).reports[0]?.id,
          ),
        )
        const [adaFirst, bobs] = ids
        const client = testClient(app).withoutCsrf()
        const ada: TestClient = client.withHeaders({ 'x-user': '1', 'x-tenant': TENANT_A })
        const bob: TestClient = client.withHeaders({ 'x-user': '2', 'x-tenant': TENANT_A })

        const list = await ada.getJson('/api/notifications')
        list.assertStatus(200)
        expect(list.headers.get('cache-control')).toBe('no-store')
        const items = list.path('data') as {
          id: string
          type: string
          data: { n: number }
          readAt: null
        }[]
        expect(items.map((item) => item.data.n).sort()).toEqual([1, 2, 3])
        expect(items.every((item) => item.type === 'ping' && item.readAt === null)).toBe(true)
        expect(list.path('meta.nextCursor')).toBeNull()
        expect(JSON.stringify(list.json)).not.toContain('notifiable')

        const firstPage = await ada.getJson('/api/notifications?limit=2')
        expect((firstPage.path('data') as unknown[]).length).toBe(2)
        const cursor = firstPage.path('meta.nextCursor') as string
        const secondPage = await ada.getJson(`/api/notifications?limit=2&cursor=${cursor}`)
        expect((secondPage.path('data') as unknown[]).length).toBe(1)

        ;(await ada.getJson('/api/notifications/count')).assertStatus(200).assertJsonPath('data', {
          unread: 3,
          capped: false,
        })
        const read = await ada.postJson(`/api/notifications/${adaFirst}/read`, {})
        read.assertStatus(200).assertJsonPath('data.id', adaFirst)
        expect(read.path('data.readAt')).toMatch(/^\d{4}-\d{2}-\d{2}T/)
        ;(await ada.getJson('/api/notifications?status=unread')).assertStatus(200)
        expect(
          ((await ada.getJson('/api/notifications?status=read')).path('data') as unknown[]).length,
        ).toBe(1)
        ;(await ada.postJson(`/api/notifications/${adaFirst}/unread`, {}))
          .assertStatus(200)
          .assertJsonPath('data.readAt', null)
        ;(await ada.postJson('/api/notifications/read-all', {})).assertJsonPath('data.updated', 3)
        ;(await ada.getJson('/api/notifications/count')).assertJsonPath('data.unread', 0)

        // Bob's notification, the other tenant's, a missing one and a malformed id: the same 404.
        for (const target of [
          bobs,
          otherTenant,
          '0b6c3f9a-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
          'nope',
          "1'--",
        ]) {
          ;(
            await ada.postJson(`/api/notifications/${encodeURIComponent(target ?? '')}/read`, {})
          ).assertProblem(404, 'not_found')
          ;(
            await ada.deleteJson(`/api/notifications/${encodeURIComponent(target ?? '')}`)
          ).assertProblem(404, 'not_found')
        }
        ;(await bob.getJson('/api/notifications/count')).assertJsonPath('data.unread', 1)
        const inB = client.withHeaders({ 'x-user': '1', 'x-tenant': TENANT_B })
        ;(await inB.getJson('/api/notifications/count')).assertJsonPath('data.unread', 1)
        expect(
          ((await inB.getJson('/api/notifications')).path('data') as { data: { n: number } }[])[0]
            ?.data.n,
        ).toBe(99)

        ;(await ada.deleteJson(`/api/notifications/${adaFirst}`)).assertStatus(204)
        ;(await ada.deleteJson(`/api/notifications/${adaFirst}`)).assertProblem(404, 'not_found')
        expect(((await ada.getJson('/api/notifications')).path('data') as unknown[]).length).toBe(2)
        await app.shutdown()
      } finally {
        await drop()
      }
    },
  )

  test.skipIf(engine.skipped !== undefined)(
    title('deny by default: guests, service actors, no tenant, bad parameters'),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        await migrate(root, env)
        const app = application(root, env)
        await app.boot()
        const client = testClient(app).withoutCsrf()
        ;(await client.getJson('/api/notifications')).assertProblem(401, 'unauthenticated')
        ;(
          await client
            .withHeaders({ 'x-tenant': TENANT_A })
            .postJson('/api/notifications/read-all', {})
        ).assertProblem(401, 'unauthenticated')
        ;(
          await client
            .withHeaders({ 'x-user': 'svc', 'x-actor-type': 'service', 'x-tenant': TENANT_A })
            .getJson('/api/notifications')
        ).assertProblem(403, 'forbidden')
        ;(await client.withHeaders({ 'x-user': '1' }).getJson('/api/notifications')).assertProblem(
          403,
          'forbidden',
        )
        ;(
          await client
            .withHeaders({ 'x-user': 'x'.repeat(65), 'x-tenant': TENANT_A })
            .getJson('/api/notifications')
        ).assertProblem(403, 'forbidden')
        const ada = client.withHeaders({ 'x-user': '1', 'x-tenant': TENANT_A })
        const issues = async (query: string) => {
          const response = await ada.getJson(`/api/notifications${query}`)
          response.assertProblem(422, 'validation_failed')
          return (response.path('issues') as { code: string; path: string[] }[]).map(
            (issue) => issue.code,
          )
        }
        expect(await issues('?user=2')).toEqual(['unknown_parameter'])
        expect(await issues('?notifiable_id=2&notifiable_type=users')).toEqual([
          'unknown_parameter',
          'unknown_parameter',
        ])
        expect(await issues('?limit=1&limit=2')).toEqual(['duplicate_parameter'])
        expect(await issues('?status=deleted')).toEqual(['not_in_list'])
        expect(await issues('?limit=0')).toEqual(['invalid_page_size'])
        expect(await issues('?limit=101')).toEqual(['invalid_page_size'])
        expect(await issues('?limit=2e1')).toEqual(['invalid_page_size'])
        expect(await issues('?cursor=%27%20OR%201%3D1')).toEqual(['invalid_cursor'])
        expect(await issues(`?cursor=${Buffer.from('[1,"x"]').toString('base64url')}`)).toEqual([
          'invalid_cursor',
        ])
        ;(
          await ada.getJson(
            `/api/notifications?cursor=${encodeCursor({ createdAt: 1, id: '0b6c3f9a-1c2d-4e5f-8a9b-0c1d2e3f4a5b' })}`,
          )
        )
          .assertStatus(200)
          .assertJsonPath('data', [])
        await app.shutdown()
      } finally {
        await drop()
      }
    },
  )
})

describe('the bell routes carry their own protections', () => {
  const SESSION = 'bell-s3ss10n'
  const cookie = sessionCookieName({ secure: false }).name
  /** The bell mounted by a package provider with no middleware group at all. */
  const mountedBare = {
    name: 'test.bare-bell',
    register: (app: Application) => {
      app.addRoutes(defineRoutes([notificationRoutes({ name: 'bell.' })]), { prefix: '/bell' })
    },
  }
  const Linked = defineNotification({
    type: 'linked',
    via: () => ['database'],
    toDatabase: (_notifiable, data: { readonly link: string }) => ({
      title: '<script>alert(1)</script><img src=x onerror=alert(1)>',
      url: data.link,
    }),
  })

  test('without a group: a cross-site unsafe request is refused, and the API counts once per request', async () => {
    const root = appFolder()
    const env = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
    await migrate(root, env)
    const app = Application.configure({
      basePath: root,
      env: { APP_ENV: 'testing', APP_DEBUG: 'true', APP_KEY, ...env },
    })
      .withProviders([identityFromHeaders, mountedBare])
      .withRouting({ api: defineRoutes([notificationRoutes()]) })
      .create()
    await app.boot()
    try {
      const [id] = await app.run(() =>
        runWithTenant(TENANT_A, async () =>
          (await notify(user('1'), new Ping({ n: 1 }))).reports.map((report) => report.id),
        ),
      )
      const signedIn = testClient(app)
        .withCookie(cookie, SESSION)
        .withHeaders({ 'x-user': '1', 'x-tenant': TENANT_A })
      const crossSite = signedIn.withHeaders({ origin: 'https://evil.example' })
      for (const base of ['/bell/notifications', '/api/notifications']) {
        ;(await crossSite.postJson(`${base}/read-all`, {})).assertProblem(419, CSRF_ERROR_CODE)
        ;(await crossSite.postJson(`${base}/${id ?? ''}/read`, {})).assertProblem(
          419,
          CSRF_ERROR_CODE,
        )
        ;(await crossSite.deleteJson(`${base}/${id ?? ''}`)).assertProblem(419, CSRF_ERROR_CODE)
        // Reads are safe methods: no token needed.
        ;(await signedIn.getJson(`${base}/count`)).assertStatus(200)
      }
      // Inside the api group csrf is listed twice (group + route); a valid token still passes.
      const token = csrfToken(app.make(SecurityToken).csrf.key, SESSION)
      ;(
        await signedIn
          .withHeaders({ 'x-xsrf-token': token })
          .postJson(`/api/notifications/${id ?? ''}/read`, {})
      ).assertStatus(200)
      ;(
        await signedIn
          .withHeaders({ 'x-xsrf-token': token })
          .postJson(`/bell/notifications/${id ?? ''}/unread`, {})
      ).assertStatus(200)
      ;(await crossSite.getJson('/api/notifications')).assertStatus(200)
      // Throttled in both mounts, and each request counts once against `api` even where the
      // group lists `throttle:api` a second time.
      const used = async (path: string): Promise<number> => {
        const response = await signedIn.getJson(path)
        response.assertStatus(200)
        return (
          Number(response.headers.get('x-ratelimit-limit')) -
          Number(response.headers.get('x-ratelimit-remaining'))
        )
      }
      const first = await used('/api/notifications/count')
      expect(await used('/api/notifications/count')).toBe(first + 1)
      expect(await used('/bell/notifications/count')).toBe(first + 2)
    } finally {
      await app.shutdown()
    }
  })

  test('script payloads: text comes back as JSON text, script links are refused at send', async () => {
    const root = appFolder()
    const env = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
    await migrate(root, env)
    const app = application(root, env)
    await app.boot()
    try {
      await app.run(() =>
        runWithTenant(TENANT_A, async () => {
          await notify(user('1'), Linked.with({ link: '/invoices/1' }))
          for (const link of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>'])
            await expect(notify(user('1'), Linked.with({ link }))).rejects.toMatchObject({
              code: 'notification_delivery_failed',
            })
        }),
      )
      const response = await testClient(app)
        .withoutCsrf()
        .withHeaders({ 'x-user': '1', 'x-tenant': TENANT_A })
        .getJson('/api/notifications')
      response.assertStatus(200)
      expect(response.headers.get('content-type')).toMatch(/^application\/json/)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.path('data')).toMatchObject([
        {
          data: {
            title: '<script>alert(1)</script><img src=x onerror=alert(1)>',
            url: '/invoices/1',
          },
        },
      ])
      expect(JSON.stringify(response.json)).not.toContain('javascript:')
    } finally {
      await app.shutdown()
    }
  })
})

describe('the bell owner', () => {
  test('comes from the signed-in user only', () => {
    expect(ownerOf({ id: '42', type: 'user', roles: [], attrs: {} }, 'users')).toEqual({
      type: 'users',
      id: '42',
    })
    expect(ownerOf({ id: 7, type: 'user' }, 'members')).toEqual({ type: 'members', id: '7' })
    expect(ownerOf(notifiable({ type: 'admins', id: '3' }), 'users')).toEqual({
      type: 'admins',
      id: '3',
    })
    expect(() => ownerOf({ id: '1', type: 'service' }, 'users')).toThrow()
    expect(() => ownerOf({ id: { x: 1 }, type: 'user' }, 'users')).toThrow()
    expect(() => ownerOf({}, 'users')).toThrow()
  })

  test('the manager is bound at boot and the store is the database one', async () => {
    const root = appFolder()
    const app = application(root, {
      DB_CONNECTION: 'sqlite',
      DB_DATABASE: 'database/database.sqlite',
    })
    await app.boot()
    expect(app.make(NotificationManagerToken).store.constructor.name).toBe(
      'DatabaseNotificationStore',
    )
    await app.shutdown()
  })
})
