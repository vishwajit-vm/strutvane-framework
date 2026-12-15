/**
 * The migrations the interrupted-run tests (framework#53) use, and the child process that runs
 * them and is killed between a statement and its progress record. Shared by the test and the
 * child, so both replay exactly the same operations (same checksums).
 *
 * No Vitest import here: the child loads this file with plain Node (type stripping).
 *
 * @module
 */
import { migration } from '../../../src/schema/migration.ts'
import { type Replay, replayMigrations } from '../../../src/schema/replay.ts'

/** The second migration: every statement shape an interrupted run can stop after. */
export const ALTER_NAME = '2026_03_02_000000_reshape_projects_table'

/**
 * `projects`, then one migration that adds a column, an index, a foreign key column with its
 * constraint and renames a column; its `down()` undoes each (drop key, drop column, rename back,
 * drop index, drop column).
 *
 * @example
 * const replay = interruptedReplay()
 */
export function interruptedReplay(): Replay {
  return replayMigrations([
    {
      name: '2026_03_01_000000_create_projects_table',
      migration: migration({
        up(schema) {
          schema.create('projects', (t) => {
            t.id()
            t.string('name', 100)
          })
        },
        down(schema) {
          schema.dropIfExists('projects')
        },
      }),
    },
    {
      name: ALTER_NAME,
      migration: migration({
        up(schema) {
          schema.table('projects', (t) => {
            t.string('code', 20).nullable()
            t.index('code')
            t.foreignId('parent_id').nullable().constrained('projects').nullOnDelete()
            t.renameColumn('name', 'title')
          })
        },
        down(schema) {
          schema.table('projects', (t) => {
            t.dropConstrainedForeignId('parent_id')
            t.renameColumn('title', 'name')
            t.dropIndex('projects_code_index')
            t.dropColumn('code')
          })
        },
      }),
    },
  ])
}
