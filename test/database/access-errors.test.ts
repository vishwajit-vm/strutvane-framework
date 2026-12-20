/**
 * `access-errors.ts` (acceptance B-14): which driver errors are a missing GRANT, the statement each
 * one needs, how names are quoted (a role or database name can hold quotes), and how the CLI
 * renders the result. The real-server proof is `test/runtime/database-permissions.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import {
  type AccessTarget,
  accessError,
  DatabaseAccessError,
  grantStatements,
  permissionDenial,
} from '../../src/database/access-errors.ts'
import { databaseSettings, migrationSettings } from '../../src/database/config.ts'
import { MAX_DETAIL_LENGTH, secretForms } from '../../src/database/connection-errors.ts'
import { runsAsMigrationRole } from '../../src/runtime/schema-commands.ts'

const pgError = (message: string, code: string): Error =>
  Object.assign(new Error(message), { code })
const myError = (message: string, errno: number): Error =>
  Object.assign(new Error(message), { errno, code: 'ER_X' })

const PG: AccessTarget = {
  engine: 'pgsql',
  database: 'crm',
  username: 'crm_app',
  migrationRole: false,
  prefix: 'DB_',
  secrets: [],
}

describe('permissionDenial: only a valid login refused its rights', () => {
  test('PostgreSQL 42501 and the MySQL access-denied errnos, also inside a cause chain', () => {
    expect(permissionDenial(pgError('permission denied for schema public', '42501'))).toBeDefined()
    for (const errno of [1044, 1142, 1143, 1227])
      expect(permissionDenial(myError('denied', errno)), String(errno)).toBeDefined()
    const wrapped = new Error('outer', {
      cause: new Error('mid', { cause: pgError('x', '42501') }),
    })
    expect(permissionDenial(wrapped)?.message).toBe('x')
  })

  test('not a wrong password, a missing database, a constraint, SQLite, or a non-error', () => {
    for (const error of [
      pgError('password authentication failed', '28P01'),
      pgError('database "x" does not exist', '3D000'),
      pgError('duplicate key', '23505'),
      myError('Access denied for user (using password: YES)', 1045),
      Object.assign(new Error('SQLITE_READONLY'), { code: 'SQLITE_READONLY' }),
      { code: '42501', message: 'a plain object, not an Error' },
      '42501',
      null,
    ])
      expect(permissionDenial(error)).toBeUndefined()
  })

  test('a cause chain is followed only so far (no endless loop on a cycle)', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    Object.assign(a, { cause: b })
    expect(permissionDenial(a)).toBeUndefined()
  })
})

describe('grantStatements: the statement for each refusal', () => {
  const OWNER: AccessTarget = { ...PG, username: 'crm_owner', migrationRole: true }

  test('PostgreSQL, the migration role: CONNECT, schema CREATE, table ownership, or none', () => {
    expect(grantStatements(OWNER, 'permission denied for database "crm"')).toEqual([
      'GRANT CONNECT ON DATABASE "crm" TO "crm_owner";',
    ])
    expect(grantStatements(OWNER, 'permission denied for schema public')).toEqual([
      'GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_owner";',
    ])
    expect(grantStatements(OWNER, 'permission denied for table posts')).toEqual([
      'ALTER TABLE "posts" OWNER TO "crm_owner";',
    ])
    expect(grantStatements(OWNER, 'must be owner of extension citext')).toEqual([])
  })

  test('PostgreSQL, the runtime role: CONNECT only, never CREATE or ownership (ADR-0007)', () => {
    expect(grantStatements(PG, 'permission denied for database "crm"')).toEqual([
      'GRANT CONNECT ON DATABASE "crm" TO "crm_app";',
    ])
    for (const message of [
      'permission denied for schema public',
      'permission denied for table posts',
      'permission denied for sequence posts_id_seq',
      'must be owner of table posts',
    ])
      expect(grantStatements(PG, message), message).toEqual([])
  })

  test('MySQL and MariaDB: the migration privileges, to the account the server named', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      expect(
        grantStatements(
          { ...PG, engine },
          "Access denied for user 'crm_app'@'172.18.0.1' to database 'crm'",
        ),
      ).toEqual([
        "GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `crm`.* TO 'crm_app'@'172.18.0.1';",
      ])
      expect(
        grantStatements(
          { ...PG, engine },
          "CREATE command denied to user 'crm_app'@'%' for table 'notes'",
        ),
      ).toEqual([
        "GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `crm`.* TO 'crm_app'@'%';",
      ])
      // In GRANT … ON `db`.*, _ and % are wildcards: escaped, so only this database is granted.
      expect(
        grantStatements(
          { ...PG, engine, database: 'crm_prod%' },
          "Access denied for user 'crm_app'@'%' to database 'crm_prod%'",
        ),
      ).toEqual([])
      expect(
        grantStatements(
          { ...PG, engine, database: 'crm_prod' },
          "Access denied for user 'crm_app'@'%' to database 'crm_prod'",
        ),
      ).toEqual([
        "GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON `crm\\_prod`.* TO 'crm_app'@'%';",
      ])
      // No account in the message (1227): no statement; the hint says how to find it.
      expect(
        grantStatements({ ...PG, engine }, 'Access denied; you need the SUPER privilege(s)'),
      ).toEqual([])
    }
  })

  test('names with quotes are quoted, never closed early (copy-pasted SQL stays one statement)', () => {
    const hostile: AccessTarget = {
      ...PG,
      migrationRole: true,
      database: 'a"; DROP DATABASE x; --',
      username: `o'k"`,
    }
    expect(grantStatements(hostile, 'permission denied for database')).toEqual([
      'GRANT CONNECT ON DATABASE "a""; DROP DATABASE x; --" TO "o\'k""";',
    ])
    // A schema name in the driver's message is taken only when it is a plain identifier.
    expect(grantStatements(hostile, 'permission denied for schema "we;ird"')).toEqual([])
  })

  test('MySQL: any name that would need escaping (quotes, backslashes, spaces) gets no statement', () => {
    const mysql: AccessTarget = { ...PG, engine: 'mysql' }
    for (const [database, message] of [
      ['a`b', "Access denied for user 'crm_app'@'%' to database 'a`b'"],
      ['crm', "Access denied for user 'o\\'@'%' to database 'crm'"],
      ['crm', "Access denied for user 'crm_app'@'h\\' to database 'crm'"],
      ['cr m', "Access denied for user 'crm_app'@'%' to database 'cr m'"],
      ['crm', "Access denied for user 'a b'@'%' to database 'crm'"],
    ] as const)
      expect(grantStatements({ ...mysql, database }, message), message).toEqual([])
  })
})

describe('DatabaseAccessError in the CLI', () => {
  test('stable code, the GRANT in the hint, exit code 5, never "report the bug"', () => {
    const error = accessError(pgError('permission denied for schema public', '42501'), PG)
    expect(error).toBeInstanceOf(DatabaseAccessError)
    expect(error?.code).toBe('database_permission_denied')
    expect(error?.message).toContain('"crm_app"')
    // The runtime role was refused: the hint leads with the owner role and never offers the
    // runtime role CREATE or ownership.
    expect(error?.hint).toMatch(
      /^Migrations need a role that owns the database: set DB_MIGRATION_USERNAME/,
    )
    expect(error?.hint).not.toMatch(/CREATE ON SCHEMA|OWNER TO/)
    const failure = toFailure(error)
    expect(failure.exitCode).toBe(EXIT.DATABASE)
    expect(failure.unexpected).toBe(false)
    expect(failure.data).toMatchObject({ code: 'database_permission_denied' })
    const { message } = renderMessages(failure)
    expect(message).toContain('DB_MIGRATION_USERNAME')
    expect(message).not.toMatch(/report the bug/)
    // The migration role gets the statement.
    const owner = accessError(pgError('permission denied for schema public', '42501'), {
      ...PG,
      migrationRole: true,
    })
    expect(owner?.hint).toContain('GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_app";')
  })

  test('the migration role and a named connection get their own keys in the hint', () => {
    const error = new DatabaseAccessError(
      { ...PG, migrationRole: true, prefix: 'DB_REPORTS_' },
      pgError('permission denied for database "crm"', '42501'),
    )
    expect(error.message).toContain('the migration role')
    expect(error.hint).toContain('DB_REPORTS_MIGRATION_USERNAME')
  })

  test('nothing to grant: the hint still says what to do', () => {
    const error = new DatabaseAccessError(PG, pgError('must be owner of extension citext', '42501'))
    expect(error.grants).toEqual([])
    expect(error.hint).toMatch(/DB_MIGRATION_USERNAME/)
  })

  test('--json data carries the grants, one complete statement each (framework#59)', () => {
    /**
     * Where the first statement of `text` ends: its `;` outside quotes, where a quote character
     * inside quotes is doubled. The rule create-strutvane 0.5.5 reads `data.grants` with (each
     * entry must be exactly one statement, else it falls back to the hint).
     */
    const firstStatementEnd = (text: string): number => {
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
    const cases: readonly [AccessTarget, Error][] = [
      [PG, pgError('permission denied for database "crm"', '42501')],
      [{ ...PG, migrationRole: true }, pgError('permission denied for schema public', '42501')],
      [{ ...PG, migrationRole: true }, pgError('permission denied for table posts', '42501')],
      // Names with quotes and a `;`: still one statement each.
      [
        { ...PG, database: 'a;"b', username: 'r"; DROP' },
        pgError('permission denied for database "a;"b"', '42501'),
      ],
      [
        { ...PG, engine: 'mysql', database: 'crm_app' },
        myError("CREATE command denied to user 'crm'@'172.18.0.1' for table 'x'", 1142),
      ],
    ]
    for (const [target, driver] of cases) {
      const error = new DatabaseAccessError(target, driver)
      expect(error.grants.length, driver.message).toBeGreaterThan(0)
      const data = toFailure(error).data as { grants?: unknown; hint?: unknown }
      expect(data.grants).toEqual([...error.grants])
      // Whose rights they are, so a tool can say who the statements are for.
      expect((data as { grantsFor?: unknown }).grantsFor).toBe(
        target.migrationRole ? 'migration' : 'runtime',
      )
      for (const grant of error.grants) {
        expect(firstStatementEnd(grant), grant).toBe(grant.length - 1)
        expect(grant).toBe(grant.trim())
        // The same text the hint shows, so the two never disagree.
        expect(data.hint).toContain(grant)
      }
    }
    // No statement to give: an empty list, never a missing key (the hint says what to do).
    const none = toFailure(new DatabaseAccessError(PG, pgError('must be owner of x', '42501')))
    expect(none.data).toMatchObject({ code: 'database_permission_denied', grants: [] })
  })

  test('anything else is left alone', () => {
    expect(accessError(new Error('boom'), PG)).toBeUndefined()
    const existing = new DatabaseAccessError(PG, pgError('x', '42501'))
    expect(accessError(existing, PG)).toBe(existing)
  })
})

