/**
 * `database_missing` (framework#64): PostgreSQL SQLSTATE `3D000` and MySQL/MariaDB errno 1049 are
 * told as "the database does not exist" (exit 5), with the one `CREATE DATABASE` statement for a
 * database administrator to run, quoted so that hostile names stay one statement that creates
 * exactly the configured database, and no statement at all when that can't be promised.
 *
 * The driver errors here have the shapes the drivers throw (node-postgres, mysql2; recorded
 * against PostgreSQL 18, MySQL 8.4 and MariaDB 11.4). The same cases against real servers are in
 * `test/runtime/database-missing.test.ts`.
 */
import fc from 'fast-check'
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
  createDatabaseStatements,
  DatabaseConnectionError,
} from '../../src/database/connection-errors.ts'
import { connectionTarget } from '../../src/runtime/schema-commands.ts'

const PASSWORD = 'pw-Mx41-unit' // trufflehog:ignore

const driverError = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields)

/** node-postgres' error for a database that does not exist. */
const pgMissing = (name: string): Error =>
  driverError(`database "${name}" does not exist`, { code: '3D000', severity: 'FATAL' })
/** mysql2's error for a database that does not exist (MySQL and MariaDB alike). */
const mysqlMissing = (name: string): Error =>
  driverError(`Unknown database '${name}'`, {
    code: 'ER_BAD_DB_ERROR',
    errno: 1049,
    sqlState: '42000',
  })

const target = (
  engine: Exclude<ConnectionEngine, 'sqlite'>,
  extra: Partial<ConnectionTarget> = {},
): ConnectionTarget => ({
  engine,
  where: '127.0.0.1:5432',
  username: 'crm_app',
  keys: 'DB_HOST / DB_PORT',
  loginKeys: 'DB_USERNAME / DB_PASSWORD',
  database: 'crm',
  databaseKeys: 'DB_DATABASE',
  secrets: [PASSWORD],
  ...extra,
})

/**
 * Where the first statement of `text` ends: its `;` outside quotes, where a quote character
 * inside quotes is doubled. The rule create-strutvane reads `data.grants` with; `statements`
 * follows the same contract (each entry exactly one statement).
 */
function firstStatementEnd(text: string): number {
  let quote: string | undefined
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index)
    if (quote === undefined) {
      if (char === ';') return index
      if (`'"\``.includes(char)) quote = char
    } else if (char === quote) {
      if (text.charAt(index + 1) === quote) index++
      else quote = undefined
    }
  }
  return -1
}

/**
 * The database name a statement creates, read back the way the server's lexer reads a quoted
 * identifier (the quote character doubled inside), or `undefined` when the statement has another
 * shape. Proves the statement creates exactly the configured name, not a neighbour of it.
 */
function createdName(engine: 'pgsql' | 'mysql', statement: string): string | undefined {
  const quote = engine === 'pgsql' ? '"' : '`'
  const prefix = `CREATE DATABASE ${quote}`
  if (!statement.startsWith(prefix)) return undefined
  let name = ''
  for (let index = prefix.length; index < statement.length; index++) {
    const char = statement.charAt(index)
    if (char !== quote) {
      name += char
      continue
    }
    if (statement.charAt(index + 1) === quote) {
      name += quote
      index++
      continue
    }
    const rest = statement.slice(index + 1)
    const tail = engine === 'pgsql' ? /^(?: OWNER "(?:[^"]|"")*")?;$/ : /^ CHARACTER SET utf8mb4;$/
    return tail.test(rest) ? name : undefined
  }
  return undefined
}

