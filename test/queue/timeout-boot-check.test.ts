/**
 * A job whose timeout its connection's `retryAfter` can't hold is reported when the jobs are
 * known, not only refused at each dispatch (strutvane-media-library#14: a 300 s conversion job on
 * the default 90 s `retryAfter` was refused at every upload, and the add-on caught the refusal,
 * so nothing ever said why the thumbnails stayed "pending").
 *
 * - `warnJobTimeouts`: one warning per job that dispatch would refuse, with the code, the numbers
 *   and the fix; once per job per process; jobs that fit, run inline (`sync`) or name a
 *   connection the app lacks are left alone; the job's own connection is the one checked.
 * - The app runs it after every provider booted, so a package's job registered in `boot()` is
 *   reported at start-up; boot never fails over it (dispatch still refuses: fail closed).
 */
import { describe, expect, test } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { createLogger } from '../../src/core/logger/logger.ts'
import { LoggerToken } from '../../src/core/tokens.ts'
import { Application } from '../../src/foundation/application.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { QueueManagerToken } from '../../src/queue/config.ts'
import { MemoryQueueDriver } from '../../src/queue/drivers/memory.ts'
import { defineJob } from '../../src/queue/job.ts'
import { RESERVATION_MARGIN_SECONDS, warnJobTimeouts } from '../../src/queue/manager.ts'
import { blogConfig } from '../app/fixtures/blog/bootstrap/app.ts'
import { BLOG_BASE, MemoryLogger, testEnv } from '../app/helpers.ts'
import { harness, runWithDispatcher } from './support.ts'

const noop = async (_data: unknown): Promise<void> => {}

describe('warnJobTimeouts', () => {
  test('a job dispatch would refuse is reported once, with the code, numbers and fix', async () => {
    const h = harness({ retryAfter: 90 })
    const Convert = defineJob({ name: 'media.convert', timeout: 300, handle: noop })
    h.jobs.register(Convert)
    const logger = new MemoryLogger()
    expect(warnJobTimeouts(h.manager, logger)).toEqual(['media.convert'])
    expect(logger.entries).toHaveLength(1)
    const [entry] = logger.entries
    expect(entry?.level).toBe('warn')
    expect(entry?.message).toContain('"media.convert" job\'s timeout (300s)')
    expect(entry?.message).toContain('retryAfter (90s)')
    expect(entry?.fields).toMatchObject({
      code: 'queue_timeout_not_below_retry_after',
      job: 'media.convert',
      connection: 'main',
      timeout: 300,
      retryAfter: 90,
      hint: expect.stringContaining('config/queue.ts (create that file if the app has none)'),
    })
    // Once per job per process, however often the check runs.
    expect(warnJobTimeouts(h.manager, logger)).toEqual([])
    expect(logger.entries).toHaveLength(1)
    // The warning matches what dispatch does: it is still refused.
    await expect(runWithDispatcher(h.manager, () => Convert.dispatch({}))).rejects.toMatchObject({
      code: 'queue_timeout_not_below_retry_after',
    })
  })

  test('the boundary is the dispatch rule: retryAfter minus the margin fits, one more does not', () => {
    const h = harness({ retryAfter: 90 })
    h.jobs.register(
      defineJob({ name: 'fits', timeout: 90 - RESERVATION_MARGIN_SECONDS - 1, handle: noop }),
      defineJob({ name: 'edge', timeout: 90 - RESERVATION_MARGIN_SECONDS, handle: noop }),
      defineJob({ name: 'default-timeout', handle: noop }),
    )
    expect(warnJobTimeouts(h.manager, new MemoryLogger())).toEqual(['edge'])
  })

  test("sync, an unknown connection and the job's own roomier connection are not reported", () => {
    const clock = createTestClock()
    const h = harness({
      retryAfter: 90,
      clock,
      extraConnections: [
        {
          name: 'long',
          driver: new MemoryQueueDriver({ clock, retryAfter: 600 }),
          defaultQueue: 'default',
          retryAfter: 600,
          afterCommit: false,
        },
      ],
    })
    h.jobs.register(
      defineJob({ name: 'inline', connection: 'sync', timeout: 300, handle: noop }),
      defineJob({ name: 'nowhere', connection: 'missing', timeout: 300, handle: noop }),
      defineJob({ name: 'roomy', connection: 'long', timeout: 300, handle: noop }),
      defineJob({ name: 'too-long', connection: 'long', timeout: 596, handle: noop }),
    )
    const logger = new MemoryLogger()
    expect(warnJobTimeouts(h.manager, logger)).toEqual(['too-long'])
    expect(logger.entries[0]?.fields).toMatchObject({ connection: 'long', retryAfter: 600 })
  })

  test('jobs registered later are checked by the next run', () => {
    const h = harness({ retryAfter: 90 })
    const logger = createLogger({ level: 'debug', sink: () => {} })
    expect(warnJobTimeouts(h.manager, logger)).toEqual([])
    h.jobs.register(defineJob({ name: 'late', timeout: 120, handle: noop }))
    expect(warnJobTimeouts(h.manager, logger)).toEqual(['late'])
  })
})

describe('at boot', () => {
  /** The blog fixture on the database queue, with one provider that registers `job` in boot(). */
  async function bootWith(timeout: number): Promise<{ app: Application; logger: MemoryLogger }> {
    const Job = defineJob({ name: 'addon.render', timeout, handle: noop })
    class AddOnProvider extends ServiceProvider {
      override boot(app: Application): void {
        app.make(QueueManagerToken).jobs.register(Job)
      }
    }
    const app = Application.configure({
      basePath: BLOG_BASE,
      env: { ...testEnv, QUEUE_CONNECTION: 'database' },
    })
      .withConfig(blogConfig)
      .withProviders([AddOnProvider])
      .create()
    const logger = new MemoryLogger()
    app.container.value(LoggerToken, logger)
    await app.boot()
    return { app, logger }
  }

  const timeoutWarnings = (logger: MemoryLogger) =>
    logger.entries.filter(
      (entry) => entry.fields?.['code'] === 'queue_timeout_not_below_retry_after',
    )

  test("a package job registered in boot() that retryAfter can't hold is reported; boot goes on", async () => {
    const { app, logger } = await bootWith(300)
    try {
      expect(timeoutWarnings(logger)).toEqual([
        expect.objectContaining({
          level: 'warn',
          fields: expect.objectContaining({ job: 'addon.render', connection: 'database' }),
        }),
      ])
    } finally {
      await app.shutdown()
    }
  })

  test('a job that fits says nothing', async () => {
    const { app, logger } = await bootWith(60)
    try {
      expect(timeoutWarnings(logger)).toEqual([])
    } finally {
      await app.shutdown()
    }
  })
})
