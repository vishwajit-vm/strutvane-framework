/**
 * RFC-0042 E2 in the Application: kernel boot hands the bound `ClockToken` to the ORM (after
 * every provider's `register()`, so a provider that rebinds it wins), and shutdown puts the
 * system clock back unless a later app has set its own.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type Clock, createTestClock, systemClock } from '../../src/core/clock.ts'
import { ClockToken, LoggerToken } from '../../src/core/tokens.ts'
import { configureOrm, ormConfig, ormNow } from '../../src/database/orm/config.ts'
import { Application, defineConfig, ServiceProvider } from '../../src/index.ts'
import { MemoryLogger, NOW, testEnv } from '../app/helpers.ts'

const temporary: string[] = []
afterEach(() => {
  configureOrm({ clock: systemClock })
  for (const folder of temporary.splice(0))
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

const appConfig = defineConfig((env) => ({
  name: env.string('APP_NAME', 'Clock'),
  env: env.string('APP_ENV', 'testing'),
  debug: env.boolean('APP_DEBUG', false),
  url: env.string('APP_URL', 'http://localhost'),
  key: env.optional('APP_KEY'),
}))

function build(
  providers: Parameters<ReturnType<typeof Application.configure>['withProviders']>[0] = [],
  clock: Clock | 'unbound' = createTestClock(NOW),
): Application {
  const basePath = mkdtempSync(join(tmpdir(), 'strut-orm-clock-'))
  temporary.push(basePath)
  const app = Application.configure({ basePath, env: { ...testEnv, APP_DEBUG: 'false' } })
    .withConfig({ app: appConfig })
    .withProviders(providers)
    .create()
  app.container.value(LoggerToken, new MemoryLogger())
  if (clock !== 'unbound') app.container.value(ClockToken, clock)
  return app
}

describe('the ORM clock of an application', () => {
  it('is the bound ClockToken once the app has booted', async () => {
    const clock = createTestClock(NOW)
    const app = build([], clock)
    expect(ormConfig().clock).toBe(systemClock)
    await app.boot()
    expect(ormConfig().clock).toBe(clock)
    expect(ormNow().getTime()).toBe(NOW)
    clock.advance(5_000)
    expect(ormNow().getTime()).toBe(NOW + 5_000)
    await app.shutdown()
  })

  it('honours a provider that rebinds ClockToken in register()', async () => {
    const own = createTestClock(Date.UTC(2040, 1, 2))
    class ClockProvider extends ServiceProvider {
      override register(app: Application): void {
        app.container.value(ClockToken, own)
      }
    }
    const app = build([ClockProvider])
    await app.boot()
    expect(ormConfig().clock).toBe(own)
    expect(ormNow().toISOString()).toBe('2040-02-02T00:00:00.000Z')
    await app.shutdown()
  })

  it('uses the system clock when nothing rebinds it', async () => {
    const app = build([], 'unbound')
    await app.boot()
    expect(app.make(ClockToken)).toBe(systemClock)
    expect(ormConfig().clock).toBe(systemClock)
    expect(Math.abs(ormNow().getTime() - Date.now())).toBeLessThan(5_000)
    await app.shutdown()
  })

  it('shutdown puts the system clock back', async () => {
    const app = build()
    await app.boot()
    await app.shutdown()
    expect(ormConfig().clock).toBe(systemClock)
  })

  it("an earlier app's shutdown leaves a later app's clock alone", async () => {
    const first = build([], createTestClock(NOW))
    const secondClock = createTestClock(NOW + 1)
    const second = build([], secondClock)
    await first.boot()
    await second.boot()
    await first.shutdown()
    expect(ormConfig().clock).toBe(secondClock)
    await second.shutdown()
    expect(ormConfig().clock).toBe(systemClock)
  })
})
