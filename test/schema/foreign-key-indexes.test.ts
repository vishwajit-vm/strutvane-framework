/**
 * framework#192, as compiled SQL: which foreign keys get an index on which engine, when the
 * compiler creates and drops it, and which live indexes the drift check accepts as its own. The
 * real-engine proof (live catalogs, drift, rollbacks, old databases) is in
 * `test/migrations/v2/foreign-key-indexes.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import { applyOperations } from '../../src/schema/apply.ts'
import {
  EMPTY_SCHEMA,
  findTable,
  type SchemaState,
  type TableState,
} from '../../src/schema/columns.ts'
import { compileOperations } from '../../src/schema/ddl/ddl.ts'
import type { Dialect } from '../../src/schema/ddl/dialect.ts'
import {
  coversColumns,
  foreignKeyIndexes,
  isForeignKeyIndex,
} from '../../src/schema/ddl/foreign-key-indexes.ts'
import { recordOperations, type SchemaBuilder } from '../../src/schema/migration.ts'

function state(up: (schema: SchemaBuilder) => void, from: SchemaState = EMPTY_SCHEMA): SchemaState {
  return applyOperations(from, recordOperations(up, from))
}

function compile(
  from: SchemaState,
  up: (schema: SchemaBuilder) => void,
  dialect: Dialect,
): string[] {
  return compileOperations(from, recordOperations(up, from), dialect)
}

function table(from: SchemaState, name: string): TableState {
  const found = findTable(from, name)
  if (found === undefined) throw new Error(`no table ${name}`)
  return found
}

const users = state((schema) => schema.create('users', (t) => t.id()))
const createPosts = (schema: SchemaBuilder): void =>
  schema.create('posts', (t) => {
    t.id()
    t.foreignId('author_id').constrained('users')
  })
const withPosts = state(createPosts, users)

describe('which keys get an index', () => {
  test.each(['postgres', 'sqlite'] as const)(
    '%s: every constrained column, named like its constraint',
    (dialect) => {
      const sql = compile(users, createPosts, dialect)
      expect(sql).toContain('CREATE INDEX "posts_author_id_foreign" ON "posts" ("author_id")')
    },
  )

  test.each(['mysql', 'mariadb'] as const)(
    '%s: none (InnoDB makes its own), so its SQL is unchanged',
    (dialect) => {
      const sql = compile(users, createPosts, dialect)
      expect(sql.filter((statement) => statement.startsWith('CREATE INDEX'))).toEqual([])
      expect(foreignKeyIndexes(table(withPosts, 'posts'), dialect)).toEqual([])
    },
  )

  test('none where the table already has an index leading with the key (any order)', () => {
    const covered = state((schema) => {
      schema.create('tags', (t) => t.id())
      schema.create('post_tag', (t) => {
        t.foreignId('post_id').constrained('posts')
        t.foreignId('tag_id').constrained('tags')
        t.unique(['tag_id', 'post_id'])
      })
    }, withPosts)
    // tag_id leads the unique index, and post_id is its second column: post_id still needs one.
    expect(foreignKeyIndexes(table(covered, 'post_tag'), 'postgres').map((i) => i.name)).toEqual([
      'post_tag_post_id_foreign',
    ])
  })

  test('none when the key is the primary key itself (a one-to-one sharing the parent key)', () => {
    // The builders don't offer this shape (foreignUuid has no .primary()); a hand-written state can.
    const profiles: TableState = {
      name: 'profiles',
      columns: [
        {
          name: 'id',
          kind: 'uuid',
          nullable: false,
          primary: true,
          references: {
            table: 'accounts',
            column: 'id',
            onDelete: 'cascade',
            name: 'profiles_id_foreign',
          },
        },
      ],
      indexes: [],
    }
    expect(foreignKeyIndexes(profiles, 'postgres')).toEqual([])
    expect(foreignKeyIndexes(profiles, 'sqlite')).toEqual([])
  })

  test('coversColumns: leading columns only, in any order', () => {
    const indexes = [{ name: 'x', columns: ['tenant_id', 'project_id', 'title'], unique: true }]
    expect(coversColumns(indexes, ['project_id', 'tenant_id'])).toBe(true)
    expect(coversColumns(indexes, ['title'])).toBe(false)
    expect(coversColumns(indexes, ['tenant_id', 'project_id', 'title', 'extra'])).toBe(false)
  })
})

describe('creating and dropping it as the table changes', () => {
  test('a key added with .index() in the same schema.table() gets one index, and nothing to drop', () => {
    const sql = compile(
      withPosts,
      (schema) =>
        schema.table(
          'posts',
          (t) => void t.foreignId('editor_id').nullable().constrained('users').index(),
        ),
      'postgres',
    )
    expect(sql.filter((statement) => /INDEX/.test(statement))).toEqual([
      'CREATE INDEX "posts_editor_id_index" ON "posts" ("editor_id")',
    ])
  })

  test('a later index of the app that covers the key drops the automatic one, IF EXISTS (older databases never had it)', () => {
    const sql = compile(
      withPosts,
      (schema) => schema.table('posts', (t) => t.index(['author_id', 'id'])),
      'sqlite',
    )
    expect(sql).toEqual([
      'CREATE INDEX "posts_author_id_id_index" ON "posts" ("author_id", "id")',
      'DROP INDEX IF EXISTS "posts_author_id_foreign"',
    ])
  })

  test('dropping that index brings the automatic one back', () => {
    const indexed = state((schema) => schema.table('posts', (t) => t.index('author_id')), withPosts)
    expect(
      compile(
        indexed,
        (schema) => schema.table('posts', (t) => t.dropIndex('posts_author_id_index')),
        'postgres',
      ),
    ).toEqual([
      'DROP INDEX "posts_author_id_index"',
      'CREATE INDEX "posts_author_id_foreign" ON "posts" ("author_id")',
    ])
  })

  test('renames change nothing (the index keeps its name, as the constraint does)', () => {
    expect(
      compile(
        withPosts,
        (schema) => schema.table('posts', (t) => t.renameColumn('author_id', 'writer_id')),
        'postgres',
      ),
    ).toEqual(['ALTER TABLE "posts" RENAME COLUMN "author_id" TO "writer_id"'])
    expect(compile(withPosts, (schema) => schema.rename('posts', 'articles'), 'postgres')).toEqual([
      'ALTER TABLE "posts" RENAME TO "articles"',
    ])
  })

  test('dropping the key column needs no DROP INDEX on PostgreSQL (the column takes it along)', () => {
    expect(
      compile(
        withPosts,
        (schema) => schema.table('posts', (t) => t.dropConstrainedForeignId('author_id')),
        'postgres',
      ),
    ).toEqual(['ALTER TABLE "posts" DROP COLUMN "author_id"'])
  })
})

describe('the drift check accepts the index, whether it is there or not', () => {
  const posts = table(withPosts, 'posts')
  test('by name and columns', () => {
    const live = { name: 'posts_author_id_foreign', columns: ['author_id'], unique: false }
    expect(isForeignKeyIndex(posts, live, 'postgres')).toBe(true)
    expect(isForeignKeyIndex(posts, live, 'sqlite')).toBe(true)
    expect(isForeignKeyIndex(posts, { ...live, columns: ['id'] }, 'postgres')).toBe(false)
    expect(isForeignKeyIndex(posts, { ...live, unique: true }, 'postgres')).toBe(false)
    expect(isForeignKeyIndex(posts, { ...live, name: 'posts_author_id_index' }, 'postgres')).toBe(
      false,
    )
    // MySQL's engine-made index is left out by the introspection itself.
    expect(isForeignKeyIndex(posts, live, 'mysql')).toBe(false)
  })

  test('PostgreSQL cuts names to 63 bytes; SQLite does not', () => {
    const long = state(
      (schema) =>
        schema.create('appointment_reminder_notifications', (t) => {
          t.id()
          t.foreignId('appointment_reminder_setting_id').constrained('users')
        }),
      users,
    )
    const name = 'appointment_reminder_notifications_appointment_reminder_setting_id_foreign'
    const live = {
      name: name.slice(0, 63),
      columns: ['appointment_reminder_setting_id'],
      unique: false,
    }
    const reminders = table(long, 'appointment_reminder_notifications')
    expect(isForeignKeyIndex(reminders, live, 'postgres')).toBe(true)
    expect(isForeignKeyIndex(reminders, live, 'sqlite')).toBe(false)
    expect(isForeignKeyIndex(reminders, { ...live, name }, 'sqlite')).toBe(true)
  })
})
