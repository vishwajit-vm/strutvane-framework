/**
 * The admin guard (hub RFC-0030 §4): the admin screens are never served without sign-in outside
 * local development.
 *
 * "Sign-in" is a bound `PermissionProvider` (what `@strutvane/auth` binds). Without one:
 * - `APP_ENV=production` / `staging` (or unset) with a UI to serve: the boot stops with
 *   `admin_requires_auth`, before the port opens, and the app is shut down. No override.
 * - `APP_ENV=local` / `testing`: the UI and the manifest answer only clients on this machine; any
 *   other address, or an unknown one, gets a 404 (fail closed).
 * With a provider bound, or without a UI, nothing changes. The whole class of addresses is covered
 * (IPv4 and IPv6 loopback, IPv4-mapped, private, public, look-alikes, junk).
 */
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionProvider } from '../../src/contracts/index.ts'
import { PermissionProviderToken } from '../../src/core/index.ts'
import { LoggerToken } from '../../src/core/tokens.ts'
import { Application } from '../../src/foundation/application.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import {
  ADMIN_WITHOUT_SIGN_IN_ENVIRONMENTS,
  adminExposure,
  isLocalRequest,
  isLoopbackClient,
} from '../../src/http/app/admin-guard.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { bootProject } from '../../src/runtime/boot.ts'
import { loadProject } from '../../src/runtime/project.ts'
import { type StartedApplication, startApplication } from '../../src/runtime/server.ts'
import { MemoryLogger } from '../app/helpers.ts'
import { APP_KEY, appFolder, cleanupFolders } from '../commands/helpers.ts'
import { makeProject, projectFiles } from './project-fixture.ts'

let started: StartedApplication | undefined

afterEach(async () => {
  await started?.stop()
  started = undefined
  cleanupFolders()
})

/** An app folder with a built UI (`dist/web`), like `node strut build` leaves it. */
function appWithUi(): string {
  return appFolder({ 'dist/web/index.html': '<!doctype html><title>Admin</title>' })
}

const allowAll: PermissionProvider = {
  can: async () => ({ allowed: true, reason: 'test' }),
  filterFor: async () => ({ op: 'true' }),
}

function buildApp(root: string, APP_ENV: string, signIn: boolean): Application {
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV, APP_KEY, APP_DEBUG: 'false', APP_URL: 'https://app.example.com' },
  })
    .withConfig({
      app: defineConfig((env) => ({
        name: 'Guard Test',
        env: env.string('APP_ENV', 'production'),
        debug: env.boolean('APP_DEBUG', false),
        url: env.string('APP_URL', 'http://localhost'),
        key: env.string('APP_KEY'),
      })),
    })
    .withRouting({
      api: defineRoutes([Route.get('/hello', (ctx) => ctx.json({ message: 'hi' }))]),
      health: '/up',
    })
    .create()
  app.container.value(LoggerToken, new MemoryLogger())
  if (signIn) app.container.value(PermissionProviderToken, allowAll)
  return app
}

const html = { accept: 'text/html' }
/** What a browser on this machine sends. */
const fromHere = { ...html, host: 'localhost:3000' }

describe('adminExposure', () => {
  it.each(['production', 'staging', '', 'Production', 'prod'])(
    'APP_ENV=%j with a UI and no sign-in stops the boot, with the fix',
    (environment) => {
      expect(() => adminExposure({ environment, servesUi: true, signIn: false })).toThrow(
        expect.objectContaining({
          code: 'admin_requires_auth',
          hint: expect.stringContaining('node strut install:auth'),
        }),
      )
    },
  )

  it.each(ADMIN_WITHOUT_SIGN_IN_ENVIRONMENTS)(
    'APP_ENV=%s without sign-in: loopback only',
    (env) => {
      expect(adminExposure({ environment: env, servesUi: true, signIn: false })).toBe(
        'loopback-only',
      )
    },
  )

  it('with sign-in, or without a UI, nothing changes in any environment', () => {
    fc.assert(
      fc.property(fc.string(), (environment) => {
        expect(adminExposure({ environment, servesUi: true, signIn: true })).toBe('everyone')
        expect(adminExposure({ environment, servesUi: false, signIn: false })).toBe('everyone')
      }),
    )
  })

  it('never echoes an arbitrary APP_ENV into the message', () => {
    const environment = 'x"; rm -rf / #\n<script>'
    expect(() => adminExposure({ environment, servesUi: true, signIn: false })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('rm -rf') }),
    )
  })
})

