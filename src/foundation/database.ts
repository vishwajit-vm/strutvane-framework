/**
 * The application's database, Laravel-style: models just work inside requests and commands.
 *
 * What the application does with it, and when:
 *
 * | When | What |
 * |---|---|
 * | `create()` | nothing (no I/O) |
 * | `boot()` | the ORM gets the schema snapshot (`.strutvane/schema.json`, written by `node strut migrate`) and the tenancy switch (`config/tenancy.ts`); the connection is **bound** in the container, not opened |
 * | the first query | the connection opens (lazily, once), from `config/database.ts` and `DB_*` in `.env` |
 * | every request and command | models resolve this app's connection (never another app's in the same process); with tenancy on, the request's tenant scopes every query |
 * | `shutdown()` | the connection closes (only if it was ever opened) |
 *
 * **Where the settings come from.** `config/database.ts` (`default`, `host`, `port`, `database`,
 * `username`, `socket`, `sslmode`, `ssl_ca`) wins over `.env`, like every other config value; the
 * password and `DB_URL` are read from the environment when the connection opens, so they never sit
 * in the config tree (or a config cache). With `APP_ENV=testing` and `database.test_database` (or
 * `DB_TEST_DATABASE`) set, that database is used, so `npm test` never touches local data.
 *
 * **Extra connections** (`database.connections`, CONSISTENCY #132) are bound the same way, through
 * the `DatabaseManager` (`database-connections.ts`): each is checked and opened on its first use,
 * by name, and closed by `shutdown()`.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Container, type Token, token } from '../core/container.ts'
import type { Connection } from '../database/db/connection.ts'
import { configureOrm, markTenancyKnown, ormConfig } from '../database/orm/config.ts'
import { registerRelationAllowList } from '../database/orm/relation-allow-list.ts'
import { SKIPPED_REASONS, type SkippedReason } from '../database/orm/relation-methods.ts'
import { registeredSchema, registerSchema } from '../database/schema/registry.ts'
import {
  type FrameworkTableShapes,
  frameworkTablesWithTenantColumn,
  snapshotWithGlobalFrameworkTables,
  snapshotWithInternalTables,
} from '../schema/internal-tables.ts'
import { parseSchemaSnapshot } from '../schema/snapshot.ts'
import { BootError } from './boot-error.ts'
import type { ConfigRepository } from './config.ts'
import {
  DatabaseManager,
  type DatabaseManagerOptions,
  DatabaseManagerToken,
} from './database-connections.ts'
import { defaultDatabaseSettings, openAppConnection } from './database-safety.ts'
import { Env, type EnvSource } from './env.ts'
import { withTestDatabase } from './test-database.ts'

/**
 * The application's default ORM connection (models, `transaction()`). Bound when the app boots,
 * opened by the first query, closed on shutdown. Bind your own before boot to replace it (tests).
 *
 * @example
 * await app.make(DatabaseConnectionToken).run(sql`SELECT 1`)
 */
export const DatabaseConnectionToken: Token<Connection> = token<Connection>(
  'strutvane.database.connection',
)

/** `config/database.ts` keys → the `DB_*` names `databaseSettings` reads. */
const CONFIG_KEYS: readonly (readonly [string, string])[] = [
  ['default', 'DB_CONNECTION'],
  ['url', 'DB_URL'],
  ['host', 'DB_HOST'],
  ['port', 'DB_PORT'],
  ['database', 'DB_DATABASE'],
  ['username', 'DB_USERNAME'],
  ['password', 'DB_PASSWORD'],
  ['socket', 'DB_SOCKET'],
  ['sslmode', 'DB_SSLMODE'],
  ['ssl_ca', 'DB_SSL_CA'],
]

/**
 * The `DB_*` values the app connects with: `.env` first, then `config/database.ts` over it, then
 * the test database when `APP_ENV=testing` (`database.test_database`, else `DB_TEST_DATABASE`).
 *
 * @example
 * databaseEnv(config, { DB_CONNECTION: 'sqlite' }, 'local')['DB_CONNECTION'] // 'sqlite'
 */
