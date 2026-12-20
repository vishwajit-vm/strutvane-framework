/**
 * A busy or briefly unreachable database is a 503 `service_unavailable` with `Retry-After`, on
 * every engine and driver, never a bare 500 (gate run 2026-12-05: a CRUD `DELETE` on PostgreSQL
 * answered 500 when a starved process hit the pool's connect timeout). Everything that is a bug
 * or a configuration mistake stays a 500. The real-engine proof is
 * `test/database/orm/resource-unavailable.test.ts`; this file pins the classification for every
 * driver's error shape, including the ones a test can't provoke on demand (a server restart, a
 * MySQL deadlock, a lost connection).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { HookError } from '../../src/core/hooks.ts'
import { UniqueViolationError } from '../../src/database/index.ts'
import { isTransientDatabaseError } from '../../src/database/transient-errors.ts'
import { Application } from '../../src/foundation/application.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'

/** An Error carrying driver fields, the way pg, mysql2, libSQL and Node's net module throw them. */
function driverError(message: string, fields: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), fields)
}

const TRANSIENT: readonly { readonly name: string; readonly error: () => unknown }[] = [
  // node-postgres client-side (message only)
  { name: 'pg-pool-timeout', error: () => driverError('timeout exceeded when trying to connect') },
  { name: 'pg-read-timeout', error: () => driverError('Query read timeout') },
  { name: 'pg-terminated', error: () => driverError('Connection terminated unexpectedly') },
  {
    name: 'pg-connect-timeout',
    error: () => driverError('Connection terminated due to connection timeout'),
  },
  {
    name: 'pg-not-queryable',
    error: () => driverError('Client has encountered a connection error and is not queryable'),
  },
  // PostgreSQL server SQLSTATEs
  {
    name: 'pg-statement-timeout',
    error: () => driverError('canceling statement due to statement timeout', { code: '57014' }),
  },
  {
    name: 'pg-lock-timeout',
    error: () => driverError('canceling statement due to lock timeout', { code: '55P03' }),
  },
  { name: 'pg-deadlock', error: () => driverError('deadlock detected', { code: '40P01' }) },
  {
    name: 'pg-serialization',
    error: () => driverError('could not serialize access', { code: '40001' }),
  },
  {
    name: 'pg-too-many-connections',
    error: () => driverError('sorry, too many clients already', { code: '53300' }),
  },
  {
    name: 'pg-admin-shutdown',
    error: () =>
      driverError('terminating connection due to administrator command', { code: '57P01' }),
  },
  {
    name: 'pg-starting-up',
    error: () => driverError('the database system is starting up', { code: '57P03' }),
  },
  {
    name: 'pg-connection-failure',
    error: () => driverError('connection failure', { code: '08006' }),
  },
  // MySQL / MariaDB (mysql2: errno + code)
  {
    name: 'mysql-deadlock',
    error: () => driverError('Deadlock found', { errno: 1213, code: 'ER_LOCK_DEADLOCK' }),
  },
  {
    name: 'mysql-lock-wait',
    error: () => driverError('Lock wait timeout exceeded', { errno: 1205 }),
  },
  { name: 'mysql-too-many', error: () => driverError('Too many connections', { errno: 1040 }) },
  {
    name: 'mysql-gone-away',
    error: () => driverError('MySQL server has gone away', { errno: 2006 }),
  },
  {
    name: 'mysql-lost',
    error: () => driverError('Connection lost', { code: 'PROTOCOL_CONNECTION_LOST' }),
  },
  {
    name: 'mysql-query-timeout',
    error: () => driverError('maximum statement execution time exceeded', { errno: 3024 }),
  },
  // SQLite (libSQL)
  { name: 'sqlite-busy', error: () => driverError('database is locked', { code: 'SQLITE_BUSY' }) },
  {
    name: 'sqlite-busy-extended',
    error: () => driverError('busy', { code: 'SQLITE_BUSY_TIMEOUT' }),
  },
  { name: 'sqlite-locked-message', error: () => driverError('SQLITE_BUSY: database is locked') },
  // Node's network layer
  {
    name: 'refused',
    error: () => driverError('connect ECONNREFUSED 127.0.0.1:5432', { code: 'ECONNREFUSED' }),
  },
  {
    name: 'refused-aggregate',
    error: () =>
      Object.assign(new AggregateError([driverError('connect ECONNREFUSED ::1:5432')], ''), {
        code: 'ECONNREFUSED',
      }),
  },
  { name: 'reset', error: () => driverError('read ECONNRESET', { code: 'ECONNRESET' }) },
  { name: 'timed-out', error: () => driverError('connect ETIMEDOUT', { code: 'ETIMEDOUT' }) },
  // Wrapped: in a hook error, and in a plain error's cause
  {
    name: 'hook-wrapped',
    error: () =>
      new HookError('resource.onWrite', 'audit', 'Hook failed', {
        cause: driverError('timeout exceeded when trying to connect'),
      }),
  },
  {
    name: 'cause-wrapped',
    error: () =>
      new Error('query failed', { cause: driverError('deadlock detected', { code: '40P01' }) }),
  },
]

