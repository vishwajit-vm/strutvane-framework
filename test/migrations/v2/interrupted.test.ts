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
import {
  MigrationError,
  type MigrationEvent,
  migrate,
  ranMigrations,
  rollback,
  stateAfter,
} from '../../../src/migrations/runner.ts'
import { statementEffect } from '../../../src/migrations/statement-effect.ts'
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
    expect(statementEffect('CREATE TABLE `a` (\n  `id` BIGINT)')).toEqual({
      kind: 'create-table',
      table: 'a',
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
