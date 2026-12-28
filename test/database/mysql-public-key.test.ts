/**
 * MySQL sign-in without TLS (framework#70, RFC-0007 amendment 1), without a server: how
 * `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` and `DB_SERVER_PUBLIC_KEY` are read and checked, what reaches
 * mysql2, and how mysql2's `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` becomes
 * `database_public_key_required` with its hint. The same on a real MySQL 8.4 and MariaDB is in
 * `test/runtime/database-connection-errors.test.ts`.
 *
 * Fail closed: retrieval is off unless the key says `true`/`1`; a typo, an unreadable file, a
 * file that isn't an RSA public key in PEM, or a private key is a problem naming the key; a URL
 * can't turn retrieval on behind the keys' back.
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { EnvValidationError } from '../../src/core/index.ts'
import { databaseSettings, mysqlOptions, tlsReport } from '../../src/database/config.ts'
import {
  type ConnectionTarget,
  connectionError,
  DatabaseConnectionError,
} from '../../src/database/connection-errors.ts'
import { mysqlPublicKeyOptions, publicKeyProblem } from '../../src/database/mysql-public-key.ts'
import { connectionTarget } from '../../src/runtime/schema-commands.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-mysql-pk-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const RSA_SPKI = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const RSA_PKCS1 = rsa.publicKey.export({ type: 'pkcs1', format: 'pem' }).toString()
const RSA_PRIVATE = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const EC_SPKI = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString()

/** Write `text` into the project root and return the relative path. */
function file(name: string, text: string): string {
  writeFileSync(join(root, name), text)
  return name
}

/** The problems `databaseSettings` reports, as `key: message`, or [] when it accepts the values. */
function problems(env: Record<string, string>): string[] {
  try {
    databaseSettings(env, root)
  } catch (error) {
    if (error instanceof EnvValidationError)
      return error.problems.map((problem) => `${problem.key}: ${problem.message}`)
    throw error
  }
  return []
}

const local = { APP_ENV: 'local', DB_CONNECTION: 'mysql' }

