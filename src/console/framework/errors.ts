/**
 * The CLI's error model (RFC-0003 applied to a terminal).
 *
 * Commands throw; they never print errors or call `process.exit` themselves. The runner turns
 * every thrown value into one {@link CliFailure} (stable code, catalog message, optional hint and
 * issues, exit code) and renders it the same way for every command, in text or `--json`. That is
 * what makes exit codes and the JSON schema dependable for CI.
 *
 * @module
 */
import type { IssueParam } from '../../contracts/index.ts'
import { type ErrorParams, StrutvaneError, ValidationError } from '../../core/index.ts'
import { EXIT, type ExitCode } from './exit-codes.ts'

/** One problem in a list (a field, a file, an env key), shaped like an RFC-0003 issue. */
export interface CliIssue {
  /** Where the problem is: a field path, a file path, an env key. Empty for general problems. */
  readonly path: readonly (string | number)[]
  /** A stable code for the problem, when one exists. */
  readonly code?: string
  readonly message: string
}

/** Options for {@link CliError}. */
export interface CliErrorOptions {
  readonly exitCode?: ExitCode
  readonly params?: ErrorParams
  readonly issues?: readonly CliIssue[]
  readonly cause?: unknown
  /** Partial results to include in the `--json` envelope (e.g. the checks `doctor` ran). */
  readonly data?: unknown
}

/**
 * An expected failure with a stable code. The message comes from the CLI catalog
 * (`cli.error.<code>`), rendered with `params`.
 */
export class CliError extends StrutvaneError {
  readonly exitCode: ExitCode
  readonly issues: readonly CliIssue[]
  readonly data: unknown

  constructor(code: string, options: CliErrorOptions = {}) {
    super(code, {
      ...(options.params === undefined ? {} : { params: options.params }),
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    })
    this.exitCode = options.exitCode ?? EXIT.FAILURE
    this.issues = Object.freeze([...(options.issues ?? [])])
    this.data = options.data
  }
}

/** Invalid usage (exit 2). */
export function usageError(code: string, params: ErrorParams = {}): CliError {
  return new CliError(code, { exitCode: EXIT.USAGE, params })
}

/** A normalised failure, ready to render. */
export interface CliFailure {
  readonly code: string
  readonly exitCode: ExitCode
  readonly params: ErrorParams
  readonly issues: readonly CliIssue[]
  /** The original error, for `--verbose` stack traces. */
  readonly error: unknown
  /** `true` when this was not an expected failure (a bug, or an unknown error from a plugin). */
  readonly unexpected: boolean
  /** Partial results for the `--json` envelope. */
  readonly data?: unknown
  /**
   * A variant of the catalog entry: `cli.error.<code>.<variant>` and `cli.hint.<code>.<variant>`
   * are used when they exist, else the plain keys (`sqlite` for a SQLite file that can't be
   * opened, whose fix is not "start the server").
   */
  readonly variant?: string
}

/**
 * Devkit error codes and their exit codes. Matched by `code` rather than `instanceof`, because a
 * plugin's installer may bundle its own copy of devkit, whose classes are different objects.
 */
const DEVKIT_EXIT: Readonly<Record<string, ExitCode>> = {
  path_outside_project: EXIT.VALIDATION,
  invalid_path: EXIT.VALIDATION,
  file_exists: EXIT.CONFLICT,
  file_not_found: EXIT.FAILURE,
  invalid_env_key: EXIT.VALIDATION,
  invalid_env_value: EXIT.VALIDATION,
  unsafe_env_path: EXIT.VALIDATION,
  env_write_failed: EXIT.FAILURE,
  invalid_package_json: EXIT.VALIDATION,
  local_dependency_spec: EXIT.VALIDATION,
  config_not_found: EXIT.VALIDATION,
  config_shape_unrecognised: EXIT.VALIDATION,
  invalid_installer: EXIT.FAILURE,
  installer_failed: EXIT.FAILURE,
  uninstall_not_supported: EXIT.FAILURE,
  invalid_generator: EXIT.FAILURE,
  generator_input_invalid: EXIT.VALIDATION,
  transaction_aborted: EXIT.FAILURE,
  interrupted_transaction: EXIT.FAILURE,
  // RFC-0029 §2.3: config/tenancy.ts can't be read for certain; the fix is in the app's files.
  tenancy_unreadable: EXIT.VALIDATION,
  // Not devkit's, but matched the same way: the registry compiler refusing to write via a link.
  unsafe_output_path: EXIT.VALIDATION,
  // The framework's: a project file that cannot be loaded, and a boot that never finished.
  project_invalid: EXIT.VALIDATION,
  boot_timeout: EXIT.FAILURE,
}