describe('the migration role is a separate owner only when it is a different named user', () => {
  const base = {
    DB_CONNECTION: 'pgsql',
    DB_HOST: '127.0.0.1',
    DB_DATABASE: 'crm',
    DB_USERNAME: 'crm_app',
    APP_ENV: 'local',
  }
  const role = (env: Record<string, string>): boolean => {
    const settings = databaseSettings(env, process.cwd())
    return runsAsMigrationRole(settings, migrationSettings(settings))
  }

  test('DB_MIGRATION_USERNAME naming another role is the owner role', () => {
    expect(role({ ...base, DB_MIGRATION_USERNAME: 'crm_owner' })).toBe(true)
    expect(role({ ...base, DB_MIGRATION_URL: 'postgres://crm_owner@127.0.0.1:5432/crm' })).toBe(
      true,
    )
  })

  test('the same user as DB_USERNAME, a user-less migration URL, or none: still the app role', () => {
    expect(role(base)).toBe(false)
    expect(role({ ...base, DB_MIGRATION_USERNAME: 'crm_app' })).toBe(false)
    expect(role({ ...base, DB_MIGRATION_URL: 'postgres://127.0.0.1:5432/crm' })).toBe(false)
    expect(
      role({
        ...base,
        DB_URL: 'postgres://crm_app@127.0.0.1:5432/crm',
        DB_MIGRATION_URL: 'postgres://crm_app@127.0.0.1:5432/crm',
      }),
    ).toBe(false)
  })
})

