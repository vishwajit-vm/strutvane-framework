/**
 * framework#53: on MySQL and MariaDB every DDL statement commits on its own and the migrator
 * records its progress afterwards. A run killed between the two left the statement applied but
 * unrecorded, and the next `migrate` ran it again and failed ("Duplicate column name"). Now the
 * migrator checks the next statement's effect in the database before resuming: applied → recorded
 * and skipped; as before → run; neither → `migration_interrupted` with the exact recovery.
 *
 * Covered on real MySQL 8.4 and MariaDB 11.4, for a kill after every statement of a migration and
 * of its rollback (simulated in process: the progress write never happens), plus a real kill of a
 * child process (SIGKILL right after the statement returned).
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import type { Connection } from '../../../src/database/db/connection.ts'
import type { SqlFragment } from '../../../src/database/sql/fragment.ts'
import { introspect, schemaDrift } from '../../../src/migrations/introspect.ts'
import { ensureResumeColumns } from '../../../src/migrations/resume-marks.ts'
import {
  MigrationError,
  type MigrationEvent,
  migrate,
  ranMigrations,
  rollback,
  stateAfter,
} from '../../../src/migrations/runner.ts'
import { createsSomething, statementEffect } from '../../../src/migrations/statement-effect.ts'
import { isDefiniteRejection } from '../../../src/migrations/statement-rejection.ts'
import type { SchemaState } from '../../../src/schema/columns.ts'
import { downSql, upSql } from '../../../src/schema/ddl/ddl.ts'
import type { Replay } from '../../../src/schema/replay.ts'
import { BLOG_ROOT, replayApp } from '../../schema/helpers.ts'
import { ENGINES, engineTitle, type OpenDatabase, query } from './engines.ts'
import { ALTER_NAME, interruptedReplay } from './interrupted-fixture.ts'

describe('statementEffect reads every statement the MySQL/MariaDB compiler writes', () => {
  test.each(['mysql', 'mariadb'] as const)(
    '%s: blog app, tenant tables and the fixture',
    async (dialect) => {
      const replays: Replay[] = [await replayApp(BLOG_ROOT), interruptedReplay()]
      let checked = 0
      for (const replay of replays) {
        for (const step of replay.migrations) {
          for (const statement of [...upSql(step, dialect), ...downSql(step, dialect)]) {
            expect(statementEffect(statement), statement).toBeDefined()
            checked += 1
          }
        }
      }
      expect(checked).toBeGreaterThan(20)
    },
  )

  test('each shape, and what it is not', () => {
    expect(
      statementEffect(
        "CREATE TABLE `a` (\n  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,\n  `code` VARCHAR(20) COLLATE utf8mb4_0900_bin NULL,\n  `price` DECIMAL(12, 2) NOT NULL DEFAULT 0,\n  `state` ENUM('a', 'b') NOT NULL,\n  CONSTRAINT `a_x_foreign` FOREIGN KEY (`x`) REFERENCES `b` (`id`)\n)",
      ),
    ).toEqual({
      kind: 'create-table',
      table: 'a',
      columns: [
        { name: 'id', type: 'bigint', nullable: false },
        { name: 'code', type: 'varchar', length: 20, nullable: true },
        { name: 'price', type: 'decimal', nullable: false },
        { name: 'state', type: 'enum', nullable: false },
      ],
    })
    expect(
      statementEffect(
        'ALTER TABLE `a` ADD CONSTRAINT `a_b_foreign` FOREIGN KEY (`t`, `b_id`) REFERENCES `b` (`t`, `id`) ON DELETE CASCADE',
      ),
    ).toEqual({
      kind: 'add-foreign-key',
      table: 'a',
      name: 'a_b_foreign',
      columns: ['t', 'b_id'],
      references: { table: 'b', columns: ['t', 'id'] },
    })
    expect(statementEffect('CREATE UNIQUE INDEX `a_x_unique` ON `a` (`x`, `y`)')).toEqual({
      kind: 'add-index',
      table: 'a',
      name: 'a_x_unique',
      columns: ['x', 'y'],
      unique: true,
    })
    expect(statementEffect('DROP TABLE IF EXISTS `a`')).toEqual({ kind: 'drop-table', table: 'a' })
    expect(statementEffect('RENAME TABLE `a` TO `b`')).toEqual({
      kind: 'rename-table',
      from: 'a',
      to: 'b',
    })
    expect(statementEffect('ALTER TABLE `a` ADD COLUMN `c` INT NULL')).toEqual({
      kind: 'add-column',
      table: 'a',
      column: 'c',
      shape: { name: 'c', type: 'int', nullable: true },
    })
    expect(statementEffect('ALTER TABLE `a` CHANGE COLUMN `x` `y` VARCHAR(5) NOT NULL')).toEqual({
      kind: 'rename-column',
      table: 'a',
      from: 'x',
      to: 'y',
    })
    expect(statementEffect('DROP INDEX `i` ON `a`')).toEqual({
      kind: 'drop-index',
      table: 'a',
      name: 'i',
    })
    expect(statementEffect('INSERT INTO `a` VALUES (1)')).toBeUndefined()
    expect(statementEffect('ALTER TABLE `a` ADD COLUMN `c`')).toBeUndefined()
  })
})

/** Make the progress write after `target` never happen, as if the process died right there. */
function killAfter(connection: Connection, target: string): () => void {
  const original = connection.run.bind(connection)
  let armed = true
  connection.run = async (fragment: SqlFragment, options) => {
    const result = await original(fragment, options)
    const part = fragment.parts[0]
    if (armed && part?.kind === 'text' && part.text === target) {
      armed = false
      throw new Error('simulated kill after the statement committed')
    }
    return result
  }
  return () => {
    connection.run = original
  }
}

