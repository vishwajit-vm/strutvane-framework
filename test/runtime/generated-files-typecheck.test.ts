/**
 * Every file the CLI writes into an app type-checks under the app's strict tsconfig (acceptance
 * 2026-12-05, 0.3.1 from npm: `npm run typecheck` failed in a new app on G-06, the `queue:table`
 * migration's `t.string('id', 64).primary()` (no `primary()` on a string column's type), and on
 * F-23, the factory stub's unused `({ faker, sequence })`).
 *
 * The app is built the way a developer gets it: `make:migration … --seeder` stubs (model,
 * factory, seeder, the database seeder), a policy, the framework's own table migrations (queue,
 * cache, schedule locks, notifications), then `node strut sync`, which fills the new models and
 * factories from the migrations and writes `.strutvane/types`. Then the real `tsc`, with the
 * package names pointed at this checkout's sources.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { cacheTablesMigration } from '../../src/cache/tables.ts'
import { type CommandContextLike, commands } from '../../src/commands.ts'
import {
  blankSeederStub,
  databaseSeederStub,
  factoryStub,
  policyStub,
  seederStub,
} from '../../src/console/make/migration-first.ts'
import { migrationStub, modelStub } from '../../src/console/make/migration-stubs.ts'
import { configureOrm, registerSchema } from '../../src/database/index.ts'
import { notificationsTableMigration } from '../../src/notifications/tables.ts'
import { queueTablesMigration } from '../../src/queue/tables.ts'
import { scheduleLocksMigration } from '../../src/schedule/locks.ts'

const ROOT = join(import.meta.dirname, '..', '..')
const slash = (path: string): string => path.replace(/\\/g, '/')

const POSTS = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
      t.string('title', 200).unique()
      t.slug('slug').from('title')
      t.text('body').nullable()
      t.enum('status', ['draft', 'published']).default('draft')
      t.integer('views').default(0)
      t.boolean('featured')
      t.decimal('price', 8, 2)
      t.date('published_on')
      t.timestamp('published_at').nullable()
      t.string('author_email')
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('posts')
  },
})
`
const COMMENTS = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('comments', (t) => {
      t.id()
      t.foreignId('post_id').constrained().cascadeOnDelete()
      t.string('name')
      t.text('body')
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('comments')
  },
})
`

// Acceptance J-01: a required key to a table whose factory doesn't exist yet (make:migration
// create_categories_table without --seeder). migrate creates that factory, and both type-check.
const CATEGORIES = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('categories', (t) => {
      t.id()
      t.string('name').unique()
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('categories')
  },
})
`
const ARTICLES = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('articles', (t) => {
      t.id()
      t.foreignId('category_id').constrained('categories').cascadeOnDelete()
      t.string('headline')
      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('articles')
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

const read = (root: string, path: string): string =>
  readFileSync(join(root, ...path.split('/')), 'utf8')

async function sync(root: string): Promise<string[]> {
  const command = commands.find((candidate) => candidate.name === 'sync')
  if (command === undefined) throw new Error('no sync command')
  const info: string[] = []
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: {
      line: () => undefined,
      success: () => undefined,
      info: (text: string) => info.push(text),
      warn: (text: string) => info.push(`warn ${text}`),
      table: () => undefined,
    },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
  return info
}

describe('generated app files type-check under the app tsconfig (G-06, F-23)', () => {
  test('make:migration stubs, filled models and factories, and the framework table migrations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sv-tsc-'))
    folders.push(root)
    const migrations = 'database/migrations'
    write(root, `${migrations}/2026_12_05_000001_create_posts_table.ts`, POSTS)
    write(root, `${migrations}/2026_12_05_000002_create_comments_table.ts`, COMMENTS)
    // As make:migration writes them, untouched.
    write(
      root,
      `${migrations}/2026_12_05_000003_create_tags_table.ts`,
      migrationStub('create_tags_table'),
    )
    write(
      root,
      `${migrations}/2026_12_05_000004_add_subtitle_to_posts_table.ts`,
      migrationStub('add_subtitle_to_posts_table'),
    )
    write(root, `${migrations}/2026_12_05_000005_tidy_up.ts`, migrationStub('tidy_up'))
    write(root, `${migrations}/2026_12_05_000010_create_categories_table.ts`, CATEGORIES)
    write(root, `${migrations}/2026_12_05_000011_create_articles_table.ts`, ARTICLES)
    write(root, 'app/models/category.ts', modelStub('categories'))
    write(root, 'app/models/article.ts', modelStub('articles'))
    write(root, 'database/factories/article.factory.ts', factoryStub('articles'))
    // The framework's own tables (queue:table, cache:table, schedule:table, notifications:table).
    write(root, `${migrations}/2026_12_05_000006_create_queue_tables.ts`, queueTablesMigration())
    write(root, `${migrations}/2026_12_05_000007_create_cache_table.ts`, cacheTablesMigration())
    write(
      root,
      `${migrations}/2026_12_05_000008_create_schedule_locks_table.ts`,
      scheduleLocksMigration(),
    )
    write(
      root,
      `${migrations}/2026_12_05_000009_create_notifications_table.ts`,
      notificationsTableMigration({ table: 'notifications', tenantColumn: undefined }),
    )
    for (const [table, file] of [
      ['posts', 'post'],
      ['comments', 'comment'],
      ['tags', 'tag'],
    ] as const) {
      write(root, `app/models/${file}.ts`, modelStub(table))
      write(root, `database/factories/${file}.factory.ts`, factoryStub(table))
      write(root, `database/seeders/${file}.seeder.ts`, seederStub(table))
    }
    write(root, 'database/seeders/database.seeder.ts', databaseSeederStub())
    write(root, 'database/seeders/demo.seeder.ts', blankSeederStub('Demo'))
    write(root, 'app/policies/post.policy.ts', policyStub('posts'))
    write(root, 'app/policies/comment.policy.ts', policyStub('comments', 'readonly'))
    // The teams forms (acceptance B-01, B-03, B-04): a team table with its seeder and team
    // policy, and a table every team shares.
    write(
      root,
      `${migrations}/2026_12_05_000012_create_projects_table.ts`,
      migrationStub('create_projects_table', { tenantColumn: 'tenant_id' }),
    )
    write(
      root,
      `${migrations}/2026_12_05_000013_create_countries_table.ts`,
      migrationStub('create_countries_table', { tenantColumn: 'tenant_id', global: true }),
    )
    write(root, 'app/models/project.ts', modelStub('projects'))
    write(root, 'app/models/country.ts', modelStub('countries'))
    write(root, 'database/factories/project.factory.ts', factoryStub('projects'))
    write(root, 'database/seeders/project.seeder.ts', seederStub('projects', 5, { tenant: true }))
    write(root, 'app/policies/project.policy.ts', policyStub('projects', 'team'))
    write(root, 'app/policies/country.policy.ts', policyStub('countries'))

    const info = await sync(root)
    expect(info).toEqual(
      expect.arrayContaining([
        'Filled database/factories/post.factory.ts from its migration (fake values for each column a row needs)',
        'Filled database/factories/comment.factory.ts from its migration (fake values for each column a row needs)',
        'Filled database/factories/article.factory.ts from its migration (fake values for each column a row needs)',
        'Created database/factories/category.factory.ts from its migration: the articles factory needs a categories row for each row it makes',
      ]),
    )
    expect(read(root, 'database/factories/article.factory.ts')).toContain(
      'category_id: CategoryFactory,',
    )
    // The tags table has only id and timestamps: its factory stays the stub until it has columns.
    expect(read(root, 'database/factories/tag.factory.ts')).toBe(factoryStub('tags'))
    const post = read(root, 'database/factories/post.factory.ts')
    expect(post).toContain('defineFactory(Post, ({ faker, sequence }) => ({')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(post).toContain('title: `${faker.sentence()} ${sequence}`,')
    expect(post).not.toContain('status:')
    expect(post).not.toContain('views:')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(post).toContain('author_email: `author${sequence}@example.test`,')
    const comment = read(root, 'database/factories/comment.factory.ts')
    expect(comment).toContain("import PostFactory from './post.factory.ts'")
    expect(comment).toContain('post_id: PostFactory,')

    write(root, 'package.json', '{ "type": "module" }')
    write(
      root,
      'tsconfig.json',
      JSON.stringify({
        extends: slash(join(ROOT, 'tsconfig.base.json')),
        compilerOptions: {
          noEmit: true,
          // What an app's tsconfig differs in: no library-only declaration settings.
          isolatedDeclarations: false,
          declaration: false,
          declarationMap: false,
          types: ['node'],
          typeRoots: [slash(join(ROOT, 'node_modules', '@types'))],
          lib: ['ES2024', 'DOM'],
          paths: {
            '@strutvane/framework': [slash(join(ROOT, 'src', 'index.ts'))],
            '@strutvane/framework/database': [slash(join(ROOT, 'src', 'entries', 'database.ts'))],
            '@strutvane/framework/schema': [slash(join(ROOT, 'src', 'entries', 'schema.ts'))],
            zod: [slash(join(ROOT, 'node_modules', 'zod', 'index.d.cts'))],
          },
        },
        include: ['app/**/*.ts', 'database/**/*.ts', '.strutvane/types/*.d.ts'],
      }),
    )
    const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    let output = ''
    try {
      execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], {
        encoding: 'utf8',
        cwd: root,
      })
    } catch (error) {
      output = String((error as { stdout?: unknown }).stdout ?? error)
    }
    // Only the app's files matter here: errors inside the framework source are its own gate.
    const own = output
      .split('\n')
      .filter((line) => /^(app|database|\.strutvane)\//.test(line.replace(/\\/g, '/')))
    expect(own).toEqual([])
  }, 240_000)
})
