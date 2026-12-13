/**
 * Acceptance N-13 (2026-12-13): after a boot failure, `node strut route:list` printed the error at
 * once but the process lived on for more than a minute. A provider that booted before the failing
 * one had opened a connection pool, and the command only shut the app down when the boot had
 * succeeded, so nothing closed it.
 *
 * Proven here for every command that boots the app (`route:list` and the other `withBootedApp`
 * commands, `doctor`, `security:check`): a provider that boots opens a handle (an interval timer,
 * like a pool's idle reaper), a later provider fails in boot, and the first one's shutdown must
 * run and close it before the command returns.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { appDoctorChecks } from '../../src/console/commands/app/inspect.ts'
import { releaseApp } from '../../src/console/commands/app/support.ts'
import { Application } from '../../src/foundation/application.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { appFolder, cleanupFolders, strut, testConfig, testEnv } from './helpers.ts'

afterAll(cleanupFolders)

/** A handle-opening provider and a failing one, sharing a record of what is still open. */
function failingApp(base: string): {
  readonly make: () => Application
  readonly open: Set<string>
} {
  const open = new Set<string>()
  class PoolProvider extends ServiceProvider {
    #timer: NodeJS.Timeout | undefined
    override boot(): void {
      this.#timer = setInterval(() => undefined, 60_000)
      open.add('pool')
    }
    override shutdown(): void {
      clearInterval(this.#timer)
      open.delete('pool')
    }
  }
  class BrokenProvider extends ServiceProvider {
    override boot(): void {
      throw new Error('SASL: client password must be a string')
    }
  }
  return {
    open,
    make: () =>
      Application.configure({ basePath: base, env: { ...testEnv } })
        .withConfig(testConfig)
        .withProviders([PoolProvider, BrokenProvider])
        .create(),
  }
}

describe('N-13: a failed boot closes what the providers that did boot opened', () => {
  it.each([
    ['route:list', ['route:list']],
    ['security:check', ['security:check', '--offline']],
  ])('%s', async (_name, argv) => {
    const base = appFolder()
    const { make, open } = failingApp(base)
    const run = await strut([...argv, '--json'], { cwd: base, app: make })
    expect(run.code).not.toBe(0)
    expect(`${run.stdout}${run.stderr}`).toContain('client password must be a string')
    expect([...open]).toEqual([])
  })

  it("doctor's boot check", async () => {
    const base = appFolder()
    const { make, open } = failingApp(base)
    const checks = await appDoctorChecks(base, [], { load: async () => make() })
    expect(checks.find((check) => check.id === 'app-boots')).toMatchObject({ status: 'fail' })
    expect(JSON.stringify(checks)).toContain('client password must be a string')
    expect([...open]).toEqual([])
  })

  it('releaseApp shuts down a booted, failed or stalled app, never a fresh or stopped one', async () => {
    for (const [state, expected] of [
      ['created', false],
      ['booting', true],
      ['booted', true],
      ['failed', true],
      ['shutting-down', false],
      ['stopped', false],
    ] as const) {
      let calls = 0
      await releaseApp({
        state,
        shutdown: async () => {
          calls += 1
          throw new Error('a shutdown error never hides the command result')
        },
      })
      expect({ state, shutdown: calls === 1 }).toEqual({ state, shutdown: expected })
    }
  })
})
