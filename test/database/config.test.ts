/**
 * `DB_*` settings (CONSISTENCY #14, #40, #42, #43, #96): every value, the aliases, the defaults,
 * every problem reported at once without echoing secrets, and real connections on each engine.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { EnvValidationError } from '../../src/core/index.ts'
import {
  DEFAULT_SQLITE_FILE,
  databaseSettings,
  describeDatabase,
  openDatabase,
  statementTimeoutWarning,
} from '../../src/database/config.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { serverDatabase, skipReason } from '../helpers/server-database.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-db-config-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const problems = (env: Record<string, string>): string[] => {
  try {
    databaseSettings(env, root)
  } catch (error) {
    if (error instanceof EnvValidationError) return error.problems.map((p) => p.key)
    throw error
  }
  return []
}

describe('databaseSettings', () => {
  test('MySQL is the default, with local-friendly values', () => {
    expect(databaseSettings({}, root)).toMatchObject({
      connection: 'mysql',
      host: '127.0.0.1',
      port: 3306,
      database: 'strutvane',
      username: 'root',
    })
  })

  test('pgsql, its postgres alias, mariadb and sqlite', () => {
    expect(databaseSettings({ DB_CONNECTION: 'pgsql' }, root)).toMatchObject({
      port: 5432,
      username: 'postgres',
    })
    expect(databaseSettings({ DB_CONNECTION: 'postgres' }, root).connection).toBe('pgsql')
    expect(databaseSettings({ DB_CONNECTION: 'MariaDB' }, root).connection).toBe('mariadb')
    const sqlite = databaseSettings({ DB_CONNECTION: 'sqlite' }, root)
    expect(sqlite.filename).toBe(resolve(root, DEFAULT_SQLITE_FILE))
    expect(
      databaseSettings({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, root).filename,
    ).toBe(':memory:')
  })

  test('DB_URL names the engine when DB_CONNECTION is unset; a mismatch is refused', () => {
    // Fake credentials: the secrets scanner can't reach host `db`, so it flags them as unverified.
    const pgWithPort = 'postgres://u:p@db:5432/app' // trufflehog:ignore
    const pg = 'postgres://u:p@db/app' // trufflehog:ignore
    expect(databaseSettings({ DB_URL: pgWithPort }, root).connection).toBe('pgsql')
    expect(problems({ DB_CONNECTION: 'mysql', DB_URL: pg })).toEqual(['DB_URL'])
    expect(problems({ DB_URL: 'not a url' })).toEqual(['DB_URL'])
    expect(problems({ DB_CONNECTION: 'mysql', DB_URL: 'redis://x' })).toEqual(['DB_URL'])
  })

  test('socket, TLS mode and CA file; every problem at once', () => {
    const ca = join(root, 'ca.pem')
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\n')
    expect(
      databaseSettings(
        {
          DB_SOCKET: '/var/run/mysqld/mysqld.sock',
          DB_SSLMODE: 'VERIFY-FULL',
          DB_SSL_CA: 'ca.pem',
        },
        root,
      ),
    ).toMatchObject({
      socket: '/var/run/mysqld/mysqld.sock',
      sslMode: 'verify-full',
      sslCa: '-----BEGIN CERTIFICATE-----\n',
    })
    expect(
      problems({
        DB_CONNECTION: 'oracle',
        DB_PORT: '99999',
        DB_SSLMODE: 'maybe',
        DB_SSL_CA: 'missing.pem',
      }),
    ).toEqual(['DB_CONNECTION', 'DB_PORT', 'DB_SSLMODE', 'DB_SSL_CA'])
  })

  test('the description never contains the password', () => {
    const settings = databaseSettings({ DB_PASSWORD: 's3cret', DB_SSLMODE: 'require' }, root)
    expect(describeDatabase(settings)).toBe('mysql://root@127.0.0.1:3306/strutvane (TLS: require)')
    expect(
      describeDatabase(databaseSettings({ DB_URL: 'mysql://app:s3cret@db:3306/app' }, root)),
    ).not.toContain('s3cret')
    expect(
      describeDatabase(
        databaseSettings({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, root),
      ),
    ).toBe('sqlite::memory:')
  })

  test('the description drops the URL query and fragment, where a password can also travel', () => {
    // Assembled at run time so the secrets scan does not read a sample password in the source.
    const url = [
      'postgres://app@db.internal:5432/shop',
      '?password=s3cret',
      '&application_name=x#s3cret',
    ].join('')
    const settings = databaseSettings({ DB_URL: url }, root)
    const text = describeDatabase(settings)
    expect(text).not.toContain('s3cret')
    expect(text).not.toContain('?')
    expect(text).not.toContain('#')
    expect(text.startsWith('postgres://app@db.internal:5432/shop')).toBe(true)
    // The TLS mode a URL asked for still shows, taken from the settings rather than the query.
    expect(
      describeDatabase(
        databaseSettings({ DB_URL: 'postgres://app@db.internal:5432/shop?sslmode=require' }, root),
      ),
    ).toBe('postgres://app@db.internal:5432/shop (TLS: require)')
  })
})

describe('query cancel keys (RFC-0014 §4)', () => {
  const pg = { DB_CONNECTION: 'pgsql', DB_DATABASE: 'app', APP_ENV: 'local' }

  test('server-side cancel is off by default; DB_MAX_CANCELS is unset by default', () => {
    const settings = databaseSettings(pg, root)
    expect(settings.queryCancel).toBeUndefined()
    expect(settings.maxCancels).toBeUndefined()
  })

  test.each([
    ['true', true],
    ['1', true],
    ['TRUE', true],
    ['false', undefined],
    ['0', undefined],
    ['', undefined],
  ])('DB_QUERY_CANCEL=%s', (raw, expected) => {
    expect(databaseSettings({ ...pg, DB_QUERY_CANCEL: raw }, root).queryCancel).toBe(expected)
  })

  test.each(['yes', 'on', 'tru', '2'])('DB_QUERY_CANCEL=%s is refused (fail closed)', (raw) => {
    expect(problems({ ...pg, DB_QUERY_CANCEL: raw })).toEqual(['DB_QUERY_CANCEL'])
  })

  test.each([
    ['0', 0],
    ['2', 2],
    ['64', 64],
    [' 8 ', 8],
  ])('DB_MAX_CANCELS=%s', (raw, expected) => {
    expect(databaseSettings({ ...pg, DB_MAX_CANCELS: raw }, root).maxCancels).toBe(expected)
  })

  test.each(['65', '-1', '1.5', 'two', '1e1', '0x2', '100'])(
    'DB_MAX_CANCELS=%s is refused (fail closed)',
    (raw) => {
      expect(problems({ ...pg, DB_MAX_CANCELS: raw })).toEqual(['DB_MAX_CANCELS'])
    },
  )

  test.each([
    ['0', 0],
    ['5000', 5_000],
    ['86400000', 86_400_000],
  ])('DB_STATEMENT_TIMEOUT_MS=%s', (raw, expected) => {
    expect(databaseSettings({ ...pg, DB_STATEMENT_TIMEOUT_MS: raw }, root).statementTimeoutMs).toBe(
      expected,
    )
  })

  test.each(['86400001', '-1', '1.5', '5s', 'five', '1e3'])(
    'DB_STATEMENT_TIMEOUT_MS=%s is refused (fail closed)',
    (raw) => {
      expect(problems({ ...pg, DB_STATEMENT_TIMEOUT_MS: raw })).toEqual(['DB_STATEMENT_TIMEOUT_MS'])
    },
  )

  test.each([
    ['0', 0],
    ['1000', 1_000],
    ['86400000', 86_400_000],
  ])('DB_CLIENT_CHECK_INTERVAL_MS=%s', (raw, expected) => {
    expect(
      databaseSettings({ ...pg, DB_CLIENT_CHECK_INTERVAL_MS: raw }, root).clientCheckIntervalMs,
    ).toBe(expected)
  })

  test.each([
    ['0', undefined],
    ['', undefined],
    ['30000', 30_000],
    ['86400000', 86_400_000],
  ])('DB_RELEASE_CEILING_MS=%s', (raw, expected) => {
    expect(databaseSettings({ ...pg, DB_RELEASE_CEILING_MS: raw }, root).releaseCeilingMs).toBe(
      expected,
    )
  })

  test.each(['86400001', '-1', '1.5', '30s', 'off', '1e3'])(
    'DB_CLIENT_CHECK_INTERVAL_MS and DB_RELEASE_CEILING_MS=%s are refused (fail closed)',
    (raw) => {
      expect(problems({ ...pg, DB_CLIENT_CHECK_INTERVAL_MS: raw })).toEqual([
        'DB_CLIENT_CHECK_INTERVAL_MS',
      ])
      expect(problems({ ...pg, DB_RELEASE_CEILING_MS: raw })).toEqual(['DB_RELEASE_CEILING_MS'])
      // An extra connection's own key is named in the problem.
      expect(() =>
        databaseSettings({ DB_REPORTS_DRIVER: 'mysql', DB_REPORTS_RELEASE_CEILING_MS: raw }, root, {
          prefix: 'DB_REPORTS_',
          driverKey: 'DB_REPORTS_DRIVER',
          environment: 'local',
        }),
      ).toThrow(/DB_REPORTS_RELEASE_CEILING_MS/)
    },
  )

  test('DB_STATEMENT_TIMEOUT_MS=0 is warned about (not for a pool that serves a public API)', () => {
    expect(
      statementTimeoutWarning(databaseSettings({ ...pg, DB_STATEMENT_TIMEOUT_MS: '0' }, root)),
    ).toMatch(/^DB_STATEMENT_TIMEOUT_MS=0: .*public API/)
    // It says what really happens on PostgreSQL: the client gives up, the server may not.
    expect(
      statementTimeoutWarning(databaseSettings({ ...pg, DB_STATEMENT_TIMEOUT_MS: '0' }, root)),
    ).toMatch(/keeps running on the server.*DB_CLIENT_CHECK_INTERVAL_MS/)
    expect(statementTimeoutWarning(databaseSettings(pg, root))).toBeUndefined()
    expect(
      statementTimeoutWarning(databaseSettings({ ...pg, DB_STATEMENT_TIMEOUT_MS: '5000' }, root)),
    ).toBeUndefined()
    expect(
      statementTimeoutWarning(
        databaseSettings(
          {
            DB_REPORTS_DRIVER: 'mysql',
            DB_REPORTS_DATABASE: 'r',
            DB_REPORTS_STATEMENT_TIMEOUT_MS: '0',
          },
          root,
          { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER', environment: 'local' },
        ),
      ),
    ).toMatch(/^DB_REPORTS_STATEMENT_TIMEOUT_MS=0/)
  })

  test('an extra connection reads its own prefixed keys', () => {
    const settings = databaseSettings(
      {
        DB_REPORTS_DRIVER: 'pgsql',
        DB_REPORTS_DATABASE: 'reports',
        DB_REPORTS_QUERY_CANCEL: 'true',
        DB_REPORTS_MAX_CANCELS: '4',
        DB_QUERY_CANCEL: 'true',
        APP_ENV: 'local',
      },
      root,
      { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' },
    )
    expect(settings.queryCancel).toBe(true)
    expect(settings.maxCancels).toBe(4)
    const other = databaseSettings(
      { DB_REPORTS_DRIVER: 'pgsql', DB_REPORTS_DATABASE: 'r', DB_QUERY_CANCEL: 'true' },
      root,
      { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER', environment: 'local' },
    )
    // The default connection's key never turns it on for another connection.
    expect(other.queryCancel).toBeUndefined()
    let keys: string[] = []
    try {
      databaseSettings(
        { DB_REPORTS_DRIVER: 'pgsql', DB_REPORTS_DATABASE: 'r', DB_REPORTS_MAX_CANCELS: 'x' },
        root,
        { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER', environment: 'local' },
      )
    } catch (error) {
      if (error instanceof EnvValidationError) keys = error.problems.map((p) => p.key)
    }
    expect(keys).toEqual(['DB_REPORTS_MAX_CANCELS'])
  })
})

describe('openDatabase', () => {
  const one = trustedSql([{ kind: 'text', text: 'SELECT 1 AS one' }])

  test('SQLite in memory', async () => {
    const connection = await openDatabase(
      databaseSettings({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' }, root),
    )
    try {
      expect(Number((await connection.run(one)).rows[0]?.['one'])).toBe(1)
    } finally {
      await connection.close()
    }
  })

  test.each([
    ['mysql', 'mysql'],
    ['mariadb', 'mariadb'],
    ['postgres', 'pgsql'],
  ] as const)('%s from DB_URL, also as a migration connection', async (engine, connectionName) => {
    if (skipReason(engine) !== undefined) return
    const db = await serverDatabase(engine)
    try {
      const settings = databaseSettings({ DB_CONNECTION: connectionName, DB_URL: db.url }, root)
      for (const options of [{}, { forMigrations: { lockTimeoutMs: 5000 } }]) {
        const connection = await openDatabase(settings, options)
        try {
          expect(Number((await connection.run(one)).rows[0]?.['one'])).toBe(1)
          // The server decides the grammar: MariaDB is detected whatever DB_CONNECTION says.
          expect(connection.grammar.dialect).toBe(engine)
        } finally {
          await connection.close()
        }
      }
    } finally {
      await db.drop()
    }
  })

  test('MySQL from discrete settings', async () => {
    if (skipReason('mysql') !== undefined) return
    const db = await serverDatabase('mysql')
    try {
      const url = new URL(db.url)
      const connection = await openDatabase(
        databaseSettings(
          {
            DB_HOST: url.hostname,
            DB_PORT: url.port,
            DB_DATABASE: url.pathname.slice(1),
            DB_USERNAME: decodeURIComponent(url.username),
            DB_PASSWORD: decodeURIComponent(url.password),
          },
          root,
        ),
      )
      try {
        expect(Number((await connection.run(one)).rows[0]?.['one'])).toBe(1)
      } finally {
        await connection.close()
      }
    } finally {
      await db.drop()
    }
  })
})