/**
 * The framework's `ServerListenError` codes (`node strut dev` / `node strut start` could not bind its address).
 * A taken or forbidden port is the user's configuration, not a bug: exit with the config code and
 * name the host, the port and how to change them. Matched by `code` plus the documented `host` and
 * `port` fields, never with `instanceof` (the framework is loaded from the project).
 */
const LISTEN_CODES: ReadonlySet<string> = new Set([
  'port_in_use',
  'port_access_denied',
  'address_not_available',
])

/** The listen-error shape the CLI relies on. */
interface ListenErrorLike extends Error {
  readonly code: string
  readonly host: string
  readonly port: number
}

function isListenError(value: unknown): value is ListenErrorLike {
  return (
    value instanceof Error &&
    'code' in value &&
    typeof value.code === 'string' &&
    LISTEN_CODES.has(value.code) &&
    'host' in value &&
    typeof value.host === 'string' &&
    'port' in value &&
    typeof value.port === 'number'
  )
}

function isIssueList(value: unknown): value is readonly { path: unknown; message: unknown }[] {
  return Array.isArray(value)
}

/** Copy issues from an unknown error, keeping only well-formed entries. */
function issuesOf(value: unknown): CliIssue[] {
  if (!isIssueList(value)) return []
  const out: CliIssue[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const path = Array.isArray(item.path)
      ? item.path.filter(
          (p): p is string | number => typeof p === 'string' || typeof p === 'number',
        )
      : []
    const code = 'code' in item && typeof item.code === 'string' ? item.code : undefined
    const message = typeof item.message === 'string' ? item.message : (code ?? 'Invalid value')
    out.push(code === undefined ? { path, message } : { path, code, message })
  }
  return out
}

/** The shape of core's `EnvValidationError` that the CLI relies on. */
interface EnvValidationLike extends Error {
  readonly problems: readonly unknown[]
}

/**
 * `true` for core's `EnvValidationError` (thrown by `defineEnv` when the app's `.env` does not match
 * its schema). Matched structurally, by the stable `name` core sets plus its documented `problems`
 * list, rather than with `instanceof`: a contributed command may bundle its own copy of core, whose
 * class is a different object. Never by message text.
 */
function isEnvValidationError(value: unknown): value is EnvValidationLike {
  return (
    value instanceof Error &&
    value.name === 'EnvValidationError' &&
    'problems' in value &&
    Array.isArray(value.problems)
  )
}

/**
 * Find an env validation error in `error` or its `cause` chain. Loading an app wraps failures
 * (core's `ProviderError` keeps the original as `cause`), and an invalid `.env` is still a
 * configuration error when it arrives wrapped. Bounded and cycle-safe.
 */
function findEnvValidationError(error: unknown): EnvValidationLike | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 8 && current instanceof Error && !seen.has(current); depth++) {
    if (isEnvValidationError(current)) return current
    seen.add(current)
    current = current.cause
  }
  return undefined
}

/** One env problem as an issue keyed by the variable name. Never includes the value (core's rule). */
function envIssues(problems: readonly unknown[]): CliIssue[] {
  const out: CliIssue[] = []
  for (const item of problems) {
    if (typeof item !== 'object' || item === null) continue
    const key = 'key' in item && typeof item.key === 'string' ? item.key : ''
    const message = 'message' in item && typeof item.message === 'string' ? item.message : 'Invalid'
    out.push({ path: key === '' ? [] : [key], message })
  }
  return out
}

function stringParams(params: ErrorParams, extra: Record<string, IssueParam>): ErrorParams {
  return { ...params, ...extra }
}

/**
 * `true` for core's `ProviderError` raised while a provider booted: a service the app needs at
 * startup (database, cache, mail) failed. That is the environment, not a bug. Matched by the stable
 * `name` and the documented `phase` and `provider` fields, never with `instanceof` (core may be
 * loaded from the project).
 */
