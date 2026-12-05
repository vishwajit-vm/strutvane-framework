/**
 * Two processes never hold one lock: four child processes each take the same lock repeatedly and,
 * while holding it, do a slow read-modify-write of a shared counter file. A lost update (a short
 * final count) would mean two holders at once. Runs on the file store (one machine) and on the
 * database store on PostgreSQL, MySQL and MariaDB (every server).
 */
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Connection } from '../../src/database/db/connection.ts'
import { connectMysqlFamily } from '../../src/database/db/mysql-driver.ts'
import { pgDriver } from '../../src/database/db/pg-driver.ts'
import { serverDatabase, skipReason } from '../helpers/server-database.ts'
import { createCacheTables, tempFolder } from './support.ts'

const run = promisify(execFile)
const WORKER = join(import.meta.dirname, 'fixtures', 'lock-worker.ts')
const PROCESSES = 4
const ITERATIONS = 8

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function race(env: Record<string, string>): Promise<number> {
  const folder = tempFolder('strut-lock-race-')
  cleanups.push(() => folder.cleanup())
  const counter = join(folder.path, 'counter.txt')
  writeFileSync(counter, '0')
  await Promise.all(
    Array.from({ length: PROCESSES }, () =>
      run(process.execPath, [WORKER], {
        env: {
          ...process.env,
          ...env,
          CACHE_DIR: join(folder.path, 'cache'),
          COUNTER: counter,
          ITERATIONS: String(ITERATIONS),
        },
        timeout: 600_000,
      }),
    ),
  )
  return Number(readFileSync(counter, 'utf8'))
}

describe('locks across processes', () => {
  it('the file store never lets two processes hold one lock', async () => {
    expect(await race({ STORE: 'file' })).toBe(PROCESSES * ITERATIONS)
  }, 600_000)

  for (const engine of ['postgres', 'mysql', 'mariadb'] as const) {
    const skipped = skipReason(engine)
    it.skipIf(skipped !== undefined)(
      `the database store on ${engine}${skipped === undefined ? '' : ` (skipped: ${skipped})`} never lets two processes hold one lock`,
      async () => {
        const db = await serverDatabase(engine)
        cleanups.push(() => db.drop())
        const connection =
          engine === 'postgres'
            ? new Connection(pgDriver({ connectionString: db.url }))
            : new Connection(await connectMysqlFamily({ uri: db.url }))
        try {
          await createCacheTables(connection)
        } finally {
          await connection.close()
        }
        expect(await race({ STORE: 'database', DB_URL: db.url, DB_DIALECT: engine })).toBe(
          PROCESSES * ITERATIONS,
        )
      },
      600_000,
    )
  }
})
