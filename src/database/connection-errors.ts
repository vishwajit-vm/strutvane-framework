/**
 * "The database server is down", "the login was refused" and "the database does not exist", told
 * as what they are, with stable codes (framework#60, framework#64).
 *
 * All three used to reach the CLI as `internal_error` ("Unexpected error … report the bug", exit
 * 1), so tools such as create-strutvane had to match the driver's own words to tell them apart.
 * None is a framework bug, and each has a clear fix: start the server or point the settings at it;
 * fix the user name or password; create the database or point the settings at the right one.
 *
 * | Code | Engine | Recognised by |
 * |---|---|---|
 * | `database_unreachable` | PostgreSQL, MySQL, MariaDB | a socket error `code` (`ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`), PostgreSQL `57P03` (starting up, shutting down), node-postgres' "Connection terminated…" / "timeout expired", mysql2's `PROTOCOL_CONNECTION_LOST` |
 * | `database_unreachable` | SQLite | `node:sqlite` result codes `SQLITE_CANTOPEN` (14: the folder is missing, the path is a folder, no permission), `SQLITE_NOTADB` (26: not a SQLite file) and `SQLITE_READONLY` (8: the file or folder may not be written), extended codes included |
 * | `database_login_failed` | PostgreSQL | SQLSTATE `28P01` (wrong password) and `28000` (no such role, or no `pg_hba.conf` entry) |
 * | `database_login_failed` | MySQL, MariaDB | errno 1045 (`ER_ACCESS_DENIED_ERROR`) and 1698 (`ER_ACCESS_DENIED_NO_PASSWORD_ERROR`) |
 * | `database_public_key_required` | MySQL, MariaDB | mysql2's `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` (3.26+): the sign-in needs the server's RSA public key, the connection has no TLS, and neither `DB_SERVER_PUBLIC_KEY` nor `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true` is set (RFC-0007 amendment 1) |
 * | `database_missing` | PostgreSQL | SQLSTATE `3D000` (`invalid_catalog_name`: "database … does not exist") |
 * | `database_missing` | MySQL, MariaDB | errno 1049 (`ER_BAD_DB_ERROR`: "Unknown database …") |
 *
 * A missing database carries the one `CREATE DATABASE` statement that creates it
 * ({@link createDatabaseStatements}), for a database administrator to run, when the server's
 * own words confirm the name. The app never runs it:
 * its runtime role creates nothing (ADR-0007 rule 4), and creating databases needs rights no app
 * role should hold. MySQL answers a login that has no rights on a missing database with errno
 * 1044 ("access denied … to database"), not 1049, before it says whether the database exists;
 * that stays `database_permission_denied` with its GRANT, as before.
 *
 * SQLite has no logins and no separate databases, so it never gets `database_login_failed` or
 * `database_missing`. A SQLite file that does not exist yet in an existing folder is not an
 * error: SQLite creates it, as before.
 *
 * **Secrets never leave.** {@link DatabaseConnectionError} carries where the server is (host and
 * port, socket or SQLite file), the user name and which `.env` keys to check, never a password,
 * `DB_URL` or a connection string, and never the driver's error object (no `cause`: the CLI
 * doesn't print one, and a driver error's other fields, inner errors or causes may hold the
 * connection string). What it shows of the driver:
 * - a refused login, or a sign-in that needs the server's public key: only the driver's error
 *   code (`28P01`, `ER_ACCESS_DENIED_ERROR (errno 1045)`), never its text, which can quote what
 *   was sent;
 * - anything else: the driver's words after {@link redactDetail} (credentials in any
 *   `scheme://…@` and `password=…` removed), or only its error code when a configured secret
 *   (password or URL, in any of the forms {@link secretForms} lists) appears in them. The text
 *   says "(driver message not shown)", never why, so it says nothing about the password.
 *
 * What can't be hidden: the user name is shown, so a password equal to the user name is shown
 * with it; and a password that is a common word of the driver's messages ("connect", "refused")
 * hides those messages, which tells someone who reads them that the password is such a word.
 * The framework has no check that refuses such passwords; choose real ones.
 *
 * The HTTP layer is unchanged: a request that cannot reach the database stays a 500 whose problem
 * says nothing about hosts or users.
 *
 * @module
 */

