/**
 * The factory generator behind `migrate` / `sync` (acceptance G-11: the seeder `make:migration
 * --seeder` wrote failed with `NOT NULL constraint failed: posts.title`, because the factory was
 * an empty stub; F-23: that stub's unused `({ faker, sequence })` failed an app's typecheck). The
 * end-to-end proof (real sync, then the real `tsc`) is generated-files-typecheck.test.ts.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { factoryStub } from '../../src/console/make/migration-first.ts'
import {
  type FactoryWrite,
  factoryFileForTable,
  fillNewFactories,
  generatedFactory,
  pristineFactoryStub,
} from '../../src/runtime/factory-generation.ts'
import type { ColumnDef, SchemaState, TableState } from '../../src/schema/columns.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function app(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-factorygen-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const read = (root: string, path: string): string =>
  readFileSync(join(root, ...path.split('/')), 'utf8')

const col = (name: string, kind: ColumnDef['kind'], extra: Partial<ColumnDef> = {}): ColumnDef => ({
  name,
  kind,
  nullable: false,
  ...extra,
})
const table = (
  name: string,
  columns: readonly ColumnDef[],
  indexes: TableState['indexes'] = [],
): TableState => ({ name, columns, indexes })
const fk = (name: string, parent: string, extra: Partial<ColumnDef> = {}): ColumnDef =>
  col(name, 'foreignId', {
    references: { table: parent, column: 'id', onDelete: 'no action' },
    ...extra,
  })
const id = col('id', 'id')
const never = (): boolean => false
const files = (writes: readonly FactoryWrite[]): string[] => writes.map((write) => write.file)

/** The stub 0.3.0 and 0.3.1 wrote, byte for byte. */
const legacyStub = (model: string, file: string, name: string): string =>
  `import { defineFactory } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${file}.ts'

/** Fake \`${name}\` rows for seeders and tests. Fill in the columns your migration adds. */
export default defineFactory(${model}, ({ faker, sequence }) => ({
  // title: \`\${faker.sentence()} #\${sequence}\`,
}))
`

describe('the untouched factory stub', () => {
  test('is exactly what make:migration writes, for any table name', () => {
    for (const name of ['posts', 'order_items', 'categories', 'people'])
      expect(pristineFactoryStub(name)).toBe(factoryStub(name))
  })

  test('lives where make:migration puts it', () => {
    expect(factoryFileForTable('order_items')).toBe('database/factories/order-item.factory.ts')
  })
})

