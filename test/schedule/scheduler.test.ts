/**
 * The scheduler in-process: which tasks run, in which order, every skip reason, locks (overlap,
 * one server, expiry, a failing store), child processes (success, failure, timeout, missing
 * program, output files), callbacks and jobs (errors, timeouts, signals), hooks and logs.
 */
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestClock } from '../../src/core/clock.ts'
import { MemoryScheduleLockStore, type ScheduleLockStore } from '../../src/schedule/locks.ts'
import { buildSchedule, type Schedule } from '../../src/schedule/schedule.ts'
import { Scheduler } from '../../src/schedule/scheduler.ts'
import type { TaskHookEvent } from '../../src/schedule/task.ts'
import { linkFolder, removeLinks } from '../helpers/linked-root.ts'
import { cleanup, fakeApp, fakeCli, harness, MemoryLogger, tempFolder } from './support.ts'

afterEach(() => {
  removeLinks() // the links first, never their targets
  cleanup()
})

const T0 = Date.UTC(2026, 10, 27, 10, 0)
const MINUTE = 60_000
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A promise and the function that resolves it. */
function gate(): { readonly wait: Promise<void>; open(): void } {
  let open = (): void => undefined
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

describe('which tasks run, and in which order', () => {
  it('runs due tasks one after another in declaration order', async () => {
    const order: string[] = []
    const { scheduler } = harness([
      (s) => {
        s.call('first', async () => {
          await later(30)
          order.push('first')
        })
        s.call('not-due', () => order.push('never')).hourlyAt(30)
        s.call('second', () => order.push('second'))
      },
    ])
    expect(scheduler.dueTasks(T0).map((t) => t.target)).toEqual(['first', 'second'])
    const report = await scheduler.runDue(T0 + 12_345)
    expect(report.minute).toBe(T0)
    expect(order).toEqual(['first', 'second'])
    expect(report.results.map((r) => [r.task, r.status])).toEqual([
      ['call first', 'success'],
      ['call second', 'success'],
    ])
  })

  it('starts runInBackground() tasks and goes on, then waits for them', async () => {
    const order: string[] = []
    const slow = gate()
    const { scheduler } = harness([
      (s) => {
        s.call('background', async () => {
          await slow.wait
          order.push('background')
        }).runInBackground()
        s.call('next', () => {
          order.push('next')
          slow.open()
        })
      },
    ])
    const report = await scheduler.runDue(T0)
    expect(order).toEqual(['next', 'background'])
    expect(report.results.map((r) => r.status)).toEqual(['success', 'success'])
    expect(scheduler.running).toBe(0)
  })

  it('applies wall-clock windows and the task zone', () => {
    const { scheduler } = harness([
      (s) => {
        s.call('day', () => undefined).between('9:00', '17:00')
        s.call('night', () => undefined).between('22:00', '6:00')
        s.call('kolkata', () => undefined)
          .dailyAt('15:30')
          .timezone('Asia/Kolkata')
      },
    ])
    expect(scheduler.dueTasks(T0).map((t) => t.target)).toEqual(['day', 'kolkata'])
    expect(scheduler.nextRun(scheduler.tasks[1] ?? fail(), T0)).toBe(Date.UTC(2026, 10, 27, 22))
  })

  it('reports nothing due', async () => {
    const { scheduler, logger } = harness([(s) => void s.call('x', () => undefined).hourlyAt(5)])
    expect((await scheduler.runDue(T0)).results).toEqual([])
    expect(logger.messages('debug')).toContain('No scheduled tasks are due')
  })
})

function fail(): never {
  throw new Error('missing task')
}

describe('skips', () => {
  it('skips other environments, maintenance mode and false conditions', async () => {
    const ran: string[] = []
    let down = true
    const { scheduler } = harness(
      [
        (s) => {
          s.call('prod-only', () => ran.push('prod-only')).environments('production')
          s.call('maintained', () => ran.push('maintained'))
          s.call('always', () => ran.push('always')).evenInMaintenanceMode()
          s.call('when-false', () => ran.push('when-false'))
            .evenInMaintenanceMode()
            .when(async () => false)
          s.call('skip-true', () => ran.push('skip-true'))
            .evenInMaintenanceMode()
            .skip(true)
        },
      ],
      { isDown: () => down },
    )
    const report = await scheduler.runDue(T0)
    expect(report.results.map((r) => [r.task, r.status, r.reason])).toEqual([
      ['call prod-only', 'skipped', 'environment'],
      ['call maintained', 'skipped', 'maintenance'],
      ['call always', 'success', undefined],
      ['call when-false', 'skipped', 'condition'],
      ['call skip-true', 'skipped', 'condition'],
    ])
    expect(ran).toEqual(['always'])
    down = false
    await scheduler.runDue(T0 + MINUTE)
    expect(ran).toEqual(['always', 'maintained', 'always'])
  })

  it('reads maintenance mode from storage/framework/down by default', async () => {
    const base = tempFolder()
    const app = fakeApp({ basePath: base })
    mkdirSync(join(base, 'storage', 'framework'), { recursive: true })
    writeFileSync(join(base, 'storage', 'framework', 'down'), JSON.stringify({ time: 1 }))
    const scheduler = new Scheduler({
      app,
      schedule: buildSchedule(app, [(s) => void s.call('x', () => undefined)]),
      logger: new MemoryLogger(),
    })
    expect((await scheduler.runDue(T0)).results[0]?.reason).toBe('maintenance')
  })

  it('fails a task whose condition throws, and runs the others', async () => {
    const { scheduler, logger } = harness([
      (s) => {
        s.call('broken', () => undefined).when(() => {
          throw new Error('condition exploded')
        })
        s.call('fine', () => undefined)
      },
    ])
    const report = await scheduler.runDue(T0)
    expect(report.results[0]?.status).toBe('failed')
    expect(report.results[0]?.outcome?.message).toContain('condition exploded')
    expect(report.results[1]?.status).toBe('success')
    expect(logger.messages('error')).toContain('Scheduled task failed')
  })
})

describe('locks', () => {
  it('withoutOverlapping skips while the previous run holds the lock, then releases it', async () => {
    const release = gate()
    let runs = 0
    const { scheduler, locks } = harness([
      (s) =>
        void s
          .call('long', async () => {
            runs++
            await release.wait
          })
          .withoutOverlapping(10)
          .runInBackground(),
    ])
    const first = scheduler.runDue(T0)
    await later(20)
    const second = await scheduler.runDue(T0 + MINUTE)
    expect(second.results[0]).toMatchObject({ status: 'skipped', reason: 'overlapping' })
    release.open()
    expect((await first).results[0]?.status).toBe('success')
    expect(runs).toBe(1)
    // Released: the next minute runs again.
    expect((await scheduler.runDue(T0 + 2 * MINUTE)).results[0]?.status).toBe('success')
    expect(runs).toBe(2)
    expect(await locks.acquire(scheduler.tasks[0]?.id ?? '', 'other', 60)).toBe(true)
  })

  it('a crashed run’s overlap lock expires after its lifetime', async () => {
    const clock = createTestClock(T0)
    const locks = new MemoryScheduleLockStore({ clock })
    const { scheduler } = harness(
      [(s) => void s.call('job', () => undefined).withoutOverlapping(5)],
      {
        clock,
        locks,
      },
    )
    const id = scheduler.tasks[0]?.id ?? ''
    // A run that died without releasing: its owner is gone for good.
    expect(await locks.acquire(id, 'crashed-owner', 5 * 60)).toBe(true)
    expect((await scheduler.runDue(clock.now())).results[0]?.reason).toBe('overlapping')
    clock.advance(4 * MINUTE)
    expect((await scheduler.runDue(clock.now())).results[0]?.reason).toBe('overlapping')
    clock.advance(MINUTE)
    expect((await scheduler.runDue(clock.now())).results[0]?.status).toBe('success')
  })

  it('onOneServer: of two schedulers in one minute, one runs the task; it never releases', async () => {
    const clock = createTestClock(T0)
    const locks = new MemoryScheduleLockStore({ clock })
    let runs = 0
    const definition = (s: Schedule): void =>
      void s
        .call('report', () => {
          runs++
        })
        .onOneServer()
    const a = harness([definition], { clock, locks })
    const b = harness([definition], { clock, locks })
    const [ra, rb] = await Promise.all([a.scheduler.runDue(T0), b.scheduler.runDue(T0 + 30_000)])
    expect([ra.results[0]?.status, rb.results[0]?.status].sort()).toEqual(['skipped', 'success'])
    expect([ra.results[0]?.reason, rb.results[0]?.reason].filter((r) => r !== undefined)).toEqual([
      'other_server',
    ])
    // A late server in the same minute still skips (the minute lock is never released).
    expect((await a.scheduler.runDue(T0 + 50_000)).results[0]?.reason).toBe('other_server')
    expect(runs).toBe(1)
    // The next minute is a new key.
    clock.advance(MINUTE)
    await b.scheduler.runDue(T0 + MINUTE)
    expect(runs).toBe(2)
  })

  it('fails only the lock tasks when the store fails (fail closed), and prunes first', async () => {
    let pruned = 0
    const broken: ScheduleLockStore = {
      acquire: async () => {
        throw new Error('no such table: schedule_locks')
      },
      release: async () => true,
      prune: async () => {
        pruned++
        throw new Error('prune failed too')
      },
    }
    const ran: string[] = []
    const { scheduler } = harness(
      [
        (s) => {
          s.call('locked', () => ran.push('locked')).withoutOverlapping()
          s.call('one-server', () => ran.push('one-server')).onOneServer()
          s.call('free', () => ran.push('free'))
        },
      ],
      { locks: broken },
    )
    const report = await scheduler.runDue(T0)
    expect(report.results.map((r) => [r.status, r.outcome?.code])).toEqual([
      ['failed', 'schedule_locks_unavailable'],
      ['failed', 'schedule_locks_unavailable'],
      ['success', undefined],
    ])
    expect(report.results[0]?.outcome?.message).toContain('no such table')
    expect(ran).toEqual(['free'])
    expect(pruned).toBe(1)
  })

  it('fails lock tasks when no store is configured at all', async () => {
    const { scheduler } = harness([(s) => void s.call('x', () => undefined).onOneServer()], {
      locks: null,
    })
    expect((await scheduler.runDue(T0)).results[0]?.outcome?.code).toBe(
      'schedule_locks_unavailable',
    )
  })

  it('logs (but survives) a release that fails', async () => {
    const store = new MemoryScheduleLockStore()
    const flaky: ScheduleLockStore = {
      acquire: (key, owner, ttl) => store.acquire(key, owner, ttl),
      release: async () => {
        throw new Error('connection lost')
      },
    }
    const { scheduler, logger } = harness(
      [(s) => void s.call('x', () => undefined).withoutOverlapping()],
      {
        locks: flaky,
      },
    )
    expect((await scheduler.runDue(T0)).results[0]?.status).toBe('success')
    expect(logger.messages('warn')).toContain(
      'A scheduled task lock could not be released; it expires on its own',
    )
  })
})

describe('child processes', () => {
  it('runs a command through the launcher, no shell, and keeps the output', async () => {
    const folder = tempFolder()
    const { scheduler, logger } = harness(
      [(s) => void s.command('ok', ['two words', '$(whoami)', ';rm -rf /'])],
      { app: fakeApp({ basePath: folder }), launcher: fakeCli(folder) },
    )
    const result = (await scheduler.runDue(T0)).results[0]
    expect(result?.status).toBe('success')
    expect(result?.outcome?.exitCode).toBe(0)
    expect(result?.outcome?.output).toBe('ok ["two words","$(whoami)",";rm -rf /"]\n')
    expect(logger.messages('info')).toEqual(['Scheduled task started', 'Scheduled task finished'])
    // Output is free text redaction can't see: only its size is logged unless logOutput().
    expect(logger.messages('debug')).not.toContain('Scheduled task output')
    const finished = logger.entries.find((entry) => entry.message === 'Scheduled task finished')
    expect(finished?.fields).toMatchObject({
      outputBytes: Buffer.byteLength(result?.outcome?.output ?? ''),
    })
    expect(logger.entries.some((entry) => entry.fields?.['output'] !== undefined)).toBe(false)
  })

  it('logs the output tail only with logOutput()', async () => {
    const folder = tempFolder()
    const { scheduler, logger } = harness([(s) => void s.command('ok', ['x']).logOutput()], {
      app: fakeApp({ basePath: folder }),
      launcher: fakeCli(folder),
    })
    await scheduler.runDue(T0)
    const output = logger.entries.find((entry) => entry.message === 'Scheduled task output')
    expect(output?.level).toBe('debug')
    expect(output?.fields).toMatchObject({ output: 'ok ["x"]\n' })
  })

  it('passes the launcher environment', async () => {
    const folder = tempFolder()
    const launcher = { ...fakeCli(folder), env: { ...process.env, STRUT_SCHEDULE_PROBE: 'yes' } }
    const { scheduler } = harness([(s) => void s.command('env')], {
      app: fakeApp({ basePath: folder }),
      launcher,
    })
    expect((await scheduler.runDue(T0)).results[0]?.outcome?.output).toBe('yes')
  })

  it('fails on a non-zero exit and logs the output at error', async () => {
    const folder = tempFolder()
    const failures: TaskHookEvent[] = []
    const { scheduler, logger } = harness(
      [
        (s) => {
          s.command('fail')
            .name('fail-logged')
            .logOutput()
            .onFailure((event) => void failures.push(event))
          s.command('fail').name('fail-quiet')
        },
      ],
      { app: fakeApp({ basePath: folder }), launcher: fakeCli(folder) },
    )
    const report = await scheduler.runDue(T0)
    const result = report.results[0]
    expect(result?.outcome).toMatchObject({
      status: 'failed',
      exitCode: 3,
      code: 'schedule_task_failed',
      message: 'The process exited with code 3.',
      output: 'it broke\n',
    })
    expect(failures).toHaveLength(1)
    const logged = logger.entries.filter((entry) => entry.message === 'Scheduled task failed')
    expect(logged[0]?.fields).toMatchObject({ exitCode: 3, output: 'it broke\n' })
    expect(logged[1]?.fields).toMatchObject({ exitCode: 3, outputBytes: 9 })
    expect(logged[1]?.fields?.['output']).toBeUndefined()
    // The outcome (for hooks) always has the tail.
    expect(report.results[1]?.outcome?.output).toBe('it broke\n')
  })

  it('stops a process at its timeout (SIGTERM, then SIGKILL)', async () => {
    const folder = tempFolder()
    const { scheduler } = harness([(s) => void s.command('hang').timeout(1)], {
      app: fakeApp({ basePath: folder }),
      launcher: fakeCli(folder),
      killGraceMs: 300,
    })
    const started = Date.now()
    const result = (await scheduler.runDue(T0)).results[0]
    expect(result?.outcome?.code).toBe('schedule_task_timeout')
    expect(result?.outcome?.message).toContain('1s timeout')
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 30_000)

  it('keeps only the tail of a noisy process', async () => {
    const folder = tempFolder()
    const { scheduler } = harness([(s) => void s.command('noisy')], {
      app: fakeApp({ basePath: folder }),
      launcher: fakeCli(folder),
    })
    const output = (await scheduler.runDue(T0)).results[0]?.outcome?.output ?? ''
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(4096)
    expect(output.endsWith('line 9999\n')).toBe(true)
  })

  it('writes and appends output files inside the app', async () => {
    const folder = tempFolder()
    const { scheduler } = harness(
      [
        (s) => {
          s.command('ok', ['a']).sendOutputTo('storage/logs/send.log')
          s.command('ok', ['b']).appendOutputTo('storage/logs/append.log')
        },
      ],
      { app: fakeApp({ basePath: folder }), launcher: fakeCli(folder) },
    )
    await scheduler.runDue(T0)
    await scheduler.runDue(T0 + MINUTE)
    expect(readFileSync(join(folder, 'storage', 'logs', 'send.log'), 'utf8')).toBe('ok ["a"]\n')
    expect(readFileSync(join(folder, 'storage', 'logs', 'append.log'), 'utf8')).toBe(
      'ok ["b"]\nok ["b"]\n',
    )
  })

  it('warns, writes nothing, and still runs when the output file is a symbolic link', async () => {
    const folder = tempFolder()
    mkdirSync(join(folder, 'storage', 'logs'), { recursive: true })
    const target = join(folder, 'target.txt')
    writeFileSync(target, 'keep me\n')
    try {
      symlinkSync(target, join(folder, 'storage', 'logs', 'send.log'), 'file')
    } catch {
      // Windows without the "Create symbolic links" privilege: nothing to test here.
      return
    }
    const { scheduler, logger } = harness(
      [(s) => void s.command('ok', ['a']).sendOutputTo('storage/logs/send.log')],
      { app: fakeApp({ basePath: folder }), launcher: fakeCli(folder) },
    )
    const report = await scheduler.runDue(T0)
    expect(report.results[0]?.status).toBe('success')
    expect(readFileSync(target, 'utf8')).toBe('keep me\n')
    const warning = logger.entries.find(
      (e) => e.message === 'Scheduled task output file not written',
    )
    expect(warning?.level).toBe('warn')
    expect(warning?.fields?.['code']).toBe('file_is_symlink')
  })

  it('fails (never crashes) when the program does not exist', async () => {
    const folder = tempFolder()
    const { scheduler } = harness(
      [
        (s) => {
          s.exec(join(folder, 'no-such-program'), ['x'])
          s.call('after', () => undefined)
        },
      ],
      { app: fakeApp({ basePath: folder }) },
    )
    const report = await scheduler.runDue(T0)
    expect(report.results[0]?.outcome?.code).toBe('schedule_task_failed')
    expect(report.results[0]?.outcome?.message).toMatch(/could not start \(ENOENT\)/)
    expect(report.results[1]?.status).toBe('success')
  })

  /**
   * The child's `process.cwd()` is the OS's physical path, so an app root reached through a link
   * (macOS temp folders: `/var` is a symlink to `/private/var`; a symlinked checkout; a Windows
   * junction or 8.3 short name) comes back spelled differently. Compare real paths, never strings.
   */
  async function childCwd(basePath: string): Promise<string> {
    const { scheduler } = harness(
      [(s) => void s.exec(process.execPath, ['-e', 'process.stdout.write(process.cwd())'])],
      { app: fakeApp({ basePath }) },
    )
    return (await scheduler.runDue(T0)).results[0]?.outcome?.output ?? ''
  }
  const samePath = (path: string): string => {
    const real = realpathSync.native(path)
    return process.platform === 'win32' ? real.toLowerCase() : real
  }

  it('runs exec() tasks with the app as working directory', async () => {
    const folder = tempFolder()
    expect(samePath(await childCwd(folder))).toBe(samePath(folder))
  })

  it('runs exec() tasks in the app root reached through a link (symlink / junction)', async ({
    skip,
  }) => {
    const folder = tempFolder()
    const linked = linkFolder(folder)
    if ('skipped' in linked) return skip(linked.skipped)
    expect(samePath(await childCwd(linked.path))).toBe(samePath(folder))
  })

  it('fails command tasks without a launcher (schedule_no_cli)', async () => {
    const { scheduler } = harness([(s) => void s.command('ok')])
    expect((await scheduler.runDue(T0)).results[0]?.outcome?.code).toBe('schedule_no_cli')
  })
})

describe('callbacks and jobs', () => {
  it('runs a callback as the app with a signal and a logger', async () => {
    const seen: unknown[] = []
    const { scheduler, app } = harness([
      (s) =>
        void s.call('ctx', ({ app: given, signal, log }) => {
          seen.push(given, signal.aborted, typeof log.info)
        }),
    ])
    const before = app.runs
    await scheduler.runDue(T0)
    expect(seen).toEqual([app, false, 'function'])
    expect(app.runs).toBeGreaterThan(before)
  })

  it('fails with the error’s own lowercase code, else schedule_task_failed', async () => {
    const { scheduler } = harness([
      (s) => {
        s.call('coded', () => {
          throw Object.assign(new Error('nope'), { code: 'payment_declined' })
        })
        s.call('plain', async () => {
          throw new Error('plain failure')
        })
        s.call('odd', () => {
          throw Object.assign(new Error('odd'), { code: 'NOT A CODE' })
        })
        s.call('thrown-string', () => {
          throw 'just a string'
        })
      },
    ])
    const outcomes = (await scheduler.runDue(T0)).results.map((r) => [
      r.outcome?.code,
      r.outcome?.message,
    ])
    expect(outcomes).toEqual([
      ['payment_declined', 'nope'],
      ['schedule_task_failed', 'plain failure'],
      ['schedule_task_failed', 'odd'],
      ['schedule_task_failed', 'just a string'],
    ])
  })

  it('bounds long error messages', async () => {
    const { scheduler } = harness([
      (s) =>
        void s.call('long', () => {
          throw new Error('x'.repeat(5000))
        }),
    ])
    const message = (await scheduler.runDue(T0)).results[0]?.outcome?.message ?? ''
    expect(message.length).toBeLessThanOrEqual(2001)
  })

  it('aborts the signal at the timeout; a cooperative callback stops', async () => {
    let aborted = false
    const { scheduler } = harness([
      (s) =>
        void s
          .call(
            'cooperative',
            ({ signal }) =>
              new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => {
                  aborted = true
                  resolve()
                })
              }),
          )
          .timeout(1),
    ])
    const result = (await scheduler.runDue(T0)).results[0]
    expect(result?.outcome?.code).toBe('schedule_task_timeout')
    expect(aborted).toBe(true)
  })

  it('keeps the overlap lock of a callback that ignores its timeout until it settles', async () => {
    const stuck = gate()
    const { scheduler, locks } = harness(
      [
        (s) =>
          void s
            .call('stubborn', () => stuck.wait)
            .timeout(1)
            .withoutOverlapping(),
      ],
      { stuckGraceMs: 50 },
    )
    const id = scheduler.tasks[0]?.id ?? ''
    const result = (await scheduler.runDue(T0)).results[0]
    expect(result?.outcome?.code).toBe('schedule_task_timeout')
    // drain gives up after the grace; the lock is still held (fail closed).
    await scheduler.drain()
    expect(await locks.acquire(id, 'someone-else', 60)).toBe(false)
    expect((await scheduler.runDue(T0 + MINUTE)).results[0]?.reason).toBe('overlapping')
    stuck.open()
    await scheduler.drain()
    expect(await locks.acquire(id, 'someone-else', 60)).toBe(true)
  }, 20_000)

  it('dispatches jobs as the app; a failed dispatch fails the task', async () => {
    const pushed: string[] = []
    const { scheduler } = harness([
      (s) => {
        s.job({ job: { name: 'prune-tokens' }, dispatch: async () => void pushed.push('prune') })
        s.job(
          {
            dispatch: async () => {
              throw Object.assign(new Error('queue down'), { code: 'queue_not_configured' })
            },
          },
          'broken-job',
        )
      },
    ])
    const report = await scheduler.runDue(T0)
    expect(pushed).toEqual(['prune'])
    expect(report.results.map((r) => [r.task, r.status, r.outcome?.code])).toEqual([
      ['job prune-tokens', 'success', undefined],
      ['job broken-job', 'failed', 'queue_not_configured'],
    ])
  })
})

