/**
 * `make:migration` in migration-first apps (blueprint §2.3; CONSISTENCY #34, #35, #59, #104):
 * the migration, the model for `create_*_table`, `--seeder` (seeder + factory, registered between
 * the markers) and `--factory`, never overwriting a file the developer owns.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import {
  databaseSeederStub,
  existingCreateMigration,
  freeMigrationTime,
  isMigrationFirstProject,
  registerSeederV2,
  SEEDERS_END,
  SEEDERS_START,
} from '../../src/console/make/migration-first.ts'
import { cleanupTempDirs, cli, makeProject, read, snapshotTree, write } from './helpers.ts'

afterAll(cleanupTempDirs)

/** A migration-first project (its generated schema snapshot marks it). */
const v2Project = (files: Readonly<Record<string, string>> = {}): string =>
  makeProject({ '.strutvane/schema.json': '{"version":1,"tables":{}}\n', ...files })

describe('make:migration (migration-first)', () => {
  test('create_*_table writes the migration and the model; --seeder adds seeder and factory, registered', async () => {
    const root = v2Project()
    const r = await cli(['make:migration', 'create_posts_table', '--seeder', '--json'], {
      cwd: root,
    })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const migration = read(root, 'database/migrations/2026_11_14_093000_create_posts_table.ts')
    expect(migration).toContain("import { migration } from '@strutvane/framework/schema'")
    expect(migration).toContain("schema.create('posts', (t) => {")
    expect(migration).toContain("schema.dropIfExists('posts')")
    const model = read(root, 'app/models/post.ts')
    expect(model).toContain("export class Post extends Model('posts', {")
    expect(model).toContain('fillable: []')
    expect(read(root, 'database/factories/post.factory.ts')).toContain('defineFactory(Post,')
    expect(read(root, 'database/seeders/post.seeder.ts')).toContain(
      'PostFactory.count(10).create()',
    )
    // Safe to run again (SKEL-1): a table that already has rows is left as it is, and reported
    // as skipped rather than seeded (G-11).
    expect(read(root, 'database/seeders/post.seeder.ts')).toContain(
      "if (await Post.query().exists()) return skip('posts already has rows')",
    )
    const database = read(root, 'database/seeders/database.seeder.ts')
    expect(database).toContain("import PostSeeder from './post.seeder.ts'")
    expect(database).toContain('await call([PostSeeder])')
    expect(database.indexOf(SEEDERS_START)).toBeLessThan(database.indexOf('await call(['))
  })

  test('a second table is appended after the first; a re-run is refused and writes nothing (J-02)', async () => {
    const root = v2Project()
    await cli(['make:migration', 'create_users_table', '--seeder'], { cwd: root })
    write(root, 'app/models/user.ts', '// mine\n')
    const before = snapshotTree(root)
    const again = await cli(['make:migration', 'create_users_table', '--seeder', '--json'], {
      cwd: root,
      now: Date.UTC(2026, 10, 15),
    })
    expect(again.code).toBe(4)
    expect(again.json().error?.code).toBe('migration_exists')
    expect(again.json().error?.message).toContain(
      'database/migrations/2026_11_14_093000_create_users_table.ts already creates the users table',
    )
    expect(again.json().error?.message).toContain('make:migration add_<column>_to_users_table')
    expect(snapshotTree(root)).toEqual(before)
    expect(read(root, 'app/models/user.ts')).toBe('// mine\n')
    await cli(['make:migration', 'create_posts_table', '--seeder'], {
      cwd: root,
      now: Date.UTC(2026, 10, 16),
    })
    expect(read(root, 'database/seeders/database.seeder.ts')).toContain(
      'await call([UserSeeder, PostSeeder])',
    )
  })

  test('alter and blank names; --factory alone; --seeder on a blank name is refused', async () => {
    const root = v2Project()
    expect(
      (await cli(['make:migration', 'add_subtitle_to_posts_table', '--factory'], { cwd: root }))
        .code,
    ).toBe(0)
    expect(
      read(root, 'database/migrations/2026_11_14_093000_add_subtitle_to_posts_table.ts'),
    ).toContain("schema.table('posts', () => {")
    expect(existsSync(join(root, 'app/models/post.ts'))).toBe(false)
    expect(existsSync(join(root, 'database/factories/post.factory.ts'))).toBe(true)
    expect(existsSync(join(root, 'database/seeders/post.seeder.ts'))).toBe(false)
    expect(
      (await cli(['make:migration', 'backfill_slugs'], { cwd: root, now: Date.UTC(2026, 10, 20) }))
        .code,
    ).toBe(0)
    expect(read(root, 'database/migrations/2026_11_20_000000_backfill_slugs.ts')).toContain(
      'up() {',
    )
    const refused = await cli(['make:migration', 'backfill_more', '--seeder', '--json'], {
      cwd: root,
    })
    expect(refused.code).not.toBe(0)
    // #123: codes are lowercase snake_case (the merged branch once threw INVALID_ARGUMENT here).
    expect(refused.json().error).toMatchObject({ code: 'invalid_argument' })
  })

  test('a database.seeder.ts without markers is left alone and the lines to add are shown', async () => {
    const root = v2Project({
      'database/seeders/database.seeder.ts': 'export default defineSeeder({ async run() {} })\n',
    })
    const r = await cli(['make:migration', 'create_tags_table', '--seeder'], { cwd: root })
    expect(r.code).toBe(0)
    expect(read(root, 'database/seeders/database.seeder.ts')).toBe(
      'export default defineSeeder({ async run() {} })\n',
    )
    expect(r.stdout + r.stderr).toContain('import TagSeeder')
  })

  test('v1 projects keep the hand-written stub', async () => {
    const root = makeProject()
    expect(isMigrationFirstProject(root)).toBe(false)
    expect((await cli(['make:migration', 'create_posts_table'], { cwd: root })).code).toBe(0)
    expect(existsSync(join(root, 'app/models/post.ts'))).toBe(false)
  })
})

