/**
 * Framework bookkeeping tables are internal: every table a framework module creates or writes a
 * migration for (`queue:table`, `cache:table`, `notifications:table`, `schedule:table`, the
 * migration and seeder ledgers) gets no generated resource, no sidebar entry and no auto resource
 * controller. Two rules make sure of it, and both are checked here:
 *
 * - the generated migration creates each table with `{ internal: true }` (so a custom table name
 *   from the module's config is covered too);
 * - the default names are on `INTERNAL_TABLES`, for migrations generated before the flag existed.
 *
 * The end-to-end tests run `node strut migrate` on a real SQLite project, exactly as an app does,
 * and read the `.strutvane/resources.json` it writes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { cacheTablesMigration } from '../../src/cache/tables.ts'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import { Connection, sqliteDriver } from '../../src/database/index.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import { isInternalResource } from '../../src/http/app/resource-model.ts'
import { notificationsTableMigration } from '../../src/notifications/tables.ts'
import { DEFAULT_QUEUE_TABLES, queueTablesMigration } from '../../src/queue/tables.ts'
import { SCHEDULE_LOCKS_TABLE, scheduleLocksMigration } from '../../src/schedule/locks.ts'
import type { SchemaSnapshot } from '../../src/schema/columns.ts'
import { type AppMetadata, resourceMetadataForTable } from '../../src/schema/generate/metadata.ts'
import { INTERNAL_TABLES, isInternalTable } from '../../src/schema/internal-tables.ts'
import { parseSchemaSnapshot } from '../../src/schema/snapshot.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
// `migrate` switches the ORM's tenancy on for a project with config/tenancy.ts.
afterEach(() => {
  configureOrm({ tenancy: false })
})

/** Every `schema.create(…)` call in a generated migration, with its options argument (if any). */
function creates(source: string): { table: string; options: string | undefined }[] {
  const found: { table: string; options: string | undefined }[] = []
  for (const match of source.matchAll(/schema\.create\('([^']+)'/g)) {
    // The options follow the closing brace of the table callback: `}, { … })`.
    const rest = source.slice(match.index)
    const close = rest.slice(rest.indexOf('\n    }'))
    const options = /^\n {4}\}(?:, (\{[^}]*\}))?\)/.exec(close)?.[1]
    found.push({ table: match[1] ?? '', options })
  }
  return found
}

describe('the safety-net list', () => {
  test('lists the notification, scheduler and queue tables by their default names', () => {
    for (const table of [
      'notifications',
      SCHEDULE_LOCKS_TABLE,
      ...Object.values(DEFAULT_QUEUE_TABLES),
      'cache',
      'cache_locks',
      'migrations',
      'seeders',
    ])
      expect(isInternalTable(table), table).toBe(true)
    expect(INTERNAL_TABLES.has('schedule_locks')).toBe(true)
    expect(isInternalTable('notification_preferences')).toBe(false)
  })
})

describe('generated migrations create internal tables', () => {
  test('notifications:table: internal; never global, whether or not the table has a tenant column', () => {
    for (const tenantColumn of [undefined, 'tenant_id', 'team_id']) {
      const tables = creates(notificationsTableMigration({ table: 'inbox', tenantColumn }))
      expect(tables, String(tenantColumn)).toEqual([
        { table: 'inbox', options: '{ internal: true }' },
      ])
    }
  })

  test('schedule:table: internal and global (one lock table for the whole app)', () => {
    expect(creates(scheduleLocksMigration())).toEqual([
      { table: 'schedule_locks', options: '{ internal: true, global: true }' },
    ])
    expect(creates(scheduleLocksMigration('cron_locks'))).toEqual([
      { table: 'cron_locks', options: '{ internal: true, global: true }' },
    ])
  })

  test('queue:table: every table internal', () => {
    const tables = creates(queueTablesMigration())
    expect(tables.map((table) => table.table).sort()).toEqual(
      Object.values(DEFAULT_QUEUE_TABLES).sort(),
    )
    for (const table of tables) expect(table.options, table.table).toBe('{ internal: true }')
  })

  test('cache:table: every table internal and global', () => {
    const tables = creates(cacheTablesMigration())
    expect(tables).toHaveLength(2)
    for (const table of tables)
      expect(table.options, table.table).toBe('{ internal: true, global: true }')
  })
})

