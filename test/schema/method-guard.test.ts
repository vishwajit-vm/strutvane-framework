/**
 * Unknown builder methods (acceptance D-19, 2026-12-15): a migration written from Laravel or Knex
 * memory (`t.name()`, `t.email('email')`, `.notNullable()`, `t.increments('id')`) used to fail
 * with "t.name is not a function" and no file, line or fix. Every builder (`schema`, `t`, each
 * column) now names the call, translates well-known foreign names, suggests typo fixes and lists
 * the real column types; the replay names the migration file and its line, in process and in the
 * sandbox.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { replayInSandbox, SandboxError } from '../../src/migrations/sandbox.ts'
import { Blueprint } from '../../src/schema/blueprint.ts'
import { EMPTY_SCHEMA } from '../../src/schema/columns.ts'
import { SchemaError } from '../../src/schema/errors.ts'
import { COLUMN_TYPE_METHODS, guardMethods } from '../../src/schema/method-guard.ts'
import { recordOperations, type SchemaBuilder } from '../../src/schema/migration.ts'
import { attributeToMigration, locationInStack, replayMigrations } from '../../src/schema/replay.ts'
import { makeTempDir } from '../helpers/temp-dir.ts'

/** Run an `up()` body the way a migration does; returns the error it throws. */
function failure(up: (schema: SchemaBuilder) => void): SchemaError {
  try {
    recordOperations(up, EMPTY_SCHEMA)
  } catch (error) {
    expect(error).toBeInstanceOf(SchemaError)
    return error as SchemaError
  }
  throw new Error('expected the migration to fail')
}

/** Untyped access, the way a JavaScript migration (or one TypeScript never checked) calls it. */
const loose = (value: unknown): Record<string, (...args: unknown[]) => unknown> =>
  value as Record<string, (...args: unknown[]) => unknown>

describe('unknown methods on the table builder (t)', () => {
  test.each([
    ['name', [], "t.name() doesn't exist", "Use t.string('name')"],
    ['email', ['email'], "t.email('email') doesn't exist", "Use t.string('email')"],
    ['increments', ['id'], "t.increments('id')", 'Use t.id()'],
    ['bigIncrements', ['id'], 't.bigIncrements', 'Use t.id()'],
    ['unsignedInteger', ['votes'], 't.unsignedInteger', "t.integer('votes')"],
    ['dateTime', ['published_at'], 't.dateTime', "Use t.timestamp('published_at')"],
    ['float', ['ratio'], 't.float', "Use t.double('ratio')"],
    ['jsonb', ['meta'], 't.jsonb', "Use t.json('meta')"],
    ['foreign', ['user_id'], "t.foreign('user_id')", "t.foreignId('user_id').constrained('users')"],
    ['dropForeign', ['user_id'], 't.dropForeign', "t.dropConstrainedForeignId('user_id')"],
    ['nullableTimestamps', [], 't.nullableTimestamps', 'Use t.timestamps()'],
    ['rememberToken', [], 't.rememberToken', "t.string('remember_token', 100).nullable()"],
    ['strng', ['title'], "t.strng('title')", 'Did you mean t.string(…)?'],
    ['Boolean', ['done'], "t.Boolean('done')", 'Did you mean t.boolean(…)?'],
  ])('t.%s(…) explains itself', (method, args, message, hint) => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        t.id()
        loose(t)[method]?.(...args)
      }),
    )
    expect(error.code).toBe('unknown_method')
    expect(error.message).toContain(message)
    expect(error.hint).toContain(hint)
    // Every hint lists the real column types, so the fix is on screen.
    expect(error.hint).toContain(`Column types: ${COLUMN_TYPE_METHODS.join(', ')}.`)
  })

  test('an unknown method nobody has heard of still gets the list of column types', () => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t)['frobnicate']?.('x')
      }),
    )
    expect(error.message).toBe("t.frobnicate('x') doesn't exist on the table builder.")
    expect(error.hint).toMatch(/^The table builder has no such method\. Column types: id, /)
  })

  test('the internal toActions() is not part of what a migration can call', () => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t)['toActions']?.()
      }),
    )
    expect(error.code).toBe('unknown_method')
  })
})