function isBootFailure(value: unknown): value is Error & { readonly provider: string } {
  return (
    value instanceof Error &&
    value.name === 'ProviderError' &&
    'phase' in value &&
    value.phase === 'boot' &&
    'provider' in value &&
    typeof value.provider === 'string'
  )
}

/**
 * The shape of the framework's `BootError` (`foundation/boot-error.ts`), matched by shape: the
 * console layer does not import the application layer.
 */
/**
 * The framework's friendly errors that carry their own fix: a `BootError`, and the migration
 * errors (`SchemaError`, `MigrationError`, `SandboxError`) that `migrate`, `make:migration` and the
 * replay sandbox throw, and a `SeederError` (a seeder that stopped on an ORM error, such as a
 * second `db:seed` meeting its own rows). They used to fall through to "Unexpected error … report
 * the bug", losing their hint. A `DatabaseAccessError` (a missing GRANT) exits with the database
 * code (5).
 */
const HINTED_ERRORS: ReadonlySet<string> = new Set([
  'BootError',
  'SchemaError',
  'MigrationError',
  'SandboxError',
  'SeederError',
  // The database refused a valid login the rights a command needs: its hint is the GRANT to run
  // (acceptance B-14: it was "Unexpected error … report the bug").
  'DatabaseAccessError',
])

/** Hinted errors that mean a run failed against the database, not that the input was bad. */
const FAILED_RUNS: ReadonlySet<string> = new Set(['MigrationError', 'SeederError'])

function isBootErrorLike(
  error: unknown,
): error is Error & { readonly code: string; readonly hint: string } {
  return (
    error instanceof Error &&
    HINTED_ERRORS.has(error.name) &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { hint?: unknown }).hint === 'string'
  )
}

/**
 * The string values of a BootError's `params` (RFC-0003 catalog parameters), read by shape so a
 * framework copy loaded from the project works too. Anything that is not a plain string is left
 * out: params reach the terminal and `--json`, and a catalog formats only what it expects.
 */
function bootErrorParams(error: Error): Record<string, string> {
  const params: unknown = (error as { params?: unknown }).params
  if (typeof params !== 'object' || params === null) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params))
    if (typeof value === 'string' && key !== 'detail') out[key] = value
  return out
}

/** The fields of the framework's `DatabaseConnectionError` the CLI renders. */
interface ConnectionErrorLike extends Error {
  readonly code:
    | 'database_unreachable'
    | 'database_login_failed'
    | 'database_missing'
    | 'database_public_key_required'
  readonly engine: string
  readonly engineName: string
  readonly where: string
  readonly username: string
  readonly keys: string
  readonly detail: string
}

const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'database_unreachable',
  'database_login_failed',
  'database_missing',
  'database_public_key_required',
])

/** Hint variants a `DatabaseConnectionError` may ask for (anything else is ignored). */
const CONNECTION_VARIANTS: ReadonlySet<string> = new Set(['pinned_key'])

/** The error's catalog variant: `sqlite` for SQLite, else a known variant it carries, if any. */
function connectionVariant(error: ConnectionErrorLike): string | undefined {
  if (error.engine === 'sqlite') return 'sqlite'
  const variant: unknown = Reflect.get(error, 'variant')
  return typeof variant === 'string' && CONNECTION_VARIANTS.has(variant) ? variant : undefined
}

/** Codes whose `--json` `data` names the user the command signed in as. */
const SIGN_IN_CODES: ReadonlySet<string> = new Set([
  'database_login_failed',
  'database_public_key_required',
])

/**
 * The connection's key prefix (`DB_`, `DB_REPORTS_`) from the error, for hints that name exact
 * keys; `DB_` when the framework that threw it is older than the field, or it isn't a key prefix.
 */
function prefixOf(error: ConnectionErrorLike): string {
  const prefix: unknown = Reflect.get(error, 'prefix')
  return typeof prefix === 'string' && /^DB_(?:[A-Z0-9_]+_)?$/.test(prefix) ? prefix : 'DB_'
}

