/**
 * The pieces of the generated resources' role-map policy (`role-map-policy.ts`, acceptance B-02)
 * that must fail closed on their own: a provider's row filter turned into list conditions
 * (narrowed, never widened), values converted strictly, actors normalised, and a policy that
 * without a provider lets only admins in. The HTTP proof on real engines is
 * `test/database/orm/role-map-policy.test.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { allows } from '../../src/auth/gate.ts'
import type { Actor } from '../../src/contracts/actor.ts'
import type { PermissionProvider } from '../../src/contracts/permission.ts'
import type { QueryFilter } from '../../src/contracts/query-filter.ts'
import type { ResourceDescription } from '../../src/contracts/resource-catalog.ts'
import { registeredSchema, registerSchema } from '../../src/database/schema/registry.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import {
  ambiguousResourceTypes,
  createResourceCatalog,
  describeTable,
} from '../../src/http/app/resource-catalog.ts'
import {
  actorOf,
  asType,
  roleMapPolicy,
  scopeFromFilter,
} from '../../src/http/app/role-map-policy.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { schemaSnapshot } from '../../src/schema/snapshot.ts'

const ROOT = join(import.meta.dirname, '..', '..')

/** order_items and tickets, plus people/persons: two tables with one resource name. */
const MIGRATION = `import { migration } from '${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'
export default migration({
  up(schema) {
    schema.create('order_items', (t) => { t.id(); t.string('sku') })
    schema.create('tickets', (t) => { t.id(); t.string('title') })
    schema.create('people', (t) => { t.id(); t.string('name') })
    schema.create('persons', (t) => { t.id(); t.string('name') })
  },
  down(schema) {
    for (const table of ['persons', 'people', 'tickets', 'order_items']) schema.drop(table)
  },
})
`

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), 'strut-role-map-'))
  try {
    writeFileSync(join(folder, '2026_12_20_000000_create_tables.ts'), MIGRATION)
    const replay = await replayMigrations(await loadMigrations(discoverMigrations(folder)))
    registerSchema(schemaSnapshot(replay.state))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
})
afterAll(() => {
  registerSchema({ version: 1, tables: {} })
})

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
  ],
}
const TEAM = '0193a0b2-0000-7000-8000-00000000000a'
const MEMBER = { id: '7', type: 'user', roles: ['member'], tenantId: TEAM, attrs: {} } as Actor