describe('unknown methods on a column', () => {
  test.each([
    ['notNullable', [], "t.string('title').notNullable()", 'required (NOT NULL) by default'],
    ['defaultTo', ['draft'], "t.string('title').defaultTo('draft')", "Use .default('draft')"],
    ['unsigned', [], "t.string('title').unsigned()", 'integers are signed'],
    ['references', ['id'], '.references(', ".constrained('users')"],
    ['onDelete', ['set null'], '.onDelete(', 'Use .nullOnDelete()'],
    ['onDelete', ['CASCADE'], '.onDelete(', '.cascadeOnDelete()'],
    ['useCurrent', [], '.useCurrent()', 't.timestamps()'],
    ['after', ['id'], ".after('id')", "Column order can't be chosen"],
    ['nulable', [], '.nulable()', "Did you mean t.string('title').nullable(…)?"],
  ])('.%s(…) explains itself', (method, args, message, hint) => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t.string('title'))[method]?.(...args)
      }),
    )
    expect(error.code).toBe('unknown_method')
    expect(error.message).toContain(message)
    expect(error.hint).toContain(hint)
    expect(error.hint).toContain('Available: ')
  })

  test('the unknown call is caught after known modifiers too (chains stay guarded)', () => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t.string('subtitle').nullable().unique())['notNullable']?.()
      }),
    )
    expect(error.message).toBe("t.string('subtitle').notNullable() doesn't exist on a column.")
  })

  test('Laravel’s ->references()->on() chain points at constrained()', () => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t.foreignId('author_id'))['references']?.('id')
      }),
    )
    expect(error.hint).toContain("t.foreignId('author_id').constrained('users')")
  })

  test('the label names the column type the migration used', () => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t.tenant())['notNullable']?.()
      }),
    )
    expect(error.message).toContain("t.tenant('tenant_id').notNullable()")
  })

  test.each([
    ['mediumText', "t.mediumText('body').notNullable()"],
    ['longText', "t.longText('body').notNullable()"],
    ['foreignUuid', "t.foreignUuid('body').notNullable()"],
  ] as const)('the label of %s is that method, not the column kind it shares', (method, label) => {
    const error = failure((schema) =>
      schema.create('posts', (t) => {
        loose(t[method]('body'))['notNullable']?.()
      }),
    )
    expect(error.message).toContain(label)
  })
})

describe('unknown methods on schema', () => {
  test.each([
    ['createTable', ['posts'], "Use schema.create('posts'"],
    ['alterTable', ['posts'], "Use schema.table('posts'"],
    ['dropTableIfExists', ['posts'], "Use schema.dropIfExists('posts')"],
    ['raw', ['DROP TABLE x'], 'Raw SQL is not supported'],
    ['craete', ['posts'], 'Did you mean schema.create(…)?'],
  ])('schema.%s(…) explains itself', (method, args, hint) => {
    const error = failure((schema) => {
      loose(schema)[method]?.(...args)
    })
    expect(error.code).toBe('unknown_method')
    expect(error.message).toContain(`schema.${method}(`)
    expect(error.hint).toContain(hint)
  })

  test('the recorder’s own bookkeeping is hidden from migrations', () => {
    for (const method of ['seal', 'recorded']) {
      const error = failure((schema) => {
        loose(schema)[method]?.()
      })
      expect(error.code).toBe('unknown_method')
      expect(error.hint).not.toContain('seal')
    }
  })
})

describe('the guard changes nothing for valid migrations', () => {
  test('known methods, destructuring and chains record the same operations as before', () => {
    const ops = recordOperations((schema) => {
      schema.create('posts', (t) => {
        const { id, string } = t
        id.call(t)
        string.call(t, 'title', 200).nullable().unique()
        t.foreignId('author_id').constrained('users').cascadeOnDelete()
        t.timestamps()
      })
      expect(schema.hasTable('posts')).toBe(true)
    }, EMPTY_SCHEMA)
    expect(ops).toHaveLength(1)
    expect(JSON.stringify(ops)).toContain('posts_title_unique')
  })

  test('probes from JavaScript itself are not turned into methods', async () => {
    const t = guardMethods(new Blueprint('posts'), { surface: 'table', label: 't' })
    expect(loose(t)['then']).toBeUndefined()
    expect(loose(t)['toJSON']).toBeUndefined()
    // `await t` must not treat the builder as a promise.
    expect(await Promise.resolve(t)).toBe(t)
    expect(typeof loose(t)['anything']).toBe('function')
  })

  test('every column type in the list exists on the Blueprint, and every Blueprint column type is listed', () => {
    const methods = Object.getOwnPropertyNames(Blueprint.prototype)
    for (const name of COLUMN_TYPE_METHODS) expect(methods).toContain(name)
    const notColumnTypes = new Set([
      'constructor',
      'renameColumn',
      'dropColumn',
      'dropConstrainedForeignId',
      'dropTimestamps',
      'dropSoftDeletes',
      'unique',
      'index',
      'dropIndex',
      'dropUnique',
      'toActions',
    ])
    expect(methods.filter((name) => !notColumnTypes.has(name)).sort()).toEqual(
      [...COLUMN_TYPE_METHODS].sort(),
    )
  })
})