export function databaseEnv(
  config: ConfigRepository,
  env: EnvSource,
  environment: string,
): EnvSource {
  const merged: Record<string, string | undefined> = { ...env }
  for (const [key, name] of CONFIG_KEYS) {
    const value = configValue(config, `database.${key}`)
    if (value !== undefined) merged[name] = value
  }
  // config/database.ts `test_database` first, then DB_TEST_DATABASE: the same switch the
  // database commands use (test-database.ts), so the app and `node strut migrate` agree.
  return withTestDatabase(merged, environment, {
    testDatabase: configValue(config, 'database.test_database'),
  })
}

/** A config value as text (numbers too: a port), or undefined when unset or empty. */
function configValue(config: ConfigRepository, path: string): string | undefined {
  if (!config.has(path)) return undefined
  const value = config.get(path)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** What {@link bindDatabase} needs: where the app is, its `DB_*` values and its safety context. */
export interface BindDatabaseOptions {
  readonly basePath: string
  /** The `DB_*` values (`.env` with `config/database.ts` over it), read on first use. */
  readonly env: () => EnvSource
  /** `APP_ENV` (`production` is strict about TLS and the runtime role). Default: the env's `APP_ENV`. */
  readonly environment?: string
  /** The app's tenant column, for the PostgreSQL runtime-role check. Default: none (tenancy off). */
  readonly tenantColumn?: () => string | undefined
  /** Where a privileged runtime role is reported outside production. Default: nowhere. */
  readonly warn?: (message: string) => void
}

/**
 * Bind the lazy default connection, unless a provider (or a test) bound one already. The settings
 * are read on first use too, so an app that never queries never needs valid `DB_*` keys; a bad
 * value fails that first use with `invalid_database_config`, naming the key. A PostgreSQL
 * connection checks its runtime role when it opens (see `database-safety.ts`).
 *
 * @example
 * bindDatabase(app.container, { basePath, env: () => databaseEnv(config, source, 'local') })
 */
export function bindDatabase(container: Container, options: BindDatabaseOptions): void {
  if (container.has(DatabaseConnectionToken)) return
  container.singleton(
    DatabaseConnectionToken,
    () =>
      openAppConnection(
        defaultDatabaseSettings(options.env(), options.basePath, options.environment),
        {
          name: 'default',
          tenantColumn: options.tenantColumn ?? (() => undefined),
          warn: options.warn ?? (() => undefined),
        },
      ),
    { dispose: (connection) => connection.close() },
  )
}

/**
 * Bind the {@link DatabaseManager} (the extra connections of `config/database.ts`), unless a
 * provider or a test bound one already. Nothing is read or opened here: each connection is checked
 * and opened when it is first used (CONSISTENCY #132), and closed on shutdown.
 *
 * @example
 * bindDatabaseManager(app.container, { basePath, environment, env: () => source, connections: () => undefined })
 */
export function bindDatabaseManager(
  container: Container,
  options: Omit<DatabaseManagerOptions, 'defaultConnection'>,
): void {
  if (container.has(DatabaseManagerToken)) return
  container.singleton(
    DatabaseManagerToken,
    () =>
      new DatabaseManager({
        ...options,
        defaultConnection: () => container.make(DatabaseConnectionToken),
      }),
    { dispose: (manager) => manager.close() },
  )
}

/**
 * Hand the ORM the app's schema snapshot (`.strutvane/schema.json`), when the app has one. A
 * malformed file stops the boot with the fix, instead of failing on the first query.
 *
 * `internalTables` (the table names the app configured for the framework's modules, see
 * `configuredFrameworkTables`) are flagged internal in the registered schema, so a snapshot
 * written from a migration without the `{ internal: true }` flag still never yields an auto
 * resource for them.
 *
 * @example
 * loadSchemaSnapshot('/srv/blog') // true when .strutvane/schema.json exists
 */
export function loadSchemaSnapshot(
  basePath: string,
  internalTables: ReadonlySet<string> = new Set(),
): boolean {
  const file = join(basePath, '.strutvane', 'schema.json')
  if (!existsSync(file)) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
    registerSchema(snapshotWithInternalTables(parseSchemaSnapshot(parsed), internalTables))
  } catch (error) {
    throw new BootError(
      'invalid_schema_snapshot',
      `.strutvane/schema.json can't be read: ${error instanceof Error ? error.message : String(error)}`,
      'Regenerate it with `node strut sync` (or `node strut migrate`); never edit it by hand.',
    )
  }
  return true
}