describe('lock safety', () => {
  it('releases a stuck callback’s lock when the process is about to exit (abandon)', async () => {
    const { scheduler, locks, logger } = harness(
      [
        (s) =>
          void s
            .call('stubborn', () => new Promise(() => undefined))
            .timeout(1)
            .withoutOverlapping(),
      ],
      { stuckGraceMs: 50 },
    )
    const id = scheduler.tasks[0]?.id ?? ''
    await scheduler.runDue(T0)
    await scheduler.drain({ abandon: true })
    expect(await locks.acquire(id, 'next-run', 60)).toBe(true)
    expect(logger.messages('warn')).toContain(
      'A timed-out scheduled task ignored its signal; its lock is released as the process exits',
    )
  }, 20_000)

  it('releases the overlap lock even when the scheduler itself throws mid-run', async () => {
    const { scheduler, locks } = harness([
      (s) => void s.call('x', () => undefined).withoutOverlapping(),
    ])
    const id = scheduler.tasks[0]?.id ?? ''
    // A logger that breaks on "started" stands in for any unexpected throw.
    const broken = new MemoryLogger()
    broken.info = (message: string) => {
      if (message === 'Scheduled task started') throw new Error('logger broke')
    }
    const app = fakeApp()
    const throwing = new Scheduler({
      app,
      schedule: buildSchedule(app, [(s) => void s.call('x', () => undefined).withoutOverlapping()]),
      logger: broken,
      locks: () => locks,
      isDown: () => false,
    })
    const result = (await throwing.runDue(T0)).results[0]
    expect(result?.outcome?.code).toBe('schedule_task_failed')
    expect(result?.outcome?.message).toContain('logger broke')
    expect(await locks.acquire(id, 'next-run', 60)).toBe(true)
    void scheduler
  })
})

