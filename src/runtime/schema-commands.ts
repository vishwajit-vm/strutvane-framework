/**
 * The database commands of migration-first apps (blueprint §2.4, CONSISTENCY #78, #100, #121):
 *
 * | Command | Does |
 * |---|---|
 * | `migrate [--pretend] [--step] [--seed] [--force] [--isolated]` | apply pending migrations, fill new tables' untouched model stubs (`fillable`, `belongsTo`), regenerate `.strutvane/` and `routes/resources.gen.ts`, check drift; in development run new seeders once (`--seed`: all of them again) |
 * | `migrate:status` | ran (with batch), pending and drifted migrations |
 * | `migrate:rollback [--step=N] [--batch=N] [--pretend] [--force]` | undo the last batch (or N migrations) |
 * | `migrate:reset [--force]` | undo every migration |
 * | `migrate:refresh [--seed] [--force]` | reset, then migrate |
 * | `migrate:fresh [--seed] [--force]` | drop every table, then migrate |
 * | `db:seed [--class=PostSeeder] [--tenant=<id>] [--force]` | run the seeders |
 * | `sync` | regenerate `.strutvane/` (types, resources.json, schema.json, SQL) from the migrations, offline |
 *
 * Migrations are always replayed in the F-06 sandbox (a separate process with no secrets, no
 * network and a timeout), never imported into the CLI's own process. In production
 * (`APP_ENV=production`) every command that writes needs `--force` (Laravel's behaviour, #78).
 *
 * Every command except `sync` takes `--database=<name>`: the same migrations (or seeders) on an
 * extra connection declared in `config/database.ts` (its `DB_<NAME>_*` keys; CONSISTENCY #132),
 * which keeps its own `migrations` table. Without it, the default `DB_*` connection.
 *
 * Under `APP_ENV=testing` (the CLI's resolved value: the process environment first, then `.env`)
 * every command works on the connection's test database, through the same switch as the app
 * (`foundation/test-database.ts`). Without a separate one, the destructive commands
 * (`migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh`) refuse with
 * `test_database_required` and change nothing; so does every command when a test database is set
 * but not reached (a `DB_URL`/`DB_MIGRATION_URL` wins, or it is the same database). With none set
 * at all, `migrate`, `migrate:status` and `db:seed` warn and use the database the app uses.
 *
 * The v1 (`defineModel`) commands still run for v1 projects: {@link isMigrationFirst} decides.
 *
 * @module
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandContextLike, ContributedCommand } from '../commands.ts'
import { ValidationError } from '../core/index.ts'
import { camelCase } from '../core/inflection.ts'
import { type AccessTarget, accessError } from '../database/access-errors.ts'
import {
  type DatabaseSettings,
  DEFAULT_SQLITE_FILE,
  databaseSettings,
  describeDatabase,
  migrationSettings,
  openDatabase,
} from '../database/config.ts'
import { type ConnectionTarget, connectionError } from '../database/connection-errors.ts'
import type { Connection } from '../database/db/connection.ts'
import {
  DEFAULT_CONNECTION,
  forgetConnection,
  isConnectionName,
  useConnection,
} from '../database/db/manager.ts'
import { SKIPPED_REASONS } from '../database/orm/relation-methods.ts'
import { runWithoutTenant } from '../database/orm/tenant-scope.ts'
import { registerSchema } from '../database/schema/registry.ts'
import { ensureSeederLedger, recordSeeders, seedersThatRan } from '../database/seeding/ledger.ts'
import { runSeeders, seederNameForFile, seedPending } from '../database/seeding/run.ts'
import type { SeederLike } from '../database/seeding/seeder.ts'
import { assertTenantId } from '../database/types.ts'
import { isBootError } from '../foundation/boot-error.ts'
import { configureTenancyFromFiles, tenancyColumnFromFiles } from '../foundation/database.ts'
import {
  connectionEnvPrefix,
  declaredConnections,
  namedConnectionSettings,
  readConnectionsFromConfig,
  readDatabaseConfig,
} from '../foundation/database-connections.ts'
import type { EnvSource } from '../foundation/env.ts'
import {
  configuredFrameworkTables,
  queueFrameworkTables,
  readFrameworkModuleConfig,
} from '../foundation/framework-tables.ts'
import {
  assertSeparateTestDatabase,
  TESTING_APP_ENV,
  testDatabaseOf,
  testDatabaseProblem,
  withTestDatabase,
} from '../foundation/test-database.ts'
import { introspect, schemaDrift } from '../migrations/introspect.ts'
import {
  fresh,
  type MigrationEvent,
  migrate,
  migrationStatus,
  refresh,
  reset,
  rollback,
} from '../migrations/runner.ts'
import { replayInSandbox } from '../migrations/sandbox.ts'
import { EMPTY_SCHEMA, type SchemaState } from '../schema/columns.ts'
import { buildArtifacts, writeArtifacts } from '../schema/generate/artifacts.ts'
import { pivotUniqueLinkHint } from '../schema/generate/metadata.ts'
import { type ModelOptions, readAppModels } from '../schema/generate/model-options.ts'
import {
  isInternalTable,
  withGlobalFrameworkTables,
  withInternalTables,
} from '../schema/internal-tables.ts'
import type { Replay } from '../schema/replay.ts'
import { schemaSnapshot } from '../schema/snapshot.ts'
import { realRoot } from '../support/real-path.ts'
import { adminOnlyNotice } from './admin-only-notice.ts'
import { firstAppEnv } from './app-env.ts'
import { fillNewFactories } from './factory-generation.ts'
import { addInverseRelations } from './inverse-relations.ts'
import { migrationLockTimeoutMs, migrationReplayTimeoutMs } from './migrations.ts'
import {
  fillModelStubs,
  type GeneratedModel,
  generatedModel,
  unsettableRequiredColumns,
} from './model-generation.ts'
import { importDefault, loadDotEnv } from './project.ts'
import {
  apiPrefixOf,
  generateResourceRoutes,
  hasAdminUi,
  knownResourceTables,
  RESOURCE_ROUTES_FILE,
  registeredLine,
  withoutModelNotice,
} from './resource-generation.ts'
import { isSeeder, type Seeder } from './seeders.ts'
import { assertTenancyCovered } from './tenancy-check.ts'

/** Laravel's migration file names; their presence makes a project migration-first. */
const V2_MIGRATION = /^\d{4}_\d{2}_\d{2}_\d{6}_[a-z0-9_]+\.ts$/

/** Where migrations and seeders live, relative to the project root. */
export const MIGRATIONS_DIR = 'database/migrations'
/** Where seeders live, relative to the project root. */
export const SEEDERS_DIR = 'database/seeders'

/**
 * Is this a migration-first (v2) project? Yes when `database/migrations` holds a Laravel-named
 * `.ts` migration, when `.strutvane/schema.json` exists, or when there is no v1
 * `strutvane.config.ts`. v1 projects keep the v1 commands until they move.
 *
 * @example
 * isMigrationFirst('/srv/app') // true
 */