/** Make `target` fail before it reaches the database (it takes no effect). */
function stopBefore(connection: Connection, target: string): () => void {
  const original = connection.run.bind(connection)
  connection.run = async (fragment: SqlFragment, options) => {
    const part = fragment.parts[0]
    if (part?.kind === 'text' && part.text === target) throw new Error('stopped before')
    return original(fragment, options)
  }
  return () => {
    connection.run = original
  }
}

/**
 * Make `target`'s change through another path just before the migrator runs it, as another app
 * (or a person) sharing the database would: the migrator's own run is then refused by the server
 * with a real error ("Duplicate column name", "Table already exists", "Can't DROP …").
 */
function madeElsewhereFirst(connection: Connection, target: string): () => void {
  const original = connection.run.bind(connection)
  let armed = true
  connection.run = async (fragment: SqlFragment, options) => {
    const part = fragment.parts[0]
    if (armed && part?.kind === 'text' && part.text === target) {
      armed = false
      await original(fragment, options)
    }
    return original(fragment, options)
  }
  return () => {
    connection.run = original
  }
}

/** The `UPDATE` a hint gives to record a statement by hand. */
function recordFromHint(error: unknown): string {
  const hint = error instanceof MigrationError ? error.hint : ''
  const update =
    /UPDATE `migrations` SET `(?:undo_)?progress` = \d+ WHERE `migration` = '[^']+'/.exec(hint)?.[0]
  if (update === undefined) throw new Error(`no UPDATE in the hint: ${hint}`)
  return update
}

/** The server's own refusal is one the allowlist knows (statement-rejection.ts). */
function expectDefiniteRefusal(error: unknown): void {
  const cause: unknown = error instanceof Error ? error.cause : undefined
  const errno: unknown =
    typeof cause === 'object' && cause !== null ? Reflect.get(cause, 'errno') : undefined
  expect(isDefiniteRejection(cause), `errno ${String(errno)}: ${String(cause)}`).toBe(true)
}

const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

const noDrift = async (open: OpenDatabase, state: SchemaState): Promise<void> => {
  expect(
    schemaDrift(state, await introspect(open.connection), open.connection.grammar.dialect),
  ).toEqual([])
}

const mysqlEngines = ENGINES.filter(
  (engine) => engine.name === 'mysql' || engine.name === 'mariadb',
)

