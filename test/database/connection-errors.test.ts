/**
 * `connection-errors.ts` (framework#60): which driver errors mean "the database could not be
 * reached" or "the login was refused", how the CLI renders them (code, exit 5, catalog message
 * and hint, `--json` data), and that no password, URL or connection string ever gets through.
 *
 * The driver errors here are built with the shapes the drivers really throw (node-postgres,
 * mysql2, node:sqlite; recorded against PostgreSQL 18, MySQL 8.4, MariaDB 11.4 and Node 24).
 * The same cases against real engines are in `test/runtime/database-connection-errors.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { databaseSettings, migrationSettings } from '../../src/database/config.ts'
import {
  type ConnectionEngine,
  type ConnectionTarget,
  connectionError,
  connectionFailure,
  DatabaseConnectionError,
  redactDetail,
} from '../../src/database/connection-errors.ts'
import { connectionTarget } from '../../src/runtime/schema-commands.ts'

const PASSWORD = 'pw-Zq81-unit' // trufflehog:ignore
const URL_SECRET = `postgres://crm_app:${PASSWORD}@db.internal:5432/crm` // trufflehog:ignore

const driverError = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields)

const target = (
  engine: ConnectionEngine,
  extra: Partial<ConnectionTarget> = {},
): ConnectionTarget => ({
  engine,
  where: engine === 'sqlite' ? '/srv/app/database/database.sqlite' : '127.0.0.1:5432',
  username: engine === 'sqlite' ? '' : 'crm_app',
  keys: engine === 'sqlite' ? 'DB_DATABASE' : 'DB_HOST / DB_PORT',
  loginKeys: engine === 'sqlite' ? 'DB_DATABASE' : 'DB_USERNAME / DB_PASSWORD',
  secrets: [PASSWORD, URL_SECRET],
  ...extra,
})

const refused = (port: number): Error =>
  driverError(`connect ECONNREFUSED 127.0.0.1:${port}`, { code: 'ECONNREFUSED', errno: -4078 })

describe('connectionFailure: which driver errors are which', () => {
  const cases: readonly [ConnectionEngine, string, Error, string | undefined][] = [
    ['pgsql', 'server down', refused(5432), 'database_unreachable'],
    [
      'pgsql',
      'wrong password',
      driverError('password authentication failed for user "crm_app"', { code: '28P01' }),
      'database_login_failed',
    ],
    [
      'pgsql',
      'no such role',
      driverError('role "nobody" does not exist', { code: '28000' }),
      'database_login_failed',
    ],
    [
      'pgsql',
      'no pg_hba entry',
      driverError('no pg_hba.conf entry for host "10.0.0.9"', { code: '28000' }),
      'database_login_failed',
    ],
    [
      'pgsql',
      'starting up',
      driverError('the database system is starting up', { code: '57P03' }),
      'database_unreachable',
    ],
    [
      'pgsql',
      'closed socket',
      new Error('Connection terminated unexpectedly'),
      'database_unreachable',
    ],
    ['pgsql', 'connect timeout', new Error('timeout expired'), 'database_unreachable'],
    [
      'pgsql',
      'unknown host',
      driverError('getaddrinfo ENOTFOUND db.nowhere', { code: 'ENOTFOUND' }),
      'database_unreachable',
    ],
    [
      'pgsql',
      'missing GRANT',
      driverError('permission denied for schema public', { code: '42501' }),
      undefined,
    ],
    [
      'pgsql',
      'missing database',
      driverError('database "crm" does not exist', { code: '3D000' }),
      undefined,
    ],
    ['pgsql', 'MySQL errno on PostgreSQL', driverError('x', { errno: 1045 }), undefined],
    ['mysql', 'server down', refused(3306), 'database_unreachable'],
    [
      'mysql',
      'wrong password',
      driverError("Access denied for user 'crm'@'172.18.0.1' (using password: YES)", {
        errno: 1045,
        code: 'ER_ACCESS_DENIED_ERROR',
      }),
      'database_login_failed',
    ],
    [
      'mariadb',
      'unix-socket account',
      driverError("Access denied for user 'root'@'localhost'", { errno: 1698 }),
      'database_login_failed',
    ],
    [
      'mariadb',
      'connection lost',
      driverError('Connection lost: The server closed the connection.', {
        code: 'PROTOCOL_CONNECTION_LOST',
      }),
      'database_unreachable',
    ],
    [
      'mysql',
      'rights on the database (1044)',
      driverError("Access denied for user 'crm'@'%' to database 'crm'", { errno: 1044 }),
      undefined,
    ],
    ['mysql', 'PostgreSQL SQLSTATE on MySQL', driverError('x', { code: '28P01' }), undefined],
    [
      'sqlite',
      'missing folder',
      driverError('unable to open database file', { code: 'ERR_SQLITE_ERROR', errcode: 14 }),
      'database_unreachable',
    ],
    [
      'sqlite',
      'path is a folder (CANTOPEN_ISDIR)',
      driverError('unable to open database file', { code: 'ERR_SQLITE_ERROR', errcode: 526 }),
      'database_unreachable',
    ],
    [
      'sqlite',
      'not a database',
      driverError('file is not a database', { code: 'ERR_SQLITE_ERROR', errcode: 26 }),
      'database_unreachable',
    ],
    [
      'sqlite',
      'read-only file',
      driverError('attempt to write a readonly database', { code: 'ERR_SQLITE_ERROR', errcode: 8 }),
      'database_unreachable',
    ],
    [
      'sqlite',
      'a constraint',
      driverError('UNIQUE constraint failed: users.email', {
        code: 'ERR_SQLITE_ERROR',
        errcode: 2067,
      }),
      undefined,
    ],
    ['sqlite', 'a socket code never means SQLite', refused(1), undefined],
    ['sqlite', 'a PostgreSQL login code', driverError('x', { code: '28P01' }), undefined],
  ]
  for (const [engine, name, error, expected] of cases)
    test(`${engine}: ${name} → ${expected ?? 'not a connection failure'}`, () => {
      expect(connectionFailure(error, engine)?.code).toBe(expected)
    })

  test('a wrapped driver error is found in the cause chain, a login over a socket error', () => {
    const login = driverError('password authentication failed for user "a"', { code: '28P01' })
    const wrapped = new Error('Query failed', { cause: new Error('pool', { cause: login }) })
    expect(connectionFailure(wrapped, 'pgsql')).toEqual({
      code: 'database_login_failed',
      driverError: login,
    })
    const both = Object.assign(new Error('outer', { cause: login }), { code: 'ECONNRESET' })
    expect(connectionFailure(both, 'pgsql')?.code).toBe('database_login_failed')
  })

  test('an AggregateError (a dual-stack "localhost") is looked into', () => {
    const aggregate = new AggregateError(
      [refused(5432), driverError('connect ECONNREFUSED ::1:5432', { code: 'ECONNREFUSED' })],
      '',
    )
    expect(connectionFailure(aggregate, 'pgsql')?.code).toBe('database_unreachable')
    const error = connectionError(aggregate, target('pgsql'))
    expect(error?.detail).toBe('connect ECONNREFUSED 127.0.0.1:5432')
  })

  test('cycles and deep chains end', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    Object.assign(a, { cause: b })
    expect(connectionFailure(a, 'pgsql')).toBeUndefined()
    let deep: Error = refused(1)
    for (let i = 0; i < 10; i++) deep = new Error(`w${i}`, { cause: deep })
    expect(connectionFailure(deep, 'pgsql')).toBeUndefined()
    expect(connectionFailure('ECONNREFUSED', 'pgsql')).toBeUndefined()
    expect(connectionFailure(undefined, 'mysql')).toBeUndefined()
  })
})

describe('redactDetail: no secret ever gets through', () => {
  test('credentials in any URL are removed', () => {
    expect(redactDetail('bad url mysql://root:hunter22@h:3306/db', [])).toBe(
      'bad url mysql://[redacted]@h:3306/db',
    )
    expect(redactDetail('at postgres://only-user@h/db', [])).toBe('at postgres://[redacted]@h/db')
    expect(redactDetail("host=h password='a b' user=u", [])).toBe(
      'host=h password=[redacted] user=u',
    )
    // Up to the next space: the rest of a `;`-separated string goes with it (fail closed).
    expect(redactDetail('pwd=xyz;Server=h end', [])).toBe('pwd=[redacted] end')
  })

  test('a configured secret anywhere (plain, URL-encoded or decoded) withholds the whole text', () => {
    const odd = 'p@ss w/rd' // trufflehog:ignore
    for (const text of [`login ${odd} refused`, `login ${encodeURIComponent(odd)} refused`])
      expect(redactDetail(text, [odd])).toBeUndefined()
    expect(redactDetail(`x ${odd} y`, [encodeURIComponent(odd)])).toBeUndefined()
    // Never cut out letter by letter: a short secret also withholds the text.
    expect(redactDetail('connect ECONNREFUSED', ['E'])).toBeUndefined()
    expect(redactDetail('connect ECONNREFUSED', ['', 'zz'])).toBe('connect ECONNREFUSED')
  })

  test('a withheld message keeps only the driver code, and drops the driver error as cause', () => {
    const leaky = driverError(`could not connect with ${URL_SECRET}`, { code: 'ECONNREFUSED' })
    const error = connectionError(leaky, target('pgsql'))
    expect(error?.detail).toBe(
      "ECONNREFUSED (the driver's message was withheld: it contained a secret)",
    )
    expect(error?.cause).toBeUndefined()
    expect(JSON.stringify(toFailure(error))).not.toContain(PASSWORD)
    const mysql = connectionError(
      driverError(`denied ${PASSWORD}`, { errno: 1045 }),
      target('mysql'),
    )
    expect(mysql?.detail).toMatch(/^errno 1045 /)
    const sqlite = connectionError(
      driverError(`cannot open ${PASSWORD}`, { code: 'ERR_SQLITE_ERROR', errcode: 14 }),
      target('sqlite'),
    )
    expect(sqlite?.detail).toMatch(/^SQLite code 14 /)
  })

  test('a clean message keeps the driver error as cause, for --verbose', () => {
    const clean = refused(5432)
    expect(connectionError(clean, target('pgsql'))?.cause).toBe(clean)
  })
})

describe('DatabaseConnectionError in the CLI', () => {
  /** Everything a run prints or returns: rendered text, hint, data, and the error's own message. */
  const everything = (error: DatabaseConnectionError): string => {
    const failure = toFailure(error)
    return JSON.stringify({
      ...renderMessages(failure),
      data: failure.data,
      params: failure.params,
      message: error.message,
      stack: error.stack,
    })
  }

  test('unreachable server: its code, exit 5, catalog message and hint, data for tools', () => {
    const error = connectionError(refused(5432), target('pgsql'))
    expect(error).toBeInstanceOf(DatabaseConnectionError)
    const failure = toFailure(error)
    expect(failure).toMatchObject({
      code: 'database_unreachable',
      exitCode: EXIT.DATABASE,
      unexpected: false,
    })
    expect(failure.data).toEqual({
      code: 'database_unreachable',
      engine: 'pgsql',
      where: '127.0.0.1:5432',
      keys: 'DB_HOST / DB_PORT',
    })
    expect(renderMessages(failure)).toEqual({
      message:
        'Could not reach the PostgreSQL server at 127.0.0.1:5432: connect ECONNREFUSED 127.0.0.1:5432',
      hint: 'Start the database server, or point DB_HOST / DB_PORT in .env at the one that runs, then run the command again.',
    })
  })

  test('refused login: the login keys and the user, never the password', () => {
    const error = connectionError(
      driverError("Access denied for user 'crm_app'@'172.18.0.1' (using password: YES)", {
        errno: 1045,
      }),
      target('mysql', { loginKeys: 'DB_MIGRATION_USERNAME / DB_MIGRATION_PASSWORD' }),
    )
    if (error === undefined) throw new Error('not mapped')
    const failure = toFailure(error)
    expect(failure).toMatchObject({ code: 'database_login_failed', exitCode: EXIT.DATABASE })
    expect(failure.data).toEqual({
      code: 'database_login_failed',
      engine: 'mysql',
      where: '127.0.0.1:5432',
      user: 'crm_app',
      keys: 'DB_MIGRATION_USERNAME / DB_MIGRATION_PASSWORD',
    })
    const { message, hint } = renderMessages(failure)
    expect(message).toBe(
      `The MySQL server at 127.0.0.1:5432 refused the login for user "crm_app": Access denied for user 'crm_app'@'172.18.0.1' (using password: YES)`,
    )
    expect(hint).toContain('DB_MIGRATION_USERNAME / DB_MIGRATION_PASSWORD in .env')
    expect(everything(error)).not.toContain(PASSWORD)
    expect(everything(error)).not.toMatch(/report the bug|Unexpected error/)
  })

  test('SQLite: its own wording (open the file, not start a server)', () => {
    const error = connectionError(
      driverError('unable to open database file', { code: 'ERR_SQLITE_ERROR', errcode: 14 }),
      target('sqlite'),
    )
    if (error === undefined) throw new Error('not mapped')
    const failure = toFailure(error)
    expect(failure).toMatchObject({
      code: 'database_unreachable',
      exitCode: EXIT.DATABASE,
      variant: 'sqlite',
    })
    const { message, hint } = renderMessages(failure)
    expect(message).toBe(
      'Could not open the SQLite database /srv/app/database/database.sqlite: unable to open database file',
    )
    expect(hint).toMatch(/^Check DB_DATABASE in \.env: its folder must exist/)
    expect(hint).not.toMatch(/server/)
    expect(failure.data).not.toHaveProperty('user')
  })

  test('a look-alike that is not the framework error is not trusted', () => {
    const fake = Object.assign(new Error('x'), {
      name: 'DatabaseConnectionError',
      code: 'database_unreachable',
    })
    expect(toFailure(fake)).toMatchObject({ code: 'internal_error' })
    const wrongCode = Object.assign(connectionError(refused(1), target('pgsql')) ?? new Error(), {
      code: 'other',
    })
    expect(toFailure(wrongCode).code).not.toBe('other')
    expect(connectionError(new Error('boom'), target('pgsql'))).toBeUndefined()
    const existing = connectionError(refused(1), target('pgsql'))
    expect(connectionError(existing, target('mysql'))).toBe(existing)
  })
})

