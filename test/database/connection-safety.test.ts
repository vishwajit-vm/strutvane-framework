/**
 * Connection safety without a server (CONSISTENCY #132): the TLS rules for every host kind ×
 * APP_ENV × DB_SSLMODE, TLS parameters in URLs, the owner credentials for migrations, the
 * explicit opt-outs, the names that would share keys, the runtime-role guard and the
 * `security:check` findings on fakes. The same rules on real PostgreSQL are in
 * `test/database/orm/app-safety.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { EnvValidationError } from '../../src/core/index.ts'
import {
  type DatabaseSettings,
  type DatabaseSslMode,
  databaseSettings,
  isLoopbackHost,
  migrationSettings,
  tlsReport,
} from '../../src/database/config.ts'
import type { Driver, DriverSession, QueryResult } from '../../src/database/db/driver.ts'
import { lazyDriver } from '../../src/database/db/lazy-driver.ts'
import { inspectRuntimeRole, runtimeRoleReasons } from '../../src/database/runtime-role.ts'
import { BootError } from '../../src/foundation/boot-error.ts'
import { DatabaseManager, declaredConnections } from '../../src/foundation/database-connections.ts'
import {
  databaseFindings,
  defaultDatabaseSettings,
  invalidDatabaseConfig,
  runtimeRoleGuard,
} from '../../src/foundation/database-safety.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-db-safety-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

/** The problem keys `databaseSettings` reports, or [] when it accepts the values. */
function problems(env: Record<string, string>): string[] {
  try {
    databaseSettings(env, root)
  } catch (error) {
    if (error instanceof EnvValidationError) return error.problems.map((problem) => problem.key)
    throw error
  }
  return []
}

function problemText(env: Record<string, string>): string {
  try {
    databaseSettings(env, root)
  } catch (error) {
    if (error instanceof EnvValidationError) return error.message
    throw error
  }
  return ''
}

describe('isLoopbackHost', () => {
  test.each([
    ['localhost', true],
    ['LOCALHOST', true],
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['::1', true],
    ['[::1]', true],
    ['db', false],
    ['db.internal', false],
    ['10.0.0.5', false],
    ['localhost.example.com', false],
    ['128.0.0.1', false],
  ])('%s → %s', (host, local) => {
    expect(isLoopbackHost(host)).toBe(local)
  })
})

