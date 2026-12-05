/**
 * `schedule:work`'s loop: ticks at minute boundaries, independent ticks (a long task never delays
 * the next minute), graceful stop (nothing new starts, running tasks finish), and the guards
 * against running a minute twice.
 */
import { describe, expect, it } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { realSleep, ScheduleWorker, type Sleep } from '../../src/schedule/worker.ts'
import { harness } from './support.ts'

const T0 = Date.UTC(2026, 10, 27, 10, 0, 20)
const MINUTE = 60_000

/** A sleep that moves the test clock instead of waiting (and yields to let ticks progress). */
function clockSleep(clock: { advance(ms: number): void }, extra = 0): Sleep {
  return async (ms) => {
    clock.advance(ms + extra)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

describe('ScheduleWorker', () => {
  it('ticks at each minute boundary, starting with the next one', async () => {
    const clock = createTestClock(T0)
    const minutes: number[] = []
    const { scheduler, logger } = harness([(s) => void s.call('tick', () => undefined)], { clock })
    const worker = new ScheduleWorker({
      scheduler,
      logger,
      clock,
      sleep: clockSleep(clock),
      maxTicks: 3,
      onTick: (report) => minutes.push(report.minute),
    })
    expect(await worker.run()).toEqual({ ticks: 3, failed: 0 })
    expect(minutes).toEqual([1, 2, 3].map((n) => Date.UTC(2026, 10, 27, 10, n)))
    expect(logger.messages('info')).toContain('Scheduler worker started')
    expect(logger.messages('info')).toContain('Scheduler worker stopped')
  })

  it('counts failed tasks', async () => {
    const clock = createTestClock(T0)
    const { scheduler, logger } = harness(
      [
        (s) =>
          void s.call('boom', () => {
            throw new Error('boom')
          }),
      ],
      { clock },
    )
    const worker = new ScheduleWorker({
      scheduler,
      logger,
      clock,
      sleep: clockSleep(clock),
      maxTicks: 2,
    })
    expect(await worker.run()).toEqual({ ticks: 2, failed: 2 })
  })

  it('a long task never delays the next minutes; run() waits for it', async () => {
    const clock = createTestClock(T0)
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: string[] = []
    let first = true
    const { scheduler, logger } = harness(
      [
        (s) => {
          s.call('slow', async () => {
            if (!first) return
            first = false
            seen.push('slow started')
            await held
            seen.push('slow finished')
          })
          s.call('quick', () => void seen.push('quick'))
        },
      ],
      { clock },
    )
    const worker = new ScheduleWorker({
      scheduler,
      logger,
      clock,
      sleep: clockSleep(clock),
      maxTicks: 3,
      onTick: () => {
        if (seen.filter((s) => s === 'quick').length === 2) release()
      },
    })
    const done = worker.run()
    const summary = await done
    expect(summary.ticks).toBe(3)
    // Minute 1's quick task waited for slow (same tick, in order); minutes 2 and 3 didn't.
    expect(seen.indexOf('slow finished')).toBeGreaterThan(seen.indexOf('quick'))
    expect(seen.filter((s) => s === 'quick')).toHaveLength(3)
    expect(scheduler.running).toBe(0)
  })

  it('stop() starts nothing new and waits for running tasks', async () => {
    const clock = createTestClock(T0)
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let finished = false
    let worker: ScheduleWorker | undefined
    const { scheduler, logger } = harness(
      [
        (s) =>
          void s.call('long', async () => {
            worker?.stop()
            setTimeout(release, 50)
            await held
            finished = true
          }),
      ],
      { clock },
    )
    worker = new ScheduleWorker({ scheduler, logger, clock, sleep: clockSleep(clock) })
    const summary = await worker.run()
    expect(summary.ticks).toBe(1)
    expect(finished).toBe(true)
    expect(worker.stopping).toBe(true)
    worker.stop()
    expect(logger.messages('info')).toContain(
      'Scheduler worker stopping: waiting for running tasks',
    )
  })

  it('never runs a minute twice when a sleep wakes early or the clock goes back', async () => {
    const clock = createTestClock(T0)
    const minutes: number[] = []
    let calls = 0
    const sleep: Sleep = async (ms) => {
      calls++
      // Every other sleep "wakes early" (no time passes); one sets the clock back.
      if (calls === 3) clock.set(clock.now() - 10 * MINUTE)
      else if (calls % 2 === 0) clock.advance(ms)
      await new Promise((resolve) => setImmediate(resolve))
    }
    const { scheduler, logger } = harness([(s) => void s.call('t', () => undefined)], { clock })
    const worker = new ScheduleWorker({
      scheduler,
      logger,
      clock,
      sleep,
      maxTicks: 3,
      onTick: (report) => minutes.push(report.minute),
    })
    await worker.run()
    expect(new Set(minutes).size).toBe(minutes.length)
    expect([...minutes].sort((a, b) => a - b)).toEqual(minutes)
  })

  it('warns when minutes were skipped (a paused process)', async () => {
    const clock = createTestClock(T0)
    const { scheduler, logger } = harness([(s) => void s.call('t', () => undefined)], { clock })
    const worker = new ScheduleWorker({
      scheduler,
      logger,
      clock,
      sleep: clockSleep(clock, 3 * MINUTE),
      maxTicks: 2,
    })
    await worker.run()
    expect(logger.messages('warn')).toContain(
      'Scheduler worker skipped minutes (the process was paused or busy)',
    )
  })

  it('logs a tick that rejects (a broken scheduler) and goes on', async () => {
    const clock = createTestClock(T0)
    const { scheduler, logger } = harness([(s) => void s.call('t', () => undefined)], { clock })
    const broken = {
      tasks: scheduler.tasks,
      running: 0,
      runDue: () => Promise.reject(new Error('store exploded')),
      drain: async () => undefined,
    } as unknown as typeof scheduler
    const worker = new ScheduleWorker({
      scheduler: broken,
      logger,
      clock,
      sleep: clockSleep(clock),
      maxTicks: 2,
    })
    expect(await worker.run()).toEqual({ ticks: 2, failed: 2 })
    expect(logger.messages('error')).toContain('A scheduler tick failed')
  })
})

describe('realSleep', () => {
  it('waits, and ends early on abort', async () => {
    const controller = new AbortController()
    const started = Date.now()
    await realSleep(30, controller.signal)
    expect(Date.now() - started).toBeGreaterThanOrEqual(25)
    const long = realSleep(60_000, controller.signal)
    controller.abort()
    await long
    await realSleep(60_000, controller.signal)
  })
})