/**
 * `true` for the framework's `DatabaseConnectionError` (framework#60): the database could not be
 * reached, refused the login, does not exist (framework#64), or needs its public key for a
 * sign-in without TLS (framework#70). Matched by name, code and its documented string fields,
 * never with `instanceof` (the framework is loaded from the project). Every field is already free
 * of secrets (the framework redacts the driver's words).
 */
function isConnectionError(error: unknown): error is ConnectionErrorLike {
  if (!(error instanceof Error) || error.name !== 'DatabaseConnectionError') return false
  const fields = error as unknown as Readonly<Record<string, unknown>>
  return (
    typeof fields['code'] === 'string' &&
    CONNECTION_CODES.has(fields['code']) &&
    ['engine', 'engineName', 'where', 'username', 'keys', 'detail'].every(
      (name) => typeof fields[name] === 'string',
    )
  )
}

/**
 * A missing database's name and its `CREATE DATABASE` statements (framework#64), read field by
 * field: the name as a string (else `''`), the statements as the strings among them (else `[]`).
 * Each statement is one complete statement, for a database administrator to run.
 */
function missingOf(error: Error): { database: string; statements: string[] } {
  const { database, statements } = error as { database?: unknown; statements?: unknown }
  return {
    database: typeof database === 'string' ? database : '',
    statements: Array.isArray(statements)
      ? statements.filter((statement): statement is string => typeof statement === 'string')
      : [],
  }
}

/**
 * `true` for the ORM's `OrmUsageError` (`invalid_model_options`, `unknown_relation`, …): the
 * app's code used the ORM in a way it names precisely, with the fix in the message. That is the
 * app's code to fix, not a framework bug: exit 3 like the other errors that carry their own fix
 * (framework#62). Matched by name and a string `code`, never with `instanceof`.
 */
function isOrmUsageError(error: unknown): error is Error & { readonly code: string } {
  return (
    error instanceof Error &&
    error.name === 'OrmUsageError' &&
    typeof (error as { code?: unknown }).code === 'string'
  )
}

/**
 * A `DatabaseAccessError`'s `grants` (each a single complete statement, ready for one line) and
 * whose rights they are (`grantsFor`), for the `--json` data. Tools show them with the hint.
 */
function grantsOf(error: Error): { grants: string[]; grantsFor?: 'runtime' | 'migration' } {
  const { grants, grantsFor } = error as { grants?: unknown; grantsFor?: unknown }
  return {
    grants: Array.isArray(grants)
      ? grants.filter((grant): grant is string => typeof grant === 'string')
      : [],
    ...(grantsFor === 'runtime' || grantsFor === 'migration' ? { grantsFor } : {}),
  }
}

