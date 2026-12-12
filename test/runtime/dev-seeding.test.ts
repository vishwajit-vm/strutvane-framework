/**
 * `node strut migrate` seeds new tables in development, once (blueprint §2.4 step 3; acceptance
 * FW-7: after `make:migration … --seeder` and `migrate` the new tables had 0 rows, and SKEL-1: a
 * second `db:seed` stopped at the first unique value).
 *
 * Proven here on SQLite with a skeleton-shaped app: in `APP_ENV=local` the seeders
 * `DatabaseSeeder` calls run once each and are remembered in the `seeders` table; a second
 * migrate runs nothing; an empty seeder waits until it has content; a failing seeder is rolled
 * back alone and retried next time; `db:seed` is remembered too; nothing runs outside
 * development; the bookkeeping table never shows up as schema drift or as an app table.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { toFailure } from '../../src/console/framework/errors.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { renderMessages } from '../../src/console/framework/run.ts'
import { factoryStub, seederStub } from '../../src/console/make/migration-first.ts'
import { ValidationError } from '../../src/core/index.ts'
import { databaseSettings, openDatabase } from '../../src/database/config.ts'
import { configureOrm, registerSchema, UniqueViolationError } from '../../src/database/index.ts'
import { MassAssignmentError } from '../../src/database/orm/errors.ts'
import { SeederError, seederFailure } from '../../src/database/seeding/errors.ts'
import { isEmptySeeder } from '../../src/database/seeding/run.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { defineSeeder } from '../../src/entries/database.ts'
import { SEEDERS_TABLE } from '../../src/migrations/runner.ts'
import { serverDatabase, skipReason } from '../helpers/server-database.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '..', '..', 'src')).href
const CUSTOMERS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('customers', (t) => {
      t.id()
      t.string('email').unique()
    })
  },
  down(schema) { schema.dropIfExists('customers') },
})
`
const MODEL = `import { Model } from '${SRC}/database/index.ts'
export class Customer extends Model('customers', { fillable: ['email'] }) {}
`
const seeder = (body: string): string => `import { defineSeeder } from '${SRC}/entries/database.ts'
import { Customer } from '../../app/models/customer.ts'
export default defineSeeder({
  async run() {
${body}
  },
})
`
/** Three customers with fixed e-mails: a second run would hit the unique index. */
const CUSTOMER_SEEDER = seeder(
  "    for (const n of [1, 2, 3]) await Customer.forceCreate({ email: 'c' + n + '@example.test' })",
)
const BLANK_SEEDER = seeder('    // Create rows here, for example with a factory.')
const database = (names: readonly string[]): string =>
  `import { defineSeeder } from '${SRC}/entries/database.ts'
${names.map((name) => `import ${name} from './${name.replace(/Seeder$/, '').toLowerCase()}.seeder.ts'`).join('\n')}
export default defineSeeder({
  async run({ call }) {
    // strut:seeders:start
    await call([${names.join(', ')}])
    // strut:seeders:end
  },
})
`

/** The default database of these tests: the app's own SQLite file. */
const SQLITE: Readonly<Record<string, string>> = {
  DB_CONNECTION: 'sqlite',
  DB_DATABASE: 'database/database.sqlite',
}

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function appFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-seed-'))
  folders.push(root)
  write(root, 'database/migrations/2026_01_01_000000_create_customers_table.ts', CUSTOMERS)
  write(root, 'app/models/customer.ts', MODEL)
  write(root, 'database/seeders/customer.seeder.ts', CUSTOMER_SEEDER)
  write(root, 'database/seeders/blank.seeder.ts', BLANK_SEEDER)
  write(root, 'database/seeders/database.seeder.ts', database(['CustomerSeeder', 'BlankSeeder']))
  return root
}

/**
 * The same app (database included) in a new folder. Each `node strut` command is a new process
 * that imports the seeders afresh; in one test process a changed seeder file needs a new path.
 */
function relocate(root: string): string {
  const moved = mkdtempSync(join(tmpdir(), 'sv-seed-'))
  folders.push(moved)
  cpSync(root, moved, { recursive: true })
  return moved
}

interface Output {
  readonly lines: string[]
  readonly data: unknown
}