describe('hooks', () => {
  it('runs before, after and onSuccess/onFailure in order, as the app', async () => {
    const calls: string[] = []
    const { scheduler } = harness([
      (s) => {
        s.call('good', () => void calls.push('good'))
          .before(() => void calls.push('before'))
          .after(({ outcome }) => void calls.push(`after:${outcome?.status}`))
          .onSuccess(() => void calls.push('success'))
          .onFailure(() => void calls.push('never'))
        s.call('bad', () => {
          throw new Error('x')
        })
          .onSuccess(() => void calls.push('never'))
          .onFailure(
            ({ task, outcome }) => void calls.push(`failure:${task.target}:${outcome?.message}`),
          )
      },
    ])
    await scheduler.runDue(T0)
    expect(calls).toEqual(['before', 'good', 'after:success', 'success', 'failure:bad:x'])
  })

  it('logs a throwing hook and keeps the outcome', async () => {
    const { scheduler, logger } = harness([
      (s) =>
        void s
          .call('x', () => undefined)
          .after(() => {
            throw new Error('hook broke')
          }),
    ])
    expect((await scheduler.runDue(T0)).results[0]?.status).toBe('success')
    expect(logger.messages('error')).toContain(
      'A scheduled task hook threw; the task outcome stands',
    )
  })
})

describe('runNow (schedule:test)', () => {
  it('ignores frequency, conditions and environments but honours withoutOverlapping', async () => {
    const ran: string[] = []
    const { scheduler, locks } = harness([
      (s) =>
        void s
          .call('rare', () => ran.push('rare'))
          .yearly()
          .environments('production')
          .when(false)
          .withoutOverlapping(),
    ])
    const task = scheduler.tasks[0] ?? fail()
    expect((await scheduler.runNow(task)).status).toBe('success')
    expect(ran).toEqual(['rare'])
    await locks.acquire(task.id, 'busy', 60)
    expect((await scheduler.runNow(task)).reason).toBe('overlapping')
  })
})