function write(root: string, rel: string, content: string): void {
  const file = join(root, ...rel.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const POSTS = `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
      t.string('title', 200)
      t.timestamps()
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('posts') },
})
`

interface ProjectOptions {
  readonly tenancy: boolean
  readonly notifications: string
  readonly scheduleLocks: string
  readonly queue: typeof DEFAULT_QUEUE_TABLES
  readonly cache: { readonly entries: string; readonly locks: string }
}

/** A migration-first project whose framework tables come from the generated migrations. */
function project(options: ProjectOptions): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-framework-tables-'))
  dirs.push(root)
  const migrations = 'database/migrations'
  write(root, `${migrations}/2026_01_01_000000_create_posts_table.ts`, POSTS)
  write(
    root,
    `${migrations}/2026_01_02_000000_create_notifications_table.ts`,
    notificationsTableMigration({
      table: options.notifications,
      tenantColumn: options.tenancy ? 'tenant_id' : undefined,
    }),
  )
  write(
    root,
    `${migrations}/2026_01_03_000000_create_schedule_locks_table.ts`,
    scheduleLocksMigration(options.scheduleLocks),
  )
  write(
    root,
    `${migrations}/2026_01_04_000000_create_queue_tables.ts`,
    queueTablesMigration(options.queue),
  )
  write(
    root,
    `${migrations}/2026_01_05_000000_create_cache_tables.ts`,
    cacheTablesMigration(options.cache),
  )
  if (options.tenancy)
    write(root, 'config/tenancy.ts', "export default { enabled: true, column: 'tenant_id' }\n")
  return root
}

interface Migrated {
  readonly lines: string[]
  readonly metadata: AppMetadata
  readonly snapshot: SchemaSnapshot
}

async function migrate(root: string): Promise<Migrated> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const lines: string[] = []
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'local',
    services: {
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite', APP_ENV: 'local' },
    },
    requireProject: () => ({ root }),
    out: {
      line: (text = '') => lines.push(text),
      success: (text) => lines.push(`ok ${text}`),
      info: (text) => lines.push(`info ${text}`),
      warn: (text) => lines.push(`warn ${text}`),
      table: (_header, rows) => lines.push(...rows.map((row) => row.join(' | '))),
    },
  }
  await command.run(ctx)
  const read = (file: string): unknown =>
    JSON.parse(readFileSync(join(root, '.strutvane', file), 'utf8'))
  return {
    lines,
    metadata: read('resources.json') as AppMetadata,
    snapshot: parseSchemaSnapshot(read('schema.json')),
  }
}

/** The tables that really exist in the project's SQLite file. */
async function tablesIn(root: string): Promise<string[]> {
  const connection = new Connection(sqliteDriver(join(root, 'database', 'database.sqlite')))
  try {
    const { rows } = await connection.run(
      trustedSql([{ kind: 'text', text: "SELECT name FROM sqlite_master WHERE type = 'table'" }]),
    )
    return rows.map((row) => String(row['name']))
  } finally {
    await connection.close()
  }
}

/**
 * Only the app's own table is a resource; every framework table is on the internal list, and the
 * metadata the runtime derives from the schema snapshot (what the auto resource controller checks
 * at boot) says internal for each of them.
 */
function expectOnlyAppResources(migrated: Migrated, framework: readonly string[]): void {
  const { metadata, snapshot } = migrated
  expect(metadata.resources.map((resource) => resource.table)).toEqual(['posts'])
  expect([...metadata.internal].sort()).toEqual([...framework].sort())
  const state = { tables: Object.values(snapshot.tables) }
  for (const table of framework)
    expect(isInternalResource(resourceMetadataForTable(state, table)), table).toBe(true)
  expect(isInternalResource(resourceMetadataForTable(state, 'posts'))).toBe(false)
}

describe('node strut migrate on SQLite: framework tables get no resource', () => {
  test('the default table names', async () => {
    const root = project({
      tenancy: false,
      notifications: 'notifications',
      scheduleLocks: SCHEDULE_LOCKS_TABLE,
      queue: DEFAULT_QUEUE_TABLES,
      cache: { entries: 'cache', locks: 'cache_locks' },
    })
    const migrated = await migrate(root)
    expect(migrated.lines.some((line) => line.startsWith('warn Schema drift'))).toBe(false)
    const framework = [
      'notifications',
      'schedule_locks',
      ...Object.values(DEFAULT_QUEUE_TABLES),
      'cache',
      'cache_locks',
    ]
    expect(await tablesIn(root)).toEqual(expect.arrayContaining(['posts', ...framework]))
    expectOnlyAppResources(migrated, framework)
  })

  test('custom table names, with tenancy on (a tenant-scoped notifications table)', async () => {
    const queue = {
      jobs: 'work_items',
      failed: 'work_failures',
      locks: 'work_locks',
      batches: 'work_batches',
      batchJobs: 'work_batch_members',
      outbox: 'work_outbox',
      completed: 'work_done',
    }
    const root = project({
      tenancy: true,
      notifications: 'inbox_messages',
      scheduleLocks: 'cron_locks',
      queue,
      cache: { entries: 'kv_entries', locks: 'kv_locks' },
    })
    const migrated = await migrate(root)
    const framework = [
      'inbox_messages',
      'cron_locks',
      ...Object.values(queue),
      'kv_entries',
      'kv_locks',
    ]
    for (const table of framework) expect(isInternalTable(table), table).toBe(false)
    expect(await tablesIn(root)).toEqual(expect.arrayContaining(['posts', ...framework]))
    expectOnlyAppResources(migrated, framework)
    // The notifications table belongs to one tenant per row; the lock tables are shared.
    const inbox = migrated.snapshot.tables['inbox_messages']
    expect(inbox?.global).toBeUndefined()
    expect(inbox?.columns.find((column) => column.name === 'tenant_id')?.tenant).toBe(true)
    expect(migrated.snapshot.tables['cron_locks']?.global).toBe(true)
    expect(migrated.snapshot.tables['kv_locks']?.global).toBe(true)
  })
})
