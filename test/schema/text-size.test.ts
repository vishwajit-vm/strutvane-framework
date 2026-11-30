/**
 * `t.mediumText()` / `t.longText()` (Laravel's): MEDIUMTEXT / LONGTEXT on MySQL and MariaDB, where
 * plain TEXT stops at 64 KiB (the database cache store needs values up to 1 MiB), and the same
 * TEXT as `t.text()` on PostgreSQL and SQLite. The size survives the snapshot, and the live-type
 * check (drift) expects what the engine reports.
 */
import { describe, expect, test } from 'vitest'
import { expectedLiveType } from '../../src/migrations/introspect.ts'
import { applyOperations } from '../../src/schema/apply.ts'
import { EMPTY_SCHEMA } from '../../src/schema/columns.ts'
import { columnType } from '../../src/schema/ddl/ddl.ts'
import { recordOperations } from '../../src/schema/migration.ts'
import { parseSchemaSnapshot, schemaSnapshot } from '../../src/schema/snapshot.ts'

const state = applyOperations(
  EMPTY_SCHEMA,
  recordOperations((schema) => {
    schema.create('blobs', (t) => {
      t.id()
      t.text('small')
      t.mediumText('medium')
      t.longText('large').nullable()
    })
  }, EMPTY_SCHEMA),
)

const column = (name: string) => {
  const found = state.tables[0]?.columns.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no column ${name}`)
  return found
}

describe('text sizes', () => {
  test('MEDIUMTEXT and LONGTEXT on MySQL and MariaDB, TEXT elsewhere', () => {
    for (const dialect of ['mysql', 'mariadb'] as const) {
      expect(columnType(column('small'), dialect)).toBe('TEXT')
      expect(columnType(column('medium'), dialect)).toBe('MEDIUMTEXT')
      expect(columnType(column('large'), dialect)).toBe('LONGTEXT')
      expect(expectedLiveType(column('medium'), dialect)).toBe('mediumtext')
    }
    for (const dialect of ['postgres', 'sqlite'] as const)
      for (const name of ['small', 'medium', 'large'])
        expect(columnType(column(name), dialect)).toBe('TEXT')
    expect(column('medium')).toMatchObject({ kind: 'text', textSize: 'medium' })
    expect(column('large')).toMatchObject({ kind: 'text', textSize: 'long', nullable: true })
  })

  test('the size survives the schema snapshot, and a bad size is refused', () => {
    const snapshot = schemaSnapshot(state)
    const parsed = parseSchemaSnapshot(JSON.parse(JSON.stringify(snapshot)))
    expect(parsed).toEqual(snapshot)
    const tampered = JSON.parse(
      JSON.stringify(snapshot).replace('"textSize":"medium"', '"textSize":"huge"'),
    ) as unknown
    expect(() => parseSchemaSnapshot(tampered)).toThrow(/textSize/)
  })
})
