/**
 * The test database: under `APP_ENV=testing` every connection uses its own test database
 * (`DB_TEST_DATABASE`, `DB_<NAME>_TEST_DATABASE`, or `test_database` in `config/database.ts`),
 * so `npm test` and `APP_ENV=testing node strut migrate` never touch development data.
 *
 * **One switch, used everywhere.** The application (`databaseEnv`, the extra connections of
 * `DatabaseManager`) and the database commands (`migrate`, `migrate:*`, `db:seed`) all call
 * {@link withTestDatabase}, with the `APP_ENV` resolved the same way (the process environment
 * first, then `.env`). Before this module the commands built the default connection straight from
 * `DB_*`, so `APP_ENV=testing node strut migrate` migrated the development database
 * (acceptance 0.3, 2026-12-05).
 *
 * **Fail closed.** {@link testDatabaseProblem} tells when, under `APP_ENV=testing`, a connection
 * does not reach a test database of its own: the test database is missing, or the settings land on
 * the development database anyway (`DB_TEST_DATABASE` equal to `DB_DATABASE`, or a `DB_URL` /
 * `DB_MIGRATION_URL` that names its own database and wins over the separate keys). A destructive
 * command (`migrate:fresh`, `migrate:reset`, `migrate:refresh`, `migrate:rollback`) then
 * refuses with `test_database_required` and changes nothing; `migrate`, `migrate:status` and
 * `db:seed` go on with that database, as the app itself would under `APP_ENV=testing` (a CI job
 * may well have only `DB_DATABASE`), but say so with the same message. Never silently.
 *
 * Failure scenarios: test database unset or empty (`test_database_missing`), the same database
 * (`test_database_same`), a URL that wins over it (`test_database_url_wins`). Each is the one code
 * `test_database_required` with the matching message and hint from {@link TEST_DATABASE_MESSAGES_EN}.
 *
 * @module
 */
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  createMessages,
  defineMessages,
  type EnvSource,
  type MessageCatalog,
} from '../core/index.ts'
import { type DatabaseSettings, describeDatabase, migrationSettings } from '../database/config.ts'
import { BootError } from './boot-error.ts'

/** The `APP_ENV` that switches every connection to its test database. */
export const TESTING_APP_ENV = 'testing'

/**
 * English messages for `test_database_required` (RFC-0003: looked up by key, never inline, so the
 * wording lives in one place and every message has its hint). `{key}` is the test-database key of
 * the connection (`DB_TEST_DATABASE`, `DB_REPORTS_TEST_DATABASE`). These are CLI-time messages
 * (the app's `lang/` catalogs are not loaded by `node strut migrate`), so they are not part of the
 * framework's HTTP catalog in `messages.ts`.
 *
 * @example
 * TEST_DATABASE_MESSAGES_EN.messages['database.error.test_database_missing']
 */
export const TEST_DATABASE_MESSAGES_EN: MessageCatalog = defineMessages('en', {
  'database.error.test_database_missing':
    'APP_ENV is testing, but {key} is not set, so `node strut {command}` uses the development database ({database}).',
  'database.hint.test_database_missing':
    'Set {key} in .env to a database of its own (for example {key}={example}), or run the command without APP_ENV=testing to change the development database on purpose.',
  'database.error.test_database_same':
    'APP_ENV is testing, but {key} names the development database ({database}), so `node strut {command}` uses it.',
  'database.hint.test_database_same':
    'Set {key} to a different database than {databaseKey} (for example {key}={example}), or run the command without APP_ENV=testing to change the development database on purpose.',
  'database.error.test_database_url_wins':
    'APP_ENV is testing, but {urlKey} is set and names its own database ({database}), which wins over {key}, so `node strut {command}` uses the development database.',
  'database.hint.test_database_url_wins':
    'Leave {urlKey} empty when APP_ENV=testing (for example in .env.testing, with --env testing) and set {key}, or point {urlKey} at the test database.',
})

const messages = createMessages({ package: [TEST_DATABASE_MESSAGES_EN] })

/** A value as trimmed text, or `undefined` when unset or blank. */
function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}

/**
 * The test database of a connection: `configured` (from `config/database.ts`) first, then
 * `<prefix>TEST_DATABASE` in the environment. `undefined` when neither is set to a non-blank value.
 *
 * @example
 * testDatabaseOf({ DB_TEST_DATABASE: 'app_test' }) // 'app_test'
 */
export function testDatabaseOf(
  env: EnvSource,
  prefix = 'DB_',
  configured?: string,
): string | undefined {
  return text(configured) ?? text(env[`${prefix}TEST_DATABASE`])
}

/** Options for {@link withTestDatabase}. */
export interface TestDatabaseOptions {
  /** The connection's key prefix: `DB_` (default) or `DB_<NAME>_`. */
  readonly prefix?: string
  /** `test_database` from `config/database.ts`, which wins over the environment. */
  readonly testDatabase?: string | undefined
}

/**
 * The environment a connection is read from: `env` itself, except under `APP_ENV=testing` with a
 * test database set, where `<prefix>DATABASE` is the test database. Never changes `env`.
 *
 * It replaces only the separate `DATABASE` key, as Laravel does: a `DB_URL` still names its own
 * database. {@link assertSeparateTestDatabase} catches that case before a command runs.
 *
 * @example
 * withTestDatabase({ DB_DATABASE: 'app', DB_TEST_DATABASE: 'app_test' }, 'testing')['DB_DATABASE'] // 'app_test'
 * withTestDatabase({ DB_DATABASE: 'app', DB_TEST_DATABASE: 'app_test' }, 'local')['DB_DATABASE'] // 'app'
 */