async function command(
  name: string,
  root: string,
  appEnv: string,
  flags: CommandContextLike['flags'] = {},
  database: Readonly<Record<string, string>> = SQLITE,
): Promise<Output> {
  const found = commands.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no ${name} command`)
  const lines: string[] = []
  const ctx: CommandContextLike = {
    flags,
    appEnv,
    services: {
      env: {
        ...database,
        APP_ENV: appEnv,
        DB_MIGRATION_REPLAY_TIMEOUT: '2min',
      },
    },
    requireProject: () => ({ root }),
    out: {
      line: (text = '') => lines.push(text),
      success: (text) => lines.push(`ok ${text}`),
      info: (text) => lines.push(`info ${text}`),
      warn: (text) => lines.push(`warn ${text}`),
      table: (_head, rows) => lines.push(...rows.map((row) => row.join(' | '))),
    },
  }
  const result = await found.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  return { lines, data: (result as { data?: unknown } | undefined)?.data }
}

/** Rows of the customers table, and the names in the seeders ledger (sorted). */
async function counts(
  root: string,
  database: Readonly<Record<string, string>> = SQLITE,
): Promise<{ customers: number; ledger: string[] }> {
  const connection = await openDatabase(databaseSettings(database, root))
  try {
    const customers = await connection.run(
      sql`SELECT COUNT(*) AS ${sql.id('n')} FROM ${sql.id('customers')}`,
    )
    const ledger = await connection
      .run(
        sql`SELECT ${sql.id('seeder')} FROM ${sql.id(SEEDERS_TABLE)} ORDER BY ${sql.id('seeder')}`,
      )
      .catch(() => ({ rows: [] }))
    return {
      customers: Number(customers.rows[0]?.['n'] ?? 0),
      ledger: ledger.rows.map((row) => String(row['seeder'])),
    }
  } finally {
    await connection.close()
  }
}

describe('migrate seeds new tables in development, once (FW-7)', () => {
  test('new seeders run once, empty ones wait, a second migrate runs nothing', async () => {
    const root = appFolder()
    const first = await command('migrate', root, 'local')
    expect(first.lines).toContain("ok Seeded CustomerSeeder (new; it won't run again)")
    expect(first.lines.join('\n')).not.toContain('BlankSeeder')
    expect(first.lines.join('\n')).not.toContain('Schema drift')
    expect(await counts(root)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })

    // Again: nothing to seed (a re-run would have stopped at the unique e-mails, SKEL-1).
    const second = await command('migrate', root, 'local')
    expect(second.lines.filter((line) => line.includes('Seeded'))).toEqual([])
    expect(await counts(root)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })

    // The blank seeder gets content: the next migrate runs it, once.
    const later = relocate(root)
    write(
      later,
      'database/seeders/blank.seeder.ts',
      seeder("    await Customer.forceCreate({ email: 'late@example.test' })"),
    )
    const third = await command('migrate', later, 'local')
    expect(third.lines).toContain("ok Seeded BlankSeeder (new; it won't run again)")
    expect(await counts(later)).toEqual({
      customers: 4,
      ledger: ['BlankSeeder', 'CustomerSeeder'],
    })
  })

  test('a failing seeder is rolled back alone and tried again by the next migrate', async () => {
    const root = appFolder()
    write(
      root,
      'database/seeders/blank.seeder.ts',
      seeder(
        "    await Customer.forceCreate({ email: 'x@example.test' })\n    throw new Error('factory not filled in')",
      ),
    )
    const first = await command('migrate', root, 'local')
    const warning = first.lines.find((line) => line.startsWith('warn BlankSeeder failed'))
    expect(warning).toContain('factory not filled in')
    expect(warning).toContain('node strut db:seed --class BlankSeeder')
    // CustomerSeeder ran; the failed seeder left no row and no ledger entry.
    expect(await counts(root)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })

    const fixed = relocate(root)
    write(
      fixed,
      'database/seeders/blank.seeder.ts',
      seeder("    await Customer.forceCreate({ email: 'x@example.test' })"),
    )
    await command('migrate', fixed, 'local')
    expect(await counts(fixed)).toEqual({
      customers: 4,
      ledger: ['BlankSeeder', 'CustomerSeeder'],
    })
  })

  test('a DatabaseSeeder that throws on its own is a warning, not a failed migrate', async () => {
    const root = appFolder()
    write(
      root,
      'database/seeders/database.seeder.ts',
      `import { defineSeeder } from '${SRC}/entries/database.ts'
export default defineSeeder({
  async run() {
    throw new Error('looked for an admin that does not exist yet')
  },
})
`,
    )
    const output = await command('migrate', root, 'local')
    expect(output.lines.find((line) => line.startsWith('warn DatabaseSeeder failed'))).toContain(
      'looked for an admin',
    )
    expect(await counts(root)).toEqual({ customers: 0, ledger: [] })
  })

  test('outside development nothing is seeded; db:seed is remembered', async () => {
    const root = appFolder()
    const testing = await command('migrate', root, 'testing')
    expect(testing.lines.filter((line) => line.includes('Seeded'))).toEqual([])
    expect((await counts(root)).customers).toBe(0)

    await command('db:seed', root, 'testing')
    expect((await counts(root)).ledger).toContain('CustomerSeeder')
    // So a later migrate in development doesn't seed the same rows again.
    const local = await command('migrate', root, 'local')
    expect(local.lines.filter((line) => line.includes('Seeded'))).toEqual([])
    expect((await counts(root)).customers).toBe(3)
  })

  test('db:seed --class with an unknown name lists the seeders there', async () => {
    const root = appFolder()
    await command('migrate', root, 'testing')
    const error = await command('db:seed', root, 'testing', { class: 'GhostSeeder' }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as ValidationError).issues[0]?.message).toMatch(
      /^No seeder named GhostSeeder in database\/seeders\. Seeders there: .*CustomerSeeder/,
    )
  })

  test('a seeder that calls skip() is not recorded as seeded (G-11)', async () => {
    // The make:migration --seeder stub skips a table that already has rows; 0.3.1 printed
    // "Seeded …" and recorded it, so the seeder never ran again once the table was emptied.
    const root = appFolder()
    write(
      root,
      'database/seeders/blank.seeder.ts',
      `import { defineSeeder } from '${SRC}/entries/database.ts'
import { Customer } from '../../app/models/customer.ts'
export default defineSeeder({
  async run({ skip }) {
    if (await Customer.query().exists()) return skip('customers already has rows')
    await Customer.forceCreate({ email: 'never@example.test' })
  },
})
`,
    )
    const first = await command('migrate', root, 'local')
    expect(first.lines).toContain(
      'info Skipped BlankSeeder (customers already has rows); migrate offers it again next time',
    )
    expect(first.lines.join('\n')).not.toContain('Seeded BlankSeeder')
    expect(await counts(root)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })

    const seeded = await command('db:seed', relocate(root), 'local', { class: 'BlankSeeder' })
    expect(seeded.lines).toContain('info Skipped BlankSeeder (customers already has rows)')
    expect(seeded.lines.join('\n')).not.toContain('Seeded BlankSeeder')
  })

  test('no false schema drift after migrate:rollback (F-13)', async () => {
    const root = appFolder()
    write(
      root,
      'database/migrations/2026_01_02_000000_add_name_to_customers_table.ts',
      `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) { schema.table('customers', (t) => { t.string('name').nullable() }) },
  down(schema) { schema.table('customers', (t) => { t.dropColumn('name') }) },
})
`,
    )
    // Outside development (no seeding), and not testing: under testing a destructive command
    // needs a separate DB_TEST_DATABASE (see testing-database.test.ts).
    const migrated = await command('migrate', root, 'staging')
    expect(migrated.lines.join('\n')).not.toContain('Schema drift')
    const rolledBack = await command('migrate:rollback', root, 'staging', { step: '1' })
    expect(rolledBack.lines.join('\n')).not.toContain('Schema drift')
    // A real difference is still reported: a column added by hand, outside the migrations.
    const connection = await openDatabase(databaseSettings(SQLITE, root))
    try {
      await connection.run(
        sql`ALTER TABLE ${sql.id('customers')} ADD COLUMN ${sql.id('extra')} TEXT`,
      )
    } finally {
      await connection.close()
    }
    const after = await command('migrate', relocate(root), 'staging')
    expect(after.lines.some((line) => line.startsWith('warn Schema drift'))).toBe(true)
  })

  test('a migration may not create the seeders table', async () => {
    const root = appFolder()
    write(
      root,
      'database/migrations/2026_01_02_000000_create_seeders_table.ts',
      CUSTOMERS.replaceAll("'customers'", "'seeders'"),
    )
    await expect(command('migrate', root, 'local')).rejects.toMatchObject({
      code: 'reserved_table',
    })
  })
})

describe('isEmptySeeder', () => {
  test('only comments count as empty; any statement or expression body does not', () => {
    expect(isEmptySeeder(defineSeeder({ async run() {} }))).toBe(true)
    expect(
      isEmptySeeder(
        defineSeeder({
          async run() {
            // nothing yet
            /* still nothing */
          },
        }),
      ),
    ).toBe(true)
    expect(
      isEmptySeeder(
        defineSeeder({
          async run({ call }) {
            await call([])
          },
        }),
      ),
    ).toBe(false)
    expect(isEmptySeeder(defineSeeder({ run: async () => undefined }))).toBe(false)
    expect(isEmptySeeder(defineSeeder({ run: async ({ env: _env }) => {} }))).toBe(true)
  })
})

interface EngineCase {
  readonly name: 'sqlite' | 'postgres' | 'mysql' | 'mariadb'
  readonly skipped: string | undefined
  database(): Promise<{ env: Readonly<Record<string, string>>; drop: () => Promise<void> }>
}

const server =
  (engine: 'postgres' | 'mysql' | 'mariadb'): EngineCase['database'] =>
  async () => {
    const db = await serverDatabase(engine)
    const connection = engine === 'postgres' ? 'pgsql' : engine
    return { env: { DB_CONNECTION: connection, DB_URL: db.url }, drop: () => db.drop() }
  }

const ENGINES: readonly EngineCase[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    database: async () => ({ env: SQLITE, drop: async () => undefined }),
  },
  { name: 'postgres', skipped: skipReason('postgres'), database: server('postgres') },
  { name: 'mysql', skipped: skipReason('mysql'), database: server('mysql') },
  { name: 'mariadb', skipped: skipReason('mariadb'), database: server('mariadb') },
]

describe.each(ENGINES)('seeding is safe to run again on $name (FW-7, SKEL-1)', (engine) => {
  const title = (text: string): string =>
    engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

  test.skipIf(engine.skipped !== undefined)(
    title(
      'migrate seeds once; a second db:seed names the seeder, keeps nothing, and says how to fix it',
    ),
    async () => {
      const root = appFolder()
      const { env, drop } = await engine.database()
      try {
        const first = await command('migrate', root, 'local', {}, env)
        expect(first.lines).toContain("ok Seeded CustomerSeeder (new; it won't run again)")
        const second = await command('migrate', root, 'local', {}, env)
        expect(second.lines.filter((line) => line.includes('Seeded'))).toEqual([])
        expect(await counts(root, env)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })

        // db:seed runs every seeder again on purpose; this one writes fixed e-mails.
        const error = await command('db:seed', root, 'local', {}, env).catch(
          (caught: unknown) => caught,
        )
        expect(error).toBeInstanceOf(SeederError)
        const failed = error as SeederError
        expect(failed.seeder).toBe('CustomerSeeder')
        expect(failed.cause).toBeInstanceOf(UniqueViolationError)
        expect((failed.cause as UniqueViolationError).columns).toEqual(['email'])

        // The CLI prints it as the app's problem with its fix, not as a framework bug.
        const failure = toFailure(error)
        expect(failure).toMatchObject({ code: 'seeder_failed', unexpected: false })
        expect(failure.exitCode).toBe(EXIT.FAILURE)
        const { message } = renderMessages(failure)
        expect(message).not.toMatch(/Unexpected error|report the bug/)
        expect(message).toContain(
          'CustomerSeeder stopped: A row in "customers" already has that email.',
        )
        expect(message).toContain('Make CustomerSeeder skip rows that are already there')
        // The run was one transaction: nothing it wrote was kept.
        expect(await counts(root, env)).toEqual({ customers: 3, ledger: ['CustomerSeeder'] })
      } finally {
        await drop()
      }
    },
  )
})

/**
 * Acceptance J-01, as the README's example builds it: `make:migration create_categories_table`
 * (no seeder), `make:migration create_posts_table --seeder`, a required `category_id`, then
 * `migrate`. The posts factory was left with a comment for `category_id`, so PostSeeder failed on
 * every migrate with "NOT NULL constraint failed: posts.category_id".
 */
const ENTRY = `${SRC}/entries/database.ts`
const J01_FILES: Readonly<Record<string, string>> = {
  'database/migrations/2026_01_01_000000_create_categories_table.ts': `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('categories', (t) => {
      t.id()
      t.string('name').unique()
      t.text('description').nullable()
      t.timestamps()
    })
  },
  down(schema) { schema.dropIfExists('categories') },
})
`,
  'database/migrations/2026_01_02_000000_create_posts_table.ts': `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
      t.foreignId('category_id').constrained('categories').cascadeOnDelete()
      t.string('title')
      t.text('body')
      t.timestamps()
    })
  },
  down(schema) { schema.dropIfExists('posts') },
})
`,
  'app/models/category.ts': `import { Model } from '${ENTRY}'
