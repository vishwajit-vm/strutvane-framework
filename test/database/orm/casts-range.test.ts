/**
 * The ORM refuses values a column can't hold, the same way on every engine (acceptance F-06 and
 * F-15, 2026-12-01): a decimal past its precision, and a 32-bit integer out of range. Before, SQLite
 * stored 3,000,000,000 in an `integer` and a too-large decimal failed its CHECK as a 500.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { toDatabase } from '../../../src/database/orm/casts.ts'
import { CastError } from '../../../src/database/orm/errors.ts'
import type { ColumnDef } from '../../../src/database/schema/snapshot.ts'
import { INTEGER_RANGE } from '../../../src/schema/columns.ts'

const total: ColumnDef = {
  name: 'total',
  kind: 'decimal',
  nullable: false,
  precision: 12,
  scale: 2,
}
const plain: ColumnDef = { name: 'price', kind: 'decimal', nullable: false }
const quantity: ColumnDef = { name: 'quantity', kind: 'integer', nullable: false }
const big: ColumnDef = { name: 'views', kind: 'bigInteger', nullable: false }

describe('decimal precision', () => {
  test.each([1e13, '10000000000', '-10000000000.5', '99999999999'])('%s is refused', (value) => {
    expect(() => toDatabase('orders', total, value, 'sqlite')).toThrow(CastError)
    expect(() => toDatabase('orders', total, value, 'sqlite')).toThrow(
      /more than 10 digit\(s\) before the decimal point/,
    )
  })

  test.each([
    ['9999999999.99', '9999999999.99'],
    [-9999999999.99, '-9999999999.99'],
    ['0000000001.5', '1.50'],
  ])('%s fits', (value, stored) => {
    expect(toDatabase('orders', total, value, 'postgres')).toBe(stored)
  })

  test("t.decimal()'s defaults (8, 2) apply when the column names none", () => {
    expect(toDatabase('items', plain, '999999.99', 'mysql')).toBe('999999.99')
    expect(() => toDatabase('items', plain, '1000000', 'mysql')).toThrow(CastError)
  })
})

describe('32-bit integers', () => {
  test('the edges fit, one past them is refused, on every engine', () => {
    for (const dialect of ['sqlite', 'postgres', 'mysql', 'mariadb'] as const) {
      expect(toDatabase('orders', quantity, INTEGER_RANGE.max, dialect)).toBe(INTEGER_RANGE.max)
      expect(toDatabase('orders', quantity, INTEGER_RANGE.min, dialect)).toBe(INTEGER_RANGE.min)
      expect(() => toDatabase('orders', quantity, INTEGER_RANGE.max + 1, dialect)).toThrow(
        /outside the integer range/,
      )
      expect(() => toDatabase('orders', quantity, INTEGER_RANGE.min - 1, dialect)).toThrow(
        CastError,
      )
      expect(() => toDatabase('orders', quantity, 3_000_000_000n, dialect)).toThrow(CastError)
    }
  })

  test('bigInteger keeps the wider range', () => {
    expect(toDatabase('posts', big, 3_000_000_000, 'postgres')).toBe(3_000_000_000)
  })

  test('accepted exactly when inside the range (fuzz)', () => {
    fc.assert(
      fc.property(fc.integer({ min: -(2 ** 40), max: 2 ** 40 }), (value) => {
        const inside = value >= INTEGER_RANGE.min && value <= INTEGER_RANGE.max
        if (inside) expect(toDatabase('orders', quantity, value, 'sqlite')).toBe(value)
        else expect(() => toDatabase('orders', quantity, value, 'sqlite')).toThrow(CastError)
      }),
    )
  })
})
