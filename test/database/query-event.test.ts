/**
 * RFC-0042 O1: every query event carries when the statement was sent (`startedAt`, epoch ms on
 * the same monotonic clock as `durationMs`) and which connection ran it (`connection`, the
 * configured name). observability and the inspector read both instead of guessing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { createApp } from '../../src/core/application.ts'
import { createContainer } from '../../src/core/container.ts'
import { ClockToken } from '../../src/core/tokens.ts'
import { databaseSettings, openDatabase, openDatabaseLazily } from '../../src/database/config.ts'
import {
  Connection,
  type QueryEvent,
  sql,
  sqliteDriver,
  UNNAMED_CONNECTION,
} from '../../src/database/index.ts'
import { bindDatabase, DatabaseConnectionToken } from '../../src/foundation/database.ts'
import { DatabaseManager } from '../../src/foundation/database-connections.ts'
import { openAppConnection } from '../../src/foundation/database-safety.ts'

const ROOT = mkdtempSync(join(tmpdir(), 'sv-query-event-'))
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

/** Epoch ms on the clock the events use (not Date.now(), which may be adjusted meanwhile). */
const monotonicNow = (): number => performance.timeOrigin + performance.now()

/** Run `SELECT 1` on `connection` and return the one event it reported. */
async function eventOf(connection: Connection): Promise<QueryEvent> {
  const events: QueryEvent[] = []
  const stop = connection.onQuery((event) => events.push(event))
  try {
    await connection.run(sql`SELECT 1 AS one`)
  } finally {
    stop()
  }
  const [event] = events
  if (event === undefined || events.length !== 1)
    throw new Error(`expected one event, got ${events.length}`)
  return event
}

describe('QueryEvent.startedAt', () => {
  test('is the send time: start and end fall inside the observed window', async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      const before = monotonicNow()
      const event = await eventOf(connection)
      const after = monotonicNow()
      expect(event.startedAt).toBeGreaterThanOrEqual(before)
      expect(event.startedAt + event.durationMs).toBeLessThanOrEqual(after)
      expect(event.durationMs).toBeGreaterThanOrEqual(0)
      // Epoch milliseconds, not a monotonic offset: within a minute of the wall clock.
      expect(Math.abs(event.startedAt - Date.now())).toBeLessThan(60_000)
    } finally {
      await connection.close()
    }
  })

  test('never follows a fake ClockToken bound in the application', async () => {
    const fakeNow = Date.UTC(2001, 0, 1)
    const app = createApp({ config: {}, clock: { now: () => fakeNow } })
    await app.boot()
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      expect(app.container.make(ClockToken).now()).toBe(fakeNow)
      const before = monotonicNow()
      const event = await eventOf(connection)
      expect(event.startedAt).toBeGreaterThanOrEqual(before)
      expect(event.startedAt).not.toBe(fakeNow)
    } finally {
      await connection.close()
      await app.shutdown()
    }
  })
})

describe('QueryEvent.connection', () => {
  test(`a hand-built connection without a name reports "${UNNAMED_CONNECTION}", never "default"`, async () => {
    const connection = new Connection(sqliteDriver(':memory:'))
    try {
      expect(connection.name).toBe('unnamed')
      expect((await eventOf(connection)).connection).toBe('unnamed')
    } finally {
      await connection.close()
    }
  })

  test('a hand-built connection reports the name it was given', async () => {
    const connection = new Connection(sqliteDriver(':memory:'), { name: 'scratch' })
    try {
      expect((await eventOf(connection)).connection).toBe('scratch')
    } finally {
      await connection.close()
    }
  })

  test.each([[''], [' reports'], ['reports\n']])(
    'refuses the name %j when the connection is built',
    (name) => {
      expect(() => new Connection(sqliteDriver(':memory:'), { name })).toThrow(
        /non-empty string without surrounding spaces/,
      )
    },
  )

  test('the app connection is "default" and each configured connection reports its own name', async () => {
    const container = createContainer()
    bindDatabase(container, {
      basePath: ROOT,
      env: () => ({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }),
    })
    const main = container.make(DatabaseConnectionToken)
    const manager = new DatabaseManager({
      basePath: ROOT,
      environment: 'local',
      env: () => ({
        DB_REPORTS_DATABASE: join(ROOT, 'reports.sqlite'),
        DB_ARCHIVE_DATABASE: join(ROOT, 'archive.sqlite'),
      }),
      connections: () => ({ reports: { driver: 'sqlite' }, archive: { driver: 'sqlite' } }),
      defaultConnection: () => main,
    })
    try {
      expect((await eventOf(main)).connection).toBe('default')
      expect((await eventOf(manager.connection('reports'))).connection).toBe('reports')
      expect((await eventOf(manager.connection('archive'))).connection).toBe('archive')
    } finally {
      await manager.close()
      await main.close()
    }
  })

  test('openDatabase, openDatabaseLazily and openAppConnection pass the name on', async () => {
    const settings = databaseSettings({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, ROOT)
    const opened = [
      await openDatabase(settings, { name: 'migrations' }),
      openDatabaseLazily(settings, { name: 'lazy' }),
      openAppConnection(settings, { name: 'app', tenantColumn: () => undefined, warn: () => {} }),
      await openDatabase(settings),
    ]
    try {
      expect(opened.map((connection) => connection.name)).toEqual([
        'migrations',
        'lazy',
        'app',
        UNNAMED_CONNECTION,
      ])
      for (const connection of opened)
        expect((await eventOf(connection)).connection).toBe(connection.name)
    } finally {
      await Promise.all(opened.map((connection) => connection.close()))
    }
  })
})