export class Category extends Model('categories', { fillable: ['name', 'description'] }) {}
`,
  'app/models/post.ts': `import { Model } from '${ENTRY}'
export class Post extends Model('posts', { fillable: ['category_id', 'title', 'body'] }) {}
`,
  // Exactly what make:migration --seeder writes (filled in by migrate).
  'database/factories/post.factory.ts': factoryStub('posts'),
  'database/seeders/post.seeder.ts': seederStub('posts').replaceAll(
    '@strutvane/framework/database',
    ENTRY,
  ),
  'database/seeders/database.seeder.ts': `import { defineSeeder } from '${ENTRY}'
import PostSeeder from './post.seeder.ts'
export default defineSeeder({
  async run({ call }) {
    // strut:seeders:start
    await call([PostSeeder])
    // strut:seeders:end
  },
})
`,
}

async function rowCount(
  root: string,
  table: string,
  database: Readonly<Record<string, string>>,
): Promise<number> {
  const connection = await openDatabase(databaseSettings(database, root))
  try {
    const { rows } = await connection.run(
      sql`SELECT COUNT(*) AS ${sql.id('n')} FROM ${sql.id(table)}`,
    )
    return Number(rows[0]?.['n'] ?? 0)
  } finally {
    await connection.close()
  }
}

describe.each(ENGINES.filter((engine) => engine.name === 'sqlite' || engine.name === 'postgres'))(
  'J-01: a required foreign key gets a factory that makes valid rows on $name',
  (engine) => {
    const title = (text: string): string =>
      engine.skipped === undefined ? text : `${text} (skipped: ${engine.skipped})`

    test.skipIf(engine.skipped !== undefined)(
      title('migrate creates the parent factory and fills the child; the seeder runs'),
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'sv-j01-'))
        folders.push(root)
        for (const [path, content] of Object.entries(J01_FILES)) write(root, path, content)
        const { env, drop } = await engine.database()
        try {
          // Outside development, so nothing is seeded yet: the factories are checked first.
          const migrated = await command('migrate', root, 'testing', {}, env)
          expect(migrated.lines).toContain(
            'info Created database/factories/category.factory.ts from its migration: the posts factory needs a categories row for each row it makes',
          )
          expect(migrated.lines).toContain(
            'info Filled database/factories/post.factory.ts from its migration (fake values for each column a row needs)',
          )
          const factory = (name: string): string =>
            readFileSync(join(root, 'database', 'factories', `${name}.factory.ts`), 'utf8')
          expect(factory('post')).toContain('category_id: CategoryFactory,')
          expect(factory('post')).not.toContain('needs a categories row')
          // A test process can't resolve the package name from a temporary folder; point the
          // generated imports at this repository, as an app's node_modules would.
          for (const name of ['post', 'category'])
            write(
              root,
              `database/factories/${name}.factory.ts`,
              factory(name).replaceAll("'@strutvane/framework/database'", `'${ENTRY}'`),
            )
          const seeded = await command('db:seed', root, 'local', {}, env)
          expect(seeded.lines).toContain('ok Seeded PostSeeder')
          expect(await rowCount(root, 'posts', env)).toBe(10)
          expect(await rowCount(root, 'categories', env)).toBe(10)
        } finally {
          await drop()
        }
      },
    )
  },
)

describe('seeder errors', () => {
  test('only ORM errors are wrapped, once, under the seeder that stopped', () => {
    const bug = new TypeError('x is undefined')
    expect(seederFailure('PostSeeder', bug)).toBe(bug)
    const wrapped = seederFailure(
      'PostSeeder',
      new MassAssignmentError('posts', 'is_admin', 'not-fillable'),
    )
    expect(wrapped).toBeInstanceOf(SeederError)
    expect((wrapped as SeederError).hint).toMatch(/^Fix PostSeeder \(often its factory/)
    // A nested seeder's error already names the right seeder; the caller doesn't rename it.
    expect(seederFailure('DatabaseSeeder', wrapped)).toBe(wrapped)
  })
})