export function withTestDatabase(
  env: EnvSource,
  environment: string | undefined,
  options: TestDatabaseOptions = {},
): EnvSource {
  const prefix = options.prefix ?? 'DB_'
  const merged: Record<string, string | undefined> = { ...env }
  const testDatabase = testDatabaseOf(env, prefix, options.testDatabase)
  if (environment === TESTING_APP_ENV && testDatabase !== undefined)
    merged[`${prefix}DATABASE`] = testDatabase
  return merged
}

/**
 * Where settings really connect, for comparing two of them: the engine and the SQLite file, or the
 * engine, server and database (from the URL when there is one, since a URL wins). Credentials and
 * TLS are left out: two logins to one database are still one database.
 *
 * Errs towards "the same": file paths go through their real path (links) and are compared without
 * case on every OS (a case-insensitive volume can be mounted on Linux, and WSL's `/mnt/c` is one),
 * and MySQL/MariaDB names without case (`lower_case_table_names` on Windows and macOS). A false
 * "same" only refuses a command under testing; a false "different" could drop development data.
 */
function target(settings: DatabaseSettings): string {
  if (settings.connection === 'sqlite') {
    const file = settings.filename ?? settings.database
    return `sqlite:${file === ':memory:' ? file : realFile(resolve(file)).toLowerCase()}`
  }
  const caseless = settings.connection === 'mysql' || settings.connection === 'mariadb'
  const name = (database: string): string => (caseless ? database.toLowerCase() : database)
  if (settings.url !== undefined) {
    try {
      const url = new URL(settings.url)
      return `${settings.connection}://${url.hostname.toLowerCase()}:${url.port}/${name(decodeURIComponent(url.pathname.slice(1)))}`
    } catch {
      // Unreachable for checked settings; compare the whole URL then.
      return settings.url
    }
  }
  const where = settings.socket ?? `${settings.host.toLowerCase()}:${settings.port}`
  return `${settings.connection}://${where}/${name(settings.database)}`
}

/**
 * The real path of a file, or of its folder when the file does not exist yet (a test database
 * that `migrate` is about to create), so a link to the development file is seen through.
 */
function realFile(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path))
    } catch {
      return path
    }
  }
}

/** What {@link assertSeparateTestDatabase} compares. */
export interface TestDatabaseCheck {
  /** The command, for the message (`migrate:fresh`). */
  readonly command: string
  /** The connection's key prefix: `DB_` or `DB_<NAME>_`. */
  readonly prefix: string
  /** The test database that was configured (see {@link testDatabaseOf}), if any. */
  readonly testDatabase: string | undefined
  /** The settings the command is about to use (read with {@link withTestDatabase}). */
  readonly used: DatabaseSettings
  /** The same connection's settings without the test database: the development database. */
  readonly development: DatabaseSettings
}

/**
 * Why, under `APP_ENV=testing`, a connection does not reach a test database of its own, as a
 * `test_database_required` error naming the key to set; `undefined` when it does. Compares where
 * a database command really connects (the owner credentials included: a `DB_MIGRATION_URL` names
 * a database too). An in-memory SQLite database is never a problem: it holds no development data.
 *
 * Returned, not thrown, so a caller can refuse (a destructive command) or only report it.
 *
 * @example
 * const problem = testDatabaseProblem({ command: 'migrate', prefix: 'DB_', testDatabase, used, development })
 * if (problem !== undefined) out.warn(problem.describe())
 */
export function testDatabaseProblem(check: TestDatabaseCheck): BootError | undefined {
  const used = migrationSettings(check.used)
  const development = migrationSettings(check.development)
  if (used.connection === 'sqlite' && used.filename === ':memory:') return undefined
  const same = target(used) === target(development)
  if (check.testDatabase !== undefined && !same) return undefined
  const { prefix } = check
  const key = `${prefix}TEST_DATABASE`
  const urlKey =
    check.development.migration?.url !== undefined
      ? `${prefix}MIGRATION_URL`
      : check.development.url !== undefined
        ? `${prefix}URL`
        : undefined
  const reason =
    check.testDatabase === undefined
      ? 'test_database_missing'
      : urlKey !== undefined
        ? 'test_database_url_wins'
        : 'test_database_same'
  const params = {
    key,
    urlKey,
    command: check.command,
    database: describeDatabase(development),
    databaseKey: `${prefix}DATABASE`,
    example:
      development.connection === 'sqlite'
        ? 'database/testing.sqlite'
        : `${development.database}_test`,
  }
  return new BootError(
    'test_database_required',
    messages.format(`database.error.${reason}`, params),
    messages.format(`database.hint.${reason}`, params),
  )
}

/**
 * Refuse, under `APP_ENV=testing`, a destructive database command whose connection would not
 * reach a test database of its own (see {@link testDatabaseProblem}).
 *
 * @throws BootError `test_database_required`, with the key to set in its hint.
 * @example
 * assertSeparateTestDatabase({ command: 'migrate:fresh', prefix: 'DB_', testDatabase, used, development })
 */
export function assertSeparateTestDatabase(check: TestDatabaseCheck): void {
  const problem = testDatabaseProblem(check)
  if (problem !== undefined) throw problem
}
