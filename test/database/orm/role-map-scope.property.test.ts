/**
 * ADR-0008 for the role-map list path (#85, RFC-0027 §8): `scopeFromFilter` is a second renderer
 * of a provider's `QueryFilter`, so it gets its own property run against the in-memory evaluator
 * (`bindFilter` + `evaluateFilter`, the twin every SQL renderer is held to), on every engine the
 * ORM supports: MySQL 8.4, MariaDB 11.4, PostgreSQL 18 (real servers when Docker runs them),
 * PGlite and SQLite.
 *
 * The list conditions go through the real list path (`Model.paginate(query, constraints)`, what
 * `ResourceController.index` calls), on a table from a migration replayed by the schema pipeline
 * (the DDL apps get), with rows and filters from fast-check. Two properties:
 *
 * 1. **Never wider** (every filter, supported or not): every row the SQL list returns is a row
 *    the evaluator admits. An unsupported part may only narrow the list (the module's promise).
 * 2. **Exact where it can be** (filters built only from what list conditions express: `true`,
 *    `false`, `eq`, `and`, and `or` of single conditions): the SQL list is exactly the rows the
 *    evaluator admits. Text values include case and accent variants (`a`/`A`, `é`/`É`/`e`) and a
 *    trailing space, because the MySQL and MariaDB server collations fold them for plain columns.
 */
import { PGlite } from '@electric-sql/pglite'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Actor } from '../../../src/contracts/actor.ts'
import type { QueryFilter } from '../../../src/contracts/query-filter.ts'
import type { ResourceDescription } from '../../../src/contracts/resource-catalog.ts'
import {
  Connection,
  configureOrm,
  connectMysqlFamily,
  Model,
  mysqlDriver,
  pgDriver,
  pgliteDriver,
  registerSchema,
  runWithTenant,
  sqliteDriver,
  useConnection,
} from '../../../src/database/index.ts'
import { type SqlFragment, sql, trustedSql } from '../../../src/database/sql/fragment.ts'
import { describeTable } from '../../../src/http/app/resource-catalog.ts'
import { scopeFromFilter } from '../../../src/http/app/role-map-policy.ts'
import { bindFilter } from '../../../src/query/bind.ts'
import { evaluateFilter } from '../../../src/query/evaluate.ts'
import { tableQueryFields } from '../../../src/query/table-fields.ts'
import { findTable } from '../../../src/schema/columns.ts'
import { createSchemaSql } from '../../../src/schema/ddl/ddl.ts'
import { migration } from '../../../src/schema/migration.ts'
import { replayMigrations } from '../../../src/schema/replay.ts'
import { schemaSnapshot } from '../../../src/schema/snapshot.ts'
import { type ServerDatabase, serverDatabase, skipReason } from '../../helpers/server-database.ts'

const replay = replayMigrations([
  {
    name: '2026_01_01_000000_create_scope_tables',
    migration: migration({
      up(schema) {
        schema.create(
          'users',
          (t) => {
            t.id()
            t.string('name', 40)
          },
          { global: true },
        )
        schema.create('tickets', (t) => {
          t.id()
          t.tenant()
          t.foreignId('owner_id').nullable().constrained('users')
          // A plain string column: the server collation decides how MySQL and MariaDB compare it.
          t.string('title', 40).nullable()
          // An identifier-like name: binary collation on MySQL and MariaDB (ddl.ts, F-08).
          t.string('contact_email', 40).nullable()
          t.boolean('open').nullable()
          t.integer('rank').nullable()
          t.uuid('ref').nullable()
        })
      },
      down(schema) {
        schema.drop('tickets')
        schema.drop('users')
      },
    }),
  },
])
const ticketsTable = findTable(replay.state, 'tickets')
if (ticketsTable === undefined) throw new Error('the tickets table was not replayed')
/** The evaluator's fields: every column, by name (what a trusted policy filter binds against). */
const fields = tableQueryFields(ticketsTable, { includeHidden: true })

/** The list path under test: what a generated resource without a class policy lists through. */
class Ticket extends Model('tickets', { fillable: ['title'] }) {}

