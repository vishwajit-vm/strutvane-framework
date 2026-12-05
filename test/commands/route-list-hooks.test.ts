/**
 * Route listings in an app (acceptance G-09, 0.3.1 from npm): `node strut routes` printed an
 * empty table, and `route:list` showed 5 routes while `@strutvane/auth`'s `/api/auth/*` answered
 * too. Those paths are answered from the `http.onRequest` hook, before routing, so the router
 * can't list them; `route:list` now names the hook handlers under the table, and `routes` in an
 * app is the same listing as `route:list`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { HTTP_HOOKS } from '../../src/contracts/http-hooks.ts'
import { HooksToken } from '../../src/core/tokens.ts'
import { cli } from '../console/helpers.ts'
import { appFolder, buildApp, cleanupFolders, strut, testEnv, writeRealApp } from './helpers.ts'

afterEach(cleanupFolders)

describe('route:list and routes in an app (G-09)', () => {
  it('route:list names the request hooks that answer paths before routing', async () => {
    const base = appFolder()
    const make = () => {
      const { app } = buildApp(base)
      // What @strutvane/auth registers: it answers /api/auth/* itself.
      app.make(HooksToken).on(HTTP_HOOKS.request, async (payload) => payload, {
        name: 'auth.identity',
      })
      return app
    }
    const listed = await strut(['route:list', '--json'], { cwd: base, app: make })
    expect(listed.code).toBe(0)
    const data = listed.json().data as { routes: unknown[]; requestHooks: string[] }
    expect(data.requestHooks).toContain('auth.identity')
    const text = await strut(['route:list'], { cwd: base, app: make })
    expect(text.stdout).toContain('Also answered before routing, by request hooks:')
    expect(text.stdout).toContain('auth.identity')
    // Without such a hook there is nothing to add.
    const plain = await strut(['route:list'], { cwd: base })
    expect(plain.stdout).not.toContain('Also answered before routing')
  })

  it('routes in an app lists the same routes as route:list, not an empty table', async () => {
    // A new folder per command: each node strut command is its own process, and an app imported
    // once is cached by the module loader (and disposed when that command ends).
    const realApp = (): string => {
      const base = appFolder()
      writeRealApp(base)
      return base
    }
    const env = { ...testEnv }
    const routeList = await cli(['route:list', '--json'], { cwd: realApp(), env })
    expect(routeList.code).toBe(0)
    const expected = (routeList.json().data as { routes: { uri: string }[] }).routes
    expect(expected.length).toBeGreaterThan(0)
    const routes = await cli(['routes', '--json'], { cwd: realApp(), env })
    expect(routes.code, routes.stdout + routes.stderr).toBe(0)
    expect((routes.json().data as { routes: { uri: string }[] }).routes).toEqual(expected)
    const uri = expected[0]?.uri ?? ''
    const filtered = await cli(['routes', `--path=${uri}`, '--json'], { cwd: realApp(), env })
    const kept = (filtered.json().data as { routes: { uri: string }[] }).routes
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.every((route) => route.uri.includes(uri))).toBe(true)
  })
})
