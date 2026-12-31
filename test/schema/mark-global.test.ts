/**
 * `schema.table(name, fn, { global: true })` (RFC-0027 §10 Q4, 0.6): mark an existing table as
 * shared reference data without rolling back its create migration.
 *
 * - the flag lands in the replayed state (and so in `.strutvane/schema.json` and the ORM's
 *   tenant mode), set before the blueprint runs;
 * - a table with a tenant column, existing or added in the same call, is refused like
 *   `schema.create(…, { global: true })`, and a global table can't gain one later;
 * - only `{ global: true }` exists: `global: false`, `internal`, unknown keys and non-objects are
 *   refused, never ignored (a table can't be unmarked in place);
 * - it compiles to no SQL on any engine (a global table has no tenant column, so no RLS policy
 *   to add or drop), next to the SQL of any columns added in the same call;
 * - operations coming back from the replay sandbox carry the flag through `parseOperations`,
 *   which refuses anything else in `options`.
 *
 * The end-to-end run on SQLite (teams `migrate`, rollback, `migrate:fresh`) is in
 * `test/runtime/tenancy-check.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import { applyOperations } from '../../src/schema/apply.ts'
import { EMPTY_SCHEMA, findTable, type SchemaState } from '../../src/schema/columns.ts'
import { compileOperations } from '../../src/schema/ddl/ddl.ts'
import type { Dialect } from '../../src/schema/ddl/dialect.ts'
import { SchemaError } from '../../src/schema/errors.ts'
import { recordOperations, type SchemaBuilder } from '../../src/schema/migration.ts'
import type { AlterTableOptions } from '../../src/schema/operations.ts'
import { parseOperations } from '../../src/schema/snapshot.ts'

function run(state: SchemaState, up: (schema: SchemaBuilder) => void): SchemaState {
  return applyOperations(state, recordOperations(up, state))
}

function failure(state: SchemaState, up: (schema: SchemaBuilder) => void): SchemaError {
  try {
    run(state, up)
  } catch (error) {
    if (error instanceof SchemaError) return error
    throw error
  }
  throw new Error('Expected a SchemaError')
}

const base = run(EMPTY_SCHEMA, (schema) => {
  schema.create('countries', (t) => {
    t.id()
    t.string('code', 2)
  })
  schema.create('projects', (t) => {
    t.id()
    t.tenant()
    t.string('name')
  })
})

const DIALECTS: readonly Dialect[] = ['sqlite', 'postgres', 'mysql', 'mariadb']

describe('schema.table(name, fn, { global: true })', () => {
  test('marks an existing table global, and records the option', () => {
    const ops = recordOperations(
      (schema) => schema.table('countries', () => {}, { global: true }),
      base,
    )
    expect(ops).toEqual([
      { type: 'alterTable', table: 'countries', actions: [], options: { global: true } },
    ])
    const after = applyOperations(base, ops)
    expect(findTable(after, 'countries')?.global).toBe(true)
    // The state before is never changed (callers keep every intermediate state).
    expect(findTable(base, 'countries')?.global).toBeUndefined()
  })

  test('marking an already global table again changes nothing', () => {
    const once = run(base, (schema) => schema.table('countries', () => {}, { global: true }))
    const twice = run(once, (schema) => schema.table('countries', () => {}, { global: true }))
    expect(twice).toEqual(once)
  })

  test('columns can be added in the same call; the table is global afterwards', () => {
    const after = run(base, (schema) =>
      schema.table('countries', (t) => void t.string('name').nullable(), { global: true }),
    )
    const countries = findTable(after, 'countries')
    expect(countries?.global).toBe(true)
    expect(countries?.columns.map((column) => column.name)).toContain('name')
  })

  test('without options, schema.table records no options (unchanged operations and checksums)', () => {
    const ops = recordOperations((schema) => schema.table('countries', () => {}), base)
    expect(ops[0]).not.toHaveProperty('options')
  })

  test('a table with a tenant column is refused, like schema.create', () => {
    const error = failure(base, (schema) => schema.table('projects', () => {}, { global: true }))
    expect(error.code).toBe('invalid_tenancy')
    expect(error.message).toContain('"projects" is marked { global: true }')
  })

  test('adding a tenant column in the same call is refused', () => {
    expect(
      failure(base, (schema) => schema.table('countries', (t) => void t.tenant(), { global: true }))
        .code,
    ).toBe('invalid_tenancy')
  })

  test('a table marked global can never gain a tenant column later', () => {
    const marked = run(base, (schema) => schema.table('countries', () => {}, { global: true }))
    expect(
      failure(marked, (schema) => schema.table('countries', (t) => void t.tenant())).code,
    ).toBe('invalid_tenancy')
  })

  test('the apply step refuses the tenant column too (operations from outside the recorder)', () => {
    expect(() =>
      applyOperations(base, [
        { type: 'alterTable', table: 'projects', actions: [], options: { global: true } },
      ]),
    ).toThrow(/is marked \{ global: true \} but has a tenant column/)
  })

  test('an unknown table is refused', () => {
    expect(failure(base, (schema) => schema.table('nope', () => {}, { global: true })).code).toBe(
      'unknown_table',
    )
  })

  test.each([
    ['global: false (no unmarking in place)', { global: false }, 'never unmarked in place'],
    ['internal', { internal: true }, 'given when the table is created'],
    ['an unknown key', { shared: true }, 'unknown option "shared"'],
    ['a string', 'global', 'must be an object'],
  ])('refuses %s', (_name, options, text) => {
    const error = failure(base, (schema) =>
      schema.table('countries', () => {}, options as unknown as AlterTableOptions),
    )
    expect(error.code).toBe('invalid_migration')
    expect(`${error.message} ${error.hint}`).toContain(text)
  })

  test.each(DIALECTS)('compiles to no SQL on %s, next to the SQL of added columns', (dialect) => {
    const mark = recordOperations(
      (schema) => schema.table('countries', () => {}, { global: true }),
      base,
    )
    expect(compileOperations(base, mark, dialect)).toEqual([])
    const withColumn = recordOperations(
      (schema) =>
        schema.table('countries', (t) => void t.string('name').nullable(), { global: true }),
      base,
    )
    const plain = recordOperations(
      (schema) => schema.table('countries', (t) => void t.string('name').nullable()),
      base,
    )
    expect(compileOperations(base, withColumn, dialect)).toEqual(
      compileOperations(base, plain, dialect),
    )
  })

  test('the sandbox answer keeps the flag and refuses anything else in options', () => {
    const ops = recordOperations(
      (schema) => schema.table('countries', () => {}, { global: true }),
      base,
    )
    expect(parseOperations(JSON.parse(JSON.stringify(ops)), 'm')).toEqual(ops)
    const plain = parseOperations([{ type: 'alterTable', table: 'countries', actions: [] }], 'm')
    expect(plain[0]).not.toHaveProperty('options')
    for (const options of [{ global: false }, { internal: true }, { global: true, extra: 1 }, 'x'])
      expect(() =>
        parseOperations([{ type: 'alterTable', table: 'countries', actions: [], options }], 'm'),
      ).toThrow(SchemaError)
  })
})