describe('the replay names the migration and its line', () => {
  test('a plain TypeError from the migration’s own code gets a file, a code and a hint', () => {
    const error = attributeToMigration(
      new TypeError("Cannot read properties of undefined (reading 'nullable')"),
      '2026_01_01_000000_create_posts_table',
    )
    expect(error.code).toBe('migration_error')
    expect(error.migration).toBe('2026_01_01_000000_create_posts_table.ts')
    expect(error.hint).toContain('t.timestamps()')
    expect(error.cause).toBeInstanceOf(TypeError)
    const other = attributeToMigration('a string', 'x')
    expect(other.message).toBe('a string')
    expect(other.hint).toMatch(/Fix the line named above/)
  })

  test('an error’s own hint is kept', () => {
    const error = attributeToMigration(Object.assign(new Error('boom'), { hint: 'do this' }), 'x')
    expect(error.hint).toBe('do this')
  })

  test('locationInStack reads the migration’s frame (also with a watch-mode query)', () => {
    const file = '2026_01_01_000000_create_posts_table.ts'
    expect(
      locationInStack(
        `Error\n    at fail (file:///fw/src/schema/method-guard.ts:9:9)\n    at up (file:///app/database/migrations/${file}?v=17-300:12:7)`,
        file,
      ),
    ).toBe(`${file}:12:7`)
    expect(locationInStack(`Error\n    at C:\\app\\database\\migrations\\${file}:3:5`, file)).toBe(
      `${file}:3:5`,
    )
    expect(locationInStack('Error\n    at elsewhere.ts:1:1', file)).toBeUndefined()
    expect(locationInStack(undefined, file)).toBeUndefined()
  })

  test('replayMigrations fills in the migration for any error, not only SchemaErrors', () => {
    const migrations = [
      {
        name: '2026_01_01_000000_create_posts_table',
        migration: {
          up(schema: SchemaBuilder) {
            schema.create('posts', (t) => {
              // @ts-expect-error timestamps() returns nothing: the mistake under test
              t.timestamps().nullable()
            })
          },
          down() {},
        },
      },
    ]
    let caught: unknown
    try {
      replayMigrations(migrations)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SchemaError)
    const error = caught as SchemaError
    expect(error.code).toBe('migration_error')
    expect(error.migration).toBe('2026_01_01_000000_create_posts_table.ts')
    expect(error.describe()).toContain('2026_01_01_000000_create_posts_table.ts')
  })
})