describe('isLoopbackClient', () => {
  it.each(['127.0.0.1', '127.1.2.3', '127.255.255.255', '::1', '0:0:0:0:0:0:0:1', '[::1]'])(
    '%s is this machine',
    (address) => expect(isLoopbackClient(address)).toBe(true),
  )
  it('IPv4-mapped loopback is this machine', () => {
    expect(isLoopbackClient('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackClient('::FFFF:127.0.0.9')).toBe(true)
  })
  it.each([
    undefined,
    '',
    'unknown',
    'localhost',
    '0.0.0.0',
    '::',
    '10.0.0.1',
    '172.17.0.1',
    '192.168.1.20',
    '203.0.113.7',
    '127.0.0.1.evil.test',
    '127.0.0.256',
    '1127.0.0.1',
    '::ffff:10.0.0.1',
    '::2',
    '127.0.0.1, 203.0.113.7',
  ])('%j is not (fail closed)', (address) => expect(isLoopbackClient(address)).toBe(false))
  it('no random text is loopback unless it is a 127.x address or ::1', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        if (isLoopbackClient(text))
          expect(text.trim().toLowerCase()).toMatch(
            /^(::ffff:)?127\.|^(::1|0:0:0:0:0:0:0:1|\[::1\])$/,
          )
      }),
    )
  })
})

describe('isLocalRequest: a browser on this machine, nothing else', () => {
  const headers = (extra: Record<string, string> = {}) =>
    new Headers({ host: 'localhost:3000', ...extra })

  it.each([
    'localhost',
    'localhost:3000',
    'app.localhost:5173',
    '127.0.0.1:3000',
    '[::1]:3000',
    'LOCALHOST',
  ])('Host %s from a loopback peer is local', (host) =>
    expect(isLocalRequest('127.0.0.1', new Headers({ host }))).toBe(true),
  )

  it('a peer that is not loopback is never local, whatever the headers say', () => {
    expect(isLocalRequest('192.168.1.20', headers())).toBe(false)
    expect(isLocalRequest(undefined, headers())).toBe(false)
    expect(isLocalRequest('192.168.1.20', headers({ 'x-forwarded-for': '127.0.0.1' }))).toBe(false)
  })

  it.each(['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via'])(
    'a tunnel or proxy on this machine (%s) is not local',
    (name) => expect(isLocalRequest('127.0.0.1', headers({ [name]: '203.0.113.7' }))).toBe(false),
  )

  it.each([
    'evil.example',
    'evil.example:3000',
    'localhost.evil.example',
    '127.0.0.1.nip.io',
    '',
    '[::1',
  ])('DNS rebinding: Host %j is not local', (host) =>
    expect(isLocalRequest('127.0.0.1', new Headers(host === '' ? {} : { host }))).toBe(false),
  )
})

