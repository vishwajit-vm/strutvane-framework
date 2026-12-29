/**
 * `--dry-run` never runs a command for real (acceptance 2026-12-29, A-02).
 *
 * The whole class, not the five commands the acceptance run caught: every command the CLI can
 * run (the built-ins, the framework's database commands, package and app commands) either
 * declares `supportsDryRun: true` and then writes nothing with `--dry-run`, or is refused before
 * its `run` is called. Proven against a real, migrated and seeded SQLite database: its bytes and
 * every project file are compared before and after each command.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { commands as frameworkCommands } from '../../src/commands.ts'
import { BUILTIN_COMMANDS } from '../../src/console/commands/builtins.ts'
import { type AnyCommand, defineCommand } from '../../src/console/framework/command.ts'
import { guardDryRun } from '../../src/console/framework/dry-run.ts'
import { CliError } from '../../src/console/framework/errors.ts'
import { Connection, sqliteDriver } from '../../src/database/index.ts'
import { trustedSql } from '../../src/database/sql/fragment.ts'
import {
  addDependencies,
  cleanupTempDirs,
  cli,
  installFakePackage,
  makeProject,
  snapshotTree,
  tempDir,
} from './helpers.ts'

afterAll(() => cleanupTempDirs())

describe('guardDryRun', () => {
  test('lets a command through without --dry-run, or when it declares support', () => {
    expect(() => guardDryRun({ name: 'migrate:fresh' }, { dryRun: false })).not.toThrow()
    expect(() =>
      guardDryRun({ name: 'make:model', supportsDryRun: true }, { dryRun: true }),
    ).not.toThrow()
  })

  test('refuses --dry-run for a command that does not declare support (fails closed)', () => {
    for (const command of [{ name: 'migrate:fresh' }, { name: 'db:seed', supportsDryRun: false }]) {
      let thrown: unknown
      try {
        guardDryRun(command, { dryRun: true })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(CliError)
      expect(thrown).toMatchObject({ code: 'dry_run_unsupported', exitCode: 2 })
    }
  })

  test('lets placeholders through: they change nothing and explain how to get the command', () => {
    expect(() =>
      guardDryRun({ name: 'db:wipe', placeholder: true }, { dryRun: true }),
    ).not.toThrow()
  })
})

describe('the runner applies the guard to every kind of command', () => {
  test('a built-in without supportsDryRun is refused before run; one with it runs', async () => {
    const calls: boolean[] = []
    const destructive = defineCommand({
      name: 'data:purge',
      description: 'Delete everything',
      run(ctx) {
        calls.push(ctx.globals.dryRun)
        return { data: 'purged' }
      },
    })
    const preview = defineCommand({
      name: 'data:plan',
      description: 'Plan',
      supportsDryRun: true,
      run(ctx) {
        calls.push(ctx.globals.dryRun)
        return { data: { dryRun: ctx.globals.dryRun } }
      },
    })
    const root = makeProject()
    const builtins = [destructive, preview]
    const refused = await cli(['data:purge', '--dry-run', '--json'], { cwd: root, builtins })
    expect(refused.code).toBe(2)
    expect(refused.json().error?.code).toBe('dry_run_unsupported')
    expect(refused.json().error?.message).toContain('node strut data:purge')
    expect(refused.json().error?.hint).toContain('migrate --pretend')
    expect(calls).toEqual([])

    const ran = await cli(['data:plan', '--dry-run', '--json'], { cwd: root, builtins })
    expect(ran.code).toBe(0)
    expect(ran.json().data).toEqual({ dryRun: true })
    // Without --dry-run nothing changes for either command.
    expect((await cli(['data:purge', '--json'], { cwd: root, builtins })).code).toBe(0)
    expect(calls).toEqual([true, false])
  })

  test('help says which commands accept --dry-run', async () => {
    const root = makeProject()
    const fresh = await cli(['help', 'make:model', '--json'], { cwd: root })
    expect(fresh.json().data).toMatchObject({ supportsDryRun: true })
    const down = await cli(['help', 'down'], { cwd: root })
    expect(down.stdout).toContain('--dry-run is refused')
  })

  test('a package command that does not declare support is refused before its code runs', async () => {
    const root = makeProject()
    addDependencies(root, { 'strutvane-plugin-reports': '1.0.0' })
    installFakePackage(root, 'strutvane-plugin-reports', {
      strutvane: { commands: './commands.mjs', compat: '*' },
      files: {
        'commands.mjs': `import { writeFileSync } from 'node:fs'
export default [
  { name: 'reports:purge', description: 'Delete reports', run(ctx) { writeFileSync(ctx.cwd + '/purged.txt', 'x'); return { data: 'purged' } } },
  { name: 'reports:plan', description: 'Plan', supportsDryRun: true, run(ctx) { return { data: { dryRun: ctx.globals.dryRun } } } },
  { name: 'reports:bad', description: 'Bad', supportsDryRun: 'yes', run() {} },
]
`,
      },
    })
    const before = snapshotTree(root)
    const refused = await cli(['reports:purge', '--dry-run', '--json'], { cwd: root })
    expect(refused.json().error?.code).toBe('dry_run_unsupported')
    expect(snapshotTree(root)).toEqual(before)
    const plan = await cli(['reports:plan', '--dry-run', '--json'], { cwd: root })
    expect(plan.json().data).toEqual({ dryRun: true })
    // A non-boolean declaration is an invalid command, never "support".
    const bad = await cli(['reports:bad', '--dry-run', '--json'], { cwd: root })
    expect(bad.json().error?.code).not.toBe(undefined)
    expect(bad.json().ok).toBe(false)
  })
})

// --- Every registered command against a real, migrated SQLite database -----------------------

const ENTRY = (name: string): string =>
  JSON.stringify(
    fileURLToPath(new URL(`../../src/entries/${name}.ts`, import.meta.url)).replace(/\\/g, '/'),
  )

function write(root: string, rel: string, content: string): void {
  const file = join(root, ...rel.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const ENV = {
  APP_ENV: 'local',
  DB_CONNECTION: 'sqlite',
  DB_DATABASE: 'database/database.sqlite',
} as const

/** A migration-first app (like `npm create strutvane` writes) with seeders, on SQLite. */
function app(): string {
  const root = tempDir('sv-dry-run-')
  write(root, 'package.json', '{ "name": "dry-run-app", "private": true, "type": "module" }\n')
  write(root, 'strut.js', '// the app marker the CLI looks for\n')
  write(root, '.env', 'APP_ENV=local\n')
  write(
    root,
    'database/migrations/2026_01_01_000000_create_users_table.ts',
    `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('users', (t) => {
      t.id()
      t.string('name', 100)
      t.timestamps()
    }, { global: true })
  },
  down(schema) { schema.dropIfExists('users') },
})
`,
  )
  write(
    root,
    'app/models/user.ts',
    `import { Model } from ${ENTRY('database')}\nexport class User extends Model('users', { fillable: ['name'] }) {}\n`,
  )
  write(
    root,
    'database/seeders/database.seeder.ts',
    `import { defineSeeder } from ${ENTRY('database')}\nimport { User } from '../../app/models/user.ts'\nexport default defineSeeder({ async run() { await User.create({ name: 'Seeded' }) } })\n`,
  )
  return root
}

