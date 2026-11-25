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
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { ValidationError } from '../../src/core/index.ts'
import { databaseSettings, openDatabase } from '../../src/database/config.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { isEmptySeeder } from '../../src/database/seeding/run.ts'
import { sql } from '../../src/database/sql/fragment.ts'
import { defineSeeder } from '../../src/entries/database.ts'
import { SEEDERS_TABLE } from '../../src/migrations/runner.ts'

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
): Promise<Output> {
  const found = commands.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no ${name} command`)
  const lines: string[] = []
  const ctx: CommandContextLike = {
    flags,
    appEnv,
    services: {
      env: {
        DB_CONNECTION: 'sqlite',
        DB_DATABASE: 'database/database.sqlite',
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
async function counts(root: string): Promise<{ customers: number; ledger: string[] }> {
  const connection = await openDatabase(
    databaseSettings({ DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }, root),
  )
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