describe('generatedFactory', () => {
  test('fills what a row needs, by kind and name, and leaves keys, defaults and timestamps out', () => {
    const posts = table(
      'posts',
      [
        id,
        col('title', 'string', { length: 200 }),
        col('code', 'string', { length: 8 }),
        col('email', 'string'),
        col('author_name', 'string'),
        col('summary', 'string', { nullable: true }),
        col('rating', 'integer', { nullable: true }),
        col('status', 'enum', { values: ['draft', "it's live"] }),
        col('views', 'integer', { default: 0 }),
        col('slug', 'slug'),
        col('meta', 'json'),
        col('created_at', 'timestamp', { nullable: true }),
        col('deleted_at', 'timestamp', { nullable: true }),
      ],
      [{ name: 'posts_title_unique', columns: ['title'], unique: true }],
    )
    const generated = generatedFactory(posts, never)
    expect(generated.columns).toEqual([
      'title',
      'code',
      'email',
      'author_name',
      'summary',
      'status',
      'slug',
      'meta',
    ])
    expect(generated.content).toContain('defineFactory(Post, ({ faker, sequence }) => ({')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(generated.content).toContain('title: `${faker.sentence()} ${sequence}`,')
    expect(generated.content).toContain('code: String(sequence),')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(generated.content).toContain('email: `post${sequence}@example.test`,')
    expect(generated.content).toContain('author_name: faker.name(),')
    expect(generated.content).toContain("status: faker.pick(['draft', 'it\\'s live'] as const),")
    expect(generated.content).not.toContain('rating')
    expect(generated.content).not.toContain('views')
  })

  test('leaves a slug made from another column to the framework; a person table keeps person names (#135)', () => {
    const categories = table(
      'categories',
      [
        id,
        col('name', 'string'),
        col('slug', 'slug', { slugFrom: 'name' }),
        col('code', 'slug', { length: 40 }),
      ],
      [{ name: 'categories_slug_unique', columns: ['slug'], unique: true }],
    )
    const generated = generatedFactory(categories, never)
    expect(generated.columns).toEqual(['name', 'code'])
    expect(generated.content).not.toMatch(/^\s+slug:/m)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(generated.content).toContain('code: `category-${sequence}`,')
    expect(generated.content).toContain('name: faker.words(2),')
    for (const people of ['users', 'customers', 'people'])
      expect(generatedFactory(table(people, [id, col('name', 'string')]), never).content).toContain(
        'name: faker.name(),',
      )
  })

  test('only destructures what the definition uses', () => {
    const flags = table('flags', [id, col('meta', 'json')])
    expect(generatedFactory(flags, never).content).toContain('defineFactory(Flag, () => ({')
    const words = table('words', [id, col('text', 'text')])
    expect(generatedFactory(words, never).content).toContain(
      'defineFactory(Word, ({ faker }) => ({',
    )
  })

  test('secrets and foreign keys without a parent factory get a note, not a value', () => {
    const tokens = table('tokens', [
      id,
      col('password', 'string'),
      fk('user_id', 'users'),
      fk('team_id', 'teams', { nullable: true }),
    ])
    const generated = generatedFactory(tokens, never)
    expect(generated.columns).toEqual([])
    expect(generated.content).toContain('// password: a secret; set it in your code or a state()')
    expect(generated.content).toContain(
      '// user_id: needs a users row; pass one with .for(user), or add database/factories/user.factory.ts',
    )
    expect(generated.content).not.toContain('team_id')
  })

  test('a required foreign key with a parent factory uses it, imported once', () => {
    const comments = table('comments', [id, fk('post_id', 'posts'), fk('reply_to_id', 'posts')])
    const generated = generatedFactory(comments, (parent) => parent === 'posts')
    expect(generated.columns).toEqual(['post_id', 'reply_to_id'])
    expect(
      generated.content.match(/import PostFactory from '\.\/post\.factory\.ts'/g),
    ).toHaveLength(1)
    expect(generated.content).toContain('post_id: PostFactory,')
  })
})

describe('fillNewFactories', () => {
  const state: SchemaState = {
    tables: [
      table('posts', [id, col('title', 'string')]),
      table('tags', [id]),
      table('comments', [id, fk('post_id', 'posts')]),
    ],
  }

  test('fills untouched stubs once, keeps CRLF, and never touches an edited file', () => {
    const edited = `${factoryStub('comments')}// mine\n`
    const root = app({
      'database/factories/post.factory.ts': factoryStub('posts').replace(/\n/g, '\r\n'),
      'database/factories/tag.factory.ts': factoryStub('tags'),
      'database/factories/comment.factory.ts': edited,
    })
    expect(files(fillNewFactories(root, state))).toEqual(['database/factories/post.factory.ts'])
    const post = read(root, 'database/factories/post.factory.ts')
    expect(post).toContain('title: faker.sentence(),\r\n')
    expect(post.replace(/\r\n/g, '')).not.toContain('\n')
    // Nothing to fill yet: the stub stays for a later migrate.
    expect(read(root, 'database/factories/tag.factory.ts')).toBe(factoryStub('tags'))
    expect(read(root, 'database/factories/comment.factory.ts')).toBe(edited)
    // Idempotent: a filled factory is no longer the stub.
    expect(fillNewFactories(root, state)).toEqual([])
  })

  test('the 0.3.1 stub is filled too, or replaced by the new stub when there is nothing to fill', () => {
    const root = app({
      'database/factories/post.factory.ts': legacyStub('Post', 'post', 'posts'),
      'database/factories/tag.factory.ts': legacyStub('Tag', 'tag', 'tags'),
    })
    expect(files(fillNewFactories(root, state))).toEqual([
      'database/factories/post.factory.ts',
      'database/factories/tag.factory.ts',
    ])
    expect(read(root, 'database/factories/post.factory.ts')).toContain('title: faker.sentence(),')
    expect(read(root, 'database/factories/tag.factory.ts')).toBe(factoryStub('tags'))
  })

  test('internal tables and missing files are skipped', () => {
    const root = app()
    const internal: SchemaState = {
      tables: [{ ...table('jobs', [id, col('payload', 'text')]), internal: true }],
    }
    expect(fillNewFactories(root, internal)).toEqual([])
    expect(fillNewFactories(root, state)).toEqual([])
  })
})