describe.each(mysqlEngines)('interrupted runs on $name', (engine) => {
  let open: OpenDatabase | undefined
  afterEach(async () => {
    await open?.close()
    open = undefined
  })

  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => {
    const replay = interruptedReplay()
    const dialect = engine.name === 'mariadb' ? 'mariadb' : 'mysql'
    const step = replay.migrations[1]
    if (step === undefined) throw new Error('the fixture has two migrations')
    const up = upSql(step, dialect)
    const down = downSql(step, dialect)

    test('the fixture migration has one statement per shape under test', () => {
      expect(up.length).toBeGreaterThanOrEqual(5)
      expect(down.length).toBeGreaterThanOrEqual(5)
    })

    test.each(up.map((statement, index) => ({ statement, index })))(
      'migrate resumes after a kill right after up statement $index',
      async ({ statement, index }) => {
        open = await engine.open()
        const restore = killAfter(open.connection, statement)
        await expect(migrate(open.connection, replay)).rejects.toBeInstanceOf(MigrationError)
        restore()
        const row = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
        // The state #53 describes: the statement is applied, its progress is not.
        expect(row?.progress).toBe(index)
        const events: MigrationEvent[] = []
        const result = await migrate(open.connection, replay, {
          onEvent: (event) => events.push(event),
        })
        expect(result.ran).toEqual([ALTER_NAME])
        expect(events).toContainEqual({
          type: 'already-applied',
          migration: ALTER_NAME,
          index,
          sql: statement,
        })
        // Nothing ran twice: the skipped statement never appears as a statement event.
        expect(
          events.filter((event) => event.type === 'statement' && event.sql === statement),
        ).toEqual([])
        await noDrift(open, replay.state)
        const after = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
        expect(after?.progress).toBeNull()
      },
    )

    test.each(down.map((statement, index) => ({ statement, index })))(
      'rollback resumes after a kill right after down statement $index',
      async ({ statement, index }) => {
        open = await engine.open()
        // One batch per migration, so the rollback undoes only the second one.
        await migrate(open.connection, replay, { step: true })
        const restore = killAfter(open.connection, statement)
        await expect(rollback(open.connection, replay)).rejects.toBeInstanceOf(MigrationError)
        restore()
        const row = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
        expect(row?.undoProgress).toBe(index)
        const events: MigrationEvent[] = []
        await rollback(open.connection, replay, { onEvent: (event) => events.push(event) })
        expect(events).toContainEqual({
          type: 'already-applied',
          migration: ALTER_NAME,
          index,
          sql: statement,
        })
        await noDrift(open, stateAfter(replay, 1))
        expect((await ranMigrations(open.connection)).map((r) => r.migration)).not.toContain(
          ALTER_NAME,
        )
      },
    )

    test('a database that fits neither before nor after stops with the exact recovery', async () => {
      open = await engine.open()
      const rename = up.find((statement) => /RENAME COLUMN|CHANGE COLUMN/.test(statement))
      if (rename === undefined) throw new Error('the fixture renames a column')
      const index = up.indexOf(rename)
      // Stop before the rename runs (progress = index, rename not applied)…
      const original = open.connection.run.bind(open.connection)
      open.connection.run = async (fragment, options) => {
        const part = fragment.parts[0]
        if (part?.kind === 'text' && part.text === rename) throw new Error('stopped before')
        return original(fragment, options)
      }
      await expect(migrate(open.connection, replay)).rejects.toBeInstanceOf(MigrationError)
      open.connection.run = original
      // …then someone adds the target column by hand: both `name` and `title` exist.
      await query(open.connection, 'ALTER TABLE "projects" ADD COLUMN "title" VARCHAR(100) NULL')
      const error = await migrate(open.connection, replay).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(MigrationError)
      const failed = error as MigrationError
      expect(failed.code).toBe('migration_interrupted')
      expect(failed.migration).toBe(ALTER_NAME)
      expect(failed.failed).toBe(rename)
      expect(failed.message).toContain(`statement ${index + 1} of ${up.length}`)
      expect(failed.hint).toContain('which of the columns name and title projects has')
      expect(failed.hint).toContain(
        `UPDATE \`migrations\` SET \`progress\` = ${index + 1} WHERE \`migration\` = '${ALTER_NAME}'`,
      )
      // Following the hint's "before" branch works: drop the stray column and run again.
      await query(open.connection, 'ALTER TABLE "projects" DROP COLUMN "title"')
      expect((await migrate(open.connection, replay)).ran).toEqual([ALTER_NAME])
      await noDrift(open, replay.state)
    })

    test.each([
      {
        what: 'a column of another type',
        target: /ADD COLUMN `code`/,
        make: 'ALTER TABLE "projects" ADD COLUMN "code" INT NOT NULL',
        undo: 'ALTER TABLE "projects" DROP COLUMN "code"',
        check:
          'whether projects has a column code and, if it does, whether its type and nullability',
      },
      {
        what: 'an index on other columns',
        target: /CREATE INDEX `projects_code_index`/,
        make: 'CREATE INDEX "projects_code_index" ON "projects" ("name")',
        undo: 'DROP INDEX "projects_code_index" ON "projects"',
        check:
          'whether projects has the index projects_code_index and, if it does, whether its columns and uniqueness',
      },
    ])(
      'a same-named object made some other way ($what) is never adopted on resume',
      async ({ target, make, undo, check }) => {
        open = await engine.open()
        const statement = up.find((candidate) => target.test(candidate))
        if (statement === undefined) throw new Error(`the fixture has no statement ${target}`)
        const index = up.indexOf(statement)
        // The statement fails before it takes effect (progress = index), as it does when a
        // same-named object is already there: the runner can't tell this from a kill after it.
        const restore = stopBefore(open.connection, statement)
        await expect(migrate(open.connection, replay)).rejects.toBeInstanceOf(MigrationError)
        restore()
        await query(open.connection, make)
        const error = await migrate(open.connection, replay).then(
          () => undefined,
          (e: unknown) => e,
        )
        expect(error).toMatchObject({ code: 'migration_interrupted', failed: statement })
        expect((error as MigrationError).hint).toContain(check)
        const row = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
        expect(row?.progress).toBe(index)
        // Removing the stray object lets the migration run its own statement.
        await query(open.connection, undo)
        expect((await migrate(open.connection, replay)).ran).toEqual([ALTER_NAME])
        await noDrift(open, replay.state)
      },
    )

    const createStep = replay.migrations[0]
    if (createStep === undefined) throw new Error('the fixture has two migrations')
    const refusedUp = [
      { migration: createStep.name, statement: upSql(createStep, dialect)[0] ?? '', index: 0 },
      ...up.map((statement, index) => ({ migration: ALTER_NAME, statement, index })),
    ]

    test.each(refusedUp)(
      'up statement $index of $migration, refused because its change was made elsewhere first, is never adopted',
      async ({ migration, statement, index }) => {
        open = await engine.open()
        const restore = madeElsewhereFirst(open.connection, statement)
        const refused = await failure(migrate(open.connection, replay))
        restore()
        expect(refused).toMatchObject({ code: 'migration_failed', failed: statement })
        expectDefiniteRefusal(refused)
        const row = async () =>
          (await ranMigrations(open?.connection as Connection)).find(
            (r) => r.migration === migration,
          )
        expect((await row())?.progress).toBe(index)
        // The change is in the database, exactly as the statement makes it, but the server refused
        // the migration's own statement: a resume must not take it as its own.
        const again = await failure(migrate(open.connection, replay))
        expect(again).toMatchObject({ code: 'migration_interrupted', failed: statement })
        expect((again as MigrationError).message).toContain('refused statement')
        expect((again as MigrationError).hint).toContain('drop or rename it')
        expect((await row())?.progress).toBe(index)
        // Owning it is still possible, on purpose, with the hint's UPDATE.
        await query(open.connection, recordFromHint(again))
        expect((await migrate(open.connection, replay)).ran).toContain(migration)
        await noDrift(open, replay.state)
      },
    )

    test.each(down.map((statement, index) => ({ statement, index })))(
      'rollback statement $index, refused because its change was made elsewhere first: a creation is never adopted, an absence is',
      async ({ statement, index }) => {
        open = await engine.open()
        await migrate(open.connection, replay, { step: true })
        const restore = madeElsewhereFirst(open.connection, statement)
        const refused = await failure(rollback(open.connection, replay))
        restore()
        expect(refused).toMatchObject({ code: 'rollback_failed', failed: statement })
        expectDefiniteRefusal(refused)
        const row = async () =>
          (await ranMigrations(open?.connection as Connection)).find(
            (r) => r.migration === ALTER_NAME,
          )
        expect((await row())?.undoProgress).toBe(index)
        if (!createsSomething(statementEffect(statement))) {
          // A drop refused because the object was already gone: nobody can own an absence, so
          // the resume records it and goes on.
          const events: MigrationEvent[] = []
          await rollback(open.connection, replay, { onEvent: (event) => events.push(event) })
          expect(events).toContainEqual({
            type: 'already-applied',
            migration: ALTER_NAME,
            index,
            sql: statement,
          })
          expect(await row()).toBeUndefined()
          await noDrift(open, stateAfter(replay, 1))
          return
        }
        const again = await failure(rollback(open.connection, replay))
        expect(again).toMatchObject({ code: 'migration_interrupted', failed: statement })
        expect((await row())?.undoProgress).toBe(index)
        await query(open.connection, recordFromHint(again))
        await rollback(open.connection, replay)
        expect(await row()).toBeUndefined()
        await noDrift(open, stateAfter(replay, 1))
      },
    )

    test('a refused statement that runs later, once its cause is gone, clears its mark', async () => {
      open = await engine.open()
      const statement = up[0] ?? ''
      const restore = madeElsewhereFirst(open.connection, statement)
      await failure(migrate(open.connection, replay))
      restore()
      // Undo the change made elsewhere: the database is as before the statement again.
      await query(open.connection, 'ALTER TABLE "projects" DROP COLUMN "code"')
      expect((await migrate(open.connection, replay)).ran).toEqual([ALTER_NAME])
      const [marks] = await query(
        open.connection,
        `SELECT "rejected_at", "statements_checksum", "progress" FROM "migrations" WHERE "migration" = '${ALTER_NAME}'`,
      )
      expect(marks).toEqual({ rejected_at: null, statements_checksum: null, progress: null })
      await noDrift(open, replay.state)
    })

    test('refused once, cause fixed, then killed right after the statement succeeds: the next run resumes normally', async () => {
      open = await engine.open()
      const statement = up[0] ?? ''
      const restore = madeElsewhereFirst(open.connection, statement)
      await failure(migrate(open.connection, replay))
      restore()
      await query(open.connection, 'ALTER TABLE "projects" DROP COLUMN "code"')
      // The re-run applies the statement itself and is killed before recording it.
      const kill = killAfter(open.connection, statement)
      await failure(migrate(open.connection, replay))
      kill()
      const events: MigrationEvent[] = []
      const result = await migrate(open.connection, replay, {
        onEvent: (event) => events.push(event),
      })
      expect(result.ran).toEqual([ALTER_NAME])
      expect(events).toContainEqual({
        type: 'already-applied',
        migration: ALTER_NAME,
        index: 0,
        sql: statement,
      })
      await noDrift(open, replay.state)
    })

    test.each(['migrate', 'rollback'] as const)(
      'a %s resumed with different statements than the run started with is refused (migration_statements_changed)',
      async (command) => {
        open = await engine.open()
        if (command === 'rollback') await migrate(open.connection, replay, { step: true })
        const target = command === 'migrate' ? up[1] : down[1]
        const restore = killAfter(open.connection, target ?? '')
        await failure(
          command === 'migrate'
            ? migrate(open.connection, replay)
            : rollback(open.connection, replay),
        )
        restore()
        // What a framework update that compiles the migration differently looks like.
        await query(
          open.connection,
          `UPDATE "migrations" SET "statements_checksum" = '${'0'.repeat(64)}' WHERE "migration" = '${ALTER_NAME}'`,
        )
        const run = () =>
          command === 'migrate'
            ? migrate(open?.connection as Connection, replay)
            : rollback(open?.connection as Connection, replay)
        const changed = await failure(run())
        expect(changed).toMatchObject({
          code: 'migration_statements_changed',
          migration: ALTER_NAME,
        })
        expect((changed as MigrationError).hint).toContain('`statements_checksum` = NULL')
        // A row without a checksum (as written before 0.5.5) resumes as it always did.
        await query(
          open.connection,
          `UPDATE "migrations" SET "statements_checksum" = NULL WHERE "migration" = '${ALTER_NAME}'`,
        )
        await run()
        await noDrift(open, command === 'migrate' ? replay.state : stateAfter(replay, 1))
      },
    )

    test('a migrations table from an older version gets the resume columns, and still works', async () => {
      open = await engine.open()
      await migrate(open.connection, replay, { step: true })
      await query(
        open.connection,
        'ALTER TABLE "migrations" DROP COLUMN "rejected_at", DROP COLUMN "statements_checksum"',
      )
      await rollback(open.connection, replay)
      const columns = await query(
        open.connection,
        `SELECT "COLUMN_NAME" AS "name" FROM "information_schema"."COLUMNS" WHERE "TABLE_SCHEMA" = DATABASE() AND "TABLE_NAME" = 'migrations' AND "COLUMN_NAME" IN ('rejected_at', 'statements_checksum') ORDER BY 1`,
      )
      expect(columns.map((column) => column['name'])).toEqual([
        'rejected_at',
        'statements_checksum',
      ])
      await noDrift(open, stateAfter(replay, 1))
    })

    test.each([
      ['an up checksum (a rollback never compares with it)', 'up:'],
      ['a down checksum of the same list', 'down:'],
    ])('a rollback resumed with %s goes on', async (_what, prefix) => {
      open = await engine.open()
      await migrate(open.connection, replay, { step: true })
      const kill = killAfter(open.connection, down[1] ?? '')
      await failure(rollback(open.connection, replay))
      kill()
      const [row] = await query(
        open.connection,
        `SELECT "statements_checksum" AS "stored" FROM "migrations" WHERE "migration" = '${ALTER_NAME}'`,
      )
      const stored = String(row?.['stored'])
      expect(stored).toMatch(/^down:[0-9a-f]{64}$/)
      const value =
        prefix === 'up:' ? `up:${'0'.repeat(64)}` : `down:${stored.slice('down:'.length)}`
      await query(
        open.connection,
        `UPDATE "migrations" SET "statements_checksum" = '${value}' WHERE "migration" = '${ALTER_NAME}'`,
      )
      await rollback(open.connection, replay)
      await noDrift(open, stateAfter(replay, 1))
    })

    test('adding the resume columns waits for the table lock only briefly, then says why', async () => {
      open = await engine.open()
      await migrate(open.connection, replay, { step: true })
      await query(
        open.connection,
        'ALTER TABLE "migrations" DROP COLUMN "rejected_at", DROP COLUMN "statements_checksum"',
      )
      const other = open.second?.()
      if (other === undefined) throw new Error('server engines have a second connection')
      let release: () => void = () => undefined
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let holding: () => void = () => undefined
      const held = new Promise<void>((resolve) => {
        holding = resolve
      })
      // Another session reads the table in an open transaction: it holds a metadata lock that
      // an ALTER TABLE has to wait for.
      const holder = other.transaction(async () => {
        await query(other, 'SELECT COUNT(*) FROM "migrations"')
        holding()
        await released
      })
      // If the holder fails, fail here rather than wait for a lock that never comes.
      await Promise.race([held, holder])
      const connection = open.connection
      try {
        await connection.session(async () => {
          const [before] = await query(connection, 'SELECT @@SESSION.lock_wait_timeout AS "wait"')
          const error = await failure(
            ensureResumeColumns(connection, 'migrations', { lockWaitSeconds: 1 }),
          )
          expect(error).toMatchObject({ code: 'migration_locked' })
          expect((error as MigrationError).hint).toContain('Finish or close the other session')
          const [after] = await query(connection, 'SELECT @@SESSION.lock_wait_timeout AS "wait"')
          expect(Number(after?.['wait'])).toBe(Number(before?.['wait']))
        })
      } finally {
        release()
        await holder
      }
      // Once the other session is done, the next run adds them.
      await rollback(open.connection, replay)
      await noDrift(open, stateAfter(replay, 1))
    })

    test('a rollback whose first statement fails leaves the migration "ran", not half rolled back', async () => {
      open = await engine.open()
      await migrate(open.connection, replay, { step: true })
      const first = down[0]
      if (first === undefined) throw new Error('the fixture has down statements')
      const restore = stopBefore(open.connection, first)
      const error = await rollback(open.connection, replay).then(
        () => undefined,
        (e: unknown) => e,
      )
      restore()
      expect(error).toMatchObject({ code: 'rollback_failed' })
      const row = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
      expect(row?.undoProgress).toBeNull()
      // `migrate` still works (nothing pending), and so does the rollback once the cause is gone.
      expect((await migrate(open.connection, replay)).ran).toEqual([])
      await rollback(open.connection, replay)
      await noDrift(open, stateAfter(replay, 1))
    })

    test('migrate after a half-done rollback names migrate:rollback', async () => {
      open = await engine.open()
      await migrate(open.connection, replay, { step: true })
      const restore = killAfter(open.connection, down[0] ?? '')
      await expect(rollback(open.connection, replay)).rejects.toBeInstanceOf(MigrationError)
      restore()
      const error = await migrate(open.connection, replay).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toMatchObject({ code: 'migration_partial', migration: ALTER_NAME })
      expect((error as MigrationError).hint).toContain('node strut migrate:rollback')
    })

    test('a real kill (SIGKILL right after the statement) resumes cleanly', async () => {
      open = await engine.open()
      const target = up[0]
      if (target === undefined) throw new Error('the fixture has statements')
      const url = await databaseUrlOf(open)
      const stderr = await runChild(url, target)
      const row = (await ranMigrations(open.connection)).find((r) => r.migration === ALTER_NAME)
      expect(row?.progress, `the child should have died right after the statement: ${stderr}`).toBe(
        0,
      )
      const events: MigrationEvent[] = []
      const result = await migrate(open.connection, replay, {
        onEvent: (event) => events.push(event),
      })
      expect(result.ran).toEqual([ALTER_NAME])
      expect(events.map((event) => event.type)).toContain('already-applied')
      await noDrift(open, replay.state)
    })
  })
})