/** How deep a `cause` chain is followed (a wrapper around the driver's error). */
const MAX_DEPTH = 5

/** The stable codes of {@link DatabaseConnectionError}. */
export type ConnectionFailureCode =
  | 'database_unreachable'
  | 'database_login_failed'
  | 'database_missing'
  | 'database_public_key_required'

/** The engines a connection can use. */
export type ConnectionEngine = 'pgsql' | 'mysql' | 'mariadb' | 'sqlite'

/** Socket errors that mean the server did not answer (Node's `code` on the driver's error). */
const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
])

/**
 * node-postgres' own words for a server that closed or never opened the connection (pg 8.x
 * `lib/client.js`, pg-pool `index.js`): these errors have no `code`.
 */
const PG_TERMINATED =
  /^(?:Connection terminated(?: unexpectedly| due to connection timeout)?|timeout expired|timeout exceeded when trying to connect)$/

/** PostgreSQL SQLSTATEs of a refused login. */
const PG_LOGIN: ReadonlySet<string> = new Set(['28P01', '28000'])
/** MySQL / MariaDB errnos of a refused login. */
const MYSQL_LOGIN: ReadonlySet<number> = new Set([1045, 1698])
/** PostgreSQL's SQLSTATE for a database that does not exist (`invalid_catalog_name`). */
const PG_MISSING = '3D000'
/** MySQL / MariaDB errno for a database that does not exist (`ER_BAD_DB_ERROR`). */
const MYSQL_MISSING = 1049
/**
 * mysql2's code (3.26+) for a `caching_sha2_password` / `sha256_password` sign-in that needs the
 * server's RSA public key over a connection without TLS, when the client may not ask for it.
 */
const MYSQL_PUBLIC_KEY_REFUSED = 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'
/** SQLite primary result codes for a file that can't be used: CANTOPEN, NOTADB, READONLY. */
const SQLITE_UNUSABLE: ReadonlySet<number> = new Set([14, 26, 8])

/** The fields of a driver error read here (each checked before use). */
interface DriverFields {
  readonly code?: unknown
  readonly errno?: unknown
  readonly errcode?: unknown
  readonly cause?: unknown
}