describe('node strut start with a built UI', () => {
  it('production without sign-in refuses before the port opens, and shuts the app down', async () => {
    const root = appWithUi()
    const app = buildApp(root, 'production', false)
    let shutdowns = 0
    const shutdown = app.shutdown.bind(app)
    app.shutdown = (options) => {
      shutdowns += 1
      return shutdown(options)
    }
    await expect(startApplication({ root, port: 0, load: async () => app })).rejects.toMatchObject({
      code: 'admin_requires_auth',
    })
    expect(shutdowns).toBe(1)
  })

  it('production without sign-in but without a UI (web: false) starts: the API rules apply', async () => {
    const root = appWithUi()
    started = await startApplication({
      root,
      port: 0,
      web: false,
      load: async () => buildApp(root, 'production', false),
    })
    expect((await fetch(`${started.server.url}/up`)).status).toBe(200)
  })

  it('production with sign-in serves the UI to anyone (the API authorises per actor)', async () => {
    const root = appWithUi()
    const app = buildApp(root, 'production', true)
    started = await startApplication({ root, port: 0, load: async () => app })
    const page = await app.handle(new Request('http://app.example.com/', { headers: html }), {
      ip: '203.0.113.7',
    })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<title>Admin</title>')
  })

  it.each(ADMIN_WITHOUT_SIGN_IN_ENVIRONMENTS)(
    'APP_ENV=%s without sign-in: the UI and the manifest answer this machine only',
    async (environment) => {
      const root = appWithUi()
      const app = buildApp(root, environment, false)
      started = await startApplication({ root, port: 0, load: async () => app })
      // Over the real socket (127.0.0.1): served.
      const local = await fetch(`${started.server.url}/customers/7`, { headers: html })
      expect(local.status).toBe(200)
      expect(await local.text()).toContain('<title>Admin</title>')
      for (const ip of [undefined, 'unknown', '192.168.1.20', '203.0.113.7']) {
        const page = await app.handle(new Request('http://localhost/', { headers: fromHere }), {
          ...(ip === undefined ? {} : { ip }),
        })
        expect(page.status, String(ip)).toBe(404)
        expect(await page.text(), String(ip)).not.toContain('<title>Admin</title>')
        const manifest = await app.handle(
          new Request('http://localhost/.well-known/strutvane.json', { headers: fromHere }),
          ip === undefined ? {} : { ip },
        )
        expect(manifest.status, String(ip)).toBe(404)
      }
      // A forged forwarded address or a rebinding Host from this machine never gets the UI (the
      // host check of the app may already answer 400 for a Host that is not APP_URL's).
      for (const extra of [{ 'x-forwarded-for': '127.0.0.1' }, { host: 'evil.example:3000' }]) {
        const page = await app.handle(
          new Request('http://localhost/', { headers: { ...fromHere, ...extra } }),
          { ip: '127.0.0.1' },
        )
        expect([400, 404], JSON.stringify(extra)).toContain(page.status)
        expect(await page.text()).not.toContain('<title>Admin</title>')
      }
      // The API itself is not the guard's business: its own rules answer.
      const api = await app.handle(new Request('http://localhost/api/hello'), {
        ip: '203.0.113.7',
      })
      expect(api.status).toBe(200)
      const manifest = await app.handle(
        new Request('http://localhost/.well-known/strutvane.json', { headers: fromHere }),
        { ip: '127.0.0.1' },
      )
      expect(manifest.status).toBe(200)
    },
  )
})

describe('the v1 runtime (createHttpApp, node strut start of a v1 project)', () => {
  const projects: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of projects.splice(0)) await cleanup()
  })
  async function v1Project(): Promise<{ root: string; web: string }> {
    const made = await makeProject({
      ...projectFiles(),
      'dist/web/index.html': '<!doctype html><title>Admin</title>',
    })
    projects.push(made.cleanup)
    return { root: made.root, web: join(made.root, 'dist', 'web') }
  }

  it('staging with a UI and no sign-in stops with admin_requires_auth', async () => {
    const { root, web } = await v1Project()
    const loaded = await loadProject(root, { dotenv: false })
    await expect(bootProject(loaded, { env: 'staging', web })).rejects.toMatchObject({
      code: 'admin_requires_auth',
    })
  })

  it('local without sign-in serves the UI and the manifest to this machine only', async () => {
    const { root, web } = await v1Project()
    const project = await bootProject(await loadProject(root, { dotenv: false }), {
      env: 'local',
      web,
    })
    try {
      const get = (path: string, clientAddress: string | undefined) =>
        project.http.fetch(
          new Request(`http://localhost${path}`, { headers: fromHere }),
          clientAddress === undefined ? {} : { ip: clientAddress },
        )
      expect((await get('/', '127.0.0.1')).status).toBe(200)
      expect((await get('/.well-known/strutvane.json', '::1')).status).toBe(200)
      for (const address of [undefined, '192.168.1.20', '203.0.113.7']) {
        const page = await get('/', address)
        expect(page.status, String(address)).toBe(404)
        expect(await page.text()).not.toContain('<title>Admin</title>')
        expect((await get('/.well-known/strutvane.json', address)).status, String(address)).toBe(
          404,
        )
      }
    } finally {
      await project.shutdown()
    }
  })
})