describe('connectionFailure: a missing database', () => {
  const cases: readonly [ConnectionEngine, string, Error, string | undefined][] = [
    ['pgsql', 'SQLSTATE 3D000', pgMissing('crm'), 'database_missing'],
    ['mysql', 'errno 1049', mysqlMissing('crm'), 'database_missing'],
    ['mariadb', 'errno 1049', mysqlMissing('crm'), 'database_missing'],
    ['mysql', 'a PostgreSQL code on MySQL', pgMissing('crm'), undefined],
    ['pgsql', 'a MySQL errno on PostgreSQL', mysqlMissing('crm'), undefined],
    ['sqlite', 'never on SQLite', pgMissing('crm'), undefined],
    ['sqlite', 'never on SQLite (errno)', mysqlMissing('crm'), undefined],
    // MySQL's 1044 ("access denied … to database") is a missing GRANT, handled before this.
    [
      'mysql',
      'errno 1044 is not a missing database',
      driverError("Access denied for user 'u'@'%' to database 'crm'", { errno: 1044 }),
      undefined,
    ],
    ['pgsql', 'a string errno is not read as 1049', driverError('x', { errno: '1049' }), undefined],
  ]
  for (const [engine, name, error, expected] of cases)
    test(`${engine}: ${name} → ${expected ?? 'not a connection failure'}`, () => {
      expect(connectionFailure(error, engine)?.code).toBe(expected)
    })

  test('found in a cause chain; a refused login wins over it, it wins over a socket error', () => {
    const wrapped = new Error('boot failed', { cause: pgMissing('crm') })
    expect(connectionFailure(wrapped, 'pgsql')?.code).toBe('database_missing')
    const socket = driverError('connect ECONNREFUSED', { code: 'ECONNREFUSED' })
    const overSocket = Object.assign(new Error('x', { cause: socket }), { code: '3D000' })
    expect(connectionFailure(overSocket, 'pgsql')?.code).toBe('database_missing')
    const login = driverError('password authentication failed', { code: '28P01' })
    const underLogin = Object.assign(new Error('x', { cause: login }), { code: '3D000' })
    expect(connectionFailure(underLogin, 'pgsql')?.code).toBe('database_login_failed')
  })
})

describe('createDatabaseStatements: quoting', () => {
  test('PostgreSQL: the name in double quotes, OWNER for an owner role', () => {
    expect(createDatabaseStatements('pgsql', 'crm')).toEqual(['CREATE DATABASE "crm";'])
    expect(createDatabaseStatements('pgsql', 'crm', 'crm_owner')).toEqual([
      'CREATE DATABASE "crm" OWNER "crm_owner";',
    ])
    expect(createDatabaseStatements('pgsql', 'Crm Dev')).toEqual(['CREATE DATABASE "Crm Dev";'])
  })

  test('MySQL / MariaDB: the name in backticks, utf8mb4', () => {
    expect(createDatabaseStatements('mysql', 'crm')).toEqual([
      'CREATE DATABASE `crm` CHARACTER SET utf8mb4;',
    ])
    expect(createDatabaseStatements('mariadb', 'crm_app%')).toEqual([
      'CREATE DATABASE `crm_app%` CHARACTER SET utf8mb4;',
    ])
  })

  const hostile = [
    'a"b',
    '"; DROP DATABASE postgres; --',
    'x`; DROP DATABASE mysql; --',
    "o'brien",
    '$$; SELECT 1; $$',
    '/* c */',
    '`',
    '"',
    '""',
    '``',
    'crm;',
    'naïve-база-数据',
    ' leading',
  ]
  // PostgreSQL also takes backslashes (plain characters in a quoted identifier, in every client).
  const hostileFor = { pgsql: [...hostile, 'back\\slash\\', 'a\\"; \\! b'], mysql: hostile }
  for (const engine of ['pgsql', 'mysql'] as const)
    test(`${engine}: hostile names stay one statement that creates exactly that name`, () => {
      for (const name of hostileFor[engine]) {
        const [statement, ...rest] = createDatabaseStatements(engine, name, 'o"wn`er')
        if (statement === undefined) throw new Error(`no statement for ${JSON.stringify(name)}`)
        expect(rest).toEqual([])
        expect(firstStatementEnd(statement), statement).toBe(statement.length - 1)
        expect(createdName(engine, statement), statement).toBe(name)
      }
    })

  test('no statement when the server would not read the name exactly as configured', () => {
    const refused: readonly [string, Exclude<ConnectionEngine, 'sqlite'>[]][] = [
      ['', ['pgsql', 'mysql']],
      ['line\nbreak', ['pgsql', 'mysql']],
      ['carriage\rreturn', ['pgsql', 'mysql']],
      ['nul\u0000byte', ['pgsql', 'mysql']],
      ['escape\u001b[2Jsequence', ['pgsql', 'mysql']],
      ['del\u007f', ['pgsql', 'mysql']],
      ['c1\u0085', ['pgsql', 'mysql']],
      ['bidi\u202eevil', ['pgsql', 'mysql']],
      ['zero\u200bwidth', ['pgsql', 'mysql']],
      ['line\u2028separator', ['pgsql', 'mysql']],
      ['para\u2029separator', ['pgsql', 'mysql']],
      ['lone\uD800surrogate', ['pgsql', 'mysql']],
      // PostgreSQL cuts names past 63 bytes; MySQL refuses names past 64 characters.
      ['a'.repeat(64), ['pgsql']],
      ['é'.repeat(32), ['pgsql']],
      ['a'.repeat(65), ['pgsql', 'mysql']],
      // MySQL refuses a trailing space and characters outside the Basic Multilingual Plane.
      ['trailing ', ['mysql']],
      ['emoji😀', ['mysql']],
      // A backslash: the server reads it as a plain character inside backticks, but a client an
      // administrator pastes into may not (and could then end the name early).
      ['back\\slash', ['mysql']],
      ['a\\`\\! cmd', ['mysql']],
    ]
    for (const [name, engines] of refused)
      for (const engine of engines)
        expect(createDatabaseStatements(engine, name), `${engine} ${JSON.stringify(name)}`).toEqual(
          [],
        )
    // At the limits, a statement.
    expect(createDatabaseStatements('pgsql', 'a'.repeat(63))).toHaveLength(1)
    expect(createDatabaseStatements('pgsql', 'é'.repeat(31))).toHaveLength(1)
    expect(createDatabaseStatements('mysql', 'é'.repeat(64))).toHaveLength(1)
    expect(createDatabaseStatements('pgsql', 'trailing ')).toHaveLength(1)
    expect(createDatabaseStatements('pgsql', 'emoji😀')).toHaveLength(1)
    // An owner role that can't be written: no statement, rather than a database the role can't use.
    expect(createDatabaseStatements('pgsql', 'crm', 'own\ner')).toEqual([])
    expect(createDatabaseStatements('pgsql', 'crm', 'o'.repeat(64))).toEqual([])
  })

  test('fuzzed names: one exact statement, or none', () => {
    const alphabet = fc.constantFrom(
      ...'aZ0_$-. ;"\'`\\/*%#()\n\r\t\u0000\u001b\u202e\u200b\u2028é数😀'.split(''),
      '\uD800',
      '😀',
    )
    fc.assert(
      fc.property(
        fc.array(alphabet, { maxLength: 70 }).map((chars) => chars.join('')),
        fc.constantFrom('pgsql' as const, 'mysql' as const),
        (name, engine) => {
          const statements = createDatabaseStatements(engine, name)
          if (statements.length === 0) return
          expect(statements).toHaveLength(1)
          const [statement = ''] = statements
          expect(firstStatementEnd(statement)).toBe(statement.length - 1)
          expect(createdName(engine, statement)).toBe(name)
          expect(statement).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
        },
      ),
      { numRuns: 2_000 },
    )
  })
})