describe('required foreign keys get a working factory (acceptance J-01)', () => {
  const categories = table(
    'categories',
    [id, col('name', 'string'), col('description', 'text', { nullable: true })],
    [{ name: 'categories_name_unique', columns: ['name'], unique: true }],
  )
  const posts = table('posts', [
    id,
    fk('category_id', 'categories'),
    col('title', 'string'),
    col('body', 'text'),
  ])
  const comments = table('comments', [id, fk('post_id', 'posts'), col('body', 'text')])
  const MODELS = {
    'app/models/category.ts': '// model\n',
    'app/models/post.ts': '// model\n',
    'app/models/comment.ts': '// model\n',
  }
  /** The factory 0.4 generated for posts when categories had no factory (from the acceptance app). */
  const POST_FACTORY_04 = `import { defineFactory } from '@strutvane/framework/database'
import { Post } from '../../app/models/post.ts'

/**
 * Fake \`posts\` rows for seeders and tests, filled in from the migration while this
 * factory was new. It is your file now: migrate never rewrites it.
 */
export default defineFactory(Post, ({ faker }) => ({
  // category_id: needs a categories row; pass one with .for(category), or add database/factories/category.factory.ts
  title: faker.sentence(),
  body: faker.paragraph(),
}))
`

  test('a parent without a factory gets one from its migration, and the child uses it', () => {
    const root = app({ ...MODELS, 'database/factories/post.factory.ts': factoryStub('posts') })
    const writes = fillNewFactories(root, { tables: [categories, posts] })
    // Parents are written first, so a filled factory never imports a missing file.
    expect(writes).toEqual([
      {
        file: 'database/factories/category.factory.ts',
        table: 'categories',
        kind: 'created',
        for: 'posts',
      },
      { file: 'database/factories/post.factory.ts', table: 'posts', kind: 'filled' },
    ])
    const post = read(root, 'database/factories/post.factory.ts')
    expect(post).toContain("import CategoryFactory from './category.factory.ts'")
    expect(post).toContain('category_id: CategoryFactory,')
    expect(post).not.toContain('needs a categories row')
    const category = read(root, 'database/factories/category.factory.ts')
    expect(category).toContain("import { Category } from '../../app/models/category.ts'")
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the generated source text, on purpose
    expect(category).toContain('name: `${faker.words(2)} ${sequence}`,')
    // Idempotent.
    expect(fillNewFactories(root, { tables: [categories, posts] })).toEqual([])
  })

  test('a chain of parents is created; nothing is created when the chain cannot make a valid row', () => {
    const chain = app({
      ...MODELS,
      'database/factories/comment.factory.ts': factoryStub('comments'),
    })
    expect(files(fillNewFactories(chain, { tables: [categories, posts, comments] }))).toEqual([
      'database/factories/category.factory.ts',
      'database/factories/post.factory.ts',
      'database/factories/comment.factory.ts',
    ])
    expect(read(chain, 'database/factories/post.factory.ts')).toContain(
      'category_id: CategoryFactory,',
    )
    // categories has a secret column a fake row can't have: no factory for it, and none for posts
    // (it would need one), so the comment names what to do.
    const secret = table('categories', [id, col('password', 'string')])
    const blocked = app({
      ...MODELS,
      'database/factories/comment.factory.ts': factoryStub('comments'),
    })
    expect(files(fillNewFactories(blocked, { tables: [secret, posts, comments] }))).toEqual([
      'database/factories/comment.factory.ts',
    ])
    expect(read(blocked, 'database/factories/comment.factory.ts')).toContain(
      '// post_id: needs a posts row; pass one with .for(post), or add database/factories/post.factory.ts (node strut make:factory Post) and run node strut migrate',
    )
  })

  test('no factory is created for a parent without a model, an internal table or a cycle', () => {
    const noModel = app({ 'database/factories/post.factory.ts': factoryStub('posts') })
    expect(files(fillNewFactories(noModel, { tables: [categories, posts] }))).toEqual([
      'database/factories/post.factory.ts',
    ])
    expect(read(noModel, 'database/factories/post.factory.ts')).toContain(
      '// category_id: needs a categories row',
    )
    const owned = table('notes', [id, fk('user_id', 'users'), col('body', 'text')])
    const users = table('users', [id, col('email', 'string')])
    const internal = app({
      'app/models/user.ts': '// model\n',
      'app/models/note.ts': '// model\n',
      'database/factories/note.factory.ts': factoryStub('notes'),
    })
    fillNewFactories(internal, { tables: [users, owned] })
    expect(read(internal, 'database/factories/note.factory.ts')).toContain(
      '// user_id: needs a users row',
    )
    // ...but an existing users factory (the skeleton has one) is used.
    write(internal, 'database/factories/note.factory.ts', factoryStub('notes'))
    write(internal, 'database/factories/user.factory.ts', '// the app user factory\n')
    fillNewFactories(internal, { tables: [users, owned] })
    expect(read(internal, 'database/factories/note.factory.ts')).toContain('user_id: UserFactory,')
    const a = table('alphas', [id, fk('beta_id', 'betas')])
    const b = table('betas', [id, fk('alpha_id', 'alphas')])
    const cycle = app({
      'app/models/alpha.ts': '//\n',
      'app/models/beta.ts': '//\n',
      'database/factories/alpha.factory.ts': factoryStub('alphas'),
    })
    expect(fillNewFactories(cycle, { tables: [a, b] })).toEqual([])
    expect(existsSync(join(cycle, 'database/factories/beta.factory.ts'))).toBe(false)
  })

  test('a table that points to itself gets a note with the .for() call that works', () => {
    const tree = table('folders', [id, fk('parent_id', 'folders'), col('name', 'string')])
    const generated = generatedFactory(tree, () => true)
    expect(generated.incomplete).toBe(true)
    expect(generated.content).toContain(
      "// parent_id: needs an existing folders row (the table points to itself); pass one with .for(folder, 'parent_id')",
    )
  })

  test('an untouched generated factory is filled again once its parent factory exists (0.4 text too)', () => {
    const root = app({ ...MODELS, 'database/factories/post.factory.ts': POST_FACTORY_04 })
    // The acceptance flow: make:factory Category, then migrate.
    write(root, 'database/factories/category.factory.ts', '// filled by make:factory + migrate\n')
    const state: SchemaState = {
      tables: [
        categories,
        table('posts', [
          id,
          fk('category_id', 'categories'),
          col('title', 'string'),
          col('body', 'text'),
        ]),
      ],
    }
    expect(files(fillNewFactories(root, state))).toEqual(['database/factories/post.factory.ts'])
    const post = read(root, 'database/factories/post.factory.ts')
    expect(post).toContain('category_id: CategoryFactory,')
    expect(post).toContain('as soon as you change it, it is yours')
    expect(fillNewFactories(root, state)).toEqual([])
    // This version's own generated text with a note is recognised as untouched too.
    const current = app({
      ...MODELS,
      'database/factories/post.factory.ts': generatedFactory(posts, never).content.replace(
        /\n/g,
        '\r\n',
      ),
    })
    expect(files(fillNewFactories(current, { tables: [categories, posts] }))).toEqual([
      'database/factories/category.factory.ts',
      'database/factories/post.factory.ts',
    ])
    expect(read(current, 'database/factories/post.factory.ts')).toContain(
      'category_id: CategoryFactory,\r\n',
    )
  })

  test('a parent factory that cannot be written leaves the child as it was (next migrate retries)', () => {
    const root = app({ ...MODELS, 'database/factories/post.factory.ts': factoryStub('posts') })
    // A folder where the parent's file would go makes its write fail.
    mkdirSync(join(root, 'database', 'factories', 'category.factory.ts'))
    expect(fillNewFactories(root, { tables: [categories, posts] })).toEqual([])
    expect(read(root, 'database/factories/post.factory.ts')).toBe(factoryStub('posts'))
  })

  test("an edited generated factory is the developer's and is never refilled", () => {
    const root = app({
      ...MODELS,
      'database/factories/post.factory.ts': POST_FACTORY_04.replace(
        'body: faker.paragraph(),',
        "body: 'mine',",
      ),
    })
    expect(fillNewFactories(root, { tables: [categories, posts] })).toEqual([])
    expect(existsSync(join(root, 'database/factories/category.factory.ts'))).toBe(false)
  })
})