/** Normalise anything thrown into a {@link CliFailure}. Never throws. */
export function toFailure(error: unknown): CliFailure {
  if (error instanceof CliError) {
    return {
      code: error.code,
      exitCode: error.exitCode,
      params: error.params,
      issues: error.issues,
      error,
      unexpected: false,
      ...(error.data === undefined ? {} : { data: error.data }),
    }
  }
  // An invalid .env is the user's configuration, not a bug: list the problems and how to fix them,
  // without the "report the bug" hint, and exit with the validation code (docs/09 §1.4: config, env).
  const envError = findEnvValidationError(error)
  if (envError !== undefined) {
    const issues = envIssues(envError.problems)
    return {
      code: 'env_invalid',
      exitCode: EXIT.VALIDATION,
      params: { count: issues.length },
      issues,
      error,
      unexpected: false,
    }
  }
  if (isListenError(error)) {
    return {
      code: error.code,
      exitCode: EXIT.VALIDATION,
      // Strings, so the catalog never formats a port as "3,000".
      params: { host: error.host, port: String(error.port), detail: error.message },
      issues: [],
      error,
      unexpected: false,
    }
  }
  // An application's BootError (bad config, a weak key, an unknown middleware…) is the user's
  // configuration, not a bug: its own code, message and hint, and the validation exit code.
  if (isBootErrorLike(error)) {
    // Where a migration problem is: the static gate's file:line:col, else the migration file.
    const where = [
      (error as { location?: unknown }).location,
      (error as { migration?: unknown }).migration,
    ].find((value): value is string => typeof value === 'string' && value !== '')
    return {
      code: error.code,
      // A migration or a seeder that failed against the database is a failure, not bad input.
      exitCode:
        error.name === 'DatabaseAccessError'
          ? EXIT.DATABASE
          : FAILED_RUNS.has(error.name)
            ? EXIT.FAILURE
            : EXIT.VALIDATION,
      params: {
        // A BootError's catalog values (`params.origin` of `app_url_not_https`), for a code with
        // its own `cli.error.<code>` entry; `detail` (message + hint) stays the fallback.
        ...bootErrorParams(error),
        detail: `${where === undefined ? '' : `${where}: `}${error.message}
  → ${error.hint}`,
      },
      issues: [],
      error,
      unexpected: false,
      data: {
        code: error.code,
        message: error.message,
        hint: error.hint,
        // The GRANT statements of the hint, one complete statement each, and whose rights they
        // are (framework#59), so tools show them one per line, with the hint, instead of
        // reading them back out of it.
        ...(error.name === 'DatabaseAccessError' ? grantsOf(error) : {}),
      },
    }
  }
  // The database is down, refused the login (framework#60) or does not exist (framework#64): its
  // own code, the catalog's message and hint, and the database exit code. Never a password or a
  // URL: only where, who, which database and which .env keys to check.
  if (isConnectionError(error)) {
    const missing = error.code === 'database_missing' ? missingOf(error) : undefined
    // A missing database whose name no statement can be written for: the hint says it in words.
    const variant =
      error.engine !== 'sqlite' && missing !== undefined && missing.statements.length === 0
        ? 'manual'
        : connectionVariant(error)
    return {
      code: error.code,
      exitCode: EXIT.DATABASE,
      params: {
        engine: error.engineName,
        where: error.where,
        user: error.username,
        keys: error.keys,
        detail: error.detail,
        prefix: prefixOf(error),
        ...(missing === undefined
          ? {}
          : {
              // Quoted, or "(name not shown)" when the framework withheld it.
              database: missing.database === '' ? '(name not shown)' : `"${missing.database}"`,
              statement: missing.statements.join(' '),
            }),
      },
      issues: [],
      error,
      unexpected: false,
      ...(variant === undefined ? {} : { variant }),
      data: {
        code: error.code,
        engine: error.engine,
        where: error.where,
        ...(SIGN_IN_CODES.has(error.code) ? { user: error.username } : {}),
        ...(missing === undefined ? {} : { database: missing.database }),
        keys: error.keys,
        // The CREATE DATABASE statement, one complete statement each like `grants`: tools show
        // it with the hint, for a database administrator to run (framework#64).
        ...(missing === undefined ? {} : { statements: missing.statements }),
      },
    }
  }
  // The app's code used the ORM wrongly (framework#62): its code and message, exit 3.
  if (isOrmUsageError(error)) {
    return {
      code: error.code,
      exitCode: EXIT.VALIDATION,
      params: { detail: error.message },
      issues: [],
      error,
      unexpected: false,
      data: { code: error.code, message: error.message },
    }
  }
  if (isBootFailure(error)) {
    return {
      code: 'boot_failed',
      exitCode: EXIT.FAILURE,
      params: { provider: error.provider, detail: error.message },
      issues: [],
      error,
      unexpected: false,
    }
  }
  if (error instanceof ValidationError) {
    return {
      code: 'validation_failed',
      exitCode: EXIT.VALIDATION,
      params: {},
      issues: issuesOf(error.issues),
      error,
      unexpected: false,
    }
  }
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    const exitCode = DEVKIT_EXIT[error.code]
    if (exitCode !== undefined) {
      return {
        code: error.code,
        exitCode,
        params: { detail: error.message },
        issues: 'issues' in error ? issuesOf(error.issues) : [],
        error,
        unexpected: false,
      }
    }
    if (error instanceof StrutvaneError) {
      return {
        code: error.code,
        exitCode: EXIT.FAILURE,
        params: stringParams(error.params, { detail: error.message }),
        issues: 'issues' in error ? issuesOf(error.issues) : [],
        error,
        unexpected: false,
      }
    }
  }
  const detail = error instanceof Error ? error.message : String(error)
  return {
    code: 'internal_error',
    exitCode: EXIT.FAILURE,
    params: { detail },
    issues: [],
    error,
    unexpected: true,
  }
}