export function isMigrationFirst(root: string): boolean {
  const dir = join(root, MIGRATIONS_DIR)
  if (existsSync(dir) && readdirSync(dir).some((file) => V2_MIGRATION.test(file))) return true
  if (existsSync(join(root, '.strutvane', 'schema.json'))) return true
  return !existsSync(join(root, 'strutvane.config.ts'))
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** A positive whole-number flag (`--step=2`), or the reason it isn't one. */
function countFlag(name: string, value: unknown): number | undefined {
  if (value === undefined || value === false) return undefined
  const n = typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(n) || n < 1)
    throw new ValidationError([
      {
        path: [`--${name}`],
        code: 'invalid_flag',
        message: `--${name} must be a whole number of 1 or more.`,
      },
    ])
  return n
}

/** `--tenant`: a UUID, lower-cased; anything else is refused before anything runs. */
function tenantFlag(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    try {
      assertTenantId(value)
      return value.toLowerCase()
    } catch {
      // Reported below with the flag's name.
    }
  }
  throw new ValidationError([
    {
      path: ['--tenant'],
      code: 'invalid_tenant',
      message:
        '--tenant must be a tenant id (a UUID such as 0190a000-0000-7000-8000-0000000000aa).',
    },
  ])
}

/**
 * The environment the command runs with: the process (with `.env` loaded) overlaid by the CLI's
 * resolved environment (`--env` files), the same values the CLI's production guard saw.
 */
function commandEnv(ctx: CommandContextLike): Readonly<Record<string, string | undefined>> {
  return { ...process.env, ...(ctx.services?.env ?? {}) }
}

/**
 * The project root (its real path, resolved once: see `realRoot`), its `.env` loaded (existing
 * variables win) and the CLI's APP_ENV.
 */
function project(ctx: CommandContextLike): { root: string; appEnv: string | undefined } {
  const root = realRoot(ctx.requireProject().root)
  loadDotEnv(root)
  return {
    root,
    appEnv: firstAppEnv(ctx.appEnv, ctx.services?.env?.['APP_ENV'], process.env['APP_ENV']),
  }
}

/** #78: writing to a production database needs `--force`. */
function requireForce(ctx: CommandContextLike, appEnv: string | undefined, command: string): void {
  if (appEnv !== 'production' || ctx.flags['force'] === true) return
  throw new ValidationError([
    {
      path: ['--force'],
      code: 'force_required',
      message: `APP_ENV is production. Run node strut ${command} --force to change the production database.`,
    },
  ])
}

/**
 * Replay the migrations in the sandbox (an empty replay when there is no folder yet), with the
 * default timeout or `timeoutMs` (see {@link migrationReplayTimeoutMs}).
 */
export async function replayProject(root: string, timeoutMs?: number): Promise<Replay> {
  const dir = join(root, MIGRATIONS_DIR)
  if (!existsSync(dir)) return { migrations: [], state: EMPTY_SCHEMA }
  return replayInSandbox(dir, timeoutMs === undefined ? {} : { timeoutMs })
}

/**
 * {@link replayProject} for the commands that regenerate from the replay (`migrate`, `migrate:*`,
 * `sync`): the table names the app configured for the framework's modules (`config/queue.ts`,
 * `config/cache.ts`, `config/notifications.ts`) are flagged internal, so a migration generated
 * before the `{ internal: true }` flag existed still yields no resource, model or factory. The
 * queue's tables (default names included; matched by name and columns) are flagged global unless
 * they hold a tenant column (`t.tenant()`, or the tenant column the app's tenancy setting names,
 * read like the booted app reads it), so a
 * `queue:table` migration written before 0.6.1 still yields shared framework tables that the
 * tenant guard lets the queue use inside a tenant job (hub RFC-0042 §3.4).
 */
async function replayForGeneration(ctx: CommandContextLike, root: string): Promise<Replay> {
  const replay = await replayProject(root, replayTimeout(ctx))
  const config = await readFrameworkModuleConfig(root, commandEnv(ctx))
  const internal = withInternalTables(replay.state, configuredFrameworkTables(config))
  const global = withGlobalFrameworkTables(
    internal,
    queueFrameworkTables(config.queue),
    await tenancyColumnFromFiles(root, commandEnv(ctx)),
  )
  return { ...replay, state: global }
}

/** The replay timeout a command runs with: `--replay-timeout`, `DB_MIGRATION_REPLAY_TIMEOUT` or 10 s. */
function replayTimeout(ctx: CommandContextLike): number {
  return migrationReplayTimeoutMs(commandEnv(ctx), ctx.flags['replay-timeout'])
}

/** Regenerate `.strutvane/` from a replay; returns the files that changed. */
export function syncArtifacts(
  root: string,
  replay: Replay,
  warn: (message: string) => void = () => undefined,
): string[] {
  // resources.json takes mass assignment from the models (read, never run); see model-options.ts.
  const models = readAppModels(root)
  for (const problem of models.problems) warn(problem)
  const artifacts = buildArtifacts(replay, {}, { models: models.tables })
  const quiet = relationsToInternalTables(replay.state, models.tables)
  for (const problem of schemaSkipped(artifacts.get('.strutvane/resources.json'), quiet))
    warn(problem)
  return writeArtifacts(root, artifacts)
}

/** A table the generated API never serves: flagged `{ internal: true }`, or on the safety net. */
function isInternalIn(state: SchemaState, name: string): boolean {
  return (
    isInternalTable(name) ||
    state.tables.some((table) => table.name === name && table.internal === true)
  )
}

/**
 * `Model.method` for each declared relation whose related table (or pivot) is internal, such as
 * `Post.author()` → `users` (acceptance J-06). RFC-0009 §2 keeps them out of the allow-list on
 * purpose, and `migrate` writes the `belongsTo` itself (it is what checks a written `author_id`),
 * so warning about it on every run contradicted migrate's own output. `migrate` says it once,
 * when it writes the method ({@link internalRelationNotes}).
 */
function relationsToInternalTables(
  state: SchemaState,
  models: ReadonlyMap<string, ModelOptions>,
): ReadonlySet<string> {
  const names = new Set<string>()
  for (const options of models.values())
    for (const relation of options.relations ?? [])
      if (
        isInternalIn(state, relation.table) ||
        (relation.pivot !== undefined && isInternalIn(state, relation.pivot.table))
      )
        names.add(`${options.model}.${relation.name}`)
  return names
}

/**
 * What `migrate` says once about a `belongsTo` it just wrote to an internal table (acceptance
 * J-06): usable in code, never included through the generated API (RFC-0009 §2), and the form
 * field is a plain number, since the manifest has no resource to pick from.
 */
function internalRelationNotes(state: SchemaState, generated: GeneratedModel): string[] {
  return generated.relations
    .filter((relation) => isInternalIn(state, relation.parentTable))
    .map(
      (relation) =>
        `${generated.model}.${relation.name}() points to ${relation.parentTable}, an internal table: use it in your code (await ${camelCase(generated.model)}.${relation.name}().first()). It is not includable through the generated API (?include=${relation.name}), and admin forms show ${relation.column} as a plain number.`,
    )
}