describe('registerSeederV2', () => {
  test('idempotent, keeps CRLF, adds the import after the last import', () => {
    const first = registerSeederV2(databaseSeederStub(), 'UserSeeder', './user.seeder.ts')
    if (first.status !== 'registered') throw new Error('expected registered')
    const again = registerSeederV2(first.content, 'UserSeeder', './user.seeder.ts')
    expect(again.status).toBe('unchanged')
    const crlf = databaseSeederStub().replace(/\n/g, '\r\n')
    const registered = registerSeederV2(crlf, 'UserSeeder', './user.seeder.ts')
    if (registered.status !== 'registered') throw new Error('expected registered')
    expect(registered.content).toContain('\r\n')
    expect(registered.content.replace(/\r\n/g, '')).not.toContain('\n')
    expect(first.content.indexOf("import UserSeeder from './user.seeder.ts'")).toBeGreaterThan(
      first.content.indexOf("from '@strutvane/framework/database'"),
    )
    expect(first.content).toContain(SEEDERS_END)
  })

  test('a file without imports gets the import first; missing markers are reported', () => {
    const bare = `export default defineSeeder({\n  async run({ call }) {\n    ${SEEDERS_START}\n    await call([])\n    ${SEEDERS_END}\n  },\n})\n`
    const result = registerSeederV2(bare, 'TagSeeder', './tag.seeder.ts')
    if (result.status !== 'registered') throw new Error('expected registered')
    expect(result.content.startsWith("import TagSeeder from './tag.seeder.ts'")).toBe(true)
    expect(registerSeederV2('nothing here', 'TagSeeder', './tag.seeder.ts').status).toBe(
      'unrecognised',
    )
  })
})