const TEAM = '0193a0b2-0000-7000-8000-00000000000a'
const OTHER_TEAM = '0193a0b2-0000-7000-8000-00000000000b'
const REFS = [
  '0193a0b2-0000-7000-8000-000000000001',
  '0193a0b2-0000-7000-8000-000000000002',
  '0193a0b2-0000-7000-8000-0000000000ff',
]
/** Case, accent and trailing-space variants: equal under a folding collation, not literally. */
const TEXT = ['a', 'A', 'b', 'e', 'é', 'É', 'abc', 'ABC', 'abc ', 'résumé', 'resume', "o'brien"]
const RANKS = [-1, 0, 1, 2, 7]
const OWNERS = [1, 2, 3]

const maybe = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | null> =>
  fc.option(arb, { nil: null, freq: 4 })

const rowArb = fc.record({
  owner_id: maybe(fc.constantFrom(...OWNERS)),
  title: maybe(fc.constantFrom(...TEXT)),
  contact_email: maybe(fc.constantFrom(...TEXT)),
  open: maybe(fc.boolean()),
  rank: maybe(fc.constantFrom(...RANKS)),
  ref: maybe(fc.constantFrom(...REFS)),
})
type Row = typeof rowArb extends fc.Arbitrary<infer T> ? T : never

/**
 * The actor a provider sees (`actorOf`): an id, maybe a team, and the attributes rules may read.
 * `title` is always set (possibly null): a missing attribute is a provider bug the binder throws
 * on, while a null one must match nothing on both paths.
 */
const actorArb: fc.Arbitrary<Actor | null> = fc.option(
  fc.record({
    id: fc.constantFrom('1', '2', '3', '9'),
    type: fc.constant('user' as const),
    roles: fc.constant(['member']),
    tenantId: fc.constantFrom(TEAM, OTHER_TEAM),
    attrs: fc.record({ title: maybe(fc.constantFrom(...TEXT)) }),
  }),
  { nil: null, freq: 6 },
)

/** Equality leaves list conditions express exactly, with literal and actor operands. */
const exactLeafArb: fc.Arbitrary<QueryFilter> = fc.oneof(
  fc.constantFrom<QueryFilter>(
    { op: 'true' },
    { op: 'false' },
    { op: 'eq', field: 'ownerId', value: { $actor: 'id' } },
    { op: 'eq', field: 'tenantId', value: { $actor: 'tenantId' } },
    { op: 'eq', field: 'title', value: { $actor: 'attrs.title' } },
  ),
  fc.record({
    op: fc.constant('eq' as const),
    field: fc.constantFrom('owner_id', 'ownerId'),
    value: fc.constantFrom(...OWNERS, 9),
  }),
  fc.record({
    op: fc.constant('eq' as const),
    field: fc.constantFrom('title', 'contact_email'),
    value: fc.constantFrom(...TEXT),
  }),
  fc.record({ op: fc.constant('eq' as const), field: fc.constant('open'), value: fc.boolean() }),
  fc.record({
    op: fc.constant('eq' as const),
    field: fc.constant('rank'),
    value: fc.constantFrom(...RANKS, 99),
  }),
  fc.record({
    op: fc.constant('eq' as const),
    field: fc.constant('ref'),
    value: fc.constantFrom(...REFS),
  }),
)

/**
 * Exactly expressible trees: an `or` of leaves (and of such `or`s) is one `anyOf`; an `and` of
 * anything expressible is a list of conditions. An `and` inside an `or` is not generated here:
 * `scopeFromFilter` drops that alternative on purpose (narrower), which property 1 covers.
 */
const exactFilterArb: fc.Arbitrary<QueryFilter> = fc.letrec<{
  disjunction: QueryFilter
  conjunction: QueryFilter
}>((tie) => ({
  disjunction: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    exactLeafArb,
    fc.record({
      op: fc.constant('or' as const),
      filters: fc.array(tie('disjunction'), { maxLength: 3 }),
    }),
  ),
  conjunction: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    tie('disjunction'),
    fc.record({
      op: fc.constant('and' as const),
      filters: fc.array(tie('conjunction'), { maxLength: 3 }),
    }),
  ),
})).conjunction

