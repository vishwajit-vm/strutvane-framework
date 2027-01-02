/**
 * framework#192: every foreign key has an index behind it, on every engine, read from the live
 * catalogs (no SQL mocks). InnoDB makes its own; on PostgreSQL and SQLite the compiler adds one
 * named like the constraint, leaves it out where the app's own index already leads with the key,
 * drops it when a later index of the app's covers the key and brings it back when that one goes.
 * Databases migrated before the change (no such indexes) keep migrating with no drift.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { introspect, schemaDrift } from '../../../src/migrations/introspect.ts'
import { migrate, rollback, stateAfter } from '../../../src/migrations/runner.ts'
import type { SchemaState } from '../../../src/schema/columns.ts'
import { migration, type SchemaBuilder } from '../../../src/schema/migration.ts'
import { type Replay, replayMigrations } from '../../../src/schema/replay.ts'
import { ENGINES, engineTitle, isMysql, type OpenDatabase, query } from './engines.ts'

/** One inline migration. */
function step(
  name: string,
  up: (schema: SchemaBuilder) => void,
  down: (schema: SchemaBuilder) => void,
): { name: string; migration: ReturnType<typeof migration> } {
  return { name, migration: migration({ up, down }) }
}

const authors = step(
  '2026_03_01_000000_create_authors_table',
  (schema) =>
    schema.create('authors', (t) => {
      t.id()
      t.string('name')
    }),
  (schema) => schema.dropIfExists('authors'),
)
const posts = step(
  '2026_03_01_000001_create_posts_table',
  (schema) =>
    schema.create('posts', (t) => {
      t.id()
      t.foreignId('author_id').constrained('authors').cascadeOnDelete()
      t.foreignId('editor_id').nullable().constrained('authors').nullOnDelete()
      t.string('title')
    }),
  (schema) => schema.dropIfExists('posts'),
)
const tags = step(
  '2026_03_01_000002_create_tags_tables',
  (schema) => {
    schema.create('tags', (t) => {
      t.id()
      t.string('name').unique()
    })
    schema.create('post_tag', (t) => {
      t.id()
      t.foreignId('post_id').constrained('posts').cascadeOnDelete()
      t.foreignId('tag_id').constrained('tags').cascadeOnDelete()
      // Leads with post_id: that key needs no index of its own; tag_id still does.
      t.unique(['post_id', 'tag_id'])
    })
  },
  (schema) => {
    schema.dropIfExists('post_tag')
    schema.dropIfExists('tags')
  },
)
const ownIndex = step(
  '2026_03_02_000000_index_posts_author_id',
  (schema) => schema.table('posts', (t) => t.index('author_id')),
  (schema) => schema.table('posts', (t) => t.dropIndex('posts_author_id_index')),
)
const dropOwnIndex = step(
  '2026_03_02_000001_drop_posts_author_id_index',
  (schema) => schema.table('posts', (t) => t.dropIndex('posts_author_id_index')),
  (schema) => schema.table('posts', (t) => t.index('author_id')),
)
const addIndexedKey = step(
  '2026_03_03_000000_add_reviewer_to_posts',
  (schema) =>
    schema.table(
      'posts',
      (t) => void t.foreignId('reviewer_id').nullable().constrained('authors').index(),
    ),
  (schema) => schema.table('posts', (t) => t.dropConstrainedForeignId('reviewer_id')),
)
const dropEditor = step(
  '2026_03_03_000001_drop_editor_from_posts',
  (schema) => schema.table('posts', (t) => t.dropConstrainedForeignId('editor_id')),
  (schema) =>
    schema.table(
      'posts',
      (t) => void t.foreignId('editor_id').nullable().constrained('authors').nullOnDelete(),
    ),
)
/** A constraint name past PostgreSQL's 63 bytes: the server cuts it, and the drift check must agree. */
const longNames = step(
  '2026_03_04_000000_create_appointment_reminder_notifications_table',
  (schema) =>
    schema.create('appointment_reminder_notifications', (t) => {
      t.id()
      t.foreignId('appointment_reminder_setting_id').constrained('authors')
    }),
  (schema) => schema.dropIfExists('appointment_reminder_notifications'),
)
const tenantTables = [
  step(
    '2026_03_05_000000_create_projects_table',
    (schema) =>
      schema.create('projects', (t) => {
        t.id()
        t.tenant()
        t.string('name', 100)
      }),
    (schema) => schema.dropIfExists('projects'),
  ),
  step(
    '2026_03_05_000001_create_tasks_table',
    (schema) =>
      schema.create('tasks', (t) => {
        t.id()
        t.tenant()
        t.foreignId('project_id').constrained('projects').cascadeOnDelete()
      }),
    (schema) => schema.dropIfExists('tasks'),
  ),
]