/**
 * Mark the framework's shared bookkeeping tables (`globalTables`, the queue's, from
 * `queueFrameworkTables`: matched by name and columns, so an app table that only shares a name is
 * never marked) `{ global: true }` in the registered schema, after tenancy is
 * configured, so the tenant guard does not refuse the queue's own statements inside a tenant
 * request or job. Apps whose `queue:table` migration predates the flag (before 0.6.1) work without
 * a new migration.
 *
 * A named table with a tenant column (declared with `t.tenant()`, or named like `tenantColumn`)
 * is left as it is, and `warn` is called once for it with the code
 * `queue_table_has_tenant_column`, the table and the fix. Framework 0.7 refuses to boot with
 * such a table (hub RFC-0042 §3.4).
 *
 * @example
 * registerGlobalFrameworkTables(queueFrameworkTables(config.get('queue')), 'tenant_id', (message, fields) =>
 *   logger.warn(message, fields),
 * )
 */
export function registerGlobalFrameworkTables(
  globalTables: FrameworkTableShapes,
  tenantColumn: string | undefined,
  warn: (message: string, fields: { readonly code: string; readonly table: string }) => void,
): void {
  const snapshot = registeredSchema()
  if (snapshot === undefined) return
  const marked = snapshotWithGlobalFrameworkTables(snapshot, globalTables, tenantColumn)
  if (marked !== snapshot) registerSchema(marked)
  for (const { table, column } of frameworkTablesWithTenantColumn(
    snapshot,
    globalTables,
    tenantColumn,
  ))
    warn(
      `The queue table "${table}" has a tenant column (${column}), but the queue's tables are shared framework tables: the queue keeps tenants apart itself, and its statements on "${table}" are refused inside a tenant job. ` +
        `If "${table}" is the queue's table, drop the ${column} column from it in a new migration (node strut make:migration). If it is your own table, give the queue other table names in config/queue.ts and run node strut queue:table. Framework 0.7 refuses to boot with this table.`,
      { code: 'queue_table_has_tenant_column', table },
    )
}

/** The logger calls {@link loadRelationAllowList} needs. */
export interface RelationAllowListLogger {
  info(message: string): void
  warn(message: string): void
}

/**
 * Hand the ORM the relation allow-list from `.strutvane/resources.json` (RFC-0009 §1, written by
 * `node strut migrate`), and log once each relation-like method that is not includable
 * (`skippedRelations`: chained, other shapes, …). Without the file nothing is includable (fail
 * closed), and the allow-list a previous boot registered is cleared. Drift found later (a model
 * edited without `migrate`) is logged as a warning, once per relation. A malformed file is not a
 * boot error: the manifest falls back the same way, and includes stay refused.
 *
 * @example
 * loadRelationAllowList('/srv/shop', logger) // true when .strutvane/resources.json was read
 */
export function loadRelationAllowList(basePath: string, logger: RelationAllowListLogger): boolean {
  const resources = readResources(basePath)
  registerRelationAllowList(resources, { warn: (message) => logger.warn(message) })
  if (resources === undefined) return false
  for (const resource of resources) {
    if (typeof resource !== 'object' || resource === null) continue
    const model = Reflect.get(resource, 'model')
    const skipped = Reflect.get(resource, 'skippedRelations')
    if (!Array.isArray(skipped)) continue
    for (const entry of skipped) {
      const name =
        typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'name') : undefined
      const reason =
        typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'reason') : undefined
      if (
        typeof name !== 'string' ||
        typeof reason !== 'string' ||
        !Object.hasOwn(SKIPPED_REASONS, reason)
      )
        continue
      logger.info(
        `${typeof model === 'string' ? model : 'A model'}.${name}() is not includable through the generated API: ${SKIPPED_REASONS[reason as SkippedReason]}.`,
      )
    }
  }
  return true
}

/** The `resources` array of `.strutvane/resources.json` (version 1), or `undefined`. */
function readResources(basePath: string): readonly unknown[] | undefined {
  const file = join(basePath, '.strutvane', 'resources.json')
  if (!existsSync(file)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const resources: unknown = Reflect.get(parsed, 'resources')
    return Reflect.get(parsed, 'version') === 1 && Array.isArray(resources) ? resources : undefined
  } catch {
    return undefined
  }
}

