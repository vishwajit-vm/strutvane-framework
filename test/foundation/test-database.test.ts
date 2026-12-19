/**
 * The test-database switch and its fail-closed check (src/foundation/test-database.ts): one
 * resolution for the app (`databaseEnv`, extra connections) and the database commands, and the
 * reasons a connection under `APP_ENV=testing` may still land on the development database.
 * The end-to-end proof through the real CLI is test/runtime/testing-database.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { type DatabaseSettings, databaseSettings } from '../../src/database/config.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { loadConfig } from '../../src/foundation/config.ts'
import { databaseEnv } from '../../src/foundation/database.ts'
import { namedConnectionSettings } from '../../src/foundation/database-connections.ts'
import {
  assertSeparateTestDatabase,
  TEST_DATABASE_MESSAGES_EN,
  TESTING_APP_ENV,
  testDatabaseOf,
  testDatabaseProblem,
  withTestDatabase,
} from '../../src/foundation/test-database.ts'
import { defineConfig } from '../../src/index.ts'
import { linkDirectory, removeLinks } from '../helpers/linked-root.ts'

const ROOT = join(process.cwd(), 'test-app-root')

describe('testDatabaseOf', () => {
  test('config/database.ts wins, then <prefix>TEST_DATABASE; blank means unset', () => {
    expect(testDatabaseOf({ DB_TEST_DATABASE: 'app_test' })).toBe('app_test')
    expect(testDatabaseOf({ DB_TEST_DATABASE: 'app_test' }, 'DB_', 'from_config')).toBe(
      'from_config',
    )
    expect(testDatabaseOf({ DB_TEST_DATABASE: '  ' })).toBeUndefined()
    expect(testDatabaseOf({ DB_TEST_DATABASE: 'app_test' }, 'DB_', '  ')).toBe('app_test')
    expect(testDatabaseOf({ DB_REPORTS_TEST_DATABASE: ' r_test ' }, 'DB_REPORTS_')).toBe('r_test')
    expect(testDatabaseOf({})).toBeUndefined()
  })
})

describe('withTestDatabase', () => {
  const env = { DB_DATABASE: 'app', DB_TEST_DATABASE: 'app_test' }

  test('only APP_ENV=testing switches DB_DATABASE, and env is never changed', () => {
    expect(TESTING_APP_ENV).toBe('testing')
    expect(withTestDatabase(env, 'testing')['DB_DATABASE']).toBe('app_test')
    for (const environment of ['local', 'test', 'staging', 'production', undefined])
      expect(withTestDatabase(env, environment)['DB_DATABASE'], String(environment)).toBe('app')
    expect(env.DB_DATABASE).toBe('app')
  })

  test('the configured value and the prefix', () => {
    expect(withTestDatabase(env, 'testing', { testDatabase: 'cfg' })['DB_DATABASE']).toBe('cfg')
    const reports = { DB_REPORTS_DATABASE: 'r', DB_REPORTS_TEST_DATABASE: 'r_test' }
    expect(withTestDatabase(reports, 'testing', { prefix: 'DB_REPORTS_' })).toMatchObject({
      DB_REPORTS_DATABASE: 'r_test',
    })
  })

  test('without a test database nothing changes', () => {
    expect(withTestDatabase({ DB_DATABASE: 'app' }, 'testing')).toEqual({ DB_DATABASE: 'app' })
  })
})

describe('the app reads the same switch (databaseEnv)', () => {
  const config = (values: Record<string, unknown>) =>
    loadConfig({ database: defineConfig(() => values) }, {})

  test('DB_TEST_DATABASE is used under testing when config/database.ts sets none', () => {
    const env = { DB_DATABASE: 'app', DB_TEST_DATABASE: 'app_test' }
    expect(databaseEnv(config({}), env, 'testing')['DB_DATABASE']).toBe('app_test')
    expect(databaseEnv(config({}), env, 'local')['DB_DATABASE']).toBe('app')
  })

  test('config/database.ts test_database wins over DB_TEST_DATABASE', () => {
    const env = { DB_DATABASE: 'app', DB_TEST_DATABASE: 'env_test' }
    expect(
      databaseEnv(config({ test_database: 'config_test' }), env, 'testing')['DB_DATABASE'],
    ).toBe('config_test')
  })

  test('extra connections switch to DB_<NAME>_TEST_DATABASE (unchanged behaviour)', () => {
    const env = { DB_REPORTS_DATABASE: 'r.sqlite', DB_REPORTS_TEST_DATABASE: 'r-test.sqlite' }
    const used = namedConnectionSettings('reports', { driver: 'sqlite' }, env, ROOT, 'testing')
    expect(used.filename).toBe(join(ROOT, 'r-test.sqlite'))
    const dev = namedConnectionSettings('reports', { driver: 'sqlite' }, env, ROOT, 'local')
    expect(dev.filename).toBe(join(ROOT, 'r.sqlite'))
  })
})

/** The settings a command would use under testing, and the development ones. */
function pair(
  env: Readonly<Record<string, string>>,
  testDatabase = testDatabaseOf(env),
): {
  readonly command: string
  readonly prefix: string
  readonly testDatabase: string | undefined
  readonly used: DatabaseSettings
  readonly development: DatabaseSettings
} {
  return {
    command: 'migrate:fresh',
    prefix: 'DB_',
    testDatabase,
    used: databaseSettings(withTestDatabase(env, 'testing', { testDatabase }), ROOT, {
      environment: 'testing',
    }),
    development: databaseSettings(env, ROOT, { environment: 'testing' }),
  }
}