/** `error`, then its causes, then (one level) an `AggregateError`'s errors. Cycle-safe, bounded. */
function candidates(error: unknown): Error[] {
  const found: Error[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (
    let depth = 0;
    depth < MAX_DEPTH && current instanceof Error && !seen.has(current);
    depth++
  ) {
    seen.add(current)
    found.push(current)
    if (current instanceof AggregateError)
      for (const inner of current.errors) if (inner instanceof Error) found.push(inner)
    current = (current as DriverFields).cause
  }
  return found
}

function codeOf(error: Error, engine: ConnectionEngine): ConnectionFailureCode | undefined {
  const { code, errno, errcode } = error as DriverFields
  if (engine === 'sqlite') {
    // node:sqlite: code ERR_SQLITE_ERROR and the SQLite result code (extended codes keep the
    // primary one in the low byte: 526 is SQLITE_CANTOPEN_ISDIR).
    return code === 'ERR_SQLITE_ERROR' &&
      typeof errcode === 'number' &&
      SQLITE_UNUSABLE.has(errcode & 0xff)
      ? 'database_unreachable'
      : undefined
  }
  if (engine !== 'pgsql' && code === MYSQL_PUBLIC_KEY_REFUSED) return 'database_public_key_required'
  if (engine === 'pgsql' && typeof code === 'string' && PG_LOGIN.has(code))
    return 'database_login_failed'
  if (engine !== 'pgsql' && typeof errno === 'number' && MYSQL_LOGIN.has(errno))
    return 'database_login_failed'
  if (engine === 'pgsql' && code === PG_MISSING) return 'database_missing'
  if (engine !== 'pgsql' && errno === MYSQL_MISSING) return 'database_missing'
  if (typeof code === 'string' && NETWORK_CODES.has(code)) return 'database_unreachable'
  if (engine === 'pgsql' && (code === '57P03' || PG_TERMINATED.test(error.message)))
    return 'database_unreachable'
  if (engine !== 'pgsql' && code === 'PROTOCOL_CONNECTION_LOST') return 'database_unreachable'
  return undefined
}

/**
 * Whether `error` (or its `cause` chain, or an `AggregateError`'s errors) means the database
 * could not be reached, refused the login or does not exist, and the driver error that says so.
 *
 * @example
 * connectionFailure(socketError, 'pgsql') // socketError: node-postgres' "connect ECONNREFUSED …" error
 * // { code: 'database_unreachable', driverError: … }
 */
export function connectionFailure(
  error: unknown,
  engine: ConnectionEngine,
): { readonly code: ConnectionFailureCode; readonly driverError: Error } | undefined {
  const list = candidates(error)
  // The most specific wins: a sign-in that needs the key, then a refused login, then a missing
  // database (a server checks the login first), then a socket error further down the same chain.
  const order = [
    'database_public_key_required',
    'database_login_failed',
    'database_missing',
    'database_unreachable',
  ] as const
  for (const wanted of order) {
    for (const candidate of list)
      if (codeOf(candidate, engine) === wanted) return { code: wanted, driverError: candidate }
  }
  return undefined
}

/**
 * Who could not connect, and where: what {@link DatabaseConnectionError} reports. Built from the
 * settings the command used; nothing here may be a secret except {@link secrets}, which is only
 * used to keep secrets out of the driver's words.
 *
 * @example
 * const target: ConnectionTarget = { engine: 'pgsql', where: '127.0.0.1:5432', username: 'app', keys: 'DB_HOST / DB_PORT', loginKeys: 'DB_USERNAME / DB_PASSWORD', database: 'crm', databaseKeys: 'DB_DATABASE', secrets: [password] }
 */
export interface ConnectionTarget {
  readonly engine: ConnectionEngine
  /** Host and port, socket path, the URL's host, or the SQLite file. Never credentials. */
  readonly where: string
  /** The user the command signed in as (`''` for SQLite, or when the driver picks its default). */
  readonly username: string
  /** The `.env` keys that say where the server is (`DB_HOST / DB_PORT`, `DB_URL`, `DB_DATABASE`). */
  readonly keys: string
  /** The `.env` keys of the login (`DB_USERNAME / DB_PASSWORD`, `DB_MIGRATION_URL`, …). */
  readonly loginKeys: string
  /**
   * The database the command asked for: the URL's path, else `DB_DATABASE` (`''` for SQLite,
   * whose file is {@link where}).
   */
  readonly database: string
  /** The `.env` key that names {@link database} (`DB_DATABASE`, `DB_URL`, `DB_MIGRATION_URL`). */
  readonly databaseKeys: string
  /**
   * PostgreSQL only: the owner role (`DB_MIGRATION_*`) the command signed in as, which a created
   * database should belong to (ADR-0007: migrations run as the owner, the app's role owns
   * nothing). Absent when the command signed in as the app's own role.
   */
  readonly owner?: string
  /** Values that must never be shown: passwords and URLs of this connection. */
  readonly secrets: readonly string[]
  /** The connection's key prefix (`DB_`, `DB_REPORTS_`), for the keys a hint names. Default `DB_`. */
  readonly prefix?: string
  /**
   * A MySQL server public key is pinned (`DB_SERVER_PUBLIC_KEY`): a refused login may also mean the
   * key no longer matches the server, so its hint says to check that too.
   */
  readonly pinnedPublicKey?: boolean
}

/**
 * The catalog variants a {@link DatabaseConnectionError} may ask for (`cli.hint.<code>.<variant>`):
 * `pinned_key` for a refused login while a server public key is pinned.
 */
export type ConnectionFailureVariant = 'pinned_key'

/**
 * The longest driver text that is checked and shown. A longer one is not shown at all (only the
 * driver's code): it is not cut first, because a cut can split a secret so that the check misses
 * it. Driver messages are a line or two; the limit also bounds the work done on hostile text.
 */
export const MAX_DETAIL_LENGTH = 2_000

/** A character of a URL scheme after its first letter (RFC 3986: `ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )`). */
const SCHEME_CHAR = /[A-Za-z0-9+.-]/
const LETTER = /[A-Za-z]/
const SPACE = /\s/

/**
 * `text` with the credentials part of every `scheme://user:password@` (or `scheme://user@`) // trufflehog:ignore
 * replaced by `[redacted]`: everything from `://` up to the LAST `@` before the next space, so a
 * password with an unencoded `@` or `/` is removed whole. It may remove more than the
 * credentials (fail closed), never less.
 *
 * A single left-to-right scan with `indexOf` (no regular expression), linear in the length of
 * `text`: a pattern with a greedy run before `@` backtracks quadratically on text such as
 * `a://a://…`. Exported for tests only.
 *
 * @internal
 * @example
 * stripUrlCredentials('at mysql://root:p@ss@db:3306/x') // 'at mysql://[redacted]@db:3306/x' // trufflehog:ignore
 */
export function stripUrlCredentials(text: string): string {
  let out = ''
  let copied = 0 // text before this index is already in `out`
  let floor = 0 // a scheme never starts before this index (it was scanned already)
  let segmentEnd = -1 // the next whitespace (or the end) after the current `://`
  let lastAt = -1 // the last `@` before `segmentEnd`
  for (let index = text.indexOf('://'); index !== -1; index = text.indexOf('://', index + 3)) {
    // The scheme: the run of scheme characters before `://`, starting at its first letter.
    let start = index
    while (start > floor && SCHEME_CHAR.test(text.charAt(start - 1))) start--
    while (start < index && !LETTER.test(text.charAt(start))) start++
    floor = index + 3
    if (start === index) continue
    if (index >= segmentEnd) {
      // One forward pass to the next space, noting the last `@` on the way (a backward
      // `lastIndexOf` could run past the segment, making the whole scan quadratic).
      segmentEnd = index + 3
      lastAt = -1
      while (segmentEnd < text.length && !SPACE.test(text.charAt(segmentEnd))) {
        if (text.charAt(segmentEnd) === '@') lastAt = segmentEnd
        segmentEnd++
      }
    }
    if (lastAt < index + 3) continue
    out += `${text.slice(copied, index + 3)}[redacted]`
    copied = lastAt
    // Everything up to that `@` is gone; a later `://` in the same run has no `@` after it.
    index = lastAt - 2
    floor = lastAt
  }
  return out + text.slice(copied)
}

/** `password=…` / `pwd=…` in a libpq-style connection string (text is at most MAX_DETAIL_LENGTH long). */
const KEYWORD_PASSWORD = /\b(password|pwd)\s*=\s*('[^']*'|"[^"]*"|\S+)/gi

/** `decodeURIComponent`, or `undefined` for text that isn't valid percent-encoding. */
function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text)
  } catch {
    return undefined
  }
}

