/**
 * The factory generator behind `migrate` / `sync` (acceptance G-11: the seeder `make:migration
 * --seeder` wrote failed with `NOT NULL constraint failed: posts.title`, because the factory was
 * an empty stub; F-23: that stub's unused `({ faker, sequence })` failed an app's typecheck). The
 * end-to-end proof (real sync, then the real `tsc`) is generated-files-typecheck.test.ts.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { factoryStub } from '../../src/console/make/migration-first.ts'
import {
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
    expect(fillNewFactories(root, state)).toEqual(['database/factories/post.factory.ts'])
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
    expect(fillNewFactories(root, state)).toEqual([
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