/** Leaves list conditions can't express: each must narrow (to nothing, or by a dropped branch). */
const otherLeafArb: fc.Arbitrary<QueryFilter> = fc.oneof(
  fc.record({
    op: fc.constant('ne' as const),
    field: fc.constantFrom('title', 'contact_email'),
    value: fc.constantFrom(...TEXT),
  }),
  fc.record({
    op: fc.constant('ne' as const),
    field: fc.constant('ownerId'),
    value: fc.constant({ $actor: 'id' as const }),
  }),
  fc.record({
    op: fc.constantFrom('in' as const, 'nin' as const),
    field: fc.constant('rank'),
    values: fc.array(fc.constantFrom(...RANKS), { maxLength: 3 }),
  }),
  fc.record({
    op: fc.constantFrom('isNull' as const, 'isNotNull' as const),
    field: fc.constantFrom('owner_id', 'title', 'open', 'rank', 'ref'),
  }),
  fc.record({
    op: fc.constantFrom('gt' as const, 'lte' as const),
    field: fc.constant('rank'),
    value: fc.constantFrom(...RANKS),
  }),
  fc.record({
    op: fc.constantFrom('contains' as const, 'startsWith' as const),
    field: fc.constant('title'),
    value: fc.constantFrom(...TEXT),
    caseSensitive: fc.boolean(),
  }),
)

/** Any filter over these columns: the exact leaves, the others, and `and`/`or`/`not` of them. */
const anyFilterArb: fc.Arbitrary<QueryFilter> = fc.letrec<{ node: QueryFilter }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    exactLeafArb,
    otherLeafArb,
    fc.record({
      op: fc.constantFrom('and' as const, 'or' as const),
      filters: fc.array(tie('node'), { maxLength: 3 }),
    }),
    fc.record({ op: fc.constant('not' as const), filter: tie('node') }),
  ),
})).node

/**
 * The filter with the contract's `tenantId` / `ownerId` aliases replaced by the columns they
 * name, so the evaluator (which knows only columns) reads what `scopeFromFilter` compares.
 */
function withColumns(filter: QueryFilter, description: ResourceDescription): QueryFilter {
  switch (filter.op) {
    case 'true':
    case 'false':
      return filter
    case 'and':
    case 'or':
      return { op: filter.op, filters: filter.filters.map((f) => withColumns(f, description)) }
    case 'not':
      return { op: 'not', filter: withColumns(filter.filter, description) }
    default: {
      const column =
        filter.field === 'tenantId'
          ? description.tenantColumn
          : filter.field === 'ownerId'
            ? description.ownerColumn
            : filter.field
      if (column === undefined) throw new Error(`the description has no column for ${filter.field}`)
      return { ...filter, field: column }
    }
  }
}

type EngineName = 'mysql' | 'mariadb' | 'postgres' | 'pglite' | 'sqlite'
const ENGINES: readonly { name: EngineName; skipped: string | undefined }[] = [
  { name: 'mysql', skipped: skipReason('mysql') },
  { name: 'mariadb', skipped: skipReason('mariadb') },
  { name: 'postgres', skipped: skipReason('postgres') },
  { name: 'pglite', skipped: undefined },
  { name: 'sqlite', skipped: undefined },
]

async function open(
  name: EngineName,
): Promise<{ connection: Connection; server?: ServerDatabase }> {
  switch (name) {
    case 'mysql': {
      const server = await serverDatabase('mysql')
      return { connection: new Connection(mysqlDriver({ uri: server.url })), server }
    }
    case 'mariadb': {
      const server = await serverDatabase('mariadb')
      return { connection: new Connection(await connectMysqlFamily({ uri: server.url })), server }
    }
    case 'postgres': {
      const server = await serverDatabase('postgres')
      return { connection: new Connection(pgDriver({ connectionString: server.url })), server }
    }
    case 'pglite':
      return { connection: new Connection(pgliteDriver(await PGlite.create())) }
    case 'sqlite':
      return { connection: new Connection(sqliteDriver(':memory:')) }
  }
}