/** `encodeURIComponent`, or `undefined` for text it refuses (a lone surrogate). */
function encoded(text: string): string | undefined {
  try {
    return encodeURIComponent(text)
  } catch {
    return undefined
  }
}

/** The WHATWG URL serialiser's form of `secret` as a password (`new URL(…).password`). */
function urlPasswordForm(secret: string): string {
  const url = new URL('db://h')
  url.password = secret
  return url.password
}

/**
 * The forms a secret may take in a driver's text: as set; URL-decoded; `encodeURIComponent`; the
 * same with `!'()*~` percent-encoded too (RFC 3986's strict form); and the form `new URL()`
 * writes into a URL's password. Exported for tests only.
 *
 * @internal
 * @example
 * secretForms("p'ss") // ["p'ss", "p%27ss", …]
 */
export function secretForms(secret: string): string[] {
  const forms = new Set([secret, urlPasswordForm(secret)])
  const plain = decoded(secret)
  if (plain !== undefined) forms.add(plain)
  const component = encoded(secret)
  if (component !== undefined) {
    forms.add(component)
    forms.add(
      component.replace(/[!'()*~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`),
    )
  }
  return [...forms].filter((form) => form !== '')
}

/** `text` with every `%XX` escape in lower case, so `%2a` and `%2A` compare equal. */
const lowerEscapes = (text: string): string =>
  text.replace(/%[0-9a-f]{2}/gi, (hex) => hex.toLowerCase())

/**
 * The driver's words with every credential removed, or `undefined` when a configured secret
 * still appears in them, or when they are longer than {@link MAX_DETAIL_LENGTH} (the caller then
 * shows the driver's error code instead). Never returns a text with a secret in it, and never a
 * text where a secret was cut out letter by letter (that would show where the secret's letters
 * are).
 *
 * @example
 * redactDetail('connect to postgres://app:s3cret@db:5432/crm failed', []) // trufflehog:ignore
 * // 'connect to postgres://[redacted]@db:5432/crm failed'
 * redactDetail('connect to postgres://app:s3cret@db:5432/crm failed', ['s3cret']) // undefined // trufflehog:ignore
 */
export function redactDetail(text: string, secrets: readonly string[]): string | undefined {
  // Too long to check safely and cheaply: not shown (never cut first, see MAX_DETAIL_LENGTH).
  if (text.length > MAX_DETAIL_LENGTH) return undefined
  // Checked on the driver's own text (and on it percent-decoded, and with its escapes in one
  // case): a configured URL is withheld whole, even though removing its credentials alone would
  // hide the password (the URL is a connection string).
  const texts = [lowerEscapes(text), decoded(text)].filter((item) => item !== undefined)
  const leaks = secrets
    .flatMap(secretForms)
    .some((form) => texts.some((item) => item.includes(lowerEscapes(form))))
  if (leaks) return undefined
  return stripUrlCredentials(text).replace(KEYWORD_PASSWORD, '$1=[redacted]')
}

/** The driver's text: its message, or (an `AggregateError` without one) its errors' messages. */
function driverText(error: Error): string {
  if (error.message.trim() !== '') return error.message.trim()
  if (error instanceof AggregateError) {
    const inner = new Set(
      error.errors
        .filter((item): item is Error => item instanceof Error)
        .map((item) => item.message.trim())
        .filter((message) => message !== ''),
    )
    if (inner.size > 0) return [...inner].join('; ')
  }
  const { code } = error as DriverFields
  return typeof code === 'string' ? code : error.name
}

/**
 * The driver's error code, shown instead of its words (`ECONNREFUSED`, `28P01`,
 * `ER_ACCESS_DENIED_ERROR (errno 1045)`, `SQLite code 14`). Only codes, never text the driver
 * took from the connection settings. Exported for tests only.
 *
 * @internal
 * @example
 * driverCode(mysqlAccessDenied) // 'ER_ACCESS_DENIED_ERROR (errno 1045)'
 */
export function driverCode(error: Error): string {
  const { code, errno, errcode } = error as DriverFields
  // Driver codes are short identifiers; anything else is not shown.
  const name = typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined
  if (typeof errno === 'number' && errno > 0)
    return name === undefined ? `errno ${errno}` : `${name} (errno ${errno})`
  if (typeof errcode === 'number') return `SQLite code ${errcode}`
  return name ?? 'no code'
}

/** What a withheld message says: neutral, so it tells nothing about why. */
export const NOT_SHOWN = '(driver message not shown)'

/**
 * Characters no statement is written with: control characters (a line break would split the
 * statement a tool shows on one line, an escape sequence would rewrite the terminal), format
 * characters (bidirectional overrides and zero-width characters make the text read differently
 * from what runs) and line or paragraph separators.
 */
const UNSAFE_NAME_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const UNSAFE_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/**
 * `name` safe to print: every {@link UNSAFE_NAME_CHAR} written as `\u{…}` (so an escape sequence
 * or a bidirectional override in a configured name can't rewrite the terminal or the line), and
 * an ill-formed one made well-formed. The statement is never built from this form.
 */
function displayName(name: string): string {
  return name
    .toWellFormed()
    .replace(UNSAFE_NAME_CHARS, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`)
}

/** The longest PostgreSQL identifier, in bytes (`NAMEDATALEN - 1`); a longer one is cut. */
const PG_MAX_IDENTIFIER_BYTES = 63
/** The longest MySQL / MariaDB database name, in characters. */
const MYSQL_MAX_DATABASE_CHARS = 64

/** A PostgreSQL identifier the server keeps exactly as written, or `undefined`. */
function pgIdentifier(name: string): string | undefined {
  if (
    name === '' ||
    UNSAFE_NAME_CHAR.test(name) ||
    new TextEncoder().encode(name).length > PG_MAX_IDENTIFIER_BYTES ||
    !name.isWellFormed()
  )
    return undefined
  // Inside double quotes only `"` is special; it is doubled. No backslash escapes in identifiers.
  return `"${name.replaceAll('"', '""')}"`
}

/** A MySQL / MariaDB database name the server accepts exactly as written, quoted, or `undefined`. */
function mysqlIdentifier(name: string): string | undefined {
  const chars = [...name]
  if (
    name === '' ||
    UNSAFE_NAME_CHAR.test(name) ||
    !name.isWellFormed() ||
    chars.length > MYSQL_MAX_DATABASE_CHARS ||
    // MySQL refuses names that end in a space and characters outside the Basic Multilingual Plane.
    name.endsWith(' ') ||
    chars.some((char) => (char.codePointAt(0) ?? 0) > 0xffff) ||
    // The server reads a backslash inside backticks as a plain character, but some command-line
    // clients an administrator pastes into may not, and would then end the name elsewhere.
    name.includes('\\')
  )
    return undefined
  // Inside backticks only the backtick is special; it is doubled (`NO_BACKSLASH_ESCAPES` and
  // `ANSI_QUOTES` don't change that).
  return `\`${name.replaceAll('`', '``')}\``
}

/**
 * The statement that creates the missing database, for a database administrator to run: `[]`
 * when the name (or the owner's) can't be written so that the server reads it exactly as
 * configured. Then the hint says what to do in words: a statement that creates a different
 * database is worse than none.
 *
 * - PostgreSQL: `CREATE DATABASE "name";`, with `OWNER "role"` when migrations sign in as an
 *   owner role (`DB_MIGRATION_*`), so that role can create the tables (on PostgreSQL 15 and later
 *   the `public` schema belongs to the database's owner). Never the app's own role: it owns
 *   nothing (ADR-0007 rule 4).
 * - MySQL / MariaDB: ``CREATE DATABASE `name` CHARACTER SET utf8mb4;`` (MariaDB's default
 *   character set may still be `latin1`).
 *
 * Each entry is exactly one complete statement (no `;` outside quotes but the last), like
 * `DatabaseAccessError.grants`. Exported for tests only.
 *
 * @internal
 * @example
 * createDatabaseStatements('pgsql', 'crm', 'crm_owner') // ['CREATE DATABASE "crm" OWNER "crm_owner";']
 * createDatabaseStatements('mysql', 'cr`m') // ['CREATE DATABASE `cr``m` CHARACTER SET utf8mb4;']
 */
export function createDatabaseStatements(
  engine: Exclude<ConnectionEngine, 'sqlite'>,
  database: string,
  owner?: string,
): string[] {
  if (engine === 'pgsql') {
    const name = pgIdentifier(database)
    const role = owner === undefined ? '' : pgIdentifier(owner)
    if (name === undefined || role === undefined) return []
    return [`CREATE DATABASE ${name}${role === '' ? '' : ` OWNER ${role}`};`]
  }
  const name = mysqlIdentifier(database)
  return name === undefined ? [] : [`CREATE DATABASE ${name} CHARACTER SET utf8mb4;`]
}

/**
 * The database the server says is missing, read from its English message (PostgreSQL
 * `database "…" does not exist`, MySQL / MariaDB `Unknown database '…'`; neither escapes quotes
 * in the name), or `undefined` when the message has another shape (a translated server).
 */
function reportedDatabase(error: Error, engine: ConnectionEngine): string | undefined {
  const match =
    engine === 'pgsql'
      ? /^database "(.*)" does not exist$/su.exec(error.message)
      : /^Unknown database '(.*)'$/su.exec(error.message)
  return match?.[1]
}

/**
 * What a missing database's error says: the name (safe to print, `''` when it must not be shown)
 * and the statements.
 *
 * - **The name** is the server's own (it is what the driver asked for), else the configured one.
 * - **A statement** only when the server's own words name exactly the database the settings name.
 *   A different name means the driver asked for another (a default such as `PGDATABASE`, or a
 *   query that named another database), so a statement for the configured one would not help.
 *   Words that can't be read (a server that answers in another language) prove nothing, so they
 *   get no statement either: the hint then says what to do in words.
 * - **A configured secret in a name** (a URL misread so that part of a password became the
 *   path): the name is not shown and there is no statement.
 */
function missingDatabase(
  target: ConnectionTarget,
  driverError: Error,
): { readonly database: string; readonly statements: string[] } {
  if (target.engine === 'sqlite') return { database: '', statements: [] }
  const reported = reportedDatabase(driverError, target.engine)
  const name = reported ?? target.database
  const clean = (text: string): boolean => redactDetail(text, target.secrets) === text
  if (
    !clean(name) ||
    !clean(target.database) ||
    (target.owner !== undefined && !clean(target.owner))
  )
    return { database: '', statements: [] }
  return {
    database: displayName(name),
    statements:
      reported === target.database
        ? createDatabaseStatements(target.engine, target.database, target.owner)
        : [],
  }
}

/** The database's name as the message shows it: quoted, or that it is not shown. */
const quotedName = (database: string): string =>
  database === '' ? '(name not shown)' : `"${database}"`

const ENGINE_NAMES: Readonly<Record<ConnectionEngine, string>> = {
  pgsql: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  sqlite: 'SQLite',
}

/**
 * The database could not be reached (`database_unreachable`), refused the login
 * (`database_login_failed`), does not exist (`database_missing`), or needs its RSA public key for
 * a sign-in without TLS that the settings don't allow (`database_public_key_required`, MySQL 8
 * with mysql2 3.26+). The CLI renders it from its catalog (`cli.error.<code>`, `cli.hint.<code>`,
 * RFC-0003) and exits with its database code (5), never "report the bug".
 *
 * Every field is safe to print: see the module notes for how secrets are kept out.
 *
 * @example
 * throw new DatabaseConnectionError('database_unreachable', target, driverError)
 */
export class DatabaseConnectionError extends Error {
  override readonly name = 'DatabaseConnectionError'
  /** A stable code tools can match on. */
  readonly code: ConnectionFailureCode
  /** `pgsql`, `mysql`, `mariadb` or `sqlite`. */
  readonly engine: ConnectionEngine
  /** The engine's display name (`PostgreSQL`). */
  readonly engineName: string
  /** Where the command tried to connect (see {@link ConnectionTarget.where}). */
  readonly where: string
  /** The user it signed in as (`''` when none was set, and for SQLite). */
  readonly username: string
  /**
   * The `.env` keys to check: where the server is, the login, the database's name, or
   * (`database_public_key_required`) the TLS mode and the two public key keys.
   */
  readonly keys: string
  /** The connection's key prefix (`DB_`, `DB_REPORTS_`): hints build exact key names from it. */
  readonly prefix: string
  /** The catalog variant of the hint, when the failure needs a more specific one. */
  readonly variant?: ConnectionFailureVariant
  /**
   * The database that does not exist (`database_missing`): the name the server reported, else
   * the configured one, with control and format characters written as `\u{…}`; `''` when it
   * must not be shown (it holds a configured secret) and for the other codes.
   */
  readonly database: string
  /**
   * `database_missing`: the one `CREATE DATABASE` statement that creates {@link database}, for a
   * database administrator to run (the app never does), or `[]` when no safe statement can be
   * written (see {@link createDatabaseStatements}). Always `[]` for the other codes.
   */
  readonly statements: readonly string[]
  /**
   * What the driver said, safe to print: for a refused login only its error code; otherwise its
   * words without credentials, or its error code when a configured secret appeared in them.
   */
  readonly detail: string

  constructor(code: ConnectionFailureCode, target: ConnectionTarget, driverError: Error) {
    // A refused login: only the code. Its text can quote what was sent (a user name that is the
    // password, a mistyped password pasted into the user field). A sign-in that needs the key:
    // only the code too; the hint says everything the driver's text would.
    const signIn = code === 'database_login_failed' || code === 'database_public_key_required'
    const redacted = signIn ? undefined : redactDetail(driverText(driverError), target.secrets)
    // Control and format characters written out (`\u{1b}`): a driver's words can quote a
    // configured name, and an escape sequence or a bidirectional override in it must not reach
    // the terminal as it is.
    const detail = displayName(redacted ?? `${driverCode(driverError)} ${NOT_SHOWN}`)
    const engineName = ENGINE_NAMES[target.engine]
    const prefix = target.prefix ?? 'DB_'
    const missing = code === 'database_missing' ? missingDatabase(target, driverError) : undefined
    super(
      code === 'database_public_key_required'
        ? `The ${engineName} server at ${target.where} needs its RSA public key to sign in user "${target.username}", and the connection has no TLS: ${detail}`
        : code === 'database_login_failed'
          ? `The ${engineName} server at ${target.where} refused the login for user "${target.username}": ${detail}`
          : code === 'database_missing'
            ? `The ${engineName} server at ${target.where} has no database ${quotedName(missing?.database ?? '')}: ${detail}`
            : target.engine === 'sqlite'
              ? `Could not open the SQLite database ${target.where}: ${detail}`
              : `Could not reach the ${engineName} server at ${target.where}: ${detail}`,
      // No `cause`: the driver's error object may hold the connection string in fields, inner
      // errors or causes that redactDetail never sees, and nothing would print it anyway.
    )
    this.code = code
    this.engine = target.engine
    this.engineName = engineName
    this.where = target.where
    this.username = target.username
    this.keys =
      code === 'database_public_key_required'
        ? `${prefix}SSLMODE / ${prefix}SERVER_PUBLIC_KEY / ${prefix}ALLOW_PUBLIC_KEY_RETRIEVAL`
        : code === 'database_login_failed'
          ? target.loginKeys
          : code === 'database_missing'
            ? target.databaseKeys
            : target.keys
    this.prefix = prefix
    if (code === 'database_login_failed' && target.pinnedPublicKey === true)
      this.variant = 'pinned_key'
    this.detail = detail
    this.database = missing?.database ?? ''
    this.statements = Object.freeze(missing?.statements ?? [])
  }
}

/**
 * `error` as a {@link DatabaseConnectionError} when it is (or wraps) an unreachable database, a
 * refused login, a missing database or a sign-in that needs the server's public key, else
 * `undefined`.
 *
 * @example
 * throw connectionError(error, target) ?? error
 */
export function connectionError(
  error: unknown,
  target: ConnectionTarget,
): DatabaseConnectionError | undefined {
  if (error instanceof DatabaseConnectionError) return error
  const found = connectionFailure(error, target.engine)
  return found === undefined
    ? undefined
    : new DatabaseConnectionError(found.code, target, found.driverError)
}
