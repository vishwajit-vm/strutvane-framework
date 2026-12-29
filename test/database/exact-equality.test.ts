/**
 * List constraints (`viewScope`, `indexConstraints`) compare `=` the way policy filters do
 * (ADR-0008, #85): text under a binary collation on MySQL and MariaDB, whose default collations
 * fold case and accents; unchanged on PostgreSQL and SQLite, and for every non-text column (a
 * COLLATE on a number is an error on MySQL). The engine-level proof is
 * `test/database/orm/role-map-scope.property.test.ts`.
 */
import { describe, expect, test } from 'vitest'
import type { WhereNode } from '../../src/database/sql/ast.ts'
import { compileWhere } from '../../src/database/sql/compile.ts'
import { identifier } from '../../src/database/sql/fragment.ts'
import { type Dialect, grammarFor } from '../../src/database/sql/grammar.ts'
import type { BoundField } from '../../src/query/bind.ts'
import { exactEquality } from '../../src/query/compile-sql.ts'
import { fieldKindOf } from '../../src/query/table-fields.ts'

const column = { alias: 't', column: 'title' }

function rendered(dialect: Dialect, node: WhereNode): { sql: string; params: unknown[] } {
  const where = compileWhere([node], grammarFor(dialect))
  if (where === undefined) throw new Error('no condition compiled')
  const { sql, params } = grammarFor(dialect).render(where)
  return { sql, params: [...params] }
}

const compare = (exactKind?: BoundField['kind'], value: unknown = 'a'): WhereNode => ({
  kind: 'compare',
  conjunction: 'and',
  column,
  operator: '=',
  value,
  ...(exactKind === undefined ? {} : { exactKind }),
})

describe('exact equality in list constraints', () => {
  test('text compares under a binary collation on MySQL and MariaDB', () => {
    expect(rendered('mysql', compare('string')).sql).toBe(
      '`t`.`title` COLLATE utf8mb4_0900_bin = ?',
    )
    expect(rendered('mariadb', compare('text')).sql).toBe(
      '`t`.`title` COLLATE utf8mb4_nopad_bin = ?',
    )
    expect(rendered('mysql', compare('string')).params).toEqual(['a'])
  })

  test('PostgreSQL and SQLite already compare text exactly: no change', () => {
    expect(rendered('postgres', compare('string')).sql).toBe('"t"."title" = $1')
    expect(rendered('sqlite', compare('string')).sql).toBe('"t"."title" = ?')
  })

  test('non-text kinds and plain comparisons keep the column as is', () => {
    for (const kind of ['integer', 'boolean', 'uuid', 'float'] as const)
      expect(rendered('mysql', compare(kind, 1)).sql, kind).toBe('`t`.`title` = ?')
    // Without exactKind (Builder.where, request filters) the column's collation still decides.
    expect(rendered('mysql', compare()).sql).toBe('`t`.`title` = ?')
    // A null value is IS NULL whatever the flag says.
    expect(rendered('mysql', compare('string', null)).sql).toBe('`t`.`title` IS NULL')
  })

  test('one rule for policies and constraints: the shared helper and the column kinds', () => {
    const title = grammarFor('mysql').render(
      exactEquality(identifier('title'), 'string', 'mysql'),
    ).sql
    expect(title).toBe('`title` COLLATE utf8mb4_0900_bin')
    expect(fieldKindOf({ kind: 'string' })).toBe('string')
    expect(fieldKindOf({ kind: 'slug' })).toBe('string')
    expect(fieldKindOf({ kind: 'foreignId' })).toBe('integer')
    expect(fieldKindOf({ kind: 'uuid' })).toBe('uuid')
  })
})