/** The problem's code, message and hint, or `undefined`. */
function problemOf(env: Readonly<Record<string, string>>):
  | {
      code: string
      message: string
      hint: string
    }
  | undefined {
  const problem = testDatabaseProblem(pair(env))
  if (problem === undefined) return undefined
  return { code: problem.code, message: problem.message, hint: problem.hint }
}

const SQLITE = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }
const PGSQL = {
  DB_CONNECTION: 'pgsql',
  DB_HOST: 'db.internal',
  DB_USERNAME: 'app',
  DB_PASSWORD: 'not-a-real-password', // trufflehog:ignore
  DB_DATABASE: 'app',
}

describe('testDatabaseProblem: when testing would still reach the development database', () => {
  test('a separate test database is fine (SQLite and a server)', () => {
    expect(problemOf({ ...SQLITE, DB_TEST_DATABASE: 'database/testing.sqlite' })).toBeUndefined()
    expect(problemOf({ ...PGSQL, DB_TEST_DATABASE: 'app_test' })).toBeUndefined()
  })

  test('missing: names the key, the command and the database, with an example', () => {
    const problem = problemOf(SQLITE)
    expect(problem?.code).toBe('test_database_required')
    expect(problem?.message).toContain('DB_TEST_DATABASE is not set')
    expect(problem?.message).toContain('`node strut migrate:fresh`')
    expect(problem?.message).toContain(join(ROOT, 'database', 'database.sqlite'))
    expect(problem?.hint).toContain('DB_TEST_DATABASE=database/testing.sqlite')
    expect(problemOf(PGSQL)?.hint).toContain('DB_TEST_DATABASE=app_test')
  })

  test('the same database, however it is spelled', () => {
    for (const same of [
      'database/database.sqlite',
      './database/../database/database.sqlite',
      join(ROOT, 'database', 'database.sqlite'),
    ]) {
      const problem = problemOf({ ...SQLITE, DB_TEST_DATABASE: same })
      expect(problem?.message, same).toContain('DB_TEST_DATABASE names the development database')
      expect(problem?.hint, same).toContain('DB_DATABASE')
    }
    expect(problemOf({ ...PGSQL, DB_TEST_DATABASE: 'app' })?.message).toContain(
      'names the development database',
    )
  })

  test('a DB_URL names its own database and wins over DB_TEST_DATABASE', () => {
    const problem = problemOf({
      ...PGSQL,
      DB_URL: 'postgres://app:not-a-real-password@db.internal:5432/app', // trufflehog:ignore
      DB_TEST_DATABASE: 'app_test',
    })
    expect(problem?.message).toContain('DB_URL is set')
    expect(problem?.hint).toContain('Leave DB_URL empty')
    // The password never reaches the message.
    expect(problem?.message).not.toContain('not-a-real-password')
  })

  test('so does DB_MIGRATION_URL: the commands connect with the owner credentials', () => {
    const problem = problemOf({
      ...PGSQL,
      DB_MIGRATION_URL: 'postgres://owner:not-a-real-password@db.internal:5432/app', // trufflehog:ignore
      DB_TEST_DATABASE: 'app_test',
    })
    expect(problem?.message).toContain('DB_MIGRATION_URL is set')
    expect(problem?.message).not.toContain('not-a-real-password')
  })

  test('another login to the same database is still the same database', () => {
    const problem = problemOf({
      ...PGSQL,
      DB_MIGRATION_USERNAME: 'owner',
      DB_TEST_DATABASE: 'app',
    })
    expect(problem?.code).toBe('test_database_required')
  })

  test('an in-memory SQLite database holds no development data: never a problem', () => {
    expect(problemOf({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' })).toBeUndefined()
  })
  test('MySQL and MariaDB names compare without case; PostgreSQL names with it', () => {
    for (const engine of ['mysql', 'mariadb'])
      expect(
        problemOf({ ...PGSQL, DB_CONNECTION: engine, DB_TEST_DATABASE: 'APP' })?.code,
        engine,
      ).toBe('test_database_required')
    expect(problemOf({ ...PGSQL, DB_TEST_DATABASE: 'APP' })).toBeUndefined()
  })

  test('a link to the development folder is seen through', ({ skip }) => {
    const root = mkdtempSync(join(tmpdir(), 'sv-test-db-link-'))
    try {
      mkdirSync(join(root, 'database'))
      writeFileSync(join(root, 'database', 'database.sqlite'), '')
      const refused = linkDirectory(join(root, 'database'), join(root, 'linked'))
      if (refused !== undefined) return skip(refused)
      const env = { ...SQLITE, DB_TEST_DATABASE: 'linked/database.sqlite' }
      const check = {
        ...pair(env),
        used: databaseSettings(withTestDatabase(env, 'testing'), root, { environment: 'testing' }),
        development: databaseSettings(env, root, { environment: 'testing' }),
      }
      expect(testDatabaseProblem(check)?.code).toBe('test_database_required')
      // A file that doesn't exist yet in a real other folder is a separate database.
      const other = { ...SQLITE, DB_TEST_DATABASE: 'linked/testing.sqlite' }
      expect(
        testDatabaseProblem({
          ...check,
          testDatabase: 'linked/testing.sqlite',
          used: databaseSettings(withTestDatabase(other, 'testing'), root, {
            environment: 'testing',
          }),
        }),
      ).toBeUndefined()
    } finally {
      removeLinks()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
})

describe('assertSeparateTestDatabase', () => {
  test('throws the problem as a BootError; passes a separate test database', () => {
    let caught: unknown
    try {
      assertSeparateTestDatabase(pair(SQLITE))
    } catch (error) {
      caught = error
    }
    expect(isBootError(caught)).toBe(true)
    expect(caught).toMatchObject({ code: 'test_database_required' })
    expect(() =>
      assertSeparateTestDatabase(pair({ ...SQLITE, DB_TEST_DATABASE: 'database/t.sqlite' })),
    ).not.toThrow()
  })

  test('every message has its hint in the catalog (RFC-0003)', () => {
    const keys = Object.keys(TEST_DATABASE_MESSAGES_EN.messages)
    for (const key of keys.filter((k) => k.startsWith('database.error.')))
      expect(keys, key).toContain(key.replace('.error.', '.hint.'))
  })
})
