/**
 * `node strut schedule:*` in real processes, loading a real app (`bootstrap/app.ts` +
 * `routes/console.ts`):
 *
 * - two `schedule:run` processes started together never both run an `onOneServer` task in the
 *   same minute, on SQLite (always) and on the MySQL / PostgreSQL servers when Docker runs them;
 * - a `command()` task starts the real `node strut` in a child process;
 * - `schedule:work` stops on SIGTERM: idle at once, and mid-task only after the task finished
 *   (POSIX only: Windows has no SIGTERM delivery, `kill()` ends the process outright; the same
 *   path is covered in-process through the injected stop signal in schedule.test.ts).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Connection } from '../../src/database/db/connection.ts'
import { mysqlDriver } from '../../src/database/db/mysql-driver.ts'
import { pgDriver } from '../../src/database/db/pg-driver.ts'
import { sqliteDriver } from '../../src/database/db/sqlite-driver.ts'
import { createScheduleLocksTable } from '../../src/schedule/locks.ts'
import { type ServerDatabase, serverDatabase, skipReason } from '../helpers/server-database.ts'
import { appFolder, cleanupFolders, ROOT, sourceUrl, testEnv, writeFiles } from './helpers.ts'

afterEach(cleanupFolders)

const databases: ServerDatabase[] = []
afterEach(async () => {
  for (const db of databases.splice(0)) await db.drop()
})

interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function strutProcess(
  base: string,
  args: readonly string[],
  env: Record<string, string>,
): {
  child: ChildProcess
  output: () => string
  done: Promise<RunResult>
} {
  const child = spawn(process.execPath, [join(ROOT, 'src', 'console', 'bin.ts'), ...args], {
    cwd: base,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const done = new Promise<RunResult>((resolve) =>
    child.once('exit', (code) => resolve({ code, stdout, stderr })),
  )
  return { child, output: () => stdout + stderr, done }
}

/** A real app whose schedule appends to files in its folder. */
function scheduledApp(env: Record<string, string>, schedule: string): string {
  const base = appFolder()
  writeFiles(base, {
    'database/.gitignore': '*.sqlite\n',
    '.env': `${Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    'bootstrap/app.ts': `import { dirname } from 'node:path'
import { Application } from '${sourceUrl('foundation/application.ts')}'
import { defineConfig } from '${sourceUrl('foundation/config.ts')}'
import schedule from '../routes/console.ts'

const app = defineConfig((env) => ({
  name: 'Scheduled',
  env: env.string('APP_ENV', 'production'),
  debug: false,
  url: 'http://localhost',
  key: env.string('APP_KEY'),
}))

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig({ app })
  .withSchedule(schedule)
  .create()
`,
    'routes/console.ts': `import { appendFileSync, writeFileSync } from 'node:fs'
import { EOL } from 'node:os'
import { join } from 'node:path'
import { defineSchedule } from '${sourceUrl('schedule/schedule.ts')}'

const base = ${JSON.stringify(base)}
export default defineSchedule((schedule) => {
${schedule}
})
`,
  })
  return base
}

interface Engine {
  readonly name: string
  readonly skipped: string | undefined
  /** The app's DB env, and a connection to create the lock table. */
  prepare(base: string): Promise<{ env: Record<string, string>; connection: Connection }>
}

const ENGINES: readonly Engine[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    prepare: async (base) => ({
      env: { DB_CONNECTION: 'sqlite' },
      connection: new Connection(sqliteDriver(join(base, 'database', 'database.sqlite'))),
    }),
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    prepare: async () => {
      const db = await serverDatabase('postgres')
      databases.push(db)
      return {
        // The test server's only role is the `postgres` superuser, which production refuses
        // since 0.2 (CONSISTENCY #132; refused and accepted in test/database/connection-safety).
        // This suite is about two schedulers sharing locks, so it takes the documented opt-out.
        env: { DB_CONNECTION: 'pgsql', DB_URL: db.url, DB_UNSAFE_PRIVILEGED_ROLE: 'true' },
        connection: new Connection(pgDriver({ connectionString: db.url })),
      }
    },
  },
  {
    name: 'mysql',
    skipped: skipReason('mysql'),
    prepare: async () => {
      const db = await serverDatabase('mysql')
      databases.push(db)
      return {
        env: { DB_CONNECTION: 'mysql', DB_URL: db.url },
        connection: new Connection(mysqlDriver({ uri: db.url })),
      }
    },
  },
]

/**
 * The `--json` envelope: the last JSON document on stdout. The app's default logger (core's,
 * until ADR-0022's channels land) writes JSON lines to stdout before it.
 */
function envelope(stdout: string): Envelope {
  const lines = stdout.split(/\r?\n/)
  const start = lines.lastIndexOf('{')
  if (start < 0) throw new Error(`No JSON envelope in: ${stdout}`)
  return JSON.parse(lines.slice(start).join('\n')) as Envelope
}

interface Envelope {
  readonly data?: {
    readonly minute: string
    readonly results: readonly {
      readonly task: string
      readonly status: string
      readonly reason?: string
    }[]
  }
}

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `two schedule:run processes on ${engine.name}${engine.skipped ? ` (skipped: ${engine.skipped})` : ''}`,
    () => {
      it('run an onOneServer task once per minute between them', async () => {
        const appEnv = { ...testEnv, APP_ENV: 'production' }
        const app = scheduledApp(
          appEnv,
          `  schedule.call('report', () => appendFileSync(join(base, 'report.txt'), process.pid + EOL)).onOneServer()
  schedule.call('everyone', () => appendFileSync(join(base, 'everyone.txt'), process.pid + EOL))`,
        )
        const { env: dbEnv, connection } = await engine.prepare(app)
        try {
          await createScheduleLocksTable(connection)
        } finally {
          await connection.close()
        }
        // The process environment wins over .env, as in production.
        const env = { ...appEnv, ...dbEnv }
        const minutes = new Map<string, number>()
        let processes = 0
        for (let round = 0; round < 2; round++) {
          const runs = [0, 1].map(() => strutProcess(app, ['schedule:run', '--json'], env))
          const results = await Promise.all(runs.map((run) => run.done))
          for (const result of results) {
            expect(result.code, result.stderr).toBe(0)
            const parsed = envelope(result.stdout)
            const data = parsed.data
            if (data === undefined) throw new Error(result.stdout)
            processes++
            const report = data.results.find((r) => r.task === 'call report')
            const everyone = data.results.find((r) => r.task === 'call everyone')
            expect(everyone?.status).toBe('success')
            if (report?.status === 'success')
              minutes.set(data.minute, (minutes.get(data.minute) ?? 0) + 1)
            else {
              expect(report).toMatchObject({ status: 'skipped', reason: 'other_server' })
              minutes.set(data.minute, minutes.get(data.minute) ?? 0)
            }
          }
        }
        expect(processes).toBe(4)
        // Every minute any process saw: exactly one of them ran the task.
        for (const [minute, count] of minutes) expect(count, minute).toBe(1)
        const reportLines = readFileSync(join(app, 'report.txt'), 'utf8').trim().split('\n')
        expect(reportLines).toHaveLength(minutes.size)
        expect(readFileSync(join(app, 'everyone.txt'), 'utf8').trim().split('\n')).toHaveLength(4)
      }, 240_000)
    },
  )
}

describe('command() tasks start the real node strut', () => {
  it('runs a built-in command in a child process', async () => {
    const env = { ...testEnv, DB_CONNECTION: 'sqlite' }
    const app = scheduledApp(
      env,
      `  schedule.command('about', ['--json']).name('about')
  schedule.command('no:such-command').name('missing')`,
    )
    const run = strutProcess(app, ['schedule:run', '--json'], env)
    const result = await run.done
    const data = envelope(result.stdout).data
    expect(data?.results.map((r) => [r.task, r.status])).toEqual([
      ['node strut about --json', 'success'],
      ['node strut no:such-command', 'failed'],
    ])
    expect(result.code).toBe(1)
  }, 180_000)
})

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

describe.skipIf(process.platform === 'win32')('schedule:work and SIGTERM (POSIX)', () => {
  it('stops at once when idle', async () => {
    const env = { ...testEnv }
    const app = scheduledApp(env, `  schedule.call('rare', () => undefined).yearly()`)
    const run = strutProcess(app, ['schedule:work'], env)
    await waitFor(() => run.output().includes('every minute'), 60_000)
    run.child.kill('SIGTERM')
    const result = await run.done
    expect(result.code, run.output()).toBe(0)
    expect(result.stdout).toContain('Scheduler stopped after 0 minute(s).')
  }, 90_000)

  it('lets a running task finish before it exits', async () => {
    const env = { ...testEnv }
    const app = scheduledApp(
      env,
      `  schedule.call('slow', async () => {
    writeFileSync(join(base, 'started'), '')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    writeFileSync(join(base, 'finished'), '')
  })`,
    )
    const run = strutProcess(app, ['schedule:work'], env)
    // The first tick is at the next minute boundary.
    await waitFor(() => existsSync(join(app, 'started')), 90_000)
    run.child.kill('SIGTERM')
    const result = await run.done
    expect(result.code, run.output()).toBe(0)
    expect(existsSync(join(app, 'finished'))).toBe(true)
  }, 150_000)
})