/** The CLI with the framework's database commands in place of their placeholders. */
const frameworkNames = new Set(frameworkCommands.map((c) => c.name))
const REGISTRY: readonly AnyCommand[] = [
  ...BUILTIN_COMMANDS.filter((c) => !frameworkNames.has(c.name)),
  // The framework contributes these through `strutvane.commands`; the shapes match.
  ...(frameworkCommands as readonly AnyCommand[]),
]

/**
 * How to run each command that declares `supportsDryRun: true`. A command that declares it
 * without an entry here fails the test below: add one that proves it writes nothing.
 */
const DRY_RUN_ARGS: Readonly<Record<string, readonly string[]>> = {
  'make:model': ['Widget'],
  'make:resource': ['User'],
  'make:policy': ['User'],
  'make:factory': ['User'],
  'make:seeder': ['UserSeeder'],
  'make:test': ['Widget'],
  'make:migration': ['create_widgets_table', '--seeder'],
  'make:command': ['SendReports'],
  'make:rule': ['Slug'],
  'make:observer': ['UserObserver'],
  'make:controller': ['UserController', '--resource'],
  'key:generate': ['--force'],
  'design:use': ['crisp'],
  add: ['@strutvane/search'],
  remove: ['@strutvane/search'],
  'registry:build': [],
  upgrade: [],
}