/** The URL of the open test database (from its MySQL connection: `SELECT DATABASE()`). */
async function databaseUrlOf(open: OpenDatabase): Promise<string> {
  const [row] = await query(open.connection, 'SELECT DATABASE() AS "name"')
  const name = String(row?.['name'])
  const info = (await import('../../helpers/server-database.ts')).serverInfo(
    open.connection.grammar.dialect === 'mariadb' ? 'mariadb' : 'mysql',
  )
  if (!('url' in info)) throw new Error('the server is running')
  return `${info.url}/${name}`
}

const FIXTURE = new URL('./interrupted-fixture.ts', import.meta.url).href
const CONNECTION = new URL('../../../src/database/db/connection.ts', import.meta.url).href
const DRIVER = new URL('../../../src/database/db/mysql-driver.ts', import.meta.url).href
const RUNNER = new URL('../../../src/migrations/runner.ts', import.meta.url).href

/**
 * Run `migrate` in a child process that kills itself (SIGKILL) as soon as `target` returns, before
 * the migrator can record it. Resolves to what the child wrote to stderr (for failure messages).
 */
function runChild(url: string, target: string): Promise<string> {
  const code = `
import { Connection } from ${JSON.stringify(CONNECTION)}
import { connectMysqlFamily } from ${JSON.stringify(DRIVER)}
import { migrate } from ${JSON.stringify(RUNNER)}
import { interruptedReplay } from ${JSON.stringify(FIXTURE)}
const target = ${JSON.stringify(target)}
const connection = new Connection(await connectMysqlFamily({ uri: process.env.SV_TEST_URL }))
const run = connection.run.bind(connection)
connection.run = async (fragment, options) => {
  const result = await run(fragment, options)
  if (fragment.parts[0]?.text === target) process.kill(process.pid, 'SIGKILL')
  return result
}
await migrate(connection, interruptedReplay())
process.exit(0)
`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      env: { ...process.env, SV_TEST_URL: url },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('error', reject)
    child.once('exit', (exitCode, signal) => {
      if (exitCode === 0) reject(new Error(`the child was not killed: ${stderr}`))
      // Killed: a signal on POSIX, exit code 1 on Windows.
      else if (signal === 'SIGKILL' || exitCode !== null) resolve(stderr)
      else reject(new Error(`the child stopped unexpectedly (${String(signal)}): ${stderr}`))
    })
  })
}