describe('DatabaseConnectionError for a missing database, in the CLI', () => {
  test('PostgreSQL: code, exit 5, catalog message and hint with the statement, data for tools', () => {
    const error = connectionError(pgMissing('crm'), target('pgsql'))
    if (error === undefined) throw new Error('not mapped')
    expect(error).toMatchObject({
      code: 'database_missing',
      database: 'crm',
      keys: 'DB_DATABASE',
      statements: ['CREATE DATABASE "crm";'],
    })
    expect(Object.isFrozen(error.statements)).toBe(true)
    const failure = toFailure(error)
    expect(failure).toMatchObject({
      code: 'database_missing',
      exitCode: EXIT.DATABASE,
      unexpected: false,
    })
    expect(failure).not.toHaveProperty('variant')
    expect(failure.data).toEqual({
      code: 'database_missing',
      engine: 'pgsql',
      where: '127.0.0.1:5432',
      database: 'crm',
      keys: 'DB_DATABASE',
      statements: ['CREATE DATABASE "crm";'],
    })
    expect(renderMessages(failure)).toEqual({
      message:
        'The PostgreSQL server at 127.0.0.1:5432 has no database "crm": database "crm" does not exist',
      hint: 'Create it as a database administrator (the app never creates databases): CREATE DATABASE "crm"; Or point DB_DATABASE in .env at a database that exists. Then run the command again.',
    })
  })

  test('MySQL and MariaDB: the backtick statement, the URL key', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      const error = connectionError(
        mysqlMissing('cr`m'),
        target(engine, { database: 'cr`m', databaseKeys: 'DB_URL' }),
      )
      if (error === undefined) throw new Error('not mapped')
      const failure = toFailure(error)
      expect(failure.data).toEqual({
        code: 'database_missing',
        engine,
        where: '127.0.0.1:5432',
        database: 'cr`m',
        keys: 'DB_URL',
        statements: ['CREATE DATABASE `cr``m` CHARACTER SET utf8mb4;'],
      })
      expect(renderMessages(failure).hint).toContain(
        'CREATE DATABASE `cr``m` CHARACTER SET utf8mb4; Or point DB_URL in .env',
      )
    }
  })

  test('an owner role (DB_MIGRATION_*) owns the database it asks for', () => {
    const error = connectionError(pgMissing('crm'), target('pgsql', { owner: 'crm_owner' }))
    expect(error?.statements).toEqual(['CREATE DATABASE "crm" OWNER "crm_owner";'])
  })

  test('a name no statement can be written for: [] and the hint in words', () => {
    const error = connectionError(
      pgMissing('bad\u202ename'),
      target('pgsql', { database: 'bad\u202ename' }),
    )
    if (error === undefined) throw new Error('not mapped')
    expect(error.statements).toEqual([])
    const failure = toFailure(error)
    expect(failure).toMatchObject({ variant: 'manual', exitCode: EXIT.DATABASE })
    // Printed with the override written out, so it can't reorder the line it is shown on.
    expect(failure.data).toMatchObject({ database: 'bad\\u{202e}name', statements: [] })
    const { message, hint } = renderMessages(failure)
    expect(message).toMatch(
      /^The PostgreSQL server at 127\.0\.0\.1:5432 has no database "bad\\u\{202e\}name": /,
    )
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    expect(hint).toMatch(/^Create the database as a database administrator/)
    expect(hint).not.toContain('CREATE DATABASE')
  })

  test('the server names another database than the settings: its name, no statement', () => {
    // The driver asked for a database the settings don't name (a default such as PGDATABASE, or
    // a query that named another database): the message says which, and nothing is offered.
    const error = connectionError(pgMissing('other'), target('pgsql'))
    expect(error?.statements).toEqual([])
    expect(error?.database).toBe('other')
    expect(error?.message).toContain('has no database "other"')
    const mysql = connectionError(mysqlMissing('other'), target('mysql'))
    expect(mysql?.statements).toEqual([])
    if (mysql === undefined) throw new Error('not mapped')
    expect(toFailure(mysql).variant).toBe('manual')
  })

  test('a server message that cannot be read (another language): the configured name, no statement', () => {
    const translated = driverError('la base de données « crm » n’existe pas', { code: '3D000' })
    const error = connectionError(translated, target('pgsql'))
    expect(error?.database).toBe('crm')
    expect(error?.statements).toEqual([])
  })

  test('a configured secret in the name (a misread URL): the name is not shown, no statement', () => {
    // A URL whose password holds a `/` (user `app`, password `2024/Secret`) parses as port 2024
    // and path "Secret@db/crm".
    const secret = 'Secret-Fragment-91'
    const name = `${secret}@db/crm`
    const error = connectionError(
      pgMissing(name),
      target('pgsql', { database: name, secrets: [secret] }),
    )
    if (error === undefined) throw new Error('not mapped')
    expect(error.database).toBe('')
    expect(error.statements).toEqual([])
    const failure = toFailure(error)
    const { message, hint } = renderMessages(failure)
    expect(message).toMatch(
      /has no database \(name not shown\): 3D000 \(driver message not shown\)$/,
    )
    expect(JSON.stringify({ message, hint, data: failure.data, own: error.message })).not.toContain(
      secret,
    )
    // The owner role too.
    const owner = connectionError(
      pgMissing('crm'),
      target('pgsql', { owner: `x${secret}`, secrets: [secret] }),
    )
    expect(owner?.statements).toEqual([])
  })

  test('no secret in any field; the driver text is withheld when it holds one', () => {
    const leaky = driverError(`database "crm" does not exist (password=${PASSWORD})`, {
      code: '3D000',
    })
    const error = connectionError(leaky, target('pgsql'))
    if (error === undefined) throw new Error('not mapped')
    const failure = toFailure(error)
    const seen = JSON.stringify({
      ...renderMessages(failure),
      data: failure.data,
      params: failure.params,
      fields: { ...error },
      message: error.message,
      stack: error.stack,
    })
    expect(seen).not.toContain(PASSWORD)
    expect(error.detail).toBe('3D000 (driver message not shown)')
    expect(error).not.toHaveProperty('cause')
  })

  test('the other codes keep their data shape (no database, no statements)', () => {
    const socket = driverError('connect ECONNREFUSED 127.0.0.1:5432', { code: 'ECONNREFUSED' })
    const error = connectionError(socket, target('pgsql'))
    if (error === undefined) throw new Error('not mapped')
    expect(error.database).toBe('')
    expect(error.statements).toEqual([])
    expect(toFailure(error).data).toEqual({
      code: 'database_unreachable',
      engine: 'pgsql',
      where: '127.0.0.1:5432',
      keys: 'DB_HOST / DB_PORT',
    })
  })

  test('a look-alike with odd fields is read field by field, never trusted blindly', () => {
    const real = connectionError(pgMissing('crm'), target('pgsql'))
    const odd = Object.assign(real ?? new Error(), { database: 42, statements: ['ok;', 7, null] })
    expect(toFailure(odd).data).toMatchObject({ database: '', statements: ['ok;'] })
    const none = Object.assign(
      new DatabaseConnectionError('database_missing', target('pgsql'), pgMissing('crm')),
      {
        statements: 'CREATE DATABASE x;',
      },
    )
    expect(toFailure(none)).toMatchObject({ variant: 'manual', data: { statements: [] } })
  })
})