const ALL = [authors, posts, tags, ownIndex, dropOwnIndex, addIndexedKey, dropEditor, longNames]

/** Every non-primary index of a table, `name → columns`, straight from the engine's catalog. */
async function liveIndexes(open: OpenDatabase, table: string): Promise<Map<string, string>> {
  const connection = open.connection
  const dialect = connection.grammar.dialect
  const rows =
    dialect === 'sqlite'
      ? await query(
          connection,
          `SELECT il.name AS "name", group_concat(ii.name, ',') AS "columns"
           FROM pragma_index_list('${table}') il, pragma_index_info(il.name) ii
           WHERE il.origin = 'c' GROUP BY il.name`,
        )
      : dialect === 'postgres'
        ? await query(
            connection,
            `SELECT i.relname AS "name", string_agg(a.attname, ',' ORDER BY k.ord) AS "columns"
             FROM pg_index ix
             JOIN pg_class i ON i.oid = ix.indexrelid
             JOIN pg_class t ON t.oid = ix.indrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
             WHERE n.nspname = current_schema() AND t.relname = '${table}' AND NOT ix.indisprimary
             GROUP BY i.relname`,
          )
        : await query(
            connection,
            `SELECT INDEX_NAME AS "name", GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS "columns"
             FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND INDEX_NAME <> 'PRIMARY'
             GROUP BY INDEX_NAME`,
          )
  return new Map(rows.map((row) => [String(row['name']), String(row['columns'])]))
}

/** Does some index lead with exactly these columns (any order), so lookups by them are indexed? */
async function indexed(
  open: OpenDatabase,
  table: string,
  columns: readonly string[],
): Promise<boolean> {
  const wanted = [...columns].sort().join(',')
  return [...(await liveIndexes(open, table)).values()].some(
    (list) => list.split(',').slice(0, columns.length).sort().join(',') === wanted,
  )
}

/** The engines where the compiler (not the engine) makes the index, so its name is ours. */
const compilerIndexes = (open: OpenDatabase): boolean => !isMysql(open.connection)

const upTo = (replay: Replay, n: number): Replay => ({
  migrations: replay.migrations.slice(0, n),
  state: stateAfter(replay, n),
})

async function expectNoDrift(open: OpenDatabase, state: SchemaState): Promise<void> {
  expect(
    schemaDrift(state, await introspect(open.connection), open.connection.grammar.dialect),
  ).toEqual([])
}