const NOT_TRANSIENT: readonly { readonly name: string; readonly error: () => unknown }[] = [
  { name: 'plain-bug', error: () => new Error('handler bug') },
  { name: 'pg-syntax', error: () => driverError('syntax error at or near "x"', { code: '42601' }) },
  {
    name: 'pg-permission',
    error: () => driverError('permission denied for table customers', { code: '42501' }),
  },
  { name: 'pg-protocol', error: () => driverError('protocol violation', { code: '08P01' }) },
  {
    name: 'pg-failed-transaction',
    error: () => driverError('current transaction is aborted', { code: '25P02' }),
  },
  {
    name: 'mysql-syntax',
    error: () => driverError('You have an error in your SQL syntax', { errno: 1064 }),
  },
  {
    name: 'unknown-host',
    error: () => driverError('getaddrinfo ENOTFOUND db.invalid', { code: 'ENOTFOUND' }),
  },
  // A message that merely mentions a timeout is not the driver's own timeout.
  { name: 'lookalike', error: () => new Error('upstream said: Query read timeout, maybe') },
  {
    name: 'hook-own-failure',
    error: () => new HookError('resource.onWrite', 'audit', 'sink down'),
  },
  { name: 'not-an-error', error: () => 'timeout exceeded when trying to connect' },
]

describe('isTransientDatabaseError', () => {
  test.each(TRANSIENT)('$name is transient', ({ error }) => {
    expect(isTransientDatabaseError(error())).toBe(true)
  })
  test.each(NOT_TRANSIENT)('$name is not', ({ error }) => {
    expect(isTransientDatabaseError(error())).toBe(false)
  })
  test('null, undefined and a cause cycle are handled', () => {
    expect(isTransientDatabaseError(null)).toBe(false)
    expect(isTransientDatabaseError(undefined)).toBe(false)
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    Object.defineProperty(a, 'cause', { value: b })
    expect(isTransientDatabaseError(a)).toBe(false)
  })
  test('the cause chain is followed only so deep', () => {
    let error: Error = driverError('deadlock detected', { code: '40P01' })
    for (let depth = 0; depth < 10; depth++) error = new Error('wrapper', { cause: error })
    expect(isTransientDatabaseError(error)).toBe(false)
  })
})

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function app(): Application {
  const root = mkdtempSync(join(tmpdir(), 'sv-transient-'))
  roots.push(root)
  const routes = defineRoutes([
    ...[...TRANSIENT, ...NOT_TRANSIENT].map((item) =>
      Route.delete(`/${item.name}`, () => {
        throw item.error()
      }),
    ),
    // A unique violation keeps its own mapping (422), even though it is a database error.
    Route.delete('/unique', () => {
      throw new UniqueViolationError('customers', ['email'], {
        cause: driverError('duplicate key value', { code: '23505' }),
      })
    }),
  ])
  return Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, LOG_CHANNEL: 'null' },
  })
    .withRouting({ api: routes })
    .create()
}

describe('over HTTP', () => {
  const client = testClient(app()).withoutCsrf()

  test.each(TRANSIENT)('$name → 503 service_unavailable with Retry-After', async (item) => {
    const response = await client.deleteJson(`/api/${item.name}`)
    response.assertProblem(503, 'service_unavailable')
    expect(response.headers.get('retry-after')).toBe('2')
    // The driver's text, codes and addresses stay in the server log. (`instance` is the path,
    // which here is the case's own name.)
    const { instance: _path, ...body } = response.json as Record<string, unknown>
    expect(JSON.stringify(body)).not.toMatch(
      /timeout exceeded|Query read|terminated|deadlock|ECONN|ETIMEDOUT|SQLITE|Lock wait|57014|40P01|127\.0\.0\.1/i,
    )
  })

  test.each(NOT_TRANSIENT.filter((item) => item.name !== 'not-an-error'))(
    '$name stays a 500 internal_error',
    async (item) => {
      const response = await client.deleteJson(`/api/${item.name}`)
      response.assertProblem(500, 'internal_error')
      expect(response.headers.get('retry-after')).toBeNull()
    },
  )

  test('a unique violation is still a 422 on the field', async () => {
    ;(await client.deleteJson('/api/unique'))
      .assertProblem(422, 'validation_failed')
      .assertJsonPath('issues.0.path', ['email'])
  })
})