describe('connectionTarget: the database and the key that names it', () => {
  const root = process.cwd()
  const build = (env: Record<string, string>) => {
    const runtime = databaseSettings({ APP_ENV: 'local', ...env }, root)
    return connectionTarget(migrationSettings(runtime), runtime)
  }

  test('DB_DATABASE, DB_URL (percent-decoded path) and DB_MIGRATION_URL', () => {
    expect(
      build({ DB_CONNECTION: 'pgsql', DB_HOST: '127.0.0.1', DB_DATABASE: 'crm' }),
    ).toMatchObject({ database: 'crm', databaseKeys: 'DB_DATABASE' })
    expect(
      build({ DB_CONNECTION: 'mysql', DB_URL: `mysql://u:${PASSWORD}@h:3306/cr%60m` }), // trufflehog:ignore
    ).toMatchObject({ database: 'cr`m', databaseKeys: 'DB_URL' })
    expect(
      build({
        DB_CONNECTION: 'pgsql',
        DB_HOST: '127.0.0.1',
        DB_DATABASE: 'runtime_db',
        DB_MIGRATION_URL: `postgres://owner:${PASSWORD}@h:5432/owner_db`, // trufflehog:ignore
      }),
    ).toMatchObject({ database: 'owner_db', databaseKeys: 'DB_MIGRATION_URL', owner: 'owner' })
  })

  test('the URL path is decoded the way each driver decodes it', () => {
    // node-postgres: decodeURI (a `%3B` stays as written); mysql2: decodeURIComponent.
    expect(
      build({ DB_CONNECTION: 'pgsql', DB_URL: `postgres://u:${PASSWORD}@h:5432/a%3Bb%20c` }), // trufflehog:ignore
    ).toMatchObject({ database: 'a%3Bb c' })
    expect(
      build({ DB_CONNECTION: 'mysql', DB_URL: `mysql://u:${PASSWORD}@h:3306/a%3Bb%20c` }), // trufflehog:ignore
    ).toMatchObject({ database: 'a;b c' })
    // Not valid percent-encoding: as written, never a URIError.
    expect(
      build({ DB_CONNECTION: 'pgsql', DB_URL: `postgres://u:${PASSWORD}@h:5432/a%zz` }), // trufflehog:ignore
    ).toMatchObject({ database: 'a%zz' })
  })

  test('a PostgreSQL URL without a path asks for the database named like its user', () => {
    expect(
      build({ DB_CONNECTION: 'pgsql', DB_URL: `postgres://crm_app:${PASSWORD}@h:5432` }), // trufflehog:ignore
    ).toMatchObject({ database: 'crm_app', databaseKeys: 'DB_URL' })
    expect(
      build({ DB_CONNECTION: 'mysql', DB_URL: `mysql://crm_app:${PASSWORD}@h:3306` }), // trufflehog:ignore
    ).toMatchObject({ database: '' })
  })

  test('OWNER only for a PostgreSQL owner role that differs from the app role', () => {
    const base = { DB_HOST: '127.0.0.1', DB_USERNAME: 'app', DB_PASSWORD: 'a1' }
    expect(
      build({ ...base, DB_CONNECTION: 'pgsql', DB_MIGRATION_USERNAME: 'owner' }),
    ).toMatchObject({ owner: 'owner' })
    expect(build({ ...base, DB_CONNECTION: 'pgsql' })).not.toHaveProperty('owner')
    expect(
      build({ ...base, DB_CONNECTION: 'pgsql', DB_MIGRATION_USERNAME: 'app' }),
    ).not.toHaveProperty('owner')
    expect(
      build({ ...base, DB_CONNECTION: 'mysql', DB_MIGRATION_USERNAME: 'owner' }),
    ).not.toHaveProperty('owner')
  })

  test('SQLite: no database name (a missing file is created)', () => {
    expect(build({ DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/x.sqlite' })).toMatchObject({
      database: '',
      databaseKeys: 'DB_DATABASE',
    })
  })
})