/**
 * One line per relation the model declares but the schema doesn't back (`skippedRelations` with
 * the reason `schema`, RFC-0009 §3): the syntax tree can't see that, only the generated metadata
 * can, so `migrate` says it here. The other reasons were already reported by `readAppModels`.
 */
function schemaSkipped(
  resourcesJson: string | undefined,
  quiet: ReadonlySet<string> = new Set(),
): string[] {
  if (resourcesJson === undefined) return []
  const parsed: unknown = JSON.parse(resourcesJson)
  const resources = isRecord(parsed) ? parsed['resources'] : undefined
  if (!Array.isArray(resources)) return []
  const lines: string[] = []
  for (const resource of resources) {
    if (!isRecord(resource) || !Array.isArray(resource['skippedRelations'])) continue
    const model = typeof resource['model'] === 'string' ? resource['model'] : resource['table']
    for (const entry of resource['skippedRelations'])
      if (
        isRecord(entry) &&
        entry['reason'] === 'schema' &&
        typeof entry['name'] === 'string' &&
        !quiet.has(`${String(model)}.${entry['name']}`)
      )
        lines.push(
          `${String(model)}.${entry['name']}() is not in .strutvane/resources.json and can't be included: ${SKIPPED_REASONS.schema}.`,
        )
  }
  return lines
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Point the ORM at a replayed schema and the app's tenancy switch, read exactly as the booted app
 * reads it (`configureTenancyFromFiles`: the config tree's `tenancy` key, else `config/tenancy.ts`,
 * #90). Tenancy counts as known only after that decision succeeded (RFC-0029 §2.3).
 */
async function prepareOrm(root: string, replay: Replay, env: EnvSource): Promise<void> {
  registerSchema(schemaSnapshot(replay.state))
  await configureTenancyFromFiles(root, env)
}

async function withMigrationConnection<T>(
  root: string,
  ctx: CommandContextLike,
  command: string,
  work: (connection: Connection) => Promise<T>,
): Promise<T> {
  const env = commandEnv(ctx)
  const { name, settings, migrationRole, runtime } = await commandDatabase(ctx, root, command)
  ctx.out.info(`Database: ${describeDatabase(settings)}${name === undefined ? '' : ` (${name})`}`)
  // A missing GRANT, a server that is down, a refused login and a missing database are setup
  // steps with an exact fix, not "Unexpected error … report the bug" (acceptance B-14,
  // framework#60, framework#64). Errors that already carry their own hint (a MigrationError says
  // which statements of a MySQL migration are applied) are kept as they are.
  const translate = accessTranslator(settings, migrationRole, runtime)
  let connection: Connection
  try {
    connection = await openDatabase(settings, {
      forMigrations: { lockTimeoutMs: migrationLockTimeoutMs(env) },
      name: name ?? DEFAULT_CONNECTION,
    })
  } catch (error) {
    throw translate(error)
  }
  // `--seed`: a seeded model that declares this connection finds it by name too.
  if (name !== undefined) useConnection(connection, name)
  try {
    return await work(connection)
  } catch (error) {
    throw translate(error)
  } finally {
    if (name !== undefined) forgetConnection(name)
    await connection.close()
  }
}

/**
 * A missing GRANT becomes a {@link DatabaseAccessError} with the statement to run (acceptance
 * B-14); a server that can't be reached, a refused login, a missing database or a sign-in that
 * needs the server's public key becomes a `DatabaseConnectionError` (`database_unreachable`,
 * `database_login_failed`, framework#60; `database_missing`, framework#64;
 * `database_public_key_required`, framework#70). Every other error, and one that already carries
 * its own hint, is returned unchanged.
 *
 * `settings` are the ones the command connected with (`DB_MIGRATION_*` applied); `runtime` the
 * connection's own, which say which `.env` keys the developer set.
 */
function accessTranslator(
  settings: DatabaseSettings,
  migrationRole: boolean,
  runtime: DatabaseSettings,
): (error: unknown) => unknown {
  const connection = connectionTarget(settings, runtime)
  const target = accessTarget(settings, migrationRole, connection.secrets)
  return (error) => {
    if (error instanceof Error && OWN_HINT.has(error.name)) return error
    // A refusal of rights first: MySQL's 1044 at connect time names the database, not the login.
    const denied = target === undefined ? undefined : accessError(error, target)
    return denied ?? connectionError(error, connection) ?? error
  }
}

/**
 * Where `settings` connect and which `.env` keys say so, for `DatabaseConnectionError`: only
 * the host (and port), socket or SQLite file, the user name, the database asked for and (for a
 * PostgreSQL owner role) who should own it, never a password or a URL. Those go in `secrets`, so
 * the driver's words can be checked for them. Exported for tests only.
 *
 * @internal
 * @example
 * connectionTarget(settings, runtime).keys // 'DB_HOST / DB_PORT'
 */
export function connectionTarget(
  settings: DatabaseSettings,
  runtime: DatabaseSettings,
): ConnectionTarget {
  const key = (name: string): string => `${settings.prefix ?? 'DB_'}${name}`
  const urls = [settings.url, runtime.url, runtime.migration?.url]
  const secrets = [
    settings.password,
    runtime.password,
    runtime.migration?.password,
    ...urls,
    ...urls.map(urlPassword),
  ].filter((value): value is string => value !== undefined && value !== '')
  if (settings.connection === 'sqlite') {
    const database = key('DATABASE')
    return {
      engine: 'sqlite',
      where: settings.filename ?? DEFAULT_SQLITE_FILE,
      username: '',
      keys: database,
      loginKeys: database,
      // SQLite has no separate databases: a missing file is created, never `database_missing`.
      database: '',
      databaseKeys: database,
      secrets,
    }
  }
  const migrationUrl = runtime.migration?.url !== undefined
  const keys = migrationUrl
    ? key('MIGRATION_URL')
    : runtime.url !== undefined
      ? key('URL')
      : settings.socket !== undefined
        ? key('SOCKET')
        : `${key('HOST')} / ${key('PORT')}`
  const loginKeys = migrationUrl
    ? key('MIGRATION_URL')
    : runtime.migration !== undefined
      ? `${key('MIGRATION_USERNAME')} / ${key('MIGRATION_PASSWORD')}`
      : runtime.url !== undefined
        ? key('URL')
        : `${key('USERNAME')} / ${key('PASSWORD')}`
  // The key that names the database: the URL the command connected with, else DB_DATABASE.
  const databaseKeys = migrationUrl
    ? key('MIGRATION_URL')
    : runtime.url !== undefined
      ? key('URL')
      : key('DATABASE')
  // A database created for migrations that sign in as an owner role belongs to that role
  // (PostgreSQL only; ADR-0007: the app's own role owns nothing).
  const owner =
    settings.connection === 'pgsql' && runsAsMigrationRole(runtime, settings)
      ? connectionUser(settings)
      : undefined
  return {
    engine: settings.connection,
    where: connectionWhere(settings),
    username: connectionUser(settings),
    keys,
    loginKeys,
    database: connectionDatabase(settings),
    databaseKeys,
    ...(owner === undefined ? {} : { owner }),
    secrets,
    prefix: settings.prefix ?? 'DB_',
    ...(settings.serverPublicKey !== undefined ? { pinnedPublicKey: true } : {}),
  }
}

/**
 * The database `settings` ask the server for, decoded the way the driver decodes it: a URL's
 * path, else `DB_DATABASE`. node-postgres (pg-connection-string) decodes the path with
 * `decodeURI`, which keeps escapes such as `%3B` and `%2F` as written; mysql2 decodes it with
 * `decodeURIComponent`. A PostgreSQL URL without a path asks for the database named like the
 * user (the libpq rule node-postgres follows); a MySQL one asks for none.
 */
function connectionDatabase(settings: DatabaseSettings): string {
  if (settings.url === undefined) return settings.database
  if (!URL.canParse(settings.url)) return ''
  const raw = new URL(settings.url).pathname.replace(/^\//, '')
  if (raw === '') return settings.connection === 'pgsql' ? connectionUser(settings) : ''
  if (settings.connection !== 'pgsql') return safeDecode(raw)
  try {
    return decodeURI(raw)
  } catch {
    return raw
  }
}

/** The password inside a connection URL, decoded (`undefined` when there is none). */
function urlPassword(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined
  const { password } = new URL(url)
  return password === '' ? undefined : safeDecode(password)
}

/**
 * A URL part, percent-decoded; as written when it isn't valid percent-encoding (`%zz`), so a
 * malformed `DB_URL` user or path never turns a connection error into a `URIError`.
 */
function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** Host and port (a URL's own, without its credentials), the socket, or the driver's default. */
function connectionWhere(settings: DatabaseSettings): string {
  if (settings.url !== undefined && URL.canParse(settings.url)) {
    const { host } = new URL(settings.url)
    if (host !== '') return host
  }
  if (settings.socket !== undefined) return settings.socket
  if (settings.url !== undefined) return settings.endpoint ?? 'the local socket'
  return `${settings.host}:${settings.port}`
}

/** Errors that carry a hint of their own, which a GRANT message must not replace. */
const OWN_HINT: ReadonlySet<string> = new Set([
  'MigrationError',
  'SchemaError',
  'SandboxError',
  'SeederError',
  'BootError',
  'DatabaseAccessError',
  'DatabaseConnectionError',
])

/**
 * Who a refused command ran as (`undefined` for SQLite, which has no roles), for {@link DatabaseAccessError}'s GRANT. A URL's user and
 * database win over the separate keys, as they do when connecting.
 */
function accessTarget(
  settings: DatabaseSettings,
  migrationRole: boolean,
  secrets: readonly string[],
): AccessTarget | undefined {
  if (settings.connection === 'sqlite') return undefined
  let { database } = settings
  if (settings.url !== undefined) {
    const path = safeDecode(new URL(settings.url).pathname.replace(/^\//, ''))
    if (path !== '') database = path
  }
  return {
    engine: settings.connection,
    database,
    username: connectionUser(settings),
    migrationRole,
    prefix: settings.prefix ?? 'DB_',
    secrets,
  }
}

/**
 * The user `settings` log in as: the URL's user when the URL names one, else the username key.
 * Empty when neither does (the driver then uses its own default, for example the OS user).
 */
function connectionUser(settings: DatabaseSettings): string {
  if (settings.url !== undefined) {
    const url = new URL(settings.url)
    if (url.username !== '') return safeDecode(url.username)
  }
  return settings.username
}

/**
 * Whether migrations really run as a separate owner role: `DB_MIGRATION_*` is set, and resolves
 * to a named user other than the runtime one. `DB_MIGRATION_USERNAME` equal to `DB_USERNAME`,
 * or a `DB_MIGRATION_URL` without a user, is still the app's own role, and the GRANT hint must
 * treat it as such (never offer it schema CREATE or table ownership; ADR-0007 rule 4).
 * Exported for tests only.
 *
 * @internal
 * @example
 * runsAsMigrationRole(settings, migrationSettings(settings)) // false when DB_MIGRATION_USERNAME === DB_USERNAME
 */
export function runsAsMigrationRole(
  settings: DatabaseSettings,
  migrating: DatabaseSettings,
): boolean {
  if (settings.migration === undefined) return false
  const { migration: _migration, ...runtime } = settings
  const owner = connectionUser(migrating)
  return owner !== '' && owner !== connectionUser(runtime)
}

/**
 * The connection a command works on: `--database=<name>` (an extra connection declared in
 * `config/database.ts`, read exactly as the app reads it), or the default `DB_*` one, with the
 * owner credentials (`DB_MIGRATION_*`, `DB_<NAME>_MIGRATION_*`) over the runtime ones when they
 * are set: every command here changes or reads the schema, and the runtime role owns nothing.
 */
async function commandDatabase(
  ctx: CommandContextLike,
  root: string,
  command: string,
): Promise<{
  readonly name?: string
  readonly settings: DatabaseSettings
  /** The owner credentials (`DB_MIGRATION_*`) replaced the runtime ones. */
  readonly migrationRole: boolean
  /** The connection's own settings, before `DB_MIGRATION_*`: which `.env` keys are set. */
  readonly runtime: DatabaseSettings
}> {
  const found = await runtimeDatabase(ctx, root)
  // APP_ENV=testing without a test database of its own. A destructive command changes nothing.
  // A test database that is set but not reached (the same one, or a URL that wins) refuses every
  // command: the developer asked for that database. Only when none is set at all do migrate,
  // migrate:status and db:seed go on with the database the app itself uses (a CI job may have only
  // DB_DATABASE), and say so: never silently.
  if (found.testing !== undefined) {
    const check = { command, used: found.settings, ...found.testing }
    if (DESTRUCTIVE.has(command) || check.testDatabase !== undefined)
      assertSeparateTestDatabase(check)
    else {
      const problem = testDatabaseProblem(check)
      if (problem !== undefined) ctx.out.warn(problem.describe())
    }
  }
  const settings = migrationSettings(found.settings)
  return {
    ...(found.name === undefined ? {} : { name: found.name }),
    settings,
    migrationRole: runsAsMigrationRole(found.settings, settings),
    runtime: found.settings,
  }
}

/** The commands that refuse to run under `APP_ENV=testing` without a separate test database. */
const DESTRUCTIVE: ReadonlySet<string> = new Set([
  'migrate:rollback',
  'migrate:reset',
  'migrate:refresh',
  'migrate:fresh',
])

/** What the test-database check needs about a connection (see `test-database.ts`). */
interface TestingTarget {
  readonly prefix: string
  readonly testDatabase: string | undefined
  readonly development: DatabaseSettings
}

/**
 * The runtime settings of the connection `--database` names (the default one without it), read
 * as the app reads them: under `APP_ENV=testing` with its test database (`test_database` in
 * `config/database.ts`, else `DB_TEST_DATABASE` / `DB_<NAME>_TEST_DATABASE`), and then with
 * `testing` set, so the caller can check that it really is another database.
 */
async function runtimeDatabase(
  ctx: CommandContextLike,
  root: string,
): Promise<{
  readonly name?: string
  readonly settings: DatabaseSettings
  readonly testing?: TestingTarget
}> {
  const env = commandEnv(ctx)
  const environment = firstAppEnv(ctx.appEnv, env['APP_ENV']) ?? 'production'
  const testing = environment === TESTING_APP_ENV
  const name = str(ctx.flags['database'])
  if (name === undefined || name === DEFAULT_CONNECTION) {
    const development = databaseSettings(env, root, { environment })
    if (!testing) return { settings: development }
    // config/database.ts is read only here, under testing: its `test_database` wins, as in the app.
    const config = await readDatabaseConfig(root, env)
    const configured = config?.['test_database']
    const testDatabase = testDatabaseOf(
      env,
      'DB_',
      typeof configured === 'string' ? configured : undefined,
    )
    return {
      settings: databaseSettings(withTestDatabase(env, environment, { testDatabase }), root, {
        environment,
      }),
      testing: { prefix: 'DB_', testDatabase, development },
    }
  }
  if (!isConnectionName(name))
    throw new ValidationError([
      {
        path: ['--database'],
        code: 'invalid_connection_name',
        message:
          '--database must name a connection from config/database.ts (lowercase letters, digits and _).',
      },
    ])
  const declared = declaredConnections(await readConnectionsFromConfig(root, env))
  const declaration = declared.get(name)
  if (declaration === undefined)
    throw new ValidationError([
      {
        path: ['--database'],
        code: 'unknown_connection',
        message:
          declared.size === 0
            ? `config/database.ts declares no connection called ${name}. Add it under connections (e.g. ${name}: { driver: 'pgsql' }) and set its DB_${name.toUpperCase()}_* keys in .env.`
            : `config/database.ts declares no connection called ${name}. Declared: ${[...declared.keys()].join(', ')}.`,
      },
    ])
  const settings = namedConnectionSettings(name, declaration, env, root, environment)
  if (!testing) return { name, settings }
  const prefix = connectionEnvPrefix(name)
  const { test_database: declaredTest, ...withoutTest } = declaration
  const testDatabase = testDatabaseOf(env, prefix, declaredTest)
  // The same connection without any test database: what it would reach in development. A
  // connection configured only for tests (no DB_<NAME>_DATABASE) has no development database to
  // reach, so there is nothing to protect: only then may this fail.
  let development: DatabaseSettings
  try {
    development = namedConnectionSettings(
      name,
      withoutTest,
      { ...env, [`${prefix}TEST_DATABASE`]: undefined },
      root,
      environment,
    )
  } catch (error) {
    if (isBootError(error) && error.code === 'database_not_configured') return { name, settings }
    throw error
  }
  return { name, settings, testing: { prefix, testDatabase, development } }
}

function reporter(ctx: CommandContextLike): (event: MigrationEvent) => void {
  return (event) => {
    switch (event.type) {
      case 'migrated':
        ctx.out.success(`Migrated ${event.migration} (batch ${event.batch})`)
        break
      case 'resuming':
        ctx.out.warn(
          `Resuming ${event.migration} after statement ${event.from} (MySQL applies schema changes one statement at a time)`,
        )
        break
      case 'already-applied':
        ctx.out.warn(
          `${event.migration}: statement ${event.index + 1} had already taken effect when the last run was interrupted; recorded it and moved on`,
        )
        break
      case 'rolled-back':
        ctx.out.success(`Rolled back ${event.migration}`)
        break
      case 'dropped':
        ctx.out.info(`Dropped table ${event.table}`)
        break
      case 'warning':
        ctx.out.warn(`${event.warning.migration}: ${event.warning.message} ${event.warning.hint}`)
        break
      default:
        break
    }
  }
}

/**
 * Give each new table's untouched model stub its `fillable` and `belongsTo` relations (issue #13),
 * and each `belongsTo` its parent side (`hasMany`, or `belongsToMany` for a pure pivot; H-01),
 * before `.strutvane/resources.json` is derived from the models. An edited model only ever gains
 * a new method; nothing in it is rewritten (`inverse-relations.ts`).
 */
function fillModels(ctx: CommandContextLike, root: string, replay: Replay): void {
  const filled = fillModelStubs(root, replay.state, readAppModels(root), {
    // The migration has committed: a stub that can't be written is a warning, never a crash
    // (issue #37). It stays the untouched stub, so the next migrate fills it.
    onSkip: (file, reason) =>
      ctx.out.warn(
        `Did not fill ${file} from its migration: ${reason}. Close the program holding it or make it writable, then run node strut migrate again.`,
      ),
  })
  for (const model of filled) {
    ctx.out.info(`Filled ${model.file} from its migration (fillable and belongsTo relations)`)
    for (const note of internalRelationNotes(replay.state, model)) ctx.out.info(note)
    const table = replay.state.tables.find((candidate) => candidate.name === model.table)
    // A required column nobody can set makes every create fail (N-01): say so now, not at the
    // first POST.
    for (const blocked of table === undefined ? [] : unsettableRequiredColumns(table, model))
      ctx.out.warn(
        `${model.table}.${blocked.column} is required (NOT NULL, no default) but a request may not send it (${blocked.reason}), so every create through the generated API fails. Give it a default or make it nullable in a new migration, or set it in your own controller's prepareForStore (node strut make:controller ${model.model}Controller --resource).`,
      )
  }
  const inverse = addInverseRelations(root, replay.state, filled)
  for (const added of inverse.added)
    ctx.out.info(
      `Added ${added.model}.${added.name}() to ${added.file} (${added.kind}), so ?include=${added.name} works`,
    )
  for (const skipped of inverse.skipped) {
    if (skipped.already) continue
    if (!skipped.includable) {
      // The reason already says what to do; "to include it" would promise what can't work.
      ctx.out.warn(
        `Did not add ${skipped.name}() to ${skipped.file ?? `the ${skipped.table} model`}: ${skipped.reason}.`,
      )
      continue
    }
    ctx.out.warn(
      `Did not add ${skipped.name}() to ${skipped.file ?? `the ${skipped.table} model`}: ${skipped.reason}. To include it, add a one-line method under a free name${skipped.example === undefined ? ` returning ${skipped.call}` : `, e.g. ${skipped.example}`}, then run node strut migrate.`,
    )
  }
  // After the models, so a seeder that runs in this migrate finds a factory with values.
  for (const write of fillNewFactories(root, replay.state))
    ctx.out.info(
      write.kind === 'created'
        ? `Created ${write.file} from its migration: the ${write.for ?? ''} factory needs a ${write.table} row for each row it makes`
        : `Filled ${write.file} from its migration (fake values for each column a row needs)`,
    )
}

/** After a schema change: regenerate `.strutvane/` and compare the database with the replay. */
async function afterChange(
  ctx: CommandContextLike,
  root: string,
  connection: Connection,
  replay: Replay,
): Promise<void> {
  fillModels(ctx, root, replay)
  // Before resources.json is rewritten: which tables migrate already knew (acceptance #129).
  const known = knownResourceTables(root)
  for (const file of syncArtifacts(root, replay, (message) => ctx.out.warn(message)))
    ctx.out.info(`Updated ${file}`)
  await announceResources(ctx, root, replay, known)
  const applied = appliedState(
    replay,
    new Set((await migrationStatus(connection, replay)).ran.map((row) => row.migration)),
  )
  const drift = schemaDrift(applied, await introspect(connection), connection.grammar.dialect)
  for (const line of drift) ctx.out.warn(`Schema drift: ${line}`)
}

/**
 * The schema the database should have now: what the migrations that ran build, not every file's.
 * Comparing with the full replay after `migrate:rollback` reported the rolled-back columns as
 * drift ("in the migrations but not in the database", acceptance F-13), though the database was
 * exactly right. When a pending migration sits between ran ones (`migrate:status` shows it), it
 * falls back to the full replay, as before.
 *
 * @example
 * appliedState(replay, new Set(['2026_01_01_000000_create_posts_table'])).tables.length // 1
 */
export function appliedState(replay: Replay, ran: ReadonlySet<string>): SchemaState {
  let last = -1
  replay.migrations.forEach((step, index) => {
    if (ran.has(step.name)) last = index
  })
  if (last === -1) return EMPTY_SCHEMA
  for (let index = 0; index < last; index++)
    if (!ran.has(replay.migrations[index]?.name ?? '')) return replay.state
  return replay.migrations[last]?.after ?? replay.state
}

/**
 * Blueprint §2.4 step 4: regenerate `routes/resources.gen.ts` and announce each new resource
 * with the DX contract's `registered: API … · UI … · menu "…"` line (FW-4).
 */
async function announceResources(
  ctx: CommandContextLike,
  root: string,
  replay: Replay,
  known: ReadonlySet<string> | undefined,
): Promise<void> {
  const models = readAppModels(root)
  const generation = generateResourceRoutes(root, replay.state, models)
  for (const warning of generation.warnings) ctx.out.warn(warning)
  // A table without a model is silently unserved otherwise (acceptance #129): said once, when the
  // table first appears, with the model to create.
  for (const missing of generation.withoutModel) {
    if (known?.has(missing.table) === true) continue
    const table = replay.state.tables.find((candidate) => candidate.name === missing.table)
    if (table === undefined) continue
    ctx.out.warn(withoutModelNotice(missing, generatedModel(root, table, models).content))
  }
  // A pure pivot stores each link once; only a unique index settles two requests at once (the
  // controller's own check can't). Said on every migrate until the index exists.
  for (const resource of generation.resources) {
    if (resource.pivot !== true) continue
    const table = replay.state.tables.find((candidate) => candidate.name === resource.table)
    const hint = table === undefined ? undefined : pivotUniqueLinkHint(replay.state, table)
    if (hint !== undefined)
      ctx.out.warn(
        `${resource.table} is a pivot table without a unique index on its two keys, so two requests that store the same link at the same moment can both succeed. Add one in a new migration (remove duplicate links first): schema.table('${resource.table}', (t) => { ${hint} })`,
      )
  }
  for (const file of generation.written) ctx.out.info(`Updated ${file}`)
  if (generation.handEdited === true)
    ctx.out.warn(
      `${RESOURCE_ROUTES_FILE} was changed by hand, so migrate left it as it is and registered no new resources. Move your changes to routes/api.ts (or a controller of your own), delete ${RESOURCE_ROUTES_FILE} and run node strut migrate again.`,
    )
  if (generation.manualLink !== undefined)
    ctx.out.warn(
      `routes/api.ts was left as it is (it has no single \`export default defineRoutes([\`). Add the generated CRUD routes yourself:\n  ${generation.manualLink.join('\n  ')}`,
    )
  if (generation.unlinked !== undefined)
    ctx.out.warn(
      `routes/api.ts does not use ${RESOURCE_ROUTES_FILE}, so the generated CRUD API (${generation.resources.length} resource(s)) is not served. Add:\n  ${generation.unlinked.join('\n  ')}`,
    )
  const prefix = apiPrefixOf(root)
  // An API-only app (no @strutvane/ui) gets no screens or menu entries, so none are announced.
  const ui = hasAdminUi(root)
  for (const resource of generation.added) ctx.out.success(registeredLine(resource, prefix, { ui }))
  // Who can use them: admins only until a policy or the role map says otherwise (#126).
  const adminOnly = adminOnlyNotice(root, generation.added)
  if (adminOnly !== undefined) ctx.out.info(adminOnly)
}

async function seedWith(
  ctx: CommandContextLike,
  root: string,
  connection: Connection,
  replay: Replay,
  options: {
    readonly className?: string
    readonly tenantId?: string
    readonly appEnv: string | undefined
  },
): Promise<string[]> {
  await prepareOrm(root, replay, commandEnv(ctx))
  const { names, byName } = await loadSeeders(root)
  const wanted = options.className ?? 'DatabaseSeeder'
  const root_ = byName.get(wanted)
  if (root_ === undefined)
    throw new ValidationError([
      {
        path: options.className === undefined ? [] : ['--class'],
        code: 'seeder_not_found',
        message:
          options.className === undefined
            ? `${SEEDERS_DIR}/database.seeder.ts was not found. Create it, or run node strut db:seed --class=PostSeeder.`
            : `No seeder named ${wanted} in ${SEEDERS_DIR}. Seeders there: ${[...byName.keys()].join(', ') || 'none'}.`,
      },
    ])
  // Seeding on purpose is remembered too, so `migrate` won't run the same seeders again. A
  // per-tenant run (--tenant) is not: the ledger is about the database, not one tenant.
  if (options.tenantId === undefined) await ensureSeederLedger(connection)
  const ran = await runSeeders(root_, {
    connection,
    env: options.appEnv,
    names,
    onSkip: (name, reason) => ctx.out.info(skippedLine(name, reason)),
    ...(options.tenantId !== undefined
      ? { tenantId: options.tenantId }
      : { record: (done: readonly string[]) => recordSeeders(connection, done, new Date()) }),
  })
  for (const name of ran) ctx.out.success(`Seeded ${name}`)
  return ran
}

/** `Skipped PostSeeder (posts already has rows)`: a seeder that called `skip()`. */
function skippedLine(name: string, reason: string | undefined): string {
  return `Skipped ${name}${reason === undefined || reason === '' ? '' : ` (${reason})`}`
}

/** Every `database/seeders/*.seeder.ts`, by name and by identity (anonymous ones named by file). */
async function loadSeeders(root: string): Promise<{
  readonly names: Map<SeederLike, string>
  readonly byName: Map<string, Seeder>
}> {
  const dir = join(root, SEEDERS_DIR)
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.seeder.ts'))
        .sort()
    : []
  const names = new Map<SeederLike, string>()
  const byName = new Map<string, Seeder>()
  for (const file of files) {
    const seeder = await importDefault(join(dir, file))
    if (!isSeeder(seeder))
      throw new Error(
        `${SEEDERS_DIR}/${file} must default-export defineSeeder({ async run() { … } })`,
      )
    const name = seeder.anonymous === true ? seederNameForFile(file) : seeder.name
    names.set(seeder, name)
    byName.set(name, seeder)
  }
  return { names, byName }
}

/**
 * Blueprint §2.4 step 3, in development (`APP_ENV=local`): run the seeders `DatabaseSeeder`
 * calls that haven't run in this database yet and aren't empty, once each, and remember them in
 * the `seeders` table (acceptance FW-7: a new table had no rows after migrate). Each runs in its
 * own transaction; one that fails is rolled back, reported with the command to retry, and tried
 * again by the next migrate. The migrations themselves are already applied either way.
 */
async function seedNewInDevelopment(
  ctx: CommandContextLike,
  root: string,
  connection: Connection,
  replay: Replay,
  appEnv: string | undefined,
): Promise<string[]> {
  if (appEnv !== 'local' || !existsSync(join(root, SEEDERS_DIR, 'database.seeder.ts'))) return []
  await prepareOrm(root, replay, commandEnv(ctx))
  const { names, byName } = await loadSeeders(root)
  const database = byName.get('DatabaseSeeder')
  if (database === undefined) return []
  await ensureSeederLedger(connection)
  const result = await seedPending(
    database,
    { connection, env: appEnv, names },
    await seedersThatRan(connection),
    (done) => recordSeeders(connection, done, new Date()),
  )
  for (const name of result.ran) ctx.out.success(`Seeded ${name} (new; it won't run again)`)
  for (const { name, reason } of result.skipped)
    ctx.out.info(`${skippedLine(name, reason)}; migrate offers it again next time`)
  for (const { name, error } of result.failed)
    ctx.out.warn(
      `${name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)} ${seederRetryHint(name, error)}`,
    )
  return [...result.ran]
}

/**
 * How to retry a seeder `migrate` ran and rolled back. A seeder that needs a tenant (a team
 * table: `tenant_required`) can never succeed on `migrate`, which seeds without one, so it gets
 * the `--tenant` command instead of "run migrate again" (acceptance B-26).
 */
export function seederRetryHint(name: string, error: unknown): string {
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
  if (code === 'tenant_required')
    return `migrate seeds without a tenant, so seed this one per tenant: node strut db:seed --class ${name} --tenant <tenant id> (or make it skip() when no tenant is active).`
  return `Fix it (often its factory), then run node strut migrate again or node strut db:seed --class ${name}.`
}

/** `migrate` for migration-first projects. */
export async function migrateV2(
  ctx: CommandContextLike,
): Promise<{ readonly exitCode?: number; readonly data?: unknown }> {
  const { root, appEnv } = project(ctx)
  const pretend = ctx.flags['pretend'] === true
  if (!pretend) requireForce(ctx, appEnv, 'migrate')
  const replay = await replayForGeneration(ctx, root)
  return withMigrationConnection(root, ctx, 'migrate', async (connection) => {
    // Only what the pending migrations would break stops migrate (B-01): a table already
    // migrated without the tenant column is a warning, never a reason to hold back the rest.
    const { pending } = await migrationStatus(connection, replay)
    await checkTenancy(ctx, root, replay, new Set(pending))
    const result = await migrate(connection, replay, {
      ...(ctx.flags['step'] === true ? { step: true } : {}),
      ...(pretend ? { pretend: true } : {}),
      ...(ctx.flags['isolated'] === true ? { isolated: true } : {}),
      onEvent: reporter(ctx),
    })
    if (result.locked) {
      ctx.out.warn('Another node strut migrate holds the migration lock; nothing ran (--isolated).')
      return { data: result }
    }
    if (pretend) {
      for (const planned of result.pretend) {
        ctx.out.line(`-- ${planned.migration}`)
        for (const statement of planned.statements) ctx.out.line(`${statement};`)
      }
      return { data: result }
    }
    if (result.ran.length === 0) ctx.out.success('Nothing to migrate.')
    await afterChange(ctx, root, connection, replay)
    const seeded =
      ctx.flags['seed'] === true
        ? await seedWith(ctx, root, connection, replay, { appEnv })
        : await seedNewInDevelopment(ctx, root, connection, replay, appEnv)
    return { data: { ...result, seeded } }
  })
}

/**
 * Acceptance B-01: in a teams app, refuse before any SQL runs when a migration about to run
 * (`pending`; all of them when `undefined`) leaves a modelled table without the tenant column
 * (`tenancy-check.ts`); warn about the rest.
 */
async function checkTenancy(
  ctx: CommandContextLike,
  root: string,
  replay: Replay,
  pending?: ReadonlySet<string>,
): Promise<void> {
  const models = new Set(readAppModels(root).tables.keys())
  for (const warning of await assertTenancyCovered(root, replay, models, pending))
    ctx.out.warn(warning)
}

/** `migrate:status` for migration-first projects. */
export async function statusV2(
  ctx: CommandContextLike,
): Promise<{ readonly exitCode?: number; readonly data?: unknown }> {
  const { root } = project(ctx)
  const replay = await replayProject(root, replayTimeout(ctx))
  return withMigrationConnection(root, ctx, 'migrate:status', async (connection) => {
    const status = await migrationStatus(connection, replay)
    ctx.out.table(
      ['Migration', 'Status'],
      [
        ...status.ran.map((r) => [r.migration, `ran (batch ${r.batch})`]),
        ...status.pending.map((name) => [name, 'pending']),
        ...status.drift.map((d) => [d.migration, `drift: ${d.kind}`]),
      ],
    )
    return status.drift.length > 0 ? { exitCode: 1, data: status } : { data: status }
  })
}

/** `migrate:rollback`, `migrate:reset`, `migrate:refresh` and `migrate:fresh`. */
async function maintenance(
  ctx: CommandContextLike,
  command: 'migrate:rollback' | 'migrate:reset' | 'migrate:refresh' | 'migrate:fresh',
): Promise<{ readonly exitCode?: number; readonly data?: unknown }> {
  const { root, appEnv } = project(ctx)
  const pretend = ctx.flags['pretend'] === true
  if (!pretend) requireForce(ctx, appEnv, command)
  const step = countFlag('step', ctx.flags['step'])
  const batch = countFlag('batch', ctx.flags['batch'])
  const replay = await replayForGeneration(ctx, root)
  // Commands that apply migrations again refuse what tenancy can't serve (B-01); rolling back
  // and resetting stay possible, so a refused table can always be undone.
  if (command === 'migrate:refresh' || command === 'migrate:fresh')
    await checkTenancy(ctx, root, replay)
  return withMigrationConnection(root, ctx, command, async (connection) => {
    const common = {
      onEvent: reporter(ctx),
      ...(ctx.flags['isolated'] === true ? { isolated: true } : {}),
    }
    let data: unknown
    switch (command) {
      case 'migrate:rollback': {
        const result = await rollback(connection, replay, {
          ...common,
          ...(step !== undefined ? { step } : {}),
          ...(batch !== undefined ? { batch } : {}),
          ...(pretend ? { pretend: true } : {}),
        })
        if (pretend)
          for (const planned of result.pretend) {
            ctx.out.line(`-- ${planned.migration}`)
            for (const statement of planned.statements) ctx.out.line(`${statement};`)
          }
        else if (result.rolledBack.length === 0) ctx.out.success('Nothing to roll back.')
        data = result
        break
      }
      case 'migrate:reset':
        data = await reset(connection, replay, common)
        break
      case 'migrate:refresh':
        data = await refresh(connection, replay, common)
        break
      case 'migrate:fresh':
        data = await fresh(connection, replay, common)
        break
    }
    if (pretend) return { data }
    await afterChange(ctx, root, connection, replay)
    const seeded =
      ctx.flags['seed'] === true && (command === 'migrate:refresh' || command === 'migrate:fresh')
        ? await seedWith(ctx, root, connection, replay, { appEnv })
        : []
    return { data: { result: data, seeded } }
  })
}

/** `db:seed` for migration-first projects (#100). */
export async function seedV2(
  ctx: CommandContextLike,
): Promise<{ readonly exitCode?: number; readonly data?: unknown }> {
  const tenantId = tenantFlag(ctx.flags['tenant'])
  const { root, appEnv } = project(ctx)
  requireForce(ctx, appEnv, 'db:seed')
  const className = str(ctx.flags['class'])
  const replay = await replayProject(root, replayTimeout(ctx))
  const { name, settings, migrationRole, runtime } = await commandDatabase(ctx, root, 'db:seed')
  const translate = accessTranslator(settings, migrationRole, runtime)
  let connection: Connection
  try {
    connection = await openDatabase(settings, { name: name ?? DEFAULT_CONNECTION })
  } catch (error) {
    throw translate(error)
  }
  // A seeded model that declares this connection (`connection: 'reports'`) finds it by name too.
  if (name !== undefined) useConnection(connection, name)
  try {
    const ran = await seedWith(ctx, root, connection, replay, {
      appEnv,
      ...(className !== undefined ? { className } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
    })
    return { data: { ran } }
  } catch (error) {
    throw translate(error)
  } finally {
    if (name !== undefined) forgetConnection(name)
    await connection.close()
  }
}

const forceFlag = {
  type: 'boolean',
  description: 'Allow changing the database when APP_ENV is production',
} as const
const seedFlag = {
  type: 'boolean',
  description: 'Run database/seeders/database.seeder.ts afterwards',
} as const
const isolatedFlag = {
  type: 'boolean',
  description: "Don't wait when another migrate holds the lock: report it and do nothing",
} as const
const databaseFlag = {
  type: 'string',
  description:
    'Use this connection from config/database.ts (its DB_<NAME>_* keys) instead of the default DB_* one',
} as const
const replayTimeoutFlag = {
  type: 'string',
  description:
    'How long replaying the migrations may take (30s, 2min; default 10s or DB_MIGRATION_REPLAY_TIMEOUT)',
} as const

/** The flags of `migrate:status` for migration-first projects. */
export const STATUS_V2_FLAGS: NonNullable<ContributedCommand['flags']> = {
  database: databaseFlag,
  'replay-timeout': replayTimeoutFlag,
}

/** The flags of `migrate` for migration-first projects. */
export const MIGRATE_V2_FLAGS: NonNullable<ContributedCommand['flags']> = {
  pretend: {
    type: 'boolean',
    description: 'Print the SQL the pending migrations would run; change nothing',
  },
  step: {
    type: 'boolean',
    description: 'One batch per migration, so they roll back one at a time',
  },
  seed: seedFlag,
  force: forceFlag,
  isolated: isolatedFlag,
  database: databaseFlag,
  'replay-timeout': replayTimeoutFlag,
}

/** The flags of `db:seed` for migration-first projects. */
export const SEED_V2_FLAGS: NonNullable<ContributedCommand['flags']> = {
  class: { type: 'string', description: 'Run one seeder, e.g. PostSeeder' },
  tenant: { type: 'string', description: 'Seed inside this tenant (a UUID)' },
  force: forceFlag,
  database: databaseFlag,
  'replay-timeout': replayTimeoutFlag,
}

function maintenanceCommand(
  name: 'migrate:rollback' | 'migrate:reset' | 'migrate:refresh' | 'migrate:fresh',
  description: string,
  flags: NonNullable<ContributedCommand['flags']>,
): ContributedCommand {
  return {
    name,
    description,
    destructive: true,
    flags: {
      force: forceFlag,
      isolated: isolatedFlag,
      database: databaseFlag,
      'replay-timeout': replayTimeoutFlag,
      ...flags,
    },
    run: (ctx) => maintenance(ctx, name),
  }
}

/** The migration-first commands that have no v1 counterpart. */
export const schemaCommands: readonly ContributedCommand[] = Object.freeze([
  maintenanceCommand(
    'migrate:rollback',
    'Roll back the last batch of migrations (or --step=N of them)',
    {
      step: { type: 'string', description: 'Roll back this many migrations' },
      batch: { type: 'string', description: 'Roll back this batch' },
      pretend: { type: 'boolean', description: 'Print the SQL; change nothing' },
    },
  ),
  maintenanceCommand('migrate:reset', 'Roll back every migration', {}),
  maintenanceCommand('migrate:refresh', 'Roll back every migration, then migrate again', {
    seed: seedFlag,
  }),
  maintenanceCommand('migrate:fresh', 'Drop every table, then migrate from scratch', {
    seed: seedFlag,
  }),
  {
    name: 'sync',
    description:
      'Regenerate .strutvane/ (types, resources.json, schema.json, SQL) from the migrations',
    flags: { 'replay-timeout': replayTimeoutFlag },
    async run(ctx) {
      const { root } = project(ctx)
      const replay = await replayForGeneration(ctx, root)
      fillModels(ctx, root, replay)
      const written = syncArtifacts(root, replay, (message) => ctx.out.warn(message))
      if (written.length === 0) ctx.out.success('.strutvane/ is up to date.')
      for (const file of written) ctx.out.success(`Updated ${file}`)
      return { data: { written } }
    },
  },
])

/**
 * Route `migrate`, `migrate:status` and `db:seed` to the migration-first implementation in v2
 * projects and to the given v1 command otherwise. The flags are the union of both.
 *
 * @example
 * const migrate = dispatchByProject(v1Migrate, migrateV2, MIGRATE_V2_FLAGS)
 */
export function dispatchByProject(
  v1: ContributedCommand,
  v2: ContributedCommand['run'],
  flags: NonNullable<ContributedCommand['flags']> = {},
): ContributedCommand {
  return {
    ...v1,
    flags: { ...v1.flags, ...flags },
    run: (ctx) =>
      isMigrationFirst(ctx.requireProject().root)
        ? runWithoutTenant(`node strut ${v1.name}`, () => v2(ctx))
        : v1.run(ctx),
  }
}
