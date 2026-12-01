/**
 * A child process for the lock concurrency test: takes one named lock `ITERATIONS` times and, while
 * holding it, does a deliberately slow read-modify-write of a shared counter file. If two
 * processes ever held the lock at once, an update would be lost and the final count would be short.
 *
 * Settings come from the environment: `STORE` (`file` or `database`), `CACHE_DIR` (file),
 * `DB_URL` and `DB_DIALECT` (database), `COUNTER`, `ITERATIONS`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import type { CacheLockStore } from '../../../src/cache/contract.ts'
import { DatabaseCacheStore } from '../../../src/cache/database-store.ts'
import { FileCacheStore } from '../../../src/cache/file-store.ts'
import { CacheLock } from '../../../src/cache/lock.ts'
import { systemClock } from '../../../src/core/clock.ts'
import { Connection } from '../../../src/database/db/connection.ts'
import { mysqlDriver } from '../../../src/database/db/mysql-driver.ts'
import { pgDriver } from '../../../src/database/db/pg-driver.ts'
import { sqliteDriver } from '../../../src/database/db/sqlite-driver.ts'

const env = process.env
const iterations = Number(env['ITERATIONS'] ?? '10')
const counter = env['COUNTER'] ?? ''

function connect(): Connection {
  const url = env['DB_URL'] ?? ''
  switch (env['DB_DIALECT']) {
    case 'postgres':
      return new Connection(pgDriver({ connectionString: url }))
    case 'mysql':
    case 'mariadb':
      return new Connection(
        mysqlDriver(
          { uri: url },
          { dialect: env['DB_DIALECT'] === 'mariadb' ? 'mariadb' : 'mysql' },
        ),
      )
    default:
      return new Connection(sqliteDriver(url))
  }
}

const connection = env['STORE'] === 'database' ? connect() : undefined
const store: CacheLockStore =
  connection === undefined
    ? new FileCacheStore({
        directory: env['CACHE_DIR'] ?? '',
        clock: systemClock,
        // Generous: under a loaded gate a slow disk must not turn into cache_unavailable.
        lock: { timeoutMs: 120_000, staleMs: 120_000 },
      })
    : new DatabaseCacheStore({ connection, clock: systemClock })

try {
  for (let index = 0; index < iterations; index++) {
    const lock = new CacheLock(store, 'shared-job', 60).betweenAttempts(5)
    await lock.block(120, async () => {
      const current = Number(readFileSync(counter, 'utf8'))
      await new Promise((resolve) => setTimeout(resolve, 3))
      writeFileSync(counter, String(current + 1))
    })
  }
} finally {
  await connection?.close()
}