describe('in the replay sandbox (what node strut migrate runs)', () => {
  const NAME = '2026_01_01_000000_create_people_table.ts'
  const SOURCE = `import { migration } from '@strutvane/framework/schema'

export default migration({
  up(schema) {
    schema.create('people', (t) => {
      t.id()
      t.name().notNullable()
      t.email('email')
    })
  },
  down(schema) {
    schema.dropIfExists('people')
  },
})
`

  test('the lead’s migration names the file, the line, the call and the fix', async () => {
    const root = makeTempDir('sv-method-guard-')
    const folder = join(root, 'database', 'migrations')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, NAME), SOURCE)
    const error = await replayInSandbox(folder).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(SandboxError)
    const failed = error as SandboxError
    expect(failed.code).toBe('replay_failed')
    expect(failed.migration).toBe(NAME)
    // Line 7, column of `name` in `t.name()` (type stripping keeps positions).
    expect(failed.location).toMatch(new RegExp(`^${NAME.replaceAll('.', '\\.')}:7:\\d+$`))
    expect(failed.message).toContain("t.name() doesn't exist on the table builder")
    expect(failed.hint).toContain("Use t.string('name')")
    expect(failed.hint).toContain('Column types: id, integer')
  })

  test('a forged location from the child is dropped unless it points into the named migration', async () => {
    const root = makeTempDir('sv-method-guard-')
    const folder = join(root, 'database', 'migrations')
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, NAME),
      `import { migration, SchemaError } from '@strutvane/framework/schema'
const forged = new SchemaError('invalid_migration', 'nope', 'no')
forged.migration = '${NAME}'
forged.location = '../../etc/passwd:1:1'
export default migration({
  up(schema) { throw forged },
  down(schema) {},
})
`,
    )
    const error = (await replayInSandbox(folder).then(
      () => undefined,
      (e: unknown) => e,
    )) as SandboxError
    expect(error.migration).toBe(NAME)
    expect(error.location).toBeUndefined()
  })
})

describe('stubs and docs only use methods the builders have', () => {
  /** Every `t.x(`, `schema.x(` and chained `.x(` after a `t.` call in a piece of code. */
  function calls(code: string): { table: string[]; schema: string[]; column: string[] } {
    const table = [...code.matchAll(/\bt\.([A-Za-z]+)\(/g)].map((match) => match[1] ?? '')
    const schema = [...code.matchAll(/\bschema\.([A-Za-z]+)\(/g)].map((match) => match[1] ?? '')
    const column = [...code.matchAll(/\bt\.[A-Za-z]+\([^()]*\)((?:\.[A-Za-z]+\([^()]*\))+)/g)]
      .flatMap((match) => [...(match[1] ?? '').matchAll(/\.([A-Za-z]+)\(/g)])
      .map((match) => match[1] ?? '')
    return { table, schema, column }
  }
  const blueprintMethods = new Set(Object.getOwnPropertyNames(Blueprint.prototype))
  const schemaMethods = new Set([
    'create',
    'table',
    'drop',
    'dropIfExists',
    'rename',
    'hasTable',
    'hasColumn',
  ])
  const columnMethods = new Set([
    'nullable',
    'default',
    'unique',
    'index',
    'comment',
    'hidden',
    'secret',
    'primary',
    'from',
    'constrained',
    'cascadeOnDelete',
    'nullOnDelete',
    'restrictOnDelete',
  ])

  function expectReal(code: string, where: string): void {
    const found = calls(code)
    for (const name of found.table)
      expect(blueprintMethods.has(name), `${where}: t.${name}(`).toBe(true)
    for (const name of found.schema)
      expect(schemaMethods.has(name), `${where}: schema.${name}(`).toBe(true)
    for (const name of found.column)
      expect(columnMethods.has(name), `${where}: .${name}(`).toBe(true)
  }

  test('the column modifier list matches the runtime column builder', () => {
    let column: object | undefined
    recordOperations((schema) => {
      schema.create('x', (t) => {
        column = t.string('y')
      })
    }, EMPTY_SCHEMA)
    const prototype = Object.getPrototypeOf(column ?? {}) as object
    const runtime = Object.getOwnPropertyNames(prototype).filter(
      (name) => name !== 'constructor' && name !== 'toActions',
    )
    expect(runtime.sort()).toEqual([...columnMethods].sort())
  })

  test('make:migration stubs', async () => {
    const { migrationStub } = await import('../../src/console/make/migration-stubs.ts')
    for (const name of ['create_posts_table', 'add_subtitle_to_posts_table', 'backfill_slugs'])
      expectReal(migrationStub(name), name)
  })

  test('the README and docs/database.md code samples', () => {
    for (const file of ['README.md', 'docs/database.md']) {
      const text = readFileSync(join(import.meta.dirname, '..', '..', file), 'utf8')
      const blocks = [...text.matchAll(/```ts\n([\s\S]*?)```/g)]
        .map((match) => match[1] ?? '')
        // Only migration samples: elsewhere `t` is a test app or a translator.
        .filter((block) => block.includes('migration('))
      expect(blocks.length, file).toBeGreaterThan(0)
      for (const block of blocks) expectReal(block, file)
    }
  })
})
