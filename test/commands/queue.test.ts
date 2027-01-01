/**
 * The queue in a booted app (RFC-0006 §4, §7.2, §11): `config/queue.ts` and `QUEUE_CONNECTION`,
 * the `Queue`/`Bus` facades, job discovery from `app/jobs`, and the `queue:*` commands on a
 * SQLite database file.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LoggerToken } from '../../src/core/tokens.ts'
import { Bus, Queue } from '../../src/facades/queue.ts'
import { Application } from '../../src/foundation/application.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import { DatabaseConnectionToken } from '../../src/foundation/database.ts'
import { ServiceProvider } from '../../src/foundation/provider.ts'
import { QueueManagerToken, registerQueueDriver } from '../../src/queue/config.ts'
import { MemoryQueueDriver } from '../../src/queue/drivers/memory.ts'
import { defineJob } from '../../src/queue/job.ts'
import { DatabaseFailedJobStore } from '../../src/queue/stores.ts'
import { createQueueTables } from '../../src/queue/tables.ts'
import { MemoryLogger } from '../app/helpers.ts'
import {
  appFolder,
  buildApp,
  cleanupFolders,
  sourceUrl,
  strut,
  testConfig,
  testEnv,
} from './helpers.ts'

afterEach(cleanupFolders)

const sqliteEnv = { DB_CONNECTION: 'sqlite', QUEUE_CONNECTION: 'database' }

/** A job file the worker discovers; it appends each run to a file in the app folder. */
function jobFile(): string {
  return `import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineJob } from '${sourceUrl('queue/job.ts')}'

export const WriteLine = defineJob({
  name: 'write-line',
  async handle(data: { line: string }) {
    if (data.line === 'fail') throw Object.assign(new Error('asked to fail'), { code: 'asked_to_fail' })
    appendFileSync(join(process.env.QUEUE_TEST_OUT ?? '.', 'out.txt'), data.line + '\\n')
  },
})
`
}

async function preparedApp(files: Readonly<Record<string, string>> = {}) {
  const base = appFolder({
    'app/jobs/write-line.ts': jobFile(),
    'database/.gitignore': '*.sqlite\n',
    ...files,
  })
  process.env['QUEUE_TEST_OUT'] = base
  const make = () => buildApp(base, { env: sqliteEnv }).app
  const app = make()
  await app.boot()
  await createQueueTables(app.make(DatabaseConnectionToken))
  return { base, make, app }
}

const WriteLine = defineJob({ name: 'write-line', async handle(_data: { line: string }) {} })

