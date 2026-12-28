/**
 * `filter-scope.ts`: the one place a `QueryFilter` (provider filters, `resource.beforeQuery`)
 * and v2 list conditions (`Constraint`) are translated, plus the in-memory check of a record
 * against conditions. The role-map tests (`role-map-policy.test.ts`) cover `scopeFromFilter` and
 * `asType` through their old import path; this file covers the rest exhaustively:
 *
 * - conditions → filter is exact (every shape, frozen) and survives the way back for described
 *   columns;
 * - `withoutKnown` is exact under "the known filter holds" for every filter shape (property);
 * - `matchesConstraints` agrees with the conditions' meaning, converts like `scopeFromFilter`,
 *   and fails closed on undescribed columns, unconvertible values and empty `anyOf`;
 * - end to end: a row `matchesConstraints(scopeFromFilter(f))` admits is a row `f` admits
 *   (property), so the in-memory check never widens the filter.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import type { Actor } from '../../src/contracts/actor.ts'
import type { QueryFilter } from '../../src/contracts/query-filter.ts'
import type { ResourceDescription } from '../../src/contracts/resource-catalog.ts'
import {
  asType,
  constraintsOfScope,
  filterOfConstraints,
  matchesConstraints,
  NO_ROWS,
  scopeFromFilter,
  withoutKnown,
} from '../../src/http/app/filter-scope.ts'
import type { Constraint, ResourceValue } from '../../src/http/app/resource-model.ts'
import * as roleMap from '../../src/http/app/role-map-policy.ts'

const TEAM = '0193a0b2-0000-7000-8000-00000000000a'
const TICKETS: ResourceDescription = {
  type: 'ticket',
  table: 'tickets',
  tenantColumn: 'tenant_id',
  ownerColumn: 'owner_id',
  columns: [
    { name: 'id', type: 'integer' },
    { name: 'tenant_id', type: 'uuid' },
    { name: 'owner_id', type: 'integer' },
    { name: 'title', type: 'text' },
    { name: 'open', type: 'boolean' },
    { name: 'score', type: 'float' },
  ],
}
const MEMBER = { id: '7', type: 'user', roles: ['member'], tenantId: TEAM, attrs: {} } as Actor

describe('the translation has one home', () => {
  test('role-map-policy re-exports the same functions (no second copy)', () => {
    expect(roleMap.scopeFromFilter).toBe(scopeFromFilter)
    expect(roleMap.asType).toBe(asType)
  })
})

describe('constraintsOfScope', () => {
  test('true is no condition, false is one no row meets, a list stays', () => {
    expect(constraintsOfScope(true)).toEqual([])
    expect(constraintsOfScope(false)).toEqual([NO_ROWS])
    const list: readonly Constraint[] = [{ column: 'owner_id', equals: 7 }]
    expect(constraintsOfScope(list)).toBe(list)
    expect(Object.isFrozen(NO_ROWS)).toBe(true)
  })
})

describe('filterOfConstraints: exact', () => {
  test('every shape', () => {
    expect(filterOfConstraints([])).toEqual({ op: 'true' })
    expect(filterOfConstraints([NO_ROWS])).toEqual({
      op: 'and',
      filters: [{ op: 'or', filters: [] }],
    })
    expect(
      filterOfConstraints([
        { column: 'owner_id', equals: 7 },
        { column: 'title', equals: null },
        {
          anyOf: [{ column: 'open', equals: true }, { anyOf: [{ column: 'score', equals: 1.5 }] }],
        },
      ]),
    ).toEqual({
      op: 'and',
      filters: [
        { op: 'eq', field: 'owner_id', value: 7 },
        { op: 'isNull', field: 'title' },
        {
          op: 'or',
          filters: [
            { op: 'eq', field: 'open', value: true },
            { op: 'or', filters: [{ op: 'eq', field: 'score', value: 1.5 }] },
          ],
        },
      ],
    })
  })

  test('frozen all the way down, so one handler cannot change what the next one sees', () => {
    const filter = filterOfConstraints([{ anyOf: [{ column: 'owner_id', equals: 7 }] }])
    expect(Object.isFrozen(filter)).toBe(true)
    if (filter.op !== 'and') throw new Error('expected and')
    expect(Object.isFrozen(filter.filters)).toBe(true)
    const inner = filter.filters[0]
    expect(Object.isFrozen(inner)).toBe(true)
    if (inner?.op !== 'or') throw new Error('expected or')
    expect(Object.isFrozen(inner.filters[0])).toBe(true)
    expect(Object.isFrozen(filterOfConstraints([]))).toBe(true)
  })

  test('the way back gives the same conditions for described columns', () => {
    const conditions: readonly Constraint[] = [
      { column: 'owner_id', equals: 7 },
      {
        anyOf: [
          { column: 'title', equals: 'a' },
          { column: 'open', equals: false },
        ],
      },
    ]
    expect(scopeFromFilter(filterOfConstraints(conditions), TICKETS, MEMBER)).toEqual(conditions)
    expect(scopeFromFilter(filterOfConstraints([]), TICKETS, MEMBER)).toBe(true)
    expect(scopeFromFilter(filterOfConstraints([NO_ROWS]), TICKETS, MEMBER)).toBe(false)
  })
})

/** The rows and evaluator the properties below use (the filter evaluated in JavaScript). */
type Row = { owner_id: number; title: string | null; open: boolean }
const rowArb = fc.record({
  owner_id: fc.constantFrom(1, 7, 9),
  title: fc.constantFrom('a', 'b', null),
  open: fc.boolean(),
})
const field = (r: Row, name: string): unknown =>
  name === 'ownerId' ? r.owner_id : (r as Record<string, unknown>)[name]