describe('TLS matrix: host × APP_ENV × DB_SSLMODE', () => {
  /** Each way of naming a server, and whether it is this machine. */
  const HOSTS: readonly (readonly [string, Record<string, string>, boolean])[] = [
    ['loopback host', { DB_HOST: '127.0.0.1' }, true],
    ['localhost', { DB_HOST: 'localhost' }, true],
    ['IPv6 loopback', { DB_HOST: '::1' }, true],
    ['socket', { DB_HOST: 'db.example.com', DB_SOCKET: '/var/run/postgresql' }, true],
    ['URL to loopback', { DB_URL: 'postgres://app@127.0.0.1:5432/app' }, true],
    ['URL without a host (socket)', { DB_URL: 'postgres:///app' }, true],
    ['Docker service name', { DB_HOST: 'db' }, false],
    ['remote host', { DB_HOST: 'db.example.com' }, false],
    ['URL to a remote host', { DB_URL: 'postgres://app@db.example.com:5432/app' }, false],
    // A host parameter overrides the URL's host: the endpoint the driver really uses decides.
    [
      'URL host parameter to a remote host',
      { DB_URL: 'postgres://app@localhost/app?host=db.example.com' },
      false,
    ],
    ['URL hostaddr parameter', { DB_URL: 'postgres://app@127.0.0.1/app?hostaddr=10.0.0.5' }, false],
    [
      'URL host list with a remote host',
      { DB_URL: 'postgres://app@localhost/app?host=127.0.0.1,db.example.com' },
      false,
    ],
    [
      'URL host parameter to a socket',
      { DB_URL: 'postgres:///app?host=/var/run/postgresql' },
      true,
    ],
  ]
  const ENVIRONMENTS: readonly (readonly [string, boolean])[] = [
    ['production', true],
    ['', true], // APP_ENV unset: the strict rules, like the app's own default
    ['staging', false],
    ['local', false],
    ['testing', false],
  ]
  const MODES: readonly (DatabaseSslMode | '')[] = [
    '',
    'disable',
    'prefer',
    'require',
    'verify-ca',
    'verify-full',
  ]
  const cases = HOSTS.flatMap(([host, keys, local]) =>
    ENVIRONMENTS.flatMap(([environment, production]) =>
      MODES.map((mode) => ({ host, keys, local, environment, production, mode })),
    ),
  )

  test.each(cases)('$host, APP_ENV=$environment, DB_SSLMODE=$mode', (c) => {
    const env: Record<string, string> = {
      DB_CONNECTION: 'pgsql',
      ...c.keys,
      ...(c.environment === '' ? {} : { APP_ENV: c.environment }),
      ...(c.mode === '' ? {} : { DB_SSLMODE: c.mode }),
    }
    const plaintext = c.mode === 'disable' || c.mode === 'prefer'
    if (!c.local && c.production && plaintext) {
      // Refused, naming the key and the explicit opt-out...
      expect(problems(env)).toEqual(['DB_SSLMODE'])
      expect(problemText(env)).toContain('DB_UNSAFE_NO_TLS=true')
      // ...which accepts it, and security:check still warns.
      const accepted = databaseSettings({ ...env, DB_UNSAFE_NO_TLS: 'true' }, root)
      expect(accepted.sslMode).toBe(c.mode)
      expect(tlsReport(accepted)).toMatchObject({ status: 'warn', mode: c.mode })
      expect(tlsReport(accepted).detail).toContain('accepted with DB_UNSAFE_NO_TLS')
      return
    }
    const settings = databaseSettings(env, root)
    expect(settings.local).toBe(c.local)
    expect(settings.production).toBe(c.production)
    // A remote server in production gets verify-full by default; everything else is unchanged.
    // Outside production `prefer` to another machine means `require`: Node drivers can't fall back.
    const expected =
      c.mode === ''
        ? !c.local && c.production
          ? 'verify-full'
          : undefined
        : !c.local && c.mode === 'prefer'
          ? 'require'
          : c.mode
    expect(settings.sslMode).toBe(expected)
    const report = tlsReport(settings)
    const mode = expected ?? 'disable'
    if (c.local) expect(report.status).toBe('pass')
    else if (mode === 'verify-full' || mode === 'verify-ca') expect(report.status).toBe('pass')
    else expect(report.status).toBe('warn')
    expect(report.mode).toBe(mode)
  })

  test('a local Docker database with DB_SSLMODE=disable keeps working outside production', () => {
    const settings = databaseSettings(
      { APP_ENV: 'local', DB_CONNECTION: 'pgsql', DB_HOST: 'db', DB_SSLMODE: 'disable' },
      root,
    )
    expect(settings.sslMode).toBe('disable')
    expect(tlsReport(settings).status).toBe('warn')
  })

  test('SQLite has no network: always a pass', () => {
    const settings = databaseSettings(
      { APP_ENV: 'production', DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' },
      root,
    )
    expect(tlsReport(settings)).toEqual({
      status: 'pass',
      mode: 'none',
      detail: 'SQLite file (no network)',
    })
  })

  test('the environment can be passed instead of read from APP_ENV', () => {
    const env = { APP_ENV: 'local', DB_CONNECTION: 'pgsql', DB_HOST: 'db', DB_SSLMODE: 'disable' }
    expect(() => databaseSettings(env, root, { environment: 'production' })).toThrow(
      EnvValidationError,
    )
    expect(databaseSettings(env, root, { environment: 'LOCAL' }).production).toBe(false)
  })

  test('an extra connection names its own keys', () => {
    const env = {
      APP_ENV: 'production',
      DB_REPORTS_DRIVER: 'pgsql',
      DB_REPORTS_HOST: 'reports.example.com',
      DB_REPORTS_SSLMODE: 'disable',
    }
    const keys = { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' }
    try {
      databaseSettings(env, root, keys)
      expect.unreachable()
    } catch (error) {
      expect((error as EnvValidationError).problems.map((problem) => problem.key)).toEqual([
        'DB_REPORTS_SSLMODE',
      ])
      expect((error as Error).message).toContain('DB_REPORTS_UNSAFE_NO_TLS=true')
    }
    const accepted = databaseSettings({ ...env, DB_REPORTS_UNSAFE_NO_TLS: '1' }, root, keys)
    expect(tlsReport(accepted).detail).toContain('DB_REPORTS_UNSAFE_NO_TLS')
  })
})

describe('TLS parameters in a URL', () => {
  test('sslmode in the URL is the mode, checked by the same rules, and removed from the URL', () => {
    const remote = 'postgres://app@db.example.com/app?sslmode=disable&application_name=blog'
    expect(problems({ APP_ENV: 'production', DB_URL: remote })).toEqual(['DB_SSLMODE'])
    const local = databaseSettings({ APP_ENV: 'local', DB_URL: remote }, root)
    expect(local.sslMode).toBe('disable')
    expect(local.url).toBe('postgres://app@db.example.com/app?application_name=blog')
    // DB_SSLMODE wins over the URL's own mode.
    expect(
      databaseSettings({ APP_ENV: 'production', DB_URL: remote, DB_SSLMODE: 'verify-full' }, root)
        .sslMode,
    ).toBe('verify-full')
  })

  test("MySQL's ssl-mode and ssl=true|false are understood", () => {
    const base = 'mysql://app@db.example.com/app'
    const mode = (query: string): string | undefined =>
      databaseSettings({ APP_ENV: 'local', DB_URL: `${base}?${query}` }, root).sslMode
    expect(mode('ssl-mode=VERIFY_IDENTITY')).toBe('verify-full')
    expect(mode('ssl-mode=REQUIRED')).toBe('require')
    expect(mode('ssl=true')).toBe('require')
    expect(mode('ssl=0')).toBe('disable')
    expect(problems({ APP_ENV: 'local', DB_URL: `${base}?ssl-mode=sometimes` })).toEqual([
      'DB_SSLMODE',
    ])
  })

  test('certificate parameters are refused: DB_SSL_CA is the one way to set the CA', () => {
    const url = 'postgres://app@db.example.com/app?sslrootcert=/etc/ca.pem'
    expect(problems({ APP_ENV: 'local', DB_URL: url })).toEqual(['DB_URL'])
    expect(problemText({ APP_ENV: 'local', DB_URL: url })).toContain('DB_SSL_CA')
  })
})

describe('explicit opt-outs', () => {
  test('only true/1 or false/0 (or empty); a typo is a problem, never a yes', () => {
    const env = { APP_ENV: 'production', DB_CONNECTION: 'pgsql' }
    expect(databaseSettings({ ...env, DB_UNSAFE_PRIVILEGED_ROLE: 'TRUE' }, root)).toMatchObject({
      unsafePrivilegedRole: true,
    })
    expect(
      databaseSettings({ ...env, DB_UNSAFE_PRIVILEGED_ROLE: '0' }, root).unsafePrivilegedRole,
    ).toBeUndefined()
    expect(databaseSettings({ ...env, DB_UNSAFE_NO_TLS: '' }, root).unsafeNoTls).toBeUndefined()
    expect(problems({ ...env, DB_UNSAFE_NO_TLS: 'yes', DB_UNSAFE_PRIVILEGED_ROLE: 'on' })).toEqual([
      'DB_UNSAFE_NO_TLS',
      'DB_UNSAFE_PRIVILEGED_ROLE',
    ])
  })
})

describe('owner credentials for migrations (DB_MIGRATION_*)', () => {
  test('none set: migrations use the runtime settings', () => {
    const settings = databaseSettings({ DB_CONNECTION: 'pgsql', DB_PASSWORD: 'runtime' }, root)
    expect(settings.migration).toBeUndefined()
    expect(migrationSettings(settings)).toEqual(settings)
  })

  test('username and password replace the runtime ones, also inside DB_URL', () => {
    const discrete = databaseSettings(
      {
        DB_CONNECTION: 'pgsql',
        DB_USERNAME: 'blog_app',
        DB_PASSWORD: 'runtime',
        DB_MIGRATION_USERNAME: 'blog_owner',
        DB_MIGRATION_PASSWORD: 'owner',
      },
      root,
    )
    expect(migrationSettings(discrete)).toMatchObject({
      username: 'blog_owner',
      password: 'owner',
    })
    expect(migrationSettings(discrete).migration).toBeUndefined()
    const fromUrl = migrationSettings(
      databaseSettings(
        {
          DB_URL: 'postgres://blog_app:runtime@127.0.0.1:5432/blog',
          DB_MIGRATION_USERNAME: 'blog owner',
        },
        root,
      ),
    )
    expect(fromUrl.url).toBe('postgres://blog%20owner@127.0.0.1:5432/blog')
    expect(fromUrl.password).toBeUndefined()
  })

  test('a migration URL wins, with the TLS rules applied to its own host', () => {
    const settings = databaseSettings(
      {
        APP_ENV: 'production',
        DB_URL: 'postgres://blog_app:runtime@127.0.0.1:6432/blog',
        DB_MIGRATION_URL: 'postgres://blog_owner:owner@db.example.com:5432/blog', // trufflehog:ignore
      },
      root,
    )
    // The runtime connection is local (a pooler on this machine): no TLS needed there.
    expect(settings.sslMode).toBeUndefined()
    const owner = migrationSettings(settings)
    expect(owner.url).toBe('postgres://blog_owner:owner@db.example.com:5432/blog') // trufflehog:ignore
    expect(owner.sslMode).toBe('verify-full')
    expect(owner.local).toBe(false)
    expect(tlsReport(owner).status).toBe('pass')
  })

  test('the migration URL is checked like DB_URL, and carries no TLS parameter of its own', () => {
    expect(
      problems({ DB_CONNECTION: 'pgsql', DB_MIGRATION_URL: 'mysql://owner@127.0.0.1/blog' }),
    ).toEqual(['DB_MIGRATION_URL'])
    expect(
      problems({
        DB_CONNECTION: 'pgsql',
        DB_MIGRATION_URL: 'postgres://owner@127.0.0.1/blog?sslmode=require',
      }),
    ).toEqual(['DB_MIGRATION_URL'])
    expect(
      problems({
        APP_ENV: 'production',
        DB_CONNECTION: 'pgsql',
        DB_SSLMODE: 'disable',
        DB_MIGRATION_URL: 'postgres://owner@db.example.com/blog',
      }),
    ).toEqual(['DB_SSLMODE'])
    // A host parameter decides for the migration URL too, and is what reports name.
    const settings = databaseSettings(
      {
        APP_ENV: 'production',
        DB_CONNECTION: 'pgsql',
        DB_SSLMODE: 'disable',
        DB_UNSAFE_NO_TLS: 'true',
        DB_MIGRATION_URL: 'postgres://owner@localhost/blog?host=db.example.com',
      },
      root,
    )
    expect(settings.migration).toMatchObject({ local: false, endpoint: 'db.example.com' })
    expect(tlsReport(migrationSettings(settings)).detail).toContain('disable to db.example.com')
    // A certificate parameter names the connection's own keys (not DB_MIGRATION_SSLMODE).
    expect(
      problemText({
        DB_CONNECTION: 'pgsql',
        DB_MIGRATION_URL: 'postgres://owner@127.0.0.1/blog?sslcert=/c.pem',
      }),
    ).toContain('set the TLS mode with DB_SSLMODE and the CA file with DB_SSL_CA')
  })

  test('a password without a user is a problem, never silently ignored', () => {
    expect(problems({ DB_CONNECTION: 'pgsql', DB_MIGRATION_PASSWORD: 'owner' })).toEqual([
      'DB_MIGRATION_PASSWORD',
    ])
    expect(problems({ DB_CONNECTION: 'pgsql', DB_MIGRATION_PASSWORD: '' })).toEqual([])
  })

  test('an extra connection reads DB_<NAME>_MIGRATION_*', () => {
    const settings = databaseSettings(
      {
        DB_REPORTS_DRIVER: 'pgsql',
        DB_REPORTS_DATABASE: 'reports',
        DB_REPORTS_MIGRATION_USERNAME: 'reports_owner',
      },
      root,
      { prefix: 'DB_REPORTS_', driverKey: 'DB_REPORTS_DRIVER' },
    )
    expect(migrationSettings(settings).username).toBe('reports_owner')
  })

  test('SQLite has no roles: the keys are ignored there', () => {
    const settings = databaseSettings(
      { DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:', DB_MIGRATION_USERNAME: 'owner' },
      root,
    )
    expect(settings.migration).toBeUndefined()
  })
})

describe('the default connection on first use', () => {
  test('a bad value is invalid_database_config, naming the key', () => {
    try {
      defaultDatabaseSettings({ DB_CONNECTION: 'oracle', DB_PORT: 'x' }, root, 'local')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(BootError)
      expect((error as BootError).code).toBe('invalid_database_config')
      expect((error as BootError).hint).toContain('DB_CONNECTION, DB_PORT')
      expect((error as BootError).cause).toBeInstanceOf(EnvValidationError)
    }
  })

  test('other errors pass through unchanged', () => {
    const other = new TypeError('x')
    expect(invalidDatabaseConfig('default', other)).toBe(other)
  })
})

describe('connection names that would share keys', () => {
  test.each([
    ['migration', "the default connection's DB_MIGRATION_*"],
    ['test', "the default connection's DB_TEST_DATABASE"],
  ])('%s is refused', (name, clash) => {
    try {
      declaredConnections({ [name]: {} })
      expect.unreachable()
    } catch (error) {
      expect((error as BootError).code).toBe('invalid_connection_name')
      expect((error as BootError).message).toContain(clash)
    }
  })

  test('<name>_migration and <name>_test only clash next to <name>', () => {
    expect(() => declaredConnections({ reports: {}, reports_migration: {} })).toThrow(
      /DB_REPORTS_MIGRATION_\*/,
    )
    expect(() => declaredConnections({ reports_test: {}, reports: {} })).toThrow(
      /DB_REPORTS_TEST_DATABASE/,
    )
    expect([...declaredConnections({ reports_test: {}, audit_migration: {} }).keys()]).toEqual([
      'reports_test',
      'audit_migration',
    ])
  })
})

/** A fake PostgreSQL engine whose catalog says `row`; counts sessions, releases and closes. */
function fakePg(row: Record<string, unknown> | Error): {
  driver: Driver
  released: (boolean | undefined)[]
  closes: number
  params: unknown[][]
} {
  const state = {
    released: [] as (boolean | undefined)[],
    closes: 0,
    params: [] as unknown[][],
    driver: undefined as unknown as Driver,
  }
  const session: DriverSession = {
    run: async (_sql, params): Promise<QueryResult> => {
      state.params.push([...params])
      if (row instanceof Error) throw row
      return { rows: [row], rowsAffected: 0 }
    },
    release: (broken) => {
      state.released.push(broken)
    },
  }
  state.driver = {
    dialect: 'postgres',
    acquire: async () => session,
    close: async () => {
      state.closes += 1
    },
  }
  return state
}

const PLAIN_ROLE = {
  name: 'blog_app',
  superuser: false,
  bypass_rls: false,
  privileged_member_of: [],
  owned: [],
}
const SUPERUSER = {
  name: 'postgres',
  superuser: true,
  bypass_rls: true,
  privileged_member_of: ['admin'],
  owned: ['posts'],
}
const OWNER = {
  name: 'blog_owner',
  superuser: false,
  bypass_rls: false,
  privileged_member_of: '[]',
  owned: '["posts","tags"]',
}
const MEMBER = {
  name: 'blog_app',
  superuser: false,
  bypass_rls: false,
  privileged_member_of: ['rls_admin'],
  owned: [],
}

function pgSettings(env: Record<string, string>): DatabaseSettings {
  return databaseSettings({ DB_CONNECTION: 'pgsql', ...env }, root)
}

describe('inspectRuntimeRole', () => {
  test('reads the attributes and the owned tenant tables (parsed or as JSON text)', async () => {
    const owner = fakePg(OWNER)
    const role = await inspectRuntimeRole(await owner.driver.acquire(), 'team_id')
    expect(role).toEqual({
      name: 'blog_owner',
      superuser: false,
      bypassRls: false,
      privilegedMemberOf: [],
      ownedTenantTables: ['posts', 'tags'],
    })
    expect(owner.params).toEqual([['team_id']])
    expect(runtimeRoleReasons(role)).toEqual(['owns the tenant tables posts, tags'])
    expect(runtimeRoleReasons({ ...role, bypassRls: true, ownedTenantTables: ['x'] })).toEqual([
      'has BYPASSRLS',
      'owns the tenant table x',
    ])
    // A superuser is a member of every role: listing roles and tables would be noise.
    expect(
      runtimeRoleReasons({
        ...role,
        superuser: true,
        bypassRls: true,
        privilegedMemberOf: ['admin'],
        ownedTenantTables: ['x'],
      }),
    ).toEqual(['is a superuser', 'has BYPASSRLS'])
    // A member of a superuser or BYPASSRLS role can SET ROLE to it at any time.
    const member = await inspectRuntimeRole(await fakePg(MEMBER).driver.acquire(), 'team_id')
    expect(runtimeRoleReasons(member)).toEqual([
      'can SET ROLE to rls_admin (superuser or BYPASSRLS)',
    ])
  })

  test('tenancy off: no table is a tenant table; an empty row reads as unprivileged', async () => {
    const empty = fakePg({})
    expect(await inspectRuntimeRole(await empty.driver.acquire(), undefined)).toEqual({
      name: '',
      superuser: false,
      bypassRls: false,
      privilegedMemberOf: [],
      ownedTenantTables: [],
    })
    expect(empty.params).toEqual([['']])
  })
})

describe('runtimeRoleGuard', () => {
  const options = (warnings: string[]) => ({
    name: 'default',
    tenantColumn: () => 'team_id',
    warn: (message: string) => {
      warnings.push(message)
    },
  })

  test('other engines get no check', () => {
    expect(
      runtimeRoleGuard(databaseSettings({ DB_CONNECTION: 'mysql' }, root), options([])),
    ).toBeUndefined()
  })

  test('a plain role passes silently and gives the session back', async () => {
    const warnings: string[] = []
    const engine = fakePg(PLAIN_ROLE)
    const guard = runtimeRoleGuard(pgSettings({ APP_ENV: 'production' }), options(warnings))
    await guard?.(engine.driver)
    expect(warnings).toEqual([])
    expect(engine.released).toEqual([false])
  })

  test.each([
    ['a superuser', SUPERUSER, 'is a superuser and has BYPASSRLS'],
    ['an owner of tenant tables', OWNER, 'owns the tenant tables posts, tags'],
    ['a member of a BYPASSRLS role', MEMBER, 'can SET ROLE to rls_admin'],
  ])('production refuses %s; the hint names the keys', async (_what, row, reason) => {
    const engine = fakePg(row)
    const guard = runtimeRoleGuard(pgSettings({ APP_ENV: 'production' }), options([]))
    const error = await guard?.(engine.driver).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BootError)
    expect((error as BootError).code).toBe('privileged_database_role')
    expect((error as BootError).message).toContain(reason)
    expect((error as BootError).hint).toContain('DB_MIGRATION_URL')
    expect((error as BootError).hint).toContain('DB_UNSAFE_PRIVILEGED_ROLE=true')
  })

  test('elsewhere it is a warning saying what production would do', async () => {
    const warnings: string[] = []
    const guard = runtimeRoleGuard(pgSettings({ APP_ENV: 'local' }), options(warnings))
    await guard?.(fakePg(SUPERUSER).driver)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('Production would refuse it')
  })

  test('accepted explicitly: production runs, with a warning', async () => {
    const warnings: string[] = []
    const guard = runtimeRoleGuard(
      pgSettings({ APP_ENV: 'production', DB_UNSAFE_PRIVILEGED_ROLE: 'true' }),
      options(warnings),
    )
    await guard?.(fakePg(OWNER).driver)
    expect(warnings).toEqual([expect.stringContaining('Accepted with DB_UNSAFE_PRIVILEGED_ROLE')])
  })

  test('a catalog error is passed on and the session is destroyed, not reused', async () => {
    const engine = fakePg(new Error('permission denied'))
    const guard = runtimeRoleGuard(pgSettings({ APP_ENV: 'local' }), options([]))
    await expect(guard?.(engine.driver)).rejects.toThrow('permission denied')
    expect(engine.released).toEqual([true])
  })

  test('in a lazy driver: a refused engine is closed, and the next statement checks again', async () => {
    let row: Record<string, unknown> = SUPERUSER
    let opens = 0
    const engines: ReturnType<typeof fakePg>[] = []
    const guard = runtimeRoleGuard(pgSettings({ APP_ENV: 'production' }), options([]))
    const lazy = lazyDriver({
      dialect: 'postgres',
      open: async () => {
        opens += 1
        const engine = fakePg(row)
        engines.push(engine)
        return engine.driver
      },
      ...(guard === undefined ? {} : { afterOpen: guard }),
    })
    await expect(lazy.acquire()).rejects.toThrow(/Production refuses it/)
    expect(lazy.opened).toBe(false)
    expect(engines[0]?.closes).toBe(1)
    // The role was fixed (ALTER ROLE … NOSUPERUSER NOBYPASSRLS): the next statement works.
    row = PLAIN_ROLE
    await lazy.acquire()
    expect(opens).toBe(2)
    expect(lazy.opened).toBe(true)
    await lazy.close()
    expect(engines[1]?.closes).toBe(1)
  })
})

describe('databaseFindings (security:check) without a server', () => {
  test('TLS per connection; unconfigured extra connections are skipped, bad ones fail', async () => {
    const settings = (name: string): DatabaseSettings => {
      if (name === 'default') return databaseSettings({ DB_CONNECTION: 'sqlite' }, root)
      if (name === 'remote')
        return databaseSettings({ APP_ENV: 'local', DB_HOST: 'db.example.com' }, root)
      if (name === 'unused')
        throw new BootError('database_not_configured', 'DB_UNUSED_DATABASE is empty.', 'Set it.')
      if (name === 'odd') throw new TypeError('odd failure\nsecond line')
      return defaultDatabaseSettings({ DB_PORT: 'x' }, root, 'local')
    }
    const findings = await databaseFindings({
      names: ['default', 'remote', 'unused', 'broken', 'odd'],
      settings,
      tenantColumn: 'tenant_id',
      production: false,
      connect: true,
    })
    expect(findings).toEqual([
      { check: 'database-tls:default', status: 'pass', detail: 'SQLite file (no network)' },
      {
        check: 'database-tls:remote',
        status: 'warn',
        detail: expect.stringContaining('disable to db.example.com, another machine'),
      },
      {
        check: 'database:unused',
        status: 'skip',
        detail: 'not configured, so not used (DB_UNUSED_DATABASE is empty.)',
      },
      {
        check: 'database:broken',
        status: 'fail',
        detail: expect.stringContaining('DB_PORT: must be a port number'),
      },
      { check: 'database:odd', status: 'fail', detail: 'odd failure' },
    ])
  })

  test('--offline: PostgreSQL connections are not contacted', async () => {
    const findings = await databaseFindings({
      names: ['default'],
      settings: () => pgSettings({ APP_ENV: 'production' }),
      tenantColumn: undefined,
      production: true,
      connect: false,
    })
    expect(findings.map((finding) => [finding.check, finding.status])).toEqual([
      ['database-tls:default', 'pass'],
      ['database-role:default', 'skip'],
    ])
  })

  test('a server that cannot be reached is a warning, never a pass', async () => {
    const findings = await databaseFindings({
      names: ['default'],
      // Port 1 on this machine: nothing listens there.
      settings: () => pgSettings({ APP_ENV: 'local', DB_PORT: '1' }),
      tenantColumn: undefined,
      production: false,
      connect: true,
    })
    expect(findings[1]).toMatchObject({ check: 'database-role:default', status: 'warn' })
    expect(findings[1]?.detail).toContain('could not check')
  })
})

describe('DatabaseManager.settings and tenantColumn', () => {
  const manager = (defaults: boolean): DatabaseManager =>
    new DatabaseManager({
      basePath: root,
      environment: 'production',
      env: () => ({ DB_REPORTS_DRIVER: 'pgsql', DB_REPORTS_HOST: 'reports.example.com' }),
      connections: () => ({ reports: { database: 'reports' }, empty: { driver: 'sqlite' } }),
      defaultConnection: () => {
        throw new Error('not used')
      },
      ...(defaults
        ? {
            defaultSettings: () => databaseSettings({ DB_CONNECTION: 'sqlite' }, root),
            tenantColumn: () => 'team_id',
          }
        : {}),
    })

  test('named settings are checked with the app environment (production: verify-full)', () => {
    expect(manager(true).settings('reports')).toMatchObject({
      connection: 'pgsql',
      host: 'reports.example.com',
      sslMode: 'verify-full',
      prefix: 'DB_REPORTS_',
    })
    expect(manager(true).settings().connection).toBe('sqlite')
    expect(manager(true).tenantColumn()).toBe('team_id')
    expect(manager(false).tenantColumn()).toBeUndefined()
  })

  test('the same errors as first use; no default settings is said plainly', () => {
    const code = (work: () => unknown): string => {
      try {
        work()
      } catch (error) {
        return (error as BootError).code
      }
      return 'none'
    }
    expect(code(() => manager(true).settings('empty'))).toBe('database_not_configured')
    expect(code(() => manager(true).settings('nope'))).toBe('unknown_connection')
    expect(code(() => manager(true).settings('Bad-Name'))).toBe('invalid_connection_name')
    expect(code(() => manager(false).settings('default'))).toBe('database_not_configured')
  })
})