describe.each(ENGINES)('foreign key indexes on $name', (engine) => {
  let open: OpenDatabase | undefined
  afterEach(async () => {
    await open?.close()
    open = undefined
  })
  const freshDb = async (): Promise<OpenDatabase> => {
    open = await engine.open()
    return open
  }

  /**
   * MySQL and MariaDB refuse to drop an app's index once it is the only one behind a foreign key
   * (InnoDB dropped its own when the app's appeared): framework#214, not this change. The
   * scenarios that drop such an index run where the compiler makes the indexes.
   */
  const innodb = engine.name === 'mysql' || engine.name === 'mariadb'

  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => {
    test('every foreign key is indexed, and an index of the app that leads with it counts', async () => {
      const replay = replayMigrations([authors, posts, tags])
      const db = await freshDb()
      await migrate(db.connection, replay)
      expect(await indexed(db, 'posts', ['author_id'])).toBe(true)
      expect(await indexed(db, 'posts', ['editor_id'])).toBe(true)
      expect(await indexed(db, 'post_tag', ['post_id'])).toBe(true)
      expect(await indexed(db, 'post_tag', ['tag_id'])).toBe(true)
      if (compilerIndexes(db)) {
        expect([...(await liveIndexes(db, 'posts')).entries()].sort()).toEqual([
          ['posts_author_id_foreign', 'author_id'],
          ['posts_editor_id_foreign', 'editor_id'],
        ])
        // post_id is covered by the unique (post_id, tag_id) index: no second index for it.
        expect([...(await liveIndexes(db, 'post_tag')).entries()].sort()).toEqual([
          ['post_tag_post_id_tag_id_unique', 'post_id,tag_id'],
          ['post_tag_tag_id_foreign', 'tag_id'],
        ])
      }
      await expectNoDrift(db, replay.state)
      // The keys still behave: a cascade through the indexed column.
      await query(db.connection, `INSERT INTO "authors" ("id", "name") VALUES (1, 'Ada')`)
      await query(
        db.connection,
        `INSERT INTO "posts" ("id", "author_id", "title") VALUES (1, 1, 'x')`,
      )
      await query(db.connection, `DELETE FROM "authors" WHERE "id" = 1`)
      expect(await query(db.connection, `SELECT "id" FROM "posts"`)).toEqual([])
    })

    // On one connection only: a pooled server connection would run `SET` and `EXPLAIN` apart.
    test.skipIf(engine.name !== 'sqlite' && engine.name !== 'pglite')(
      'the planner uses the new index for lookups by the key',
      async () => {
        const dialect = engine.name
        const replay = replayMigrations([authors, posts])
        const db = await freshDb()
        await migrate(db.connection, replay)
        if (dialect === 'pglite') await query(db.connection, 'SET enable_seqscan = off')
        const plan = await query(
          db.connection,
          dialect === 'sqlite'
            ? `EXPLAIN QUERY PLAN SELECT "id" FROM "posts" WHERE "author_id" = 1`
            : `EXPLAIN SELECT "id" FROM "posts" WHERE "author_id" = 1`,
        )
        expect(JSON.stringify(plan)).toContain('posts_author_id_foreign')
      },
    )

    test.skipIf(innodb)(
      'an own index replaces the automatic one, dropping it brings it back, and every step rolls back with no drift',
      async () => {
        const replay = replayMigrations(ALL)
        const db = await freshDb()
        const names = async (): Promise<string[]> =>
          [...(await liveIndexes(db, 'posts')).keys()].sort()
        const expected: string[][] = [
          [],
          ['posts_author_id_foreign', 'posts_editor_id_foreign'],
          ['posts_author_id_foreign', 'posts_editor_id_foreign'],
          // The app's own index covers author_id: the automatic one goes (no duplicate index).
          ['posts_author_id_index', 'posts_editor_id_foreign'],
          ['posts_author_id_foreign', 'posts_editor_id_foreign'],
          // .index() on a new key in the same schema.table(): one index, not two.
          ['posts_author_id_foreign', 'posts_editor_id_foreign', 'posts_reviewer_id_index'],
          // A SQLite rebuild (dropping a key column) keeps the other keys' indexes.
          ['posts_author_id_foreign', 'posts_reviewer_id_index'],
          ['posts_author_id_foreign', 'posts_reviewer_id_index'],
        ]
        for (let n = 1; n <= ALL.length; n++) {
          await migrate(db.connection, upTo(replay, n))
          await expectNoDrift(db, stateAfter(replay, n))
          if (n >= 2) expect(await indexed(db, 'posts', ['author_id'])).toBe(true)
          if (compilerIndexes(db)) expect(await names()).toEqual(expected[n - 1])
        }
        expect(
          await indexed(db, 'appointment_reminder_notifications', [
            'appointment_reminder_setting_id',
          ]),
        ).toBe(true)
        for (let n = ALL.length - 1; n >= 1; n--) {
          await rollback(db.connection, replay, { step: 1 })
          await expectNoDrift(db, stateAfter(replay, n))
          if (n >= 2) expect(await indexed(db, 'posts', ['author_id'])).toBe(true)
          if (compilerIndexes(db)) expect(await names()).toEqual(expected[n - 1])
        }
      },
    )

    test.skipIf(innodb)(
      'a database migrated before framework#192 (no automatic indexes) keeps migrating with no drift',
      async () => {
        const replay = replayMigrations(ALL)
        const db = await freshDb()
        await migrate(db.connection, upTo(replay, 3))
        if (compilerIndexes(db)) {
          // What 0.8.1 and earlier left behind: the keys without their indexes.
          for (const name of [
            'posts_author_id_foreign',
            'posts_editor_id_foreign',
            'post_tag_tag_id_foreign',
          ])
            await query(db.connection, `DROP INDEX "${name}"`)
        }
        await expectNoDrift(db, stateAfter(replay, 3))
        for (let n = 4; n <= ALL.length; n++) {
          await migrate(db.connection, upTo(replay, n))
          await expectNoDrift(db, stateAfter(replay, n))
        }
        // Dropping the app's own index indexed the key the old database never had an index for.
        expect(await indexed(db, 'posts', ['author_id'])).toBe(true)
      },
    )

    test('a composite tenant key gets one index over (tenant, key)', async () => {
      const replay = replayMigrations(tenantTables)
      const db = await freshDb()
      await migrate(db.connection, replay)
      expect(await indexed(db, 'tasks', ['tenant_id', 'project_id'])).toBe(true)
      if (compilerIndexes(db))
        expect((await liveIndexes(db, 'tasks')).get('tasks_project_id_foreign')).toBe(
          'tenant_id,project_id',
        )
      await expectNoDrift(db, replay.state)
    })
  })
})