describe('MySQL hints lead with a separate migration account, like PostgreSQL', () => {
  const denied = myError("Access denied for user 'crm_app'@'%' to database 'crm'", 1044)

  test("the app's own account: DB_MIGRATION_* first, the GRANT as the alternative", () => {
    const error = new DatabaseAccessError({ ...PG, engine: 'mysql' }, denied)
    expect(error.hint).toMatch(
      /^Migrations need an account that owns the schema: set DB_MIGRATION_USERNAME/,
    )
    expect(error.hint).toContain("Or, to let the app's own account migrate, run")
    expect(error.hint).toContain("TO 'crm_app'@'%';")
  })

  test('the migration account: the GRANT to run', () => {
    const error = new DatabaseAccessError({ ...PG, engine: 'mariadb', migrationRole: true }, denied)
    expect(error.hint).toMatch(/^Run as an account that may grant/)
    expect(error.hint).not.toContain('Migrations need an account')
  })
})

describe('DatabaseAccessError: the driver text only when safe (re-review of 7847ffe)', () => {
  const SECRET = 'pw-Ac42-unit' // trufflehog:ignore
  const URL_SECRET = `postgres://crm_owner:${SECRET}@db.internal:5432/crm` // trufflehog:ignore
  const WITH_SECRETS: AccessTarget = { ...PG, migrationRole: true, secrets: [SECRET, URL_SECRET] }

  test('keeps no cause, so nothing that prints the error reaches the raw driver text', () => {
    const error = new DatabaseAccessError(
      WITH_SECRETS,
      pgError('permission denied for schema public', '42501'),
    )
    expect(error.cause).toBeUndefined()
    expect(Object.keys(error)).not.toContain('cause')
    expect(error.message).toBe(
      'PostgreSQL refused the migration role "crm_app" on database "crm": permission denied for schema public',
    )
  })

  test('a configured secret in the driver text: only the driver code, the statement still found', () => {
    const denied = pgError(`permission denied for schema public (${URL_SECRET})`, '42501')
    const error = new DatabaseAccessError(WITH_SECRETS, denied)
    expect(error.message).toMatch(
      /^PostgreSQL refused the migration role "crm_app" on database "crm": 42501 \(driver message not shown\)$/,
    )
    expect(error.grants).toEqual(['GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_app";'])
    const all = [error.message, error.hint, error.stack ?? '', JSON.stringify(toFailure(error))]
    for (const form of [...secretForms(SECRET), 'db.internal:5432/crm']) {
      expect(all.join('\n')).not.toContain(form)
    }
  })

  test('credentials of an unconfigured URL are removed; MySQL shows its code and errno', () => {
    const denied = myError("Access denied for user 'u'@'%' via mysql://u:other@h/crm", 1044) // trufflehog:ignore
    const error = new DatabaseAccessError({ ...WITH_SECRETS, engine: 'mysql' }, denied)
    expect(error.message).toContain('via mysql://[redacted]@h/crm')
    expect(error.message).not.toContain('other')
    const withheld = new DatabaseAccessError(
      { ...WITH_SECRETS, engine: 'mysql' },
      myError(`Access denied for user 'u'@'%' ${SECRET}`, 1044),
    )
    expect(withheld.message).toMatch(/: ER_X \(errno 1044\) \(driver message not shown\)$/)
  })

  test('a driver text over the length limit is not shown (the installer still sees the refusal)', () => {
    const long = `permission denied for schema public ${'x'.repeat(MAX_DETAIL_LENGTH)}`
    const error = new DatabaseAccessError(WITH_SECRETS, pgError(long, '42501'))
    expect(error.message).toMatch(/^PostgreSQL refused the migration role "crm_app"/)
    expect(error.message).toMatch(/: 42501 \(driver message not shown\)$/)
    expect(error.grants).toEqual(['GRANT USAGE, CREATE ON SCHEMA "public" TO "crm_app";'])
  })
})