describe('DB_ALLOW_PUBLIC_KEY_RETRIEVAL', () => {
  test('off unless the key says true or 1; mysql2 gets no option then (its default is off)', () => {
    for (const raw of [undefined, '', 'false', '0', 'FALSE']) {
      const settings = databaseSettings(
        raw === undefined ? local : { ...local, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: raw },
        root,
      )
      expect(settings.allowPublicKeyRetrieval, String(raw)).toBeUndefined()
      expect(mysqlOptions(settings), String(raw)).not.toHaveProperty('allowPublicKeyRetrieval')
    }
    for (const raw of ['true', '1', 'TRUE']) {
      const settings = databaseSettings({ ...local, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: raw }, root)
      expect(settings.allowPublicKeyRetrieval).toBe(true)
      expect(mysqlOptions(settings).allowPublicKeyRetrieval).toBe(true)
    }
  })

  test('a typo is a problem, never a yes', () => {
    for (const raw of ['yes', 'on', 'ture'])
      expect(problems({ ...local, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: raw })).toEqual([
        'DB_ALLOW_PUBLIC_KEY_RETRIEVAL: must be true or false',
      ])
  })

  test("an extra connection reads its own prefix, and migrations keep the runtime's values", () => {
    const keys = { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' }
    const env = {
      APP_ENV: 'local',
      DB_REPORTS_DRIVER: 'mysql',
      DB_REPORTS_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
      DB_REPORTS_MIGRATION_USERNAME: 'owner',
      // The default connection's key is not the extra connection's.
      DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'false',
    }
    const settings = databaseSettings(env, root, keys)
    expect(settings.allowPublicKeyRetrieval).toBe(true)
    expect(problems({ ...local, DB_REPORTS_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' })).toEqual([])
    expect(databaseSettings(env, root).allowPublicKeyRetrieval).toBeUndefined()
    expect(() =>
      databaseSettings({ ...env, DB_REPORTS_ALLOW_PUBLIC_KEY_RETRIEVAL: 'maybe' }, root, keys),
    ).toThrow(/DB_REPORTS_ALLOW_PUBLIC_KEY_RETRIEVAL/)
  })
})

describe('DB_SERVER_PUBLIC_KEY', () => {
  test('an RSA public key in PEM (SPKI or PKCS#1) reaches mysql2 as serverPublicKey', () => {
    for (const pem of [RSA_SPKI, RSA_PKCS1]) {
      const settings = databaseSettings(
        { ...local, DB_SERVER_PUBLIC_KEY: file('server.pem', pem) },
        root,
      )
      expect(settings.serverPublicKey).toBe(pem)
      const options = mysqlOptions(settings)
      expect(options.serverPublicKey).toBe(pem)
      // A pinned key does not turn retrieval on.
      expect(options).not.toHaveProperty('allowPublicKeyRetrieval')
    }
  })

  test('an absolute path works too, and MariaDB reads it as well', () => {
    const path = join(root, file('absolute.pem', RSA_SPKI))
    expect(
      databaseSettings({ ...local, DB_CONNECTION: 'mariadb', DB_SERVER_PUBLIC_KEY: path }, root)
        .serverPublicKey,
    ).toBe(RSA_SPKI)
  })

  test('a file that is missing, not PEM, not RSA or a private key is a problem naming the key', () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ['missing.pem', /cannot read the server public key file missing\.pem/],
      [file('notes.txt', 'hello'), /notes\.txt is not a PEM public key/],
      [
        file('broken.pem', '-----BEGIN PUBLIC KEY-----\nnot base64\n-----END PUBLIC KEY-----\n'),
        /broken\.pem is not a valid PEM public key/,
      ],
      [file('ec.pem', EC_SPKI), /ec\.pem holds a ec key; MySQL needs the server's RSA public key/],
      [file('private.pem', RSA_PRIVATE), /private\.pem holds a private key/],
      [file('huge.pem', `${RSA_SPKI}${' '.repeat(20_000)}`), /huge\.pem is larger than 16 KiB/],
    ]
    for (const [path, message] of cases) {
      const found = problems({ ...local, DB_SERVER_PUBLIC_KEY: path })
      expect(found, path).toHaveLength(1)
      expect(found[0], path).toMatch(/^DB_SERVER_PUBLIC_KEY: /)
      expect(found[0], path).toMatch(message)
      // Never the file's text.
      expect(found[0], path).not.toContain('MII')
    }
  })

  test('neither key is read for PostgreSQL or SQLite (they belong to MySQL and MariaDB)', () => {
    for (const connection of ['pgsql', 'sqlite']) {
      const settings = databaseSettings(
        {
          APP_ENV: 'local',
          DB_CONNECTION: connection,
          DB_SERVER_PUBLIC_KEY: 'missing.pem',
          DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
        },
        root,
      )
      expect(settings.serverPublicKey).toBeUndefined()
      expect(settings.allowPublicKeyRetrieval).toBeUndefined()
    }
  })

  test('publicKeyProblem accepts exactly RSA public keys', () => {
    expect(publicKeyProblem(RSA_SPKI)).toBeUndefined()
    expect(publicKeyProblem(RSA_PKCS1)).toBeUndefined()
    expect(publicKeyProblem(RSA_PRIVATE)).toMatch(/private key/)
    expect(publicKeyProblem(EC_SPKI)).toMatch(/ec key/)
    expect(publicKeyProblem('')).toMatch(/not a PEM public key/)
  })
})

describe('mysqlPublicKeyOptions', () => {
  test('passes only what was set: nothing, a pinned key, or retrieval true (never false)', () => {
    expect(mysqlPublicKeyOptions({})).toEqual({})
    expect(mysqlPublicKeyOptions({ serverPublicKey: RSA_SPKI })).toEqual({
      serverPublicKey: RSA_SPKI,
    })
    expect(mysqlPublicKeyOptions({ allowPublicKeyRetrieval: true })).toEqual({
      allowPublicKeyRetrieval: true,
    })
  })
})

describe('URL parameters', () => {
  test('allowPublicKeyRetrieval and serverPublicKey in a URL are refused, naming the keys', () => {
    for (const query of [
      'allowPublicKeyRetrieval=true',
      'ALLOWPUBLICKEYRETRIEVAL=1',
      'serverPublicKey=abc',
    ]) {
      const found = problems({ ...local, DB_URL: `mysql://app@127.0.0.1/app?${query}` })
      expect(found, query).toHaveLength(1)
      expect(found[0], query).toMatch(
        /^DB_URL: has a "[^"]+" parameter; set DB_SERVER_PUBLIC_KEY .* or DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true instead$/,
      )
    }
    expect(
      problems({
        ...local,
        DB_MIGRATION_URL: 'mysql://owner@127.0.0.1/app?allowPublicKeyRetrieval=true',
      }),
    ).toEqual([
      'DB_MIGRATION_URL: has a "allowPublicKeyRetrieval" parameter; set DB_SERVER_PUBLIC_KEY (the server\'s public key file) or DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true instead',
    ])
  })

  test('the PostgreSQL path is untouched: the MySQL check never runs there', () => {
    expect(
      problems({
        APP_ENV: 'local',
        DB_CONNECTION: 'pgsql',
        DB_URL: 'postgres://app@127.0.0.1/app?allowPublicKeyRetrieval=true',
      }),
    ).toEqual([])
  })
})

describe('security:check', () => {
  test('plaintext to another machine with retrieval on says so; on this machine it passes', () => {
    const remote = { APP_ENV: 'local', DB_CONNECTION: 'mysql', DB_HOST: 'db.example.com' }
    const on = tlsReport(
      databaseSettings(
        { ...remote, DB_SSLMODE: 'disable', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' },
        root,
      ),
    )
    // Retrieval over plaintext to another machine fails, in any environment.
    expect(on.status).toBe('fail')
    expect(on.detail).toContain('DB_ALLOW_PUBLIC_KEY_RETRIEVAL is on')
    const production = tlsReport(
      databaseSettings(
        {
          ...remote,
          APP_ENV: 'production',
          DB_SSLMODE: 'disable',
          DB_UNSAFE_NO_TLS: 'true',
          DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
        },
        root,
      ),
    )
    expect(production.status).toBe('fail')
    // DB_UNSAFE_NO_TLS alone still only warns (unchanged).
    expect(
      tlsReport(
        databaseSettings(
          { ...remote, APP_ENV: 'production', DB_SSLMODE: 'disable', DB_UNSAFE_NO_TLS: 'true' },
          root,
        ),
      ).status,
    ).toBe('warn')
    const off = tlsReport(databaseSettings({ ...remote, DB_SSLMODE: 'disable' }, root))
    expect(off.status).toBe('warn')
    expect(off.detail).not.toContain('ALLOW_PUBLIC_KEY_RETRIEVAL')
    expect(
      tlsReport(databaseSettings({ ...local, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' }, root)).status,
    ).toBe('pass')
  })
})

/** mysql2's error (3.26+) for a sign-in that needs the key, as its auth plugin builds it. */
function publicKeyRefused(): Error {
  const error = new Error(
    "Server requested authentication using caching_sha2_password, which needs the server's RSA public key. Connect over TLS (`ssl` option), provide the trusted key with the `serverPublicKey` option, or set `allowPublicKeyRetrieval` to `true` to accept this risk.",
  )
  Object.assign(error, { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', fatal: true })
  return error
}

const target = (prefix?: string): ConnectionTarget => ({
  engine: 'mysql',
  where: '127.0.0.1:3306',
  username: 'app',
  keys: 'DB_HOST / DB_PORT',
  loginKeys: 'DB_USERNAME / DB_PASSWORD',
  database: 'crm',
  databaseKeys: 'DB_DATABASE',
  secrets: ['s3cret-pw'],
  ...(prefix === undefined ? {} : { prefix }),
})

describe('database_public_key_required', () => {
  test("mysql2's PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED becomes the code, with only the driver code shown", () => {
    const error = connectionError(publicKeyRefused(), target())
    expect(error).toBeInstanceOf(DatabaseConnectionError)
    expect(error?.code).toBe('database_public_key_required')
    expect(error?.keys).toBe('DB_SSLMODE / DB_SERVER_PUBLIC_KEY / DB_ALLOW_PUBLIC_KEY_RETRIEVAL')
    expect(error?.detail).toBe('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED (driver message not shown)')
    expect(error?.message).toBe(
      'The MySQL server at 127.0.0.1:3306 needs its RSA public key to sign in user "app", and the connection has no TLS: PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED (driver message not shown)',
    )
  })

  test('it wins over a socket error further down the chain, and is found inside a wrapper', () => {
    const socket = Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' })
    const inner = publicKeyRefused()
    Object.assign(inner, { cause: socket })
    const wrapped = new Error('pool failed', { cause: inner })
    expect(connectionError(wrapped, target())?.code).toBe('database_public_key_required')
  })

  test('never for PostgreSQL or SQLite (the code is mysql2-only)', () => {
    for (const engine of ['pgsql', 'sqlite'] as const)
      expect(connectionError(publicKeyRefused(), { ...target(), engine })).toBeUndefined()
  })

  test('the CLI renders it with exit 5, the three fixes and the exact keys, per prefix', () => {
    for (const prefix of ['DB_', 'DB_REPORTS_']) {
      const error = connectionError(publicKeyRefused(), target(prefix))
      if (error === undefined) throw new Error('not recognised')
      const failure = toFailure(error)
      expect(failure).toMatchObject({
        code: 'database_public_key_required',
        exitCode: EXIT.DATABASE,
        unexpected: false,
        data: {
          code: 'database_public_key_required',
          engine: 'mysql',
          where: '127.0.0.1:3306',
          user: 'app',
          keys: `${prefix}SSLMODE / ${prefix}SERVER_PUBLIC_KEY / ${prefix}ALLOW_PUBLIC_KEY_RETRIEVAL`,
        },
      })
      const { message, hint } = renderMessages(failure)
      expect(message).toContain('needs its RSA public key to sign in user "app"')
      for (const fix of [
        `${prefix}SSLMODE=require`,
        `${prefix}SERVER_PUBLIC_KEY`,
        `${prefix}ALLOW_PUBLIC_KEY_RETRIEVAL=true`,
      ])
        expect(hint).toContain(fix)
      expect(`${message}\n${hint}`).not.toMatch(/s3cret-pw|\{prefix\}|report the bug/)
    }
  })

  test('an error without a valid prefix field falls back to DB_ in the hint', () => {
    const error = connectionError(publicKeyRefused(), target())
    if (error === undefined) throw new Error('not recognised')
    Object.defineProperty(error, 'prefix', { value: 'x}{evil' })
    const { hint } = renderMessages(toFailure(error))
    expect(hint).toContain('DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true')
    expect(hint).not.toContain('evil')
  })
})

describe('key and CA files: bounded, regular files only', () => {
  test('the size is measured in bytes, not characters', () => {
    // 9,000 two-byte characters: 18,000 bytes, over the 16 KiB limit, though fewer characters.
    const wide = file('wide.pem', `${RSA_SPKI}${'é'.repeat(9_000)}`)
    expect(problems({ ...local, DB_SERVER_PUBLIC_KEY: wide })).toEqual([
      `DB_SERVER_PUBLIC_KEY: ${wide} is larger than 16 KiB`,
    ])
  })

  test('a folder is not a regular file (key and CA)', () => {
    mkdirSync(join(root, 'a-folder'), { recursive: true })
    expect(problems({ ...local, DB_SERVER_PUBLIC_KEY: 'a-folder' })).toEqual([
      'DB_SERVER_PUBLIC_KEY: a-folder is not a regular file',
    ])
    expect(problems({ ...local, DB_SSL_CA: 'a-folder' })).toEqual([
      'DB_SSL_CA: a-folder is not a regular file',
    ])
  })

  test('DB_SSL_CA: a bundle up to 1 MiB is read, a bigger file is refused before reading', () => {
    const bundle = file('bundle.pem', `${'# a long CA bundle comment line\n'.repeat(20_000)}`)
    expect(databaseSettings({ ...local, DB_SSL_CA: bundle }, root).sslCa).toHaveLength(640_000)
    const big = file('big-ca.pem', 'x'.repeat(1_048_577))
    expect(problems({ ...local, DB_SSL_CA: big })).toEqual([
      `DB_SSL_CA: ${big} is larger than 1 MiB`,
    ])
    expect(problems({ ...local, DB_SSL_CA: 'no-such-ca.pem' })).toEqual([
      'DB_SSL_CA: cannot read the CA certificate file no-such-ca.pem',
    ])
  })

  test.skipIf(process.platform === 'win32')(
    'a device or a named pipe is refused without blocking (POSIX)',
    () => {
      expect(problems({ ...local, DB_SERVER_PUBLIC_KEY: '/dev/zero' })).toEqual([
        'DB_SERVER_PUBLIC_KEY: /dev/zero is not a regular file',
      ])
      const fifo = join(root, 'key.fifo')
      execFileSync('mkfifo', [fifo])
      // No writer ever opens it: reading it would wait forever.
      expect(problems({ ...local, DB_SSL_CA: fifo })).toEqual([
        `DB_SSL_CA: ${fifo} is not a regular file`,
      ])
    },
  )
})

/**
 * mysql2's option names, read from the installed mysql2 (its `validOptions` table is not exported),
 * so every option it knows, including one a later version adds, is checked against the allowlist.
 */
function mysql2OptionNames(): string[] {
  const require = createRequire(import.meta.url)
  const source = readFileSync(
    join(dirname(require.resolve('mysql2')), 'lib', 'connection_config.js'),
    'utf8',
  )
  const table = /const validOptions = \{([\s\S]*?)\};/.exec(source)?.[1] ?? ''
  return [...table.matchAll(/^\s*([A-Za-z]+): 1,?$/gm)].map((match) => match[1] ?? '')
}

describe('MySQL URL parameters: an allowlist', () => {
  test('every mysql2 option is refused in a URL except connectTimeout, socketPath and ssl', () => {
    const names = mysql2OptionNames()
    // A sanity floor, so a changed mysql2 source layout can't make this test pass vacuously.
    expect(names.length).toBeGreaterThan(50)
    for (const name of ['debug', 'multipleStatements', 'enableCleartextPlugin', 'authPlugins'])
      expect(names).toContain(name)
    for (const name of names) {
      const found = problems({ ...local, DB_URL: `mysql://app@127.0.0.1/app?${name}=1` })
      if (name === 'connectTimeout' || name === 'socketPath' || name === 'ssl')
        expect(found, name).toEqual([])
      else {
        expect(found, name).toHaveLength(1)
        expect(found[0], name).toContain(`DB_URL: has a "${name}" parameter; `)
      }
    }
  })

  test('names that mysql2 does not know, or spells differently, are refused too', () => {
    for (const name of ['connecttimeout', 'SOCKETPATH', 'hostaddr', 'somethingNew'])
      expect(
        problems({ ...local, DB_URL: `mysql://app@127.0.0.1/app?${name}=1` }),
        name,
      ).toHaveLength(1)
  })

  test('the accepted ones still work, and the migration URL follows the same rule', () => {
    const url = 'mysql://app@127.0.0.1/app?connectTimeout=60000&socketPath=/run/mysqld.sock'
    expect(problems({ ...local, DB_URL: url })).toEqual([])
    expect(
      problems({ ...local, DB_MIGRATION_URL: 'mysql://owner@127.0.0.1/app?debug=true' }),
    ).toEqual([
      'DB_MIGRATION_URL: has a "debug" parameter; MySQL connection URLs accept only connectTimeout, socketPath and the TLS mode; remove it',
    ])
    expect(problems({ ...local, DB_URL: 'mysql://app@127.0.0.1/app?charset=latin1' })).toEqual([
      'DB_URL: has a "charset" parameter; the framework sets it on every connection (UTC, utf8mb4); remove it',
    ])
  })

  test('an extra connection names its own key', () => {
    expect(() =>
      databaseSettings(
        {
          APP_ENV: 'local',
          DB_REPORTS_DRIVER: 'mariadb',
          DB_REPORTS_URL: 'mariadb://app@127.0.0.1/r?multipleStatements=true',
        },
        root,
        { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' },
      ),
    ).toThrow(/DB_REPORTS_URL/)
  })
})

describe('hints', () => {
  test('database_public_key_required lists verified TLS first, the pinned key second', () => {
    const error = connectionError(publicKeyRefused(), target())
    if (error === undefined) throw new Error('not recognised')
    const { hint } = renderMessages(toFailure(error))
    if (hint === undefined) throw new Error('no hint')
    const order = [
      'DB_SSLMODE=verify-full',
      'DB_SERVER_PUBLIC_KEY',
      'DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true',
      'DB_SSLMODE=require',
    ].map((text) => hint.indexOf(text))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(hint).toContain('only protects against passive listeners')
  })

  test('a refused login with a pinned key also says to check the key', () => {
    const accessDenied = Object.assign(new Error("Access denied for user 'app'"), {
      code: 'ER_ACCESS_DENIED_ERROR',
      errno: 1045,
    })
    const pinned = connectionError(accessDenied, {
      ...target('DB_REPORTS_'),
      pinnedPublicKey: true,
    })
    if (pinned === undefined) throw new Error('not recognised')
    expect(pinned.code).toBe('database_login_failed')
    const failure = toFailure(pinned)
    expect(failure.variant).toBe('pinned_key')
    expect(renderMessages(failure).hint).toContain('DB_REPORTS_SERVER_PUBLIC_KEY')

    const plain = connectionError(accessDenied, target())
    if (plain === undefined) throw new Error('not recognised')
    expect(toFailure(plain).variant).toBeUndefined()
    expect(renderMessages(toFailure(plain)).hint).not.toContain('SERVER_PUBLIC_KEY')
  })

  test('the CLI target says whether a key is pinned', () => {
    const pinned = databaseSettings(
      { ...local, DB_SERVER_PUBLIC_KEY: file('target.pem', RSA_SPKI) },
      root,
    )
    expect(connectionTarget(pinned, pinned).pinnedPublicKey).toBe(true)
    const none = databaseSettings(local, root)
    expect(connectionTarget(none, none).pinnedPublicKey).toBeUndefined()
  })
})