describe('the queue in an app', () => {
  it('QUEUE_CONNECTION picks the default; APP_ENV=testing alone means sync', async () => {
    const synced = buildApp(appFolder()).app
    await synced.boot()
    expect(synced.make(QueueManagerToken).defaultConnection).toBe('sync')
    await synced.shutdown()
    const database = buildApp(appFolder(), { env: sqliteEnv }).app
    await database.boot()
    expect(database.make(QueueManagerToken).defaultConnection).toBe('database')
    await database.shutdown()
  })

  it('an empty QUEUE_CONNECTION (or default) is unset, never a connection called "" (#132)', async () => {
    for (const env of [{ QUEUE_CONNECTION: '' }, { QUEUE_CONNECTION: '  ' }]) {
      const blank = buildApp(appFolder(), { env }).app
      await blank.boot()
      expect(blank.make(QueueManagerToken).defaultConnection).toBe('sync')
      await blank.shutdown()
    }
    // A config/queue.ts default read from an empty key falls back like a missing one.
    const blankDefault = buildApp(appFolder(), {
      env: { QUEUE_CONNECTION: '' },
      config: { ...testConfig, queue: defineConfig(() => ({ default: '' })) },
    }).app
    await blankDefault.boot()
    expect(blankDefault.make(QueueManagerToken).defaultConnection).toBe('sync')
    await blankDefault.shutdown()
  })

  it('a bad config/queue.ts stops boot with the fix', async () => {
    const unknownDriver = buildApp(appFolder(), {
      config: {
        ...testConfig,
        queue: defineConfig(() => ({ connections: { fast: { driver: 'rediss' } } })),
      },
    }).app
    await expect(unknownDriver.boot()).rejects.toMatchObject({ code: 'queue_driver_unknown' })
    const badDefault = buildApp(appFolder(), {
      config: { ...testConfig, queue: defineConfig(() => ({ default: 'nope' })) },
    }).app
    await expect(badDefault.boot()).rejects.toMatchObject({ code: 'queue_connection_unknown' })
  })

  it('an add-on driver registered by a provider can be named in config/queue.ts', async () => {
    const app = buildApp(appFolder(), {
      config: {
        ...testConfig,
        queue: defineConfig(() => ({
          default: 'fast',
          connections: { fast: { driver: 'custom', retryAfter: 120 } },
        })),
      },
    }).app
    registerQueueDriver(app.container, 'custom', (config) => {
      expect(config.retryAfter).toBe(120)
      return new MemoryQueueDriver({ retryAfter: 120 })
    })
    await app.boot()
    await app.run(async () => {
      await Queue.push(WriteLine.with({ line: 'x' }))
      expect(await Queue.size()).toBe(1)
      expect(await Queue.size('other')).toBe(0)
      expect(await Queue.size('default', 'sync')).toBe(0)
    })
    await app.shutdown()
  })

  it('the facades dispatch through the app; Bus.dispatchSync runs at once', async () => {
    const { app } = await preparedApp()
    let ran = 0
    const Count = defineJob({
      name: 'count-sync',
      async handle(_data: unknown) {
        ran++
      },
    })
    await app.run(async () => {
      await Bus.dispatch(WriteLine.with({ line: 'a' }))
      await Queue.later(60, WriteLine.with({ line: 'b' }))
      await Bus.chain([WriteLine.with({ line: 'c' })]).dispatch()
      await Bus.dispatchSync(Count.with({}))
      expect(await Queue.size()).toBe(3)
      expect(Queue.manager()).toBe(app.make(QueueManagerToken))
    })
    expect(ran).toBe(1)
    await app.shutdown()
  })

  it('an unknown job names the two real ways to register one, and the provider way works', async () => {
    // 0.3.0-0.3.3 said "register it in a provider with app.jobs.register(Job)": there is no
    // app.jobs. A job is found in app/jobs, or registered on the queue manager in boot() (the
    // manager is bound after every provider's register()).
    const Report = defineJob({ name: 'build-report', async handle(_data: unknown) {} })
    class ReportsProvider extends ServiceProvider {
      override boot(app: Application): void {
        app.make(QueueManagerToken).jobs.register(Report)
      }
    }
    const app = Application.configure({ basePath: appFolder(), env: testEnv })
      .withConfig(testConfig)
      .withProviders([ReportsProvider])
      .create()
    await app.boot()
    const jobs = app.make(QueueManagerToken).jobs
    expect(jobs.require('build-report')).toBe(Report)
    let error: unknown
    try {
      jobs.require('send-invoices')
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: 'queue_job_unknown' })
    const hint = (error as { hint: string }).hint
    expect(hint).not.toContain('app.jobs')
    expect(hint).toContain('app/jobs')
    expect(hint).toContain("a provider's boot(): app.make(QueueManagerToken).jobs.register(Job)")
    expect(hint).toContain('@strutvane/framework/queue')
    await app.shutdown()
  })
})