/** Fill a command's required arguments with a harmless name, so parsing reaches the guard. */
function requiredArgs(command: AnyCommand): string[] {
  const args = Object.values((command.args ?? {}) as Record<string, { required?: boolean }>)
  return args.filter((a) => a.required === true).map(() => 'Example')
}

const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

async function rowCount(root: string): Promise<number> {
  const connection = new Connection(sqliteDriver(join(root, 'database', 'database.sqlite')))
  try {
    const { rows } = await connection.run(
      trustedSql([{ kind: 'text', text: 'SELECT COUNT(*) AS n FROM "users"' }]),
    )
    return Number(rows[0]?.['n'])
  } finally {
    await connection.close()
  }
}

describe('every registered command, with --dry-run, leaves a real SQLite database untouched', () => {
  let root = ''
  let dbFile = ''

  beforeAll(async () => {
    root = app()
    dbFile = join(root, 'database', 'database.sqlite')
    const migrated = await cli(['migrate', '--seed', '--json'], {
      cwd: root,
      env: ENV,
      builtins: REGISTRY,
    })
    expect(migrated.code, migrated.stdout + migrated.stderr).toBe(0)
    expect(await rowCount(root)).toBe(1)
  }, 120_000)

  test('the destructive database commands the acceptance run caught are refused (A-02)', async () => {
    const before = sha(dbFile)
    for (const argv of [
      ['migrate:rollback', '--dry-run', '--yes'],
      ['migrate:reset', '--dry-run'],
      ['migrate:refresh', '--dry-run'],
      ['migrate:fresh', '--dry-run', '--yes'],
      ['migrate:fresh', '--dry-run', '--seed', '--force'],
      ['db:seed', '--dry-run'],
      ['migrate', '--dry-run'],
    ]) {
      const result = await cli([...argv, '--json'], { cwd: root, env: ENV, builtins: REGISTRY })
      expect(result.code, argv.join(' ')).toBe(2)
      expect(result.json().error?.code, argv.join(' ')).toBe('dry_run_unsupported')
      expect(sha(dbFile), argv.join(' ')).toBe(before)
    }
    expect(await rowCount(root)).toBe(1)
  })

  test('every command: refused before run, or a dry run that writes nothing', async () => {
    const declaring = REGISTRY.filter((c) => c.supportsDryRun === true).map((c) => c.name)
    // Every declaring command has an entry proving it, and no entry is stale.
    expect(declaring.filter((name) => DRY_RUN_ARGS[name] === undefined)).toEqual([])
    expect(Object.keys(DRY_RUN_ARGS).filter((name) => !declaring.includes(name))).toEqual([])

    const before = { db: sha(dbFile), tree: snapshotTree(root) }
    const refusedWrongly: string[] = []
    for (const command of REGISTRY) {
      if (command.placeholder === true) continue
      const supports = command.supportsDryRun === true
      const args = supports ? (DRY_RUN_ARGS[command.name] ?? []) : requiredArgs(command)
      const result = await cli([command.name, ...args, '--dry-run', '--json'], {
        cwd: root,
        env: ENV,
        builtins: REGISTRY,
      })
      const code = result.json().error?.code
      if (supports) {
        if (code === 'dry_run_unsupported') refusedWrongly.push(command.name)
      } else {
        expect(code, command.name).toBe('dry_run_unsupported')
        expect(result.code, command.name).toBe(2)
      }
      expect(sha(dbFile), `${command.name} changed the database`).toBe(before.db)
      expect(snapshotTree(root), `${command.name} wrote a file`).toEqual(before.tree)
    }
    expect(refusedWrongly).toEqual([])
    expect(await rowCount(root)).toBe(1)
  }, 300_000)

  test('a generator that supports --dry-run reports the file it would write', async () => {
    const result = await cli(['make:command', 'SendReports', '--dry-run', '--json'], {
      cwd: root,
      env: ENV,
      builtins: REGISTRY,
    })
    expect(result.code).toBe(0)
    expect(result.json().data).toMatchObject({ dryRun: true, action: 'create' })
  })
})
