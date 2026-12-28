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
  driverCode,
  MAX_DETAIL_LENGTH,
  redactDetail,
  secretForms,
  stripUrlCredentials,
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
  database: engine === 'sqlite' ? '' : 'crm',
  databaseKeys: 'DB_DATABASE',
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
      'missing database (its own code since framework#64)',
      driverError('database "crm" does not exist', { code: '3D000' }),
      'database_missing',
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
    const withPassword = 'bad url mysql://root:hunter22@h:3306/db' // trufflehog:ignore
    expect(redactDetail(withPassword, [])).toBe('bad url mysql://[redacted]@h:3306/db')
    expect(redactDetail('at postgres://only-user@h/db', [])).toBe('at postgres://[redacted]@h/db')
    expect(redactDetail("host=h password='a b' user=u", [])).toBe(
      'host=h password=[redacted] user=u',
    )
    // Up to the next space: the rest of a `;`-separated string goes with it (fail closed).
    expect(redactDetail('pwd=xyz;Server=h end', [])).toBe('pwd=[redacted] end')
    // An unencoded `@` or `/` in a password: everything up to the last `@` goes.
    const unencoded = 'at mysql://root:p@ss/w@rd@db:3306/x now' // trufflehog:ignore
    expect(redactDetail(unencoded, [])).toBe('at mysql://[redacted]@db:3306/x now')
  })

  test('every spelling of a configured secret is caught (review L-2)', () => {
    for (const secret of ['p*ss', "p'ss", 'p(a)ss!~', 'p@ss', 'pä ss']) {
      const forms = secretForms(secret)
      const url = new URL('postgres://u@h/db')
      url.password = secret
      const spellings = [
        secret,
        encodeURIComponent(secret),
        // RFC 3986's strict form: !'()*~ escaped too.
        encodeURIComponent(secret).replace(
          /[!'()*~]/g,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        ),
        url.password,
        url.toString(),
      ]
      for (const spelling of spellings) {
        expect(
          redactDetail(`x ${spelling} y`, [secret]),
          `${secret} as ${spelling}`,
        ).toBeUndefined()
        // Hex escapes in either case.
        const lower = spelling.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())
        const upper = spelling.replace(/%[0-9a-f]{2}/g, (hex) => hex.toUpperCase())
        for (const variant of [lower, upper])
          expect(
            redactDetail(`x ${variant} y`, [secret]),
            `${secret} as ${variant}`,
          ).toBeUndefined()
      }
      expect(forms).toContain(url.password)
    }
    // An escape the driver chose differently (%61 for "a") is caught on the decoded text.
    expect(redactDetail('login p%61ss refused', ['pass'])).toBeUndefined()
    // Text that isn't valid percent-encoding is still checked as it is.
    expect(redactDetail('bad %zz pass', ['pass'])).toBeUndefined()
    expect(redactDetail('bad %zz text', ['pass'])).toBe('bad %zz text')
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

  test('a withheld message keeps only the driver code, and says so neutrally (review L-1)', () => {
    const leaky = driverError(`could not connect with ${URL_SECRET}`, { code: 'ECONNREFUSED' })
    const error = connectionError(leaky, target('pgsql'))
    expect(error?.detail).toBe('ECONNREFUSED (driver message not shown)')
    expect(JSON.stringify(toFailure(error))).not.toContain(PASSWORD)
    const sqlite = connectionError(
      driverError(`cannot open ${PASSWORD}`, { code: 'ERR_SQLITE_ERROR', errcode: 14 }),
      target('sqlite'),
    )
    expect(sqlite?.detail).toBe('SQLite code 14 (driver message not shown)')
    // A code that isn't a plain identifier is not shown either.
    expect(driverCode(driverError('x', { code: `a ${PASSWORD}` }))).toBe('no code')
  })

  test('a refused login shows only the driver code, never its text (review L-1)', () => {
    for (const [engine, driver, shown] of [
      [
        'pgsql',
        driverError('password authentication failed for user "a"', { code: '28P01' }),
        '28P01',
      ],
      ['pgsql', driverError('role "x" does not exist', { code: '28000' }), '28000'],
      [
        'mysql',
        driverError("Access denied for user 'a'@'h' (using password: YES)", {
          errno: 1045,
          code: 'ER_ACCESS_DENIED_ERROR',
        }),
        'ER_ACCESS_DENIED_ERROR (errno 1045)',
      ],
      [
        'mariadb',
        driverError("Access denied for user 'root'@'localhost'", { errno: 1698 }),
        'errno 1698',
      ],
    ] as const) {
      const error = connectionError(driver, target(engine))
      expect(error?.code).toBe('database_login_failed')
      expect(error?.detail).toBe(`${shown} (driver message not shown)`)
      expect(error?.message).not.toContain(driver.message)
    }
  })

  test('the thrown error holds no secret in any field, and no driver error (review L-3)', () => {
    const inner = Object.assign(new Error(`connect ECONNREFUSED via ${URL_SECRET}`), {
      code: 'ECONNREFUSED',
      connectionString: URL_SECRET,
    })
    const drivers = [
      Object.assign(new AggregateError([inner], ''), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('Connection terminated unexpectedly', { cause: inner }), {
        detail: URL_SECRET,
      }),
      Object.assign(new Error('password authentication failed'), {
        code: '28P01',
        where: URL_SECRET,
      }),
    ]
    for (const driver of drivers) {
      const error = connectionError(driver, target('pgsql'))
      if (error === undefined) throw new Error(`not mapped: ${driver.message}`)
      expect(error.cause).toBeUndefined()
      const fields = Object.getOwnPropertyNames(error).map((name) =>
        String((error as unknown as Record<string, unknown>)[name]),
      )
      const all = [
        ...fields,
        error.message,
        error.stack ?? '',
        JSON.stringify(toFailure(error)),
      ].join('\n')
      for (const form of secretForms(PASSWORD)) expect(all).not.toContain(form)
      expect(all).not.toContain('db.internal:5432/crm')
    }
  })
})

describe('redactDetail: bounded work on any text (re-review of 7847ffe)', () => {
  /** Milliseconds `run` takes. */
  const timed = (run: () => unknown): number => {
    const start = performance.now()
    run()
    return performance.now() - start
  }
  // A quadratic scan took seconds on these 100 KB texts (3.7 s and about 20 s); a linear one
  // takes a few milliseconds. The bound is generous so a loaded machine doesn't flake.
  const BOUND_MS = 250

  test('removing URL credentials is linear: 100 KB of "a://", of letters, and of mixed runs', () => {
    const hostile = [
      'a://'.repeat(25_000),
      'a'.repeat(100_000),
      'a:// '.repeat(20_000),
      `${'a://'.repeat(10)}@ `.repeat(4_000),
      `x${'.'.repeat(100_000)}://`,
    ]
    for (const text of hostile)
      expect(timed(() => stripUrlCredentials(text))).toBeLessThan(BOUND_MS)
  })

  test('the linear scan removes exactly what the URL-credentials pattern did', () => {
    const cases: readonly [string, string][] = [
      ['at mysql://root:p@ss@db:3306/x', 'at mysql://[redacted]@db:3306/x'], // trufflehog:ignore
      [
        'a postgres://u:p@h/db and mysql://x:y@z/w', // trufflehog:ignore
        'a postgres://[redacted]@h/db and mysql://[redacted]@z/w',
      ],
      ['1abc://u:p@h', '1abc://[redacted]@h'], // trufflehog:ignore
      ['foo_bar://u@h', 'foo_bar://[redacted]@h'],
      ['a.b+c-d://u@h', 'a.b+c-d://[redacted]@h'],
      ['x://a://b@c', 'x://[redacted]@c'], // trufflehog:ignore
      ['m://u:p@h @x', 'm://[redacted]@h @x'], // trufflehog:ignore
      ['p://u@h://v@w x://y', 'p://[redacted]@w x://y'], // trufflehog:ignore
      ['no creds http://host/x', 'no creds http://host/x'],
      ['://u@h', '://u@h'],
      ['9://u@h', '9://u@h'],
      ['', ''],
    ]
    for (const [text, expected] of cases) expect(stripUrlCredentials(text)).toBe(expected)
  })

  test('a driver text over the limit is not shown at all, never cut and then checked', () => {
    const atLimit = `x${' '.repeat(MAX_DETAIL_LENGTH - 2)}y`
    expect(redactDetail(atLimit, [])).toBe(atLimit)
    expect(redactDetail(`${atLimit}z`, [])).toBeUndefined()
    // A secret just past the limit: a cut-then-check would have shown the text before it.
    const long = `${'n'.repeat(MAX_DETAIL_LENGTH)} ${PASSWORD}`
    expect(redactDetail(long, [])).toBeUndefined()
    const error = connectionError(driverError(long, { code: 'ECONNREFUSED' }), target('pgsql'))
    expect(error?.detail).toBe('ECONNREFUSED (driver message not shown)')
    expect(error?.message).not.toContain('nnnn')
    // And hostile text over the limit costs nothing.
    expect(timed(() => redactDetail('a://'.repeat(25_000), [PASSWORD]))).toBeLessThan(BOUND_MS)
  })

  test('a secret encodeURIComponent refuses (a lone surrogate) is still caught, never a throw', () => {
    const lone = 'p\uD800w'
    expect(() => secretForms(lone)).not.toThrow()
    expect(secretForms(lone)).toContain(lone)
    expect(redactDetail(`password authentication failed: ${lone}`, [lone])).toBeUndefined()
    expect(redactDetail('connect ECONNREFUSED 127.0.0.1:5432', [lone])).toBe(
      'connect ECONNREFUSED 127.0.0.1:5432',
    )
    const error = connectionError(refused(5432), target('pgsql', { secrets: [lone] }))
    expect(error?.code).toBe('database_unreachable')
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
      'The MySQL server at 127.0.0.1:5432 refused the login for user "crm_app": errno 1045 (driver message not shown)',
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

  test('a user or path that is not valid percent-encoding is shown as written (review I-3)', () => {
    const odd = build({ DB_CONNECTION: 'pgsql', DB_URL: 'postgres://us%zzer:pw-odd@h:5432/d%zzb' }) // trufflehog:ignore
    expect(odd.username).toBe('us%zzer')
    expect(odd.secrets).toContain('pw-odd')
  })

  test('SQLite: the file and DB_DATABASE', () => {
    const sqlite = build({ DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/x.sqlite' })
    expect(sqlite.engine).toBe('sqlite')
    expect(sqlite.where).toMatch(/database[\\/]x\.sqlite$/)
    expect(sqlite).toMatchObject({ username: '', keys: 'DB_DATABASE', loginKeys: 'DB_DATABASE' })
  })
})