const trusted = (text: string): SqlFragment => trustedSql([{ kind: 'text', text }])
/** One page holds every row (60 < the 100-row cap), sorted so the comparison is stable. */
const ALL_ROWS = new URLSearchParams('page[size]=100&sort=id')

describe.each(ENGINES)('role-map list conditions ↔ memory on $name', ({ name, skipped }) => {
  let connection: Connection
  let server: ServerDatabase | undefined
  let description: ResourceDescription
  const records: Record<string, unknown>[] = []

  beforeAll(async () => {
    if (skipped !== undefined) return
    const opened = await open(name)
    connection = opened.connection
    server = opened.server
    for (const statement of createSchemaSql(replay.state, connection.grammar.dialect))
      await connection.run(trusted(statement))
    for (const id of OWNERS)
      await connection.run(
        sql`INSERT INTO ${sql.id('users')} (${sql.id('id')}, ${sql.id('name')}) VALUES (${id}, ${`user ${id}`})`,
      )
    const rows = fc.sample(rowArb, { numRuns: 60, seed: 85 })
    let id = 0
    for (const row of rows) {
      id += 1
      const columns = Object.keys(row) as (keyof Row)[]
      await connection.run(
        sql`INSERT INTO ${sql.id('tickets')} (${sql.join(
          [sql.id('id'), sql.id('tenant_id'), ...columns.map((c) => sql.id(c))],
          ', ',
        )}) VALUES (${sql.join(
          [sql`${id}`, sql`${TEAM}`, ...columns.map((c) => sql`${row[c]}`)],
          ', ',
        )})`,
      )
      records.push({ id, tenant_id: TEAM, ...row })
    }
    // The ORM sees the schema only now: the rows above are written as plain SQL, which the tenant
    // guard refuses on a tenant table once tenancy is configured.
    registerSchema(schemaSnapshot(replay.state))
    configureOrm({ tenancy: { column: 'tenant_id' } })
    useConnection(connection)
    const described = describeTable('tickets')
    if (described === undefined) throw new Error('the catalog does not describe tickets')
    description = described
  })
  afterAll(async () => {
    if (skipped !== undefined) return
    registerSchema({ version: 1, tables: {} })
    configureOrm({ tenancy: false })
    await connection.close()
    await server?.drop()
  })

  /** The ids the list path returns for `filter`, and the ids the evaluator admits. */
  async function both(
    filter: QueryFilter,
    actor: Actor | null,
  ): Promise<{ listed: number[]; admitted: number[] }> {
    const scope = scopeFromFilter(filter, description, actor)
    let listed: number[] = []
    if (scope !== false) {
      const page = await runWithTenant(TEAM, () =>
        Ticket.paginate(ALL_ROWS, scope === true ? [] : scope),
      )
      listed = page.data.map((record) => Number(Reflect.get(record, 'id')))
    }
    const bound = bindFilter(withColumns(filter, description), {
      fields,
      operators: 'any',
      actor,
    })
    const admitted = records
      .filter((record) => evaluateFilter(bound, record))
      .map((record) => Number(record['id']))
    return { listed, admitted }
  }

  const title = (what: string): string =>
    skipped === undefined ? what : `${what} (skipped: ${skipped})`

  it.skipIf(skipped !== undefined)(
    title('never wider: every listed row is a row the filter admits'),
    async () => {
      await fc.assert(
        fc.asyncProperty(anyFilterArb, actorArb, async (filter, actor) => {
          const { listed, admitted } = await both(filter, actor)
          const allowed = new Set(admitted)
          expect(listed.filter((id) => !allowed.has(id))).toEqual([])
        }),
        { numRuns: 200, seed: 851 },
      )
    },
  )

  it.skipIf(skipped !== undefined)(
    title('exact: expressible filters list exactly the rows the filter admits'),
    async () => {
      await fc.assert(
        fc.asyncProperty(exactFilterArb, actorArb, async (filter, actor) => {
          const { listed, admitted } = await both(filter, actor)
          expect(listed).toEqual(admitted)
        }),
        { numRuns: 200, seed: 852 },
      )
    },
  )
})