function holds(f: QueryFilter, r: Row): boolean {
  switch (f.op) {
    case 'true':
      return true
    case 'false':
      return false
    case 'and':
      return f.filters.every((part) => holds(part, r))
    case 'or':
      return f.filters.some((part) => holds(part, r))
    case 'not':
      return !holds(f.filter, r)
    case 'eq': {
      const value = typeof f.value === 'object' ? Number(MEMBER.id) : f.value
      const v = field(r, f.field)
      return v !== null && v === value
    }
    case 'ne': {
      const v = field(r, f.field)
      return !(v !== null && v === f.value)
    }
    case 'in': {
      const v = field(r, f.field)
      return v !== null && f.values.includes(v as never)
    }
    case 'isNull':
      return field(r, f.field) === null
    default:
      return false
  }
}
const leafArb: fc.Arbitrary<QueryFilter> = fc.constantFrom<QueryFilter>(
  { op: 'true' },
  { op: 'false' },
  { op: 'eq', field: 'ownerId', value: { $actor: 'id' } },
  { op: 'eq', field: 'owner_id', value: 9 },
  { op: 'eq', field: 'title', value: 'a' },
  { op: 'eq', field: 'open', value: true },
  { op: 'ne', field: 'title', value: 'a' },
  { op: 'in', field: 'owner_id', values: [1, 9] },
  { op: 'isNull', field: 'title' },
)
function treeArb(leaf: fc.Arbitrary<QueryFilter>): fc.Arbitrary<QueryFilter> {
  return fc.letrec<{ node: QueryFilter }>((tie) => ({
    node: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      leaf,
      fc.record({
        op: fc.constant('and' as const),
        filters: fc.array(tie('node'), { maxLength: 3 }),
      }),
      fc.record({
        op: fc.constant('or' as const),
        filters: fc.array(tie('node'), { maxLength: 3 }),
      }),
      fc.record({ op: fc.constant('not' as const), filter: tie('node') }),
    ),
  })).node
}

describe('withoutKnown: exact when the known filter is ANDed back', () => {
  const known: QueryFilter = { op: 'eq', field: 'open', value: true }

  test('replaces the known node by identity only, at any depth, and leaves others alone', () => {
    const lookalike: QueryFilter = { op: 'eq', field: 'open', value: true }
    const mine: QueryFilter = { op: 'eq', field: 'title', value: 'a' }
    expect(withoutKnown(known, known)).toEqual({ op: 'true' })
    expect(withoutKnown(lookalike, known)).toBe(lookalike)
    expect(withoutKnown({ op: 'and', filters: [known, mine] }, known)).toEqual({
      op: 'and',
      filters: [{ op: 'true' }, mine],
    })
    expect(withoutKnown({ op: 'not', filter: { op: 'or', filters: [known] } }, known)).toEqual({
      op: 'not',
      filter: { op: 'or', filters: [{ op: 'true' }] },
    })
    // Leaves are returned as they are (no copy).
    expect(withoutKnown(mine, known)).toBe(mine)
  })

  test('property: known AND f is known AND withoutKnown(f, known), for every shape of f', () => {
    fc.assert(
      fc.property(treeArb(fc.oneof(leafArb, fc.constant(known))), rowArb, (f, r) => {
        const original = holds(known, r) && holds(f, r)
        const replaced = holds(known, r) && holds(withoutKnown(f, known), r)
        expect(replaced).toBe(original)
      }),
      { numRuns: 600 },
    )
  })
})