describe('scopeFromFilter: list conditions, never wider than the filter', () => {
  test('true, false, equality on a column or an alias, with actor values', () => {
    expect(scopeFromFilter({ op: 'true' }, TICKETS, MEMBER)).toBe(true)
    expect(scopeFromFilter({ op: 'false' }, TICKETS, MEMBER)).toBe(false)
    expect(
      scopeFromFilter({ op: 'eq', field: 'ownerId', value: { $actor: 'id' } }, TICKETS, MEMBER),
    ).toEqual([{ column: 'owner_id', equals: 7 }])
    expect(
      scopeFromFilter(
        { op: 'eq', field: 'tenantId', value: { $actor: 'tenantId' } },
        TICKETS,
        MEMBER,
      ),
    ).toEqual([{ column: 'tenant_id', equals: TEAM }])
    expect(scopeFromFilter({ op: 'eq', field: 'open', value: true }, TICKETS, MEMBER)).toEqual([
      { column: 'open', equals: true },
    ])
  })

  test('and joins, or becomes anyOf, empty and/or keep their meaning', () => {
    const own = { op: 'eq', field: 'ownerId', value: { $actor: 'id' } } as const
    const open = { op: 'eq', field: 'open', value: true } as const
    expect(scopeFromFilter({ op: 'and', filters: [own, open] }, TICKETS, MEMBER)).toEqual([
      { column: 'owner_id', equals: 7 },
      { column: 'open', equals: true },
    ])
    expect(scopeFromFilter({ op: 'or', filters: [own, open] }, TICKETS, MEMBER)).toEqual([
      {
        anyOf: [
          { column: 'owner_id', equals: 7 },
          { column: 'open', equals: true },
        ],
      },
    ])
    expect(scopeFromFilter({ op: 'and', filters: [] }, TICKETS, MEMBER)).toBe(true)
    expect(scopeFromFilter({ op: 'or', filters: [] }, TICKETS, MEMBER)).toBe(false)
    expect(scopeFromFilter({ op: 'or', filters: [own, { op: 'true' }] }, TICKETS, MEMBER)).toBe(
      true,
    )
  })

  test('anything it cannot say exactly matches nothing (fail closed)', () => {
    const cases: QueryFilter[] = [
      { op: 'not', filter: { op: 'eq', field: 'open', value: true } },
      { op: 'ne', field: 'title', value: 'x' },
      { op: 'in', field: 'owner_id', values: [1, 2] },
      { op: 'isNull', field: 'title' },
      { op: 'contains', field: 'title', value: 'x' },
      // Unknown columns, columns outside the description (dates, JSON), and aliases it lacks.
      { op: 'eq', field: 'secret', value: 'x' },
      { op: 'eq', field: 'created_at', value: '2026-01-01' },
      // Actor values the actor does not have.
      { op: 'eq', field: 'title', value: { $actor: 'attrs.region' } },
      // Values the column can't hold exactly.
      { op: 'eq', field: 'owner_id', value: '' },
      { op: 'eq', field: 'owner_id', value: ' 7 ' },
      { op: 'eq', field: 'owner_id', value: '9007199254740993' },
      { op: 'eq', field: 'tenant_id', value: 'not-a-uuid' },
      { op: 'eq', field: 'open', value: 'true' },
    ]
    for (const filter of cases)
      expect(scopeFromFilter(filter, TICKETS, MEMBER), JSON.stringify(filter)).toBe(false)
    // An anonymous actor has no id: an own-rows filter lists nothing.
    expect(
      scopeFromFilter({ op: 'eq', field: 'ownerId', value: { $actor: 'id' } }, TICKETS, null),
    ).toBe(false)
    const noOwner: ResourceDescription = { ...TICKETS, ownerColumn: undefined } as never
    expect(
      scopeFromFilter({ op: 'eq', field: 'ownerId', value: { $actor: 'id' } }, noOwner, MEMBER),
    ).toBe(false)
  })

  test('inside and/or, an unsupported part narrows: and → nothing, or → that branch dropped', () => {
    const own = { op: 'eq', field: 'ownerId', value: { $actor: 'id' } } as const
    const unsupported = { op: 'in', field: 'title', values: ['a'] } as const
    expect(scopeFromFilter({ op: 'and', filters: [own, unsupported] }, TICKETS, MEMBER)).toBe(false)
    expect(scopeFromFilter({ op: 'or', filters: [own, unsupported] }, TICKETS, MEMBER)).toEqual([
      { column: 'owner_id', equals: 7 },
    ])
    // An alternative made of several conditions can't be one anyOf member: dropped, not widened.
    const both = { op: 'and', filters: [own, { op: 'eq', field: 'open', value: true }] } as const
    expect(
      scopeFromFilter(
        { op: 'or', filters: [both, { op: 'eq', field: 'title', value: 'x' }] },
        TICKETS,
        MEMBER,
      ),
    ).toEqual([{ column: 'title', equals: 'x' }])
  })

  test('property: every row the conditions admit is a row the filter admits', () => {
    // Rows and filters over the described columns; the filter evaluated in JavaScript is the
    // truth, the conditions may only admit a subset of it.
    const row = fc.record({
      owner_id: fc.constantFrom(1, 7, 9),
      title: fc.constantFrom('a', 'b'),
      open: fc.boolean(),
    })
    const leaf: fc.Arbitrary<QueryFilter> = fc.oneof(
      fc.constantFrom<QueryFilter>(
        { op: 'true' },
        { op: 'false' },
        { op: 'eq', field: 'ownerId', value: { $actor: 'id' } },
        { op: 'eq', field: 'owner_id', value: 9 },
        { op: 'eq', field: 'title', value: 'a' },
        { op: 'eq', field: 'open', value: true },
        { op: 'ne', field: 'title', value: 'a' },
        { op: 'in', field: 'owner_id', values: [1, 9] },
      ),
    )
    const filter: fc.Arbitrary<QueryFilter> = fc.letrec<{ node: QueryFilter }>((tie) => ({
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
    type Row = { owner_id: number; title: string; open: boolean }
    const field = (r: Row, name: string): unknown =>
      name === 'ownerId' ? r.owner_id : (r as Record<string, unknown>)[name]
    const holds = (f: QueryFilter, r: Row): boolean => {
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
          return field(r, f.field) === value
        }
        case 'ne':
          return field(r, f.field) !== f.value
        case 'in':
          return f.values.includes(field(r, f.field) as never)
        default:
          return false
      }
    }
    const admits = (
      scope: boolean | readonly { column?: string; equals?: unknown; anyOf?: unknown }[],
      r: Row,
    ): boolean => {
      if (typeof scope === 'boolean') return scope
      const one = (c: { column?: string; equals?: unknown; anyOf?: unknown }): boolean =>
        Array.isArray(c.anyOf)
          ? (c.anyOf as (typeof c)[]).some(one)
          : (r as Record<string, unknown>)[c.column ?? ''] === c.equals
      return scope.every(one)
    }
    fc.assert(
      fc.property(filter, fc.array(row, { maxLength: 8 }), (f, rows) => {
        const scope = scopeFromFilter(f, TICKETS, MEMBER)
        for (const r of rows) if (admits(scope as never, r)) expect(holds(f, r)).toBe(true)
      }),
      { numRuns: 400 },
    )
  })
})

describe('asType: exact conversions only', () => {
  test('integers, floats, booleans, uuids and text', () => {
    expect(asType('7', 'integer')).toBe(7)
    expect(asType(7n, 'integer')).toBe(7)
    expect(asType(-3, 'integer')).toBe(-3)
    for (const value of ['', ' 7', '07', '1e3', '0x10', 1.5, 2 ** 53, 9007199254740993n, null])
      expect(asType(value, 'integer'), String(value)).toBeUndefined()
    expect(asType('1.5', 'float')).toBe(1.5)
    expect(asType('', 'float')).toBeUndefined()
    expect(asType(Number.NaN, 'float')).toBeUndefined()
    expect(asType(1, 'boolean')).toBe(true)
    expect(asType(0n, 'boolean')).toBe(false)
    expect(asType('true', 'boolean')).toBeUndefined()
    expect(asType(TEAM, 'uuid')).toBe(TEAM)
    expect(asType('x', 'uuid')).toBeUndefined()
    expect(asType(5, 'text')).toBe('5')
    expect(asType({}, 'text')).toBeUndefined()
  })
})

describe('actorOf: the contract shape, or anonymous', () => {
  test('a user with an id and roles becomes an actor; an invalid team is dropped', () => {
    const actor = actorOf({ id: 7, roles: ['member', 3], tenantId: '', attrs: null } as never)
    expect(actor).toMatchObject({ id: '7', type: 'user', roles: ['member'], attrs: {} })
    expect(actor && 'tenantId' in actor).toBe(false)
    expect(actorOf(MEMBER as AuthUser)?.tenantId).toBe(TEAM)
    expect(actorOf({ id: '1', roles: [], type: 'service' } as never)?.type).toBe('service')
    expect(actorOf({ id: '1', roles: [], type: 'admin' } as never)?.type).toBe('user')
  })

  test('only the contract fields reach the provider, whatever else the user object holds', () => {
    const user = {
      id: 7,
      roles: ['member'],
      tenantId: TEAM,
      attrs: { plan: 'pro' },
      email: 'ada@example.test',
      password: 'hash',
      session: { token: 'x' },
    }
    const actor = actorOf(user as never)
    expect(Object.keys(actor ?? {}).sort()).toEqual(['attrs', 'id', 'roles', 'tenantId', 'type'])
    expect(actor?.attrs).toEqual({ plan: 'pro' })
  })

  test('without an id or a roles list it is anonymous', () => {
    for (const user of [
      null,
      { roles: [] },
      { id: {}, roles: [] },
      { id: '1' },
      { id: '1', roles: 'admin' },
    ])
      expect(actorOf(user as never)).toBeNull()
  })
})

describe('roleMapPolicy', () => {
  const asked: string[] = []
  const provider = (
    allowed: boolean,
    filter: QueryFilter = { op: 'true' },
  ): PermissionProvider => ({
    async can(_actor, action) {
      asked.push(action)
      return { allowed, reason: allowed ? 'test:allow' : 'test:deny' }
    },
    async filterFor() {
      return filter
    },
  })
  const admin = { id: '1', type: 'user', roles: ['admin'], attrs: {} } as AuthUser
  const member = MEMBER as AuthUser

  test('without a provider only admins get in (what ADMIN_ONLY gave)', async () => {
    const policy = roleMapPolicy('tickets', () => undefined)
    expect(await allows(policy, 'viewAny', admin)).toBe(true)
    expect(await allows(policy, 'delete', admin, { id: 1 })).toBe(true)
    for (const ability of ['viewAny', 'create'] as const)
      expect(await allows(policy, ability, member)).toBe(false)
    expect(await allows(policy, 'update', member, { id: 1 })).toBe(false)
    expect(await policy.viewScope?.(member)).toBe(false)
  })

  test('with one, every ability asks "<type>.<ability>"; a refusal is a refusal', async () => {
    asked.length = 0
    const open = roleMapPolicy('order_items', () => provider(true))
    expect(await allows(open, 'viewAny', member)).toBe(true)
    expect(await allows(open, 'restore', member, { id: 2 })).toBe(true)
    expect(asked).toEqual(['orderItem.viewAny', 'orderItem.restore'])
    const closed = roleMapPolicy('order_items', () => provider(false, { op: 'false' }))
    expect(await allows(closed, 'create', member)).toBe(false)
    expect(await closed.viewScope?.(member)).toBe(false)
    // Admins keep everything, without asking.
    asked.length = 0
    expect(await allows(closed, 'delete', admin, { id: 2 })).toBe(true)
    expect(asked).toEqual([])
  })

  test('export and forceDelete (RFC-0046) ask the provider too; admins keep them', async () => {
    asked.length = 0
    const open = roleMapPolicy('order_items', () => provider(true))
    expect(await allows(open, 'export', member)).toBe(true)
    expect(await allows(open, 'forceDelete', member, { id: 3 })).toBe(true)
    expect(asked).toEqual(['orderItem.export', 'orderItem.forceDelete'])
    const closed = roleMapPolicy('order_items', () => provider(false))
    expect(await allows(closed, 'export', member)).toBe(false)
    expect(await allows(closed, 'forceDelete', member, { id: 3 })).toBe(false)
    const none = roleMapPolicy('order_items', () => undefined)
    expect(await allows(none, 'export', member)).toBe(false)
    expect(await allows(none, 'export', admin)).toBe(true)
    expect(await allows(none, 'forceDelete', admin, { id: 3 })).toBe(true)
  })

  test('a table the catalog does not describe is never put to the provider: admins only', async () => {
    // Not in the schema, internal (users, sessions…), or a resource name two tables share.
    for (const table of ['nope', 'users', 'sessions', 'people', 'persons']) {
      asked.length = 0
      const policy = roleMapPolicy(table, () => provider(true))
      expect(await allows(policy, 'viewAny', member), table).toBe(false)
      expect(await allows(policy, 'create', member), table).toBe(false)
      expect(await allows(policy, 'view', member, { id: 1 }), table).toBe(false)
      expect(await allows(policy, 'update', member, { id: 1 }), table).toBe(false)
      expect(await policy.viewScope?.(member), table).toBe(false)
      expect(asked, table).toEqual([])
      expect(await allows(policy, 'delete', admin, { id: 1 }), table).toBe(true)
    }
  })
})

describe('the resource catalog fails closed on ambiguous names', () => {
  test('two tables with one resource name: neither is described, and the clash is reported', () => {
    expect(ambiguousResourceTypes()).toEqual([{ type: 'person', tables: ['people', 'persons'] }])
    expect(describeTable('people')).toBeUndefined()
    expect(describeTable('persons')).toBeUndefined()
    const catalog = createResourceCatalog()
    expect(catalog.describe('person')).toBeUndefined()
    expect(catalog.describe('ticket')?.table).toBe('tickets')
    expect(catalog.describe('orderItem')?.table).toBe('order_items')
  })
})

describe('the resource catalog is derived once per schema registration', () => {
  test('answers are reused until a new schema is registered, then rebuilt from it', () => {
    const before = registeredSchema()
    if (before === undefined) throw new Error('no schema registered')
    const first = describeTable('tickets')
    expect(first).toBeDefined()
    // The same registration: the very same description, not a rescan.
    expect(describeTable('tickets')).toBe(first)
    expect(createResourceCatalog().describe('ticket')).toBe(first)
    try {
      // A new registration without tickets, and with only one of people/persons: rebuilt.
      const { tickets: _tickets, persons: _persons, ...rest } = before.tables
      registerSchema({ ...before, tables: rest })
      expect(describeTable('tickets')).toBeUndefined()
      expect(ambiguousResourceTypes()).toEqual([])
      expect(describeTable('people')?.type).toBe('person')
    } finally {
      registerSchema(before)
    }
    expect(describeTable('tickets')).toEqual(first)
    expect(describeTable('people')).toBeUndefined()
  })
})