describe('make:model, make:factory and make:seeder write v2 shapes (docs agent, 2026-11-18)', () => {
  const files = (root: string, paths: readonly string[]) =>
    paths.map((path) => [path, existsSync(join(root, path))])

  test('make:model: model, migration, factory, seeder (registered) and a deny-by-default policy', async () => {
    const root = v2Project()
    const r = await cli(['make:model', 'Post', '--json'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(read(root, 'app/models/post.ts')).toContain("export class Post extends Model('posts', {")
    expect(read(root, 'database/migrations/2026_11_14_093000_create_posts_table.ts')).toContain(
      "schema.create('posts'",
    )
    expect(read(root, 'database/factories/post.factory.ts')).toContain('defineFactory(Post,')
    expect(read(root, 'database/seeders/post.seeder.ts')).toContain('PostFactory.count(10)')
    expect(read(root, 'database/seeders/database.seeder.ts')).toContain('await call([PostSeeder])')
    const policy = read(root, 'app/policies/post.policy.ts')
    expect(policy).toContain('export default class PostPolicy')
    expect(policy).not.toMatch(/create\(|update\(|delete\(/)
    for (const path of ['app/models/post.ts', 'database/factories/post.factory.ts'])
      expect(read(root, path)).not.toContain('defineModel')
    // J-14: the feature test --test (default on) promises, importing the new model.
    const featureTest = read(root, 'tests/feature/post.test.ts')
    expect(featureTest).toContain("import { Post } from '../../app/models/post.ts'")
    expect(featureTest).toContain("import app from '../../bootstrap/app.ts'")
    expect(featureTest).toContain('generated by `node strut make:model Post`')
    // Run again: every file is kept, the test included, and nothing is written.
    const again = await cli(['make:model', 'Post'], { cwd: root, now: Date.UTC(2026, 11, 1) })
    expect(again.code).toBe(0)
    expect(again.stdout + again.stderr).toContain(
      'Kept tests/feature/post.test.ts (it already exists).',
    )
  })

  test('J-14: make:model --no-test writes no test; the help leads with what an app does', async () => {
    const root = v2Project()
    expect((await cli(['make:model', 'Tag', '--no-test'], { cwd: root })).code).toBe(0)
    expect(existsSync(join(root, 'tests/feature/tag.test.ts'))).toBe(false)
    const help = await cli(['help', 'make:model'], { cwd: root })
    expect(help.code).toBe(0)
    const inApp = help.stdout.indexOf('In an app (bootstrap/app.ts; migration-first)')
    expect(inApp).toBeGreaterThan(-1)
    expect(
      help.stdout.indexOf('v1 projects (strutvane.config.ts) take the fields'),
    ).toBeGreaterThan(inApp)
    expect(help.stdout).toContain('Field specs (v1 projects only)')
    const examples = help.stdout.slice(help.stdout.indexOf('node strut make:model Post'))
    expect(examples.indexOf('node strut make:model Post')).toBeLessThan(
      examples.indexOf('number:string:unique'),
    )
  })

  test('J-02: make:model on an existing model and table writes no second create migration', async () => {
    const root = v2Project()
    expect(
      (await cli(['make:migration', 'create_posts_table', '--seeder'], { cwd: root })).code,
    ).toBe(0)
    const migrations = (): string[] =>
      readdirSync(join(root, 'database/migrations')).filter((f) => f.endsWith('.ts'))
    expect(migrations()).toEqual(['2026_11_14_093000_create_posts_table.ts'])
    const r = await cli(['make:model', 'Post', '--json'], {
      cwd: root,
      now: Date.UTC(2026, 11, 12),
    })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(migrations()).toEqual(['2026_11_14_093000_create_posts_table.ts'])
    // Only what was missing (the policy) is written; the rest is kept and said so.
    expect(existsSync(join(root, 'app/policies/post.policy.ts'))).toBe(true)
    expect(r.json().data).toMatchObject({
      existingMigration: 'database/migrations/2026_11_14_093000_create_posts_table.ts',
    })
    const text = await cli(['make:model', 'Post'], { cwd: root, now: Date.UTC(2026, 11, 13) })
    expect(text.stdout + text.stderr).toContain(
      'Kept database/migrations/2026_11_14_093000_create_posts_table.ts: it already creates the posts table, so no new migration was written.',
    )
    expect(migrations()).toHaveLength(1)
  })

  test('J-02: a table dropped or renamed by a later migration may be created again', async () => {
    const source = (up: string, down: string): string =>
      `import { migration } from '@strutvane/framework/schema'\nexport default migration({\n  up(schema) {\n    ${up}\n  },\n  down(schema) {\n    ${down}\n  },\n})\n`
    const root = v2Project({
      'database/migrations/2026_01_01_000000_create_posts_table.ts': source(
        "schema.create('posts', (t) => { t.id() })",
        "schema.dropIfExists('posts')",
      ),
      'database/migrations/2026_01_02_000000_drop_posts_table.ts': source(
        "schema.drop('posts')",
        "schema.create('posts', (t) => { t.id() })",
      ),
      'database/migrations/2026_01_03_000000_create_drafts_table.ts': source(
        "// schema.create('notes', (t) => { t.id() })\n    schema.create('drafts', (t) => { t.id() })",
        "schema.dropIfExists('drafts')",
      ),
      'database/migrations/2026_01_04_000000_rename_drafts_to_articles.ts': source(
        "schema.rename('drafts', 'articles')",
        "schema.rename('articles', 'drafts')",
      ),
    })
    expect(existingCreateMigration(root, 'posts')).toBeUndefined()
    expect(existingCreateMigration(root, 'notes')).toBeUndefined()
    expect(existingCreateMigration(root, 'drafts')).toBeUndefined()
    expect(existingCreateMigration(root, 'articles')).toBe(
      'database/migrations/2026_01_03_000000_create_drafts_table.ts',
    )
    const again = await cli(['make:migration', 'create_posts_table'], { cwd: root })
    expect(again.code, again.stderr).toBe(0)
    expect((await cli(['make:migration', 'create_articles_table'], { cwd: root })).code).toBe(4)
  })

  test('J-02: a table created under another file name (schema.create) counts too', async () => {
    const root = v2Project({
      'database/migrations/2026_01_01_000000_blog_schema.ts': `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create("posts", (t) => { t.id() })
    schema.create( 'post_tags' , (t) => { t.id() })
  },
  down(schema) { schema.dropIfExists('post_tags'); schema.dropIfExists('posts') },
})
`,
    })
    expect(existingCreateMigration(root, 'posts')).toBe(
      'database/migrations/2026_01_01_000000_blog_schema.ts',
    )
    expect(existingCreateMigration(root, 'post_tags')).toBe(
      'database/migrations/2026_01_01_000000_blog_schema.ts',
    )
    expect(existingCreateMigration(root, 'tags')).toBeUndefined()
    expect(existingCreateMigration(root, 'post')).toBeUndefined()
    expect(existingCreateMigration(makeProject(), 'posts')).toBeUndefined()
    const r = await cli(['make:model', 'PostTag'], { cwd: root })
    expect(r.code, r.stderr).toBe(0)
    expect(readdirSync(join(root, 'database/migrations'))).toEqual([
      '2026_01_01_000000_blog_schema.ts',
    ])
    expect((await cli(['make:migration', 'create_posts_table'], { cwd: root })).code).toBe(4)
    // A new table still gets its migration.
    expect((await cli(['make:model', 'Tag'], { cwd: root })).code).toBe(0)
    expect(readdirSync(join(root, 'database/migrations'))).toContain(
      '2026_11_14_093000_create_tags_table.ts',
    )
  })

  test('make:model flags: --no-migration --no-factory --no-seeder --no-policy, --seed', async () => {
    const root = v2Project()
    const r = await cli(
      ['make:model', 'Comment', '--no-migration', '--no-factory', '--no-seeder', '--no-policy'],
      { cwd: root },
    )
    expect(r.code, r.stderr).toBe(0)
    expect(
      files(root, [
        'app/models/comment.ts',
        'database/factories/comment.factory.ts',
        'database/seeders/comment.seeder.ts',
        'app/policies/comment.policy.ts',
      ]),
    ).toEqual([
      ['app/models/comment.ts', true],
      ['database/factories/comment.factory.ts', false],
      ['database/seeders/comment.seeder.ts', false],
      ['app/policies/comment.policy.ts', false],
    ])
    const seeded = await cli(['make:model', 'Tag', '--seed', '3'], { cwd: root })
    expect(seeded.code).toBe(0)
    expect(read(root, 'database/seeders/tag.seeder.ts')).toContain('TagFactory.count(3)')
  })

  test('make:model refuses field specs: columns belong in the migration', async () => {
    const root = v2Project()
    const r = await cli(['make:model', 'Post', 'title:string', '--json'], { cwd: root })
    expect(r.code).toBe(2)
    expect(r.json().error?.message).toContain('the columns live in the migration')
    expect(existsSync(join(root, 'app/models/post.ts'))).toBe(false)
  })

  test('make:factory needs the model, then writes defineFactory', async () => {
    const root = v2Project()
    const missing = await cli(['make:factory', 'Post', '--json'], { cwd: root })
    expect(missing.json().error?.code).toBe('model_not_found')
    await cli(['make:model', 'Post', '--no-factory', '--no-seeder'], { cwd: root })
    const r = await cli(['make:factory', 'Post'], { cwd: root })
    expect(r.code, r.stderr).toBe(0)
    expect(read(root, 'database/factories/post.factory.ts')).toContain(
      "import { Post } from '../../app/models/post.ts'",
    )
  })

  test('make:seeder: a blank defineSeeder, or one for a model (factory + registration)', async () => {
    const root = v2Project()
    expect((await cli(['make:seeder', 'DemoDataSeeder'], { cwd: root })).code).toBe(0)
    const blank = read(root, 'database/seeders/demo-data.seeder.ts')
    expect(blank).toContain('export default defineSeeder({')
    expect(blank).not.toContain('defineModel')
    await cli(['make:model', 'Invoice', '--no-factory', '--no-seeder'], { cwd: root })
    const r = await cli(['make:seeder', 'Invoice', '--model', 'Invoice', '--count', '5'], {
      cwd: root,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(read(root, 'database/seeders/invoice.seeder.ts')).toContain('InvoiceFactory.count(5)')
    expect(read(root, 'database/factories/invoice.factory.ts')).toContain('defineFactory(Invoice,')
    expect(read(root, 'database/seeders/database.seeder.ts')).toContain('InvoiceSeeder')
  })
})

describe('framework#200: migrations made in the same second', () => {
  test('the second gets the next free second, so creation order is run order', async () => {
    const root = v2Project()
    for (const table of ['customers', 'orders', 'invoices']) {
      const r = await cli(['make:migration', `create_${table}_table`], { cwd: root })
      expect(r.code, r.stdout + r.stderr).toBe(0)
    }
    // A file that is not a migration takes no second.
    write(root, 'database/migrations/README.md', 'notes\n')
    await cli(['make:migration', 'add_notes_to_orders_table'], { cwd: root })
    const files = readdirSync(join(root, 'database', 'migrations'))
      .filter((file) => file.endsWith('.ts'))
      .sort()
    expect(files).toEqual([
      '2026_11_14_093000_create_customers_table.ts',
      '2026_11_14_093001_create_orders_table.ts',
      '2026_11_14_093002_create_invoices_table.ts',
      '2026_11_14_093003_add_notes_to_orders_table.ts',
    ])
  })

  test('freeMigrationTime keeps the clock when the second is free', () => {
    const root = v2Project({ 'database/migrations/2026_11_14_093000_create_a_table.ts': '' })
    const at = new Date(Date.UTC(2026, 10, 14, 9, 30, 5))
    expect(freeMigrationTime(root, at)).toBe(at)
    expect(freeMigrationTime(v2Project(), at)).toBe(at)
    expect(freeMigrationTime(root, new Date(Date.UTC(2026, 10, 14, 9, 30, 0))).toISOString()).toBe(
      '2026-11-14T09:30:01.000Z',
    )
  })
})

describe('make:policy in migration-first apps (FW-5: class policies with a list scope)', () => {
  test('default and owner templates write class policies whose view() has a viewScope()', async () => {
    const root = v2Project({ 'app/models/invoice.ts': 'export class Invoice {}\n' })
    const r = await cli(['make:policy', 'Invoice', '--json'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const policy = read(root, 'app/policies/invoice.policy.ts')
    expect(policy).toContain('export default class InvoicePolicy')
    expect(policy).toContain('viewScope(user: AuthUser | null): boolean')
    expect(policy).not.toContain('definePolicy')

    const owned = v2Project({ 'app/models/invoice.ts': 'export class Invoice {}\n' })
    const o = await cli(['make:policy', 'Invoice', '--template', 'owner'], { cwd: owned })
    expect(o.code, o.stdout + o.stderr).toBe(0)
    // framework#200: a policy needs no migration, so no misleading "Next: node strut migrate".
    expect(o.stdout).not.toContain('Next:')
    const owner = read(owned, 'app/policies/invoice.policy.ts')
    expect(owner).toContain("[{ column: 'owner_id', equals: Number(user.id) }]")
    expect(owner).toContain('invoice.owner_id === Number(user.id)')
    expect(owner).toContain('hasAdminRole(user)')
    // The comment promises what the CRUD API does; resource-access.test.ts proves it.
    expect(owner).toContain('lists run viewScope() in the database')
  })

  test('H-05: the comment names the table the model uses, not a pluralised guess', async () => {
    // make:migration create_product_tag_table makes `product_tag`; 0.4.0 wrote `product_tags`.
    const root = v2Project({
      'app/models/product-tag.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class ProductTag extends Model('product_tag', { fillable: [] }) {}\n",
    })
    const r = await cli(['make:policy', 'ProductTag'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const policy = read(root, 'app/policies/product-tag.policy.ts')
    expect(policy).toContain('Who may do what with `product_tag`.')
    expect(policy).not.toContain('product_tags')
    expect(policy).toContain("import type { ProductTag } from '../models/product-tag.ts'")

    // A model whose table can't be read: the guess is labelled as one, with where to check.
    const unread = v2Project({ 'app/models/product-tag.ts': 'export class ProductTag {}\n' })
    const g = await cli(['make:policy', 'ProductTag', '--template', 'owner'], { cwd: unread })
    expect(g.code, g.stdout + g.stderr).toBe(0)
    expect(read(unread, 'app/policies/product-tag.policy.ts')).toContain(
      'Who may do what with `product_tags` (a guess from the model name: check it against the table in app/models/product-tag.ts):',
    )
  })

  test('tenant-admin has no class form, and a missing model is reported', async () => {
    const root = v2Project({ 'app/models/invoice.ts': 'export class Invoice {}\n' })
    const tenant = await cli(['make:policy', 'Invoice', '--template', 'tenant-admin'], {
      cwd: root,
    })
    expect(tenant.code).not.toBe(0)
    expect(tenant.stdout + tenant.stderr).toContain('no class-policy form')
    expect(existsSync(join(root, 'app/policies/invoice.policy.ts'))).toBe(false)
    const missing = await cli(['make:policy', 'Ghost'], { cwd: root })
    expect(missing.code).not.toBe(0)
  })

  test('make:resource in an app points to a resource controller (F-24)', async () => {
    // 0.3.1 said "app/models/post.model.ts is missing", a v1 path an app never has.
    const root = v2Project({ 'app/models/post.ts': 'export class Post {}\n' })
    const r = await cli(['make:resource', 'Post', '--json'], { cwd: root })
    expect(r.code).toBe(2)
    const error = r.json().error as { code?: string; message?: string } | undefined
    expect(error?.code).toBe('invalid_argument')
    expect(error?.message).toContain('node strut make:controller PostController --resource')
    expect(r.stdout + r.stderr).not.toContain('post.model.ts')
    expect(existsSync(join(root, 'app/resources'))).toBe(false)
  })
})