describe('matchesConstraints: the conditions on one record', () => {
  test('equals, anyOf and lists, with values converted to the column type', () => {
    const row = { id: 3, owner_id: '7', title: 'a', open: 1, score: '1.5', tenant_id: TEAM }
    expect(matchesConstraints(row, [], TICKETS)).toBe(true)
    expect(matchesConstraints(row, [{ column: 'owner_id', equals: 7 }], TICKETS)).toBe(true)
    // An integer column holds 7: the text '7' a provider may send compares as 7, like SQL.
    expect(
      matchesConstraints({ owner_id: 7 }, [{ column: 'owner_id', equals: '7' }], TICKETS),
    ).toBe(true)
    expect(matchesConstraints({ owner_id: 7n }, [{ column: 'owner_id', equals: 7 }], TICKETS)).toBe(
      true,
    )
    expect(matchesConstraints(row, [{ column: 'open', equals: true }], TICKETS)).toBe(true)
    expect(matchesConstraints(row, [{ column: 'score', equals: 1.5 }], TICKETS)).toBe(true)
    expect(matchesConstraints(row, [{ column: 'tenant_id', equals: TEAM }], TICKETS)).toBe(true)
    expect(
      matchesConstraints(
        row,
        [
          { column: 'owner_id', equals: 7 },
          { column: 'title', equals: 'b' },
        ],
        TICKETS,
      ),
    ).toBe(false)
    expect(
      matchesConstraints(
        row,
        [
          {
            anyOf: [
              { column: 'title', equals: 'b' },
              { column: 'owner_id', equals: 7 },
            ],
          },
        ],
        TICKETS,
      ),
    ).toBe(true)
    expect(matchesConstraints({ title: null }, [{ column: 'title', equals: null }], TICKETS)).toBe(
      true,
    )
    expect(matchesConstraints({ title: 'x' }, [{ column: 'title', equals: null }], TICKETS)).toBe(
      false,
    )
  })

  test('fails closed: undescribed columns, unconvertible values, empty anyOf, non-objects', () => {
    const row = { owner_id: 7, title: 'a', secret: 'x', created_at: '2026-01-01', open: 'yes' }
    const never: readonly (readonly Constraint[])[] = [
      [NO_ROWS],
      [{ column: 'secret', equals: 'x' }],
      [{ column: 'created_at', equals: '2026-01-01' }],
      [{ column: 'open', equals: true }],
      [{ column: 'owner_id', equals: '' }],
      [{ column: 'owner_id', equals: ' 7 ' }],
      [{ column: 'missing_column', equals: 7 }],
      [{ column: 'tenant_id', equals: 'not-a-uuid' }],
      // A value the record doesn't have (not loaded) never matches, even against null-ish values.
      [{ column: 'score', equals: 0 }],
    ]
    for (const constraints of never)
      expect(matchesConstraints(row, constraints, TICKETS), JSON.stringify(constraints)).toBe(false)
    expect(matchesConstraints(null, [{ column: 'owner_id', equals: 7 }], TICKETS)).toBe(false)
    expect(matchesConstraints('row', [{ column: 'owner_id', equals: 7 }], TICKETS)).toBe(false)
    // A record with no conditions is always in scope, whatever it is.
    expect(matchesConstraints(null, [], TICKETS)).toBe(true)
    // An integer past 2^53 can't be compared exactly: no match.
    expect(
      matchesConstraints(
        { owner_id: 9007199254740993n },
        [{ column: 'owner_id', equals: 1 }],
        TICKETS,
      ),
    ).toBe(false)
  })

  test('reads own properties of class instances (model records), not only plain objects', () => {
    class Ticket {
      owner_id = 7
      get title(): string {
        return 'a'
      }
    }
    expect(
      matchesConstraints(
        new Ticket(),
        [
          { column: 'owner_id', equals: 7 },
          { column: 'title', equals: 'a' },
        ],
        TICKETS,
      ),
    ).toBe(true)
  })

  test('property: a row the translated conditions admit is a row the filter admits', () => {
    fc.assert(
      fc.property(treeArb(leafArb), fc.array(rowArb, { maxLength: 8 }), (f, rows) => {
        const constraints = constraintsOfScope(scopeFromFilter(f, TICKETS, MEMBER))
        for (const r of rows)
          if (matchesConstraints(r, constraints, TICKETS)) expect(holds(f, r)).toBe(true)
      }),
      { numRuns: 600 },
    )
  })

  test('property: matchesConstraints is the meaning of the conditions (SQL twin)', () => {
    const conditionArb: fc.Arbitrary<Constraint> = fc.letrec<{ c: Constraint }>((tie) => ({
      c: fc.oneof(
        { depthSize: 'small' },
        fc.record({
          column: fc.constantFrom('owner_id', 'title', 'open'),
          equals: fc.constantFrom<ResourceValue>(1, 7, 'a', 'b', true, false, null),
        }),
        fc.record({ anyOf: fc.array(tie('c'), { maxLength: 3 }) }),
      ),
    })).c
    const meaning = (c: Constraint, r: Row): boolean => {
      if ('anyOf' in c) return c.anyOf.some((m) => meaning(m, r))
      const v = (r as Record<string, unknown>)[c.column]
      if (c.equals === null) return v === null
      const type = TICKETS.columns.find((col) => col.name === c.column)?.type ?? 'text'
      const wanted = asType(c.equals, type)
      return v !== null && wanted !== undefined && asType(v, type) === wanted
    }
    fc.assert(
      fc.property(fc.array(conditionArb, { maxLength: 4 }), rowArb, (cs, r) => {
        expect(matchesConstraints(r, cs, TICKETS)).toBe(cs.every((c) => meaning(c, r)))
      }),
      { numRuns: 600 },
    )
  })
})