describe('connectionTarget: where and which keys, from the settings the command used', () => {
  const root = process.cwd()
  const build = (env: Record<string, string>) => {
    const runtime = databaseSettings({ APP_ENV: 'local', ...env }, root)
    return connectionTarget(migrationSettings(runtime), runtime)
  }

  test('host and port keys, and the URL keys, never the URL or password itself', () => {
    const keys = build({
      DB_CONNECTION: 'pgsql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '5433',
      DB_USERNAME: 'app',
      DB_PASSWORD: PASSWORD,
    })
    expect(keys).toMatchObject({
      engine: 'pgsql',
      where: '127.0.0.1:5433',
      username: 'app',
      keys: 'DB_HOST / DB_PORT',
      loginKeys: 'DB_USERNAME / DB_PASSWORD',
    })
    expect(keys.secrets).toContain(PASSWORD)
    const url = build({ DB_CONNECTION: 'pgsql', DB_URL: URL_SECRET })
    expect(url).toMatchObject({
      where: 'db.internal:5432',
      username: 'crm_app',
      keys: 'DB_URL',
      loginKeys: 'DB_URL',
    })
    expect(url.secrets).toEqual(expect.arrayContaining([URL_SECRET, PASSWORD]))
    expect(JSON.stringify({ ...url, secrets: [] })).not.toContain(PASSWORD)
  })

  test('the migration keys when DB_MIGRATION_* is what signed in', () => {
    const owner = build({
      DB_CONNECTION: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_USERNAME: 'app',
      DB_PASSWORD: 'a1',
      DB_MIGRATION_USERNAME: 'owner',
      DB_MIGRATION_PASSWORD: PASSWORD,
    })
    expect(owner).toMatchObject({
      username: 'owner',
      keys: 'DB_HOST / DB_PORT',
      loginKeys: 'DB_MIGRATION_USERNAME / DB_MIGRATION_PASSWORD',
    })
    expect(owner.secrets).toEqual(expect.arrayContaining(['a1', PASSWORD]))
    const migrationUrl = build({
      DB_CONNECTION: 'pgsql',
      DB_HOST: '127.0.0.1',
      DB_MIGRATION_URL: URL_SECRET,
    })
    expect(migrationUrl).toMatchObject({
      where: 'db.internal:5432',
      keys: 'DB_MIGRATION_URL',
      loginKeys: 'DB_MIGRATION_URL',
    })
    expect(migrationUrl.secrets).toContain(PASSWORD)
  })

  test('SQLite: the file and DB_DATABASE', () => {
    const sqlite = build({ DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/x.sqlite' })
    expect(sqlite.engine).toBe('sqlite')
    expect(sqlite.where).toMatch(/database[\\/]x\.sqlite$/)
    expect(sqlite).toMatchObject({ username: '', keys: 'DB_DATABASE', loginKeys: 'DB_DATABASE' })
  })
})