/**
 * The tenancy switch: `tenancy` in the config tree when the app lists it, else the plain-data
 * `config/tenancy.ts` the CLI reads too (CONSISTENCY #90). Returns the tenant column, or
 * `undefined` when tenancy is off. An app with neither leaves the ORM's setting as it is.
 *
 * @example
 * await configureTenancy('/srv/blog', config) // 'tenant_id' when config/tenancy.ts enables it
 */
export async function configureTenancy(
  basePath: string,
  config: ConfigRepository,
): Promise<string | undefined> {
  const setting = config.has('tenancy') ? config.get('tenancy') : await tenancyFile(basePath)
  return applyTenancySetting(setting)
}

/**
 * {@link configureTenancy} for commands that run without booting the app (`migrate --seed`,
 * `db:seed`): the same source order, read from the files. The `tenancy` key of
 * `config/index.ts`'s default export (its `defineConfig` run with `env`, as the app would), else
 * `config/tenancy.ts`. Tenancy counts as known only once a decision was made: a file that fails
 * to load throws, and leaves the readers failing closed (RFC-0029 §2.3).
 *
 * @example
 * await configureTenancyFromFiles('/srv/blog', process.env) // 'tenant_id' in a teams app
 */
export async function configureTenancyFromFiles(
  basePath: string,
  env: EnvSource,
): Promise<string | undefined> {
  return applyTenancySetting(await tenancySettingFromFiles(basePath, env))
}

/**
 * The tenant column the app's files turn on, read in {@link configureTenancyFromFiles}'s source
 * order but without configuring the ORM: for the schema commands, which need the column before
 * the ORM is prepared (the queue's global tables, hub RFC-0042 §3.4). `undefined` when tenancy is
 * off or set nowhere.
 *
 * @example
 * await tenancyColumnFromFiles('/srv/blog', process.env) // 'tenant_id' in a teams app
 */
export async function tenancyColumnFromFiles(
  basePath: string,
  env: EnvSource,
): Promise<string | undefined> {
  const tenancy = tenancyOf(await tenancySettingFromFiles(basePath, env))
  return tenancy === false ? undefined : tenancy.column
}

/** The `tenancy` key of the config tree in `config/index.ts` when it lists one, else the file. */
async function tenancySettingFromFiles(basePath: string, env: EnvSource): Promise<unknown> {
  const index = join(basePath, 'config', 'index.ts')
  if (existsSync(index)) {
    const module = (await import(pathToFileURL(index).href)) as { readonly default?: unknown }
    const tree = module.default
    if (isRecord(tree) && Object.hasOwn(tree, 'tenancy')) {
      const definition: unknown = tree['tenancy']
      const build = isRecord(definition) ? definition['build'] : undefined
      return typeof build === 'function'
        ? Reflect.apply(build, definition, [new Env(env)])
        : definition
    }
  }
  return tenancyFile(basePath)
}

/**
 * Apply one tenancy setting to the ORM: the one rule set behind {@link configureTenancy} and
 * {@link configureTenancyFromFiles}. `undefined` (no setting anywhere) keeps the ORM's current
 * value and records that it is the answer; anything else sets it (`enabled: true` → on).
 */
function applyTenancySetting(setting: unknown): string | undefined {
  if (setting === undefined) {
    // No tenancy setting at all: the ORM's current value (off, unless a script configured it) is
    // the real answer now, so the public readers may answer (RFC-0029 §2.3).
    markTenancyKnown()
    const current = ormConfig().tenancy
    return current === false ? undefined : current.column
  }
  const tenancy = tenancyOf(setting)
  configureOrm({ tenancy })
  return tenancy === false ? undefined : tenancy.column
}

/** One tenancy setting as the ORM takes it: `enabled: true` → on (`tenant_id` unless named). */
function tenancyOf(setting: unknown): { readonly column: string } | false {
  const enabled = isRecord(setting) && setting['enabled'] === true
  const column = isRecord(setting) && typeof setting['column'] === 'string' ? setting['column'] : ''
  return enabled ? { column: column === '' ? 'tenant_id' : column } : false
}

async function tenancyFile(basePath: string): Promise<unknown> {
  const file = join(basePath, 'config', 'tenancy.ts')
  if (!existsSync(file)) return undefined
  const module = (await import(pathToFileURL(file).href)) as { readonly default?: unknown }
  return module.default
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
}