describe('queue commands', () => {
  it('queue:table writes the migration once; --force writes another', async () => {
    const base = appFolder()
    const first = await strut(['queue:table', '--json'], { cwd: base })
    expect(first.code).toBe(0)
    const folder = join(base, 'database', 'migrations')
    const [file] = readdirSync(folder)
    expect(file).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_queue_tables\.ts$/)
    const text = readFileSync(join(folder, file ?? ''), 'utf8')
    expect(text).toContain("schema.create('jobs'")
    expect(text).toContain("schema.create('failed_jobs'")
    expect(text).toContain("schema.create('queue_locks'")
    const again = await strut(['queue:table', '--json'], { cwd: base })
    expect(again.code).toBe(4)
    expect(again.json().error?.code).toBe('migration_exists')
  })

  it('queue:work runs discovered jobs; failures land in queue:failed; retry and forget them', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(async () => {
      await WriteLine.dispatch({ line: 'one' })
      await WriteLine.dispatch({ line: 'fail' })
      await WriteLine.dispatch({ line: 'two' })
    })
    await app.shutdown()
    const worked = await strut(['queue:work', '--stop-when-empty', '--json'], {
      cwd: base,
      app: make,
    })
    expect(worked.code).toBe(0)
    expect(worked.json().data).toMatchObject({ reason: 'empty', processed: 3 })
    expect(readFileSync(join(base, 'out.txt'), 'utf8')).toBe('one\ntwo\n')
    const failed = await strut(['queue:failed', '--json'], { cwd: base, app: make })
    const records = failed.json().data as { id: string; job: string; error: { code: string } }[]
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ job: 'write-line', error: { code: 'asked_to_fail' } })
    expect(JSON.stringify(records)).not.toContain('payload')
    const id = records[0]?.id ?? ''
    const retried = await strut(['queue:retry', id, 'missing-id', '--json'], {
      cwd: base,
      app: make,
    })
    expect(retried.code).toBe(1)
    expect(retried.json().data).toEqual({ retried: [id], missing: ['missing-id'], refused: [] })
    const forgot = await strut(['queue:forget', id, '--json'], { cwd: base, app: make })
    expect(forgot.json().data).toEqual({ id, removed: false })
    expect(forgot.code).toBe(1)
  })

  it('queue:retry all skips a record that does not verify, reports it, and retries the rest', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(async () => {
      await WriteLine.dispatch({ line: 'fail' })
      await WriteLine.dispatch({ line: 'fail' })
    })
    await new DatabaseFailedJobStore({ connection: app.make(DatabaseConnectionToken) }).log({
      id: 'not-signed',
      connection: 'database',
      queue: 'default',
      job: 'write-line',
      payload: '{"job":"write-line"}',
      error: { name: 'Error', message: 'x' },
      failedAt: 1,
    })
    await app.shutdown()
    await strut(['queue:work', '--stop-when-empty'], { cwd: base, app: make })
    const retried = await strut(['queue:retry', 'all', '--json'], { cwd: base, app: make })
    expect(retried.code).toBe(1)
    const data = retried.json().data as {
      retried: string[]
      missing: string[]
      refused: { id: string; code: string }[]
    }
    expect(data.retried).toHaveLength(2)
    expect(data.refused).toEqual([{ id: 'not-signed', code: 'queue_payload_tampered' }])
    // The refused record stays where it was; the retried ones left the failed store.
    const failed = await strut(['queue:failed', '--json'], { cwd: base, app: make })
    expect((failed.json().data as { id: string }[]).map((record) => record.id)).toEqual([
      'not-signed',
    ])
  })

  it('queue:flush and queue:clear are guarded in production', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(() => WriteLine.dispatch({ line: 'waiting' }))
    await app.shutdown()
    const refused = await strut(['queue:clear', '--json'], {
      cwd: base,
      app: make,
      env: { APP_ENV: 'production' },
    })
    expect(refused.json().error?.code).toBe('production_guard')
    const cleared = await strut(['queue:clear', 'database', '--queue=default', '--json'], {
      cwd: base,
      app: make,
    })
    expect(cleared.json().data).toEqual({ connection: 'database', queue: 'default', deleted: 1 })
    const flushed = await strut(['queue:flush', '--hours=1', '--json'], { cwd: base, app: make })
    expect(flushed.json().data).toEqual({ deleted: 0 })
    const bad = await strut(['queue:flush', '--hours=soon', '--json'], { cwd: base, app: make })
    expect(bad.json().error?.code).toBe('invalid_flag')
  })

  it('queue:prune-batches and queue:prune-outbox keep recent rows', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(async () => {
      await Bus.batch([WriteLine.with({ line: 'b' })]).dispatch()
      await WriteLine.dispatch({ line: 'o' }, { viaOutbox: true })
    })
    await app.shutdown()
    const batches = await strut(['queue:prune-batches', '--json'], { cwd: base, app: make })
    expect(batches.json().data).toEqual({ deleted: 0 })
    const outbox = await strut(['queue:prune-outbox', '--hours=0', '--json'], {
      cwd: base,
      app: make,
    })
    expect(outbox.json().data).toEqual({ deleted: 0 })
    const worked = await strut(['queue:work', '--stop-when-empty', '--json'], {
      cwd: base,
      app: make,
    })
    expect(worked.json().data).toMatchObject({ reason: 'empty', processed: 2 })
    expect(readFileSync(join(base, 'out.txt'), 'utf8').split('\n').sort()).toEqual(['', 'b', 'o'])
  })

  it('queue:restart stops a running worker after its current job', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(() => WriteLine.dispatch({ line: 'before-restart' }))
    await app.shutdown()
    const restarted = await strut(['queue:restart', '--json'], { cwd: base, app: make })
    expect(restarted.code).toBe(0)
    // The restart time is older than a worker that starts now, so that worker keeps going.
    const worked = await strut(['queue:work', '--stop-when-empty', '--json'], {
      cwd: base,
      app: make,
    })
    expect(worked.json().data).toMatchObject({ reason: 'empty' })
  })

  it("queue:work reports a discovered app job whose timeout retryAfter can't hold (media-library#14)", async () => {
    const slowJob = `import { defineJob } from '${sourceUrl('queue/job.ts')}'
export const SlowRender = defineJob({ name: 'slow-render', timeout: 300, async handle(_data: unknown) {} })
`
    const { base, app } = await preparedApp({ 'app/jobs/slow-render.ts': slowJob })
    await app.shutdown()
    const logger = new MemoryLogger()
    const worked = await strut(['queue:work', '--stop-when-empty', '--json'], {
      cwd: base,
      app: () => {
        const built = buildApp(base, { env: sqliteEnv }).app
        built.container.value(LoggerToken, logger)
        return built
      },
    })
    expect(worked.code).toBe(0)
    const warnings = logger.entries.filter(
      (entry) => entry.fields?.['code'] === 'queue_timeout_not_below_retry_after',
    )
    // Only the app job that doesn't fit; write-line (60 s by default) fits the 90 s default.
    expect(warnings.map((entry) => entry.fields?.['job'])).toEqual(['slow-render'])
  })

  it('queue:work names an unknown connection with a suggestion', async () => {
    const { base, make, app } = await preparedApp()
    await app.shutdown()
    const result = await strut(['queue:work', 'databse', '--json'], { cwd: base, app: make })
    expect(result.code).toBe(3)
    expect(result.json().error?.code).toBe('queue_connection_unknown')
    expect(existsSync(join(base, 'out.txt'))).toBe(false)
  })

  it('a fresh app without the queue tables: every queue command names the fix and fails fast (G-03)', async () => {
    const base = appFolder({
      'app/jobs/write-line.ts': jobFile(),
      'database/.gitignore': '*.sqlite\n',
    })
    const make = () => buildApp(base, { env: sqliteEnv }).app
    const started = Date.now()
    // Before: the worker looped for ever on "no such table: jobs", even with --stop-when-empty.
    const worked = await strut(['queue:work', '--stop-when-empty', '--json'], {
      cwd: base,
      app: make,
    })
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(worked.code).toBe(3)
    const error = worked.json().error as { code?: string; detail?: string } | undefined
    expect(error?.code).toBe('queue_tables_missing')
    expect(JSON.stringify(error)).toContain('node strut queue:table, then node strut migrate')
    // Before: "Unexpected error: no such table: failed_jobs … report the bug".
    for (const argv of [
      ['queue:failed'],
      ['queue:forget', 'x'],
      ['queue:flush'],
      ['queue:retry', 'all'],
    ]) {
      const result = await strut([...argv, '--json'], { cwd: base, app: make })
      expect(result.code, argv.join(' ')).toBe(3)
      expect(result.json().error?.code, argv.join(' ')).toBe('queue_tables_missing')
    }
    const text = await strut(['queue:failed'], { cwd: base, app: make })
    expect(text.stdout + text.stderr).toContain('node strut queue:table, then node strut migrate')
    expect(text.stdout + text.stderr).not.toContain('report the bug')
  })

  it('queue:work --once processes one waiting job and exits; with an empty queue it exits at once (G-05)', async () => {
    const { base, make, app } = await preparedApp()
    await app.run(async () => {
      await WriteLine.dispatch({ line: 'first' })
      await WriteLine.dispatch({ line: 'second' })
    })
    await app.shutdown()
    const once = await strut(['queue:work', '--once', '--json'], { cwd: base, app: make })
    expect(once.code).toBe(0)
    expect(once.json().data).toMatchObject({ reason: 'max-jobs', processed: 1 })
    expect(readFileSync(join(base, 'out.txt'), 'utf8')).toBe('first\n')
    await strut(['queue:work', '--once'], { cwd: base, app: make })
    const empty = await strut(['queue:work', '--once', '--json'], { cwd: base, app: make })
    expect(empty.json().data).toMatchObject({ reason: 'empty', processed: 0 })
    const both = await strut(['queue:work', '--once', '--max-jobs=3', '--json'], {
      cwd: base,
      app: make,
    })
    expect(both.code).toBe(2)
    expect(both.json().error?.code).toBe('invalid_flag')
  })

  it('queue:work --max-time stops an idle worker on time (G-04)', async () => {
    const { base, make, app } = await preparedApp()
    await app.shutdown()
    const started = Date.now()
    // A 60-second idle sleep would overshoot by a minute; the limit cuts it short.
    const worked = await strut(['queue:work', '--max-time=1', '--sleep=60', '--json'], {
      cwd: base,
      app: make,
    })
    expect(worked.code).toBe(0)
    expect(worked.json().data).toMatchObject({ reason: 'max-time', processed: 0 })
    expect(Date.now() - started).toBeLessThan(20_000)
  })
})
