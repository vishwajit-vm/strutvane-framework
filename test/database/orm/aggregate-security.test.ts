/**
 * Aggregates under attack and under random builder states (RFC-0014 §2, §3, §6.1, §6.2, §6.5).
 *
 * - Invariant S.1: `aggregate()` and `get()` of one builder compile the same WHERE text and
 *   parameters; a hand-built aggregate AST without its tenant condition is refused.
 * - Invariant S.2 (fast-check): for random builder states (nested where/orWhere, wherePolicy with
 *   `$actor` and a NULL actor, withTrashed/onlyTrashed), `aggregate()` equals an in-memory fold of
 *   `get()`, including the membership and order of a top N.
 * - Exact sums equal a bigint reference for random decimals (negatives, max scale), and `avg`
 *   rounds identically on every engine.
 * - Identifier injection through aliases, group columns, aggregate columns, bucket units and time
 *   zones is always refused before any SQL is sent.
 * - Policy scoping (`wherePolicy`) applies to aggregates exactly as to `get()`.
 * - PostgreSQL row-level security under a non-owner app role: a tenant can't aggregate another
 *   tenant's rows even with the ORM scope bypassed and a forged condition.
 */
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import type { Actor, QueryFilter } from '../../../src/contracts/index.ts'
import {
  bucket,
  count,
  max,
  OrmUsageError,
  runWithTenant,
  sum,
} from '../../../src/database/index.ts'
import { assertSelectScoped } from '../../../src/database/orm/tenant-scope.ts'
import type { SelectAst } from '../../../src/database/sql/ast.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { User } from './fixtures/app/models/user.ts'
import { execute } from './support/ddl.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'
const asA = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(A, fn)
const asB = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(B, fn)

/** Fewer runs on the real servers (each run is many round trips), more in process. */
const runsFor = (engine: Engine, inProcess: number): number =>
  engine.name === 'sqlite' || engine.name === 'pglite' ? inProcess : 4

const actor = (userId: number | null): Actor => ({
  id: 'u',
  type: 'user',
  roles: [],
  attrs: { userId },
})

const OWN: QueryFilter = { field: 'author_id', op: 'eq', value: { $actor: 'attrs.userId' } }

/** A post row as the fold needs it. */
interface PostShape {
  readonly status: 'draft' | 'published'
  readonly views: number
  readonly author: 'ada' | 'bob'
  readonly deleted: boolean
}

/** One random builder state, applied to a fresh `Post.query()`. */
interface BuilderState {
  readonly minViews: number | undefined
  readonly orStatus: 'draft' | 'published' | undefined
  readonly nested: { readonly below: number; readonly status: 'draft' | 'published' } | undefined
  readonly policy: 'none' | 'own-ada' | 'own-null' | 'not-own-ada'
  readonly trashed: 'default' | 'with' | 'only'
}

const postShape: fc.Arbitrary<PostShape> = fc.record({
  status: fc.constantFrom('draft' as const, 'published' as const),
  // Values like 9, 10, 100 and negatives: ordering by the number, never by its text.
  views: fc.oneof(fc.constantFrom(9, 10, 100, 0, -1), fc.integer({ min: -1_000, max: 100_000 })),
  author: fc.constantFrom('ada' as const, 'bob' as const),
  deleted: fc.boolean(),
})

const builderState: fc.Arbitrary<BuilderState> = fc.record({
  minViews: fc.option(fc.integer({ min: -10, max: 200 }), { nil: undefined }),
  orStatus: fc.option(fc.constantFrom('draft' as const, 'published' as const), { nil: undefined }),
  nested: fc.option(
    fc.record({
      below: fc.integer({ min: -10, max: 200 }),
      status: fc.constantFrom('draft' as const, 'published' as const),
    }),
    { nil: undefined },
  ),
  policy: fc.constantFrom(
    'none' as const,
    'own-ada' as const,
    'own-null' as const,
    'not-own-ada' as const,
  ),
  trashed: fc.constantFrom('default' as const, 'with' as const, 'only' as const),
})

function applyState(state: BuilderState, adaId: number) {
  const query = Post.query()
  if (state.minViews !== undefined) query.where('view_count', '>=', state.minViews)
  if (state.orStatus !== undefined) query.orWhere('status', state.orStatus)
  const nested = state.nested
  if (nested !== undefined)
    query.where((group) =>
      group.where('view_count', '<', nested.below).orWhere('status', nested.status),
    )
  if (state.policy === 'own-ada') query.wherePolicy(OWN, { actor: actor(adaId) })
  if (state.policy === 'own-null') query.wherePolicy(OWN, { actor: actor(null) })
  if (state.policy === 'not-own-ada')
    query.wherePolicy({ op: 'not', filter: OWN }, { actor: actor(adaId) })
  if (state.trashed === 'with') query.withTrashed()
  if (state.trashed === 'only') query.onlyTrashed()
  return query
}

/** The WHERE part of a statement and its parameters (everything after the select list). */
function whereOf(statement: string): string {
  const at = statement.indexOf(' WHERE ')
  if (at === -1) return ''
  const rest = statement.slice(at)
  const end = rest.search(/ (GROUP BY|ORDER BY|LIMIT)\b/)
  return end === -1 ? rest : rest.slice(0, end)
}

function suite(engine: Engine): void {
  const connection = useEngine(engine)

  test('S.1: aggregate() and get() of one builder share the WHERE text and parameters', async () => {
    const ada = await makeUser('Ada')
    const captured: { sql: string; params: readonly unknown[] }[] = []
    const stop = connection().onQuery((event) => captured.push(event))
    const build = () =>
      Post.query()
        .where('status', 'published')
        .orWhere((group) => group.where('view_count', '>', 5).where('title', '!=', 'x'))
        .wherePolicy(OWN, { actor: actor(ada.id) })
    try {
      await build().get()
      await build().aggregate({
        by: { status: 'status', day: bucket('created_at', 'day') },
        values: { n: count(), views: sum('view_count') },
      })
    } finally {
      stop()
    }
    const [read, grouped] = captured.slice(-2)
    expect(read).toBeDefined()
    expect(grouped).toBeDefined()
    const readWhere = whereOf(read?.sql ?? '')
    expect(readWhere).not.toBe('')
    expect(whereOf(grouped?.sql ?? '')).toBe(readWhere)
    // The aggregate adds only its LIMIT (maxGroups + 1) after the shared parameters.
    expect(grouped?.params.slice(0, read?.params.length)).toEqual(read?.params)
  })

  test('S.1: a hand-built aggregate AST without its tenant condition is refused', async () => {
    const ast: SelectAst = {
      table: 'projects',
      alias: 'projects',
      select: [
        {
          kind: 'aggregate',
          fn: 'sum',
          column: { alias: 'projects', column: 'budget' },
          asText: true,
          as: 'aggregate',
        },
      ],
      joins: [],
      where: [],
      orderBy: [],
      groupBy: [
        {
          expression: { kind: 'column', column: { alias: 'projects', column: 'name' } },
          as: 'name',
        },
      ] as never,
    }
    await asA(async () => {
      expect(() => assertSelectScoped(ast, new Set())).toThrow(/tenant/i)
    })
  })

  test('policy scoping applies to aggregates exactly as to get()', async () => {
    const ada = await makeUser('Ada')
    const bob = await makeUser('Bob')
    for (const [author, views] of [
      [ada, 3],
      [ada, 10],
      [bob, 100],
    ] as const) {
      const post = await makePost(author, `p${String(views)}`, 'published')
      post.forceFill({ view_count: views })
      await post.save()
    }
    const own = () => Post.query().wherePolicy(OWN, { actor: actor(ada.id) })
    expect(await own().sum('view_count')).toBe('13')
    expect(await own().count()).toBe((await own().get()).length)
    expect(await own().aggregate({ values: { n: count(), top: max('view_count') } })).toEqual([
      { n: 2, top: 10 },
    ])
    // A NULL actor attribute matches nothing (two-valued, ADR-0008): no rows, no sum.
    const none = () => Post.query().wherePolicy(OWN, { actor: actor(null) })
    expect(await none().sum('view_count')).toBeNull()
    expect(await none().aggregate({ by: { status: 'status' }, values: { n: count() } })).toEqual([])
  })

  test('S.2 (property): aggregate() equals a fold of get() for random builder states, top N included', {
    timeout: 600_000,
  }, async () => {
    const ada = await makeUser('Ada')
    const bob = await makeUser('Bob')
    await fc.assert(
      fc.asyncProperty(
        fc.array(postShape, { minLength: 0, maxLength: 6 }),
        builderState,
        async (shapes, state) => {
          await execute(connection(), 'DELETE FROM post_tag')
          await execute(connection(), 'DELETE FROM posts')
          for (const [index, shape] of shapes.entries()) {
            const post = await makePost(
              shape.author === 'ada' ? ada : bob,
              `t${String(index)}`,
              shape.status,
            )
            post.forceFill({ view_count: shape.views })
            await post.save()
            if (shape.deleted) await post.delete()
          }
          const rows = await applyState(state, ada.id).get()
          const folded = new Map<string, { n: number; views: bigint; top: number }>()
          for (const row of rows) {
            const entry = folded.get(row.status) ?? { n: 0, views: 0n, top: row.view_count }
            folded.set(row.status, {
              n: entry.n + 1,
              views: entry.views + BigInt(row.view_count),
              top: Math.max(entry.top, row.view_count),
            })
          }
          const expected = [...folded.entries()]
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([status, entry]) => ({
              status,
              n: entry.n,
              views: String(entry.views),
              top: entry.top,
            }))
          const grouped = await applyState(state, ada.id).aggregate({
            by: { status: 'status' },
            values: { n: count(), views: sum('view_count'), top: max('view_count') },
          })
          expect(grouped).toEqual(expected)
          // Top 1 by the exact sum (numeric order, ties by the key ascending).
          const byViews = [...expected].sort((left, right) => {
            const difference = BigInt(right.views) - BigInt(left.views)
            if (difference !== 0n) return difference > 0n ? 1 : -1
            return left.status < right.status ? -1 : 1
          })
          const top = await applyState(state, ada.id).aggregate({
            by: { status: 'status' },
            values: { n: count(), views: sum('view_count'), top: max('view_count') },
            orderBy: [['views', 'desc']],
            limit: 1,
          })
          expect(top).toEqual(byViews.slice(0, 1))
          // Ungrouped: always one row.
          const [total] = await applyState(state, ada.id).aggregate({
            values: { n: count(), views: sum('view_count') },
          })
          expect(total).toEqual({
            n: rows.length,
            views:
              rows.length === 0
                ? null
                : String(rows.reduce((acc, row) => acc + BigInt(row.view_count), 0n)),
          })
          // A relation builder (hasMany) keeps its foreign-key scope in the aggregate too.
          const own = await ada.posts().get()
          expect(
            await ada.posts().aggregate({ values: { n: count(), views: sum('view_count') } }),
          ).toEqual([
            {
              n: own.length,
              views:
                own.length === 0
                  ? null
                  : String(own.reduce((acc, row) => acc + BigInt(row.view_count), 0n)),
            },
          ])
        },
      ),
      { numRuns: runsFor(engine, 25) },
    )
  })

  test('exact sums equal a bigint reference; avg rounds half away from zero everywhere (property)', async () => {
    // projects.budget is decimal(8, 2): at most 6 integer digits, so |cents| < 10^8 (the max-scale
    // extremes are in the constants).
    const cents = fc.oneof(
      fc.bigInt({ min: -(10n ** 8n) + 1n, max: 10n ** 8n - 1n }),
      fc.constantFrom(-(10n ** 8n) + 1n, 10n ** 8n - 1n, 1n, -1n, 5n, -5n, 0n),
    )
    const decimal = (value: bigint): string => {
      const negative = value < 0n
      const digits = (negative ? -value : value).toString().padStart(3, '0')
      return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`
    }
    /** bigint division to 6 decimals (scale 2 + 4), half away from zero. */
    const average = (total: bigint, n: bigint): string => {
      const scaled = total * 10_000n
      const negative = scaled < 0n
      const magnitude = negative ? -scaled : scaled
      let quotient = magnitude / n
      if ((magnitude % n) * 2n >= n) quotient += 1n
      const digits = quotient.toString().padStart(7, '0')
      const text = `${digits.slice(0, -6)}.${digits.slice(-6)}`
      return negative && quotient !== 0n ? `-${text}` : text
    }
    await fc.assert(
      fc.asyncProperty(fc.array(cents, { minLength: 1, maxLength: 6 }), async (values) => {
        await execute(connection(), 'DELETE FROM project_label')
        await execute(connection(), 'DELETE FROM tasks')
        await execute(connection(), 'DELETE FROM projects')
        await asA(async () => {
          for (const [index, value] of values.entries())
            await Project.create({ name: `p${String(index)}`, budget: decimal(value) })
          const total = values.reduce((acc, value) => acc + value, 0n)
          expect(await Project.query().sum('budget')).toBe(decimal(total))
          expect(await Project.query().avg('budget')).toBe(average(total, BigInt(values.length)))
        })
      }),
      { numRuns: runsFor(engine, 20) },
    )
  })

  if (engine.dialect === 'postgres') {
    test('PostgreSQL RLS under the app role: no aggregate crosses tenants, even unscoped and forged', async () => {
      await asA(() => Project.create({ name: 'Apollo', budget: '10.00' }))
      await asB(() => Project.create({ name: 'Borealis', budget: '990.00' }))
      const db = connection()
      const role = `sv_agg_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      await execute(db, `CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`)
      await execute(
        db,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`,
      )
      await execute(db, 'ALTER TABLE projects ENABLE ROW LEVEL SECURITY')
      await execute(db, 'ALTER TABLE projects FORCE ROW LEVEL SECURITY')
      await execute(
        db,
        "CREATE POLICY agg_isolation ON projects AS RESTRICTIVE FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)",
      )
      await execute(db, 'CREATE POLICY agg_access ON projects AS PERMISSIVE FOR ALL USING (true)')
      try {
        // Pin one connection so SET ROLE applies to every statement below (a pool has several).
        await db.session(async () => {
          await execute(db, `SET ROLE "${role}"`)
          try {
            // The ORM's tenant scope is removed: only row-level security stands between A and B.
            const unscoped = () => Project.query().unsafeWithoutTenancy('RLS backstop check')
            await asA(async () => {
              expect(await unscoped().sum('budget')).toBe('10.00')
              expect(await unscoped().count()).toBe(1)
              expect(
                await unscoped().aggregate({
                  by: { tenant: 'tenant_id' },
                  values: { n: count(), total: sum('budget') },
                }),
              ).toEqual([{ tenant: A, n: 1, total: '10.00' }])
              // A forged condition naming tenant B finds nothing at all.
              const forged = () => unscoped().where('tenant_id', B)
              expect(await forged().sum('budget')).toBeNull()
              expect(
                await forged().aggregate({ values: { n: count(), top: max('budget') } }),
              ).toEqual([{ n: 0, top: null }])
            })
          } finally {
            await execute(db, 'RESET ROLE')
          }
        })
      } finally {
        await execute(db, 'DROP POLICY agg_isolation ON projects')
        await execute(db, 'DROP POLICY agg_access ON projects')
        await execute(db, 'ALTER TABLE projects NO FORCE ROW LEVEL SECURITY')
        await execute(db, 'ALTER TABLE projects DISABLE ROW LEVEL SECURITY')
        await execute(db, `DROP OWNED BY "${role}"`)
        await execute(db, `DROP ROLE "${role}"`)
      }
    })
  }
}

describe.each(engines)('aggregate security and properties on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})

/** The identifier attacks need no data: they must be refused before any SQL, so SQLite suffices. */
describe('identifier injection is always refused before any SQL (property)', () => {
  const sqlite = engines.find((engine) => engine.name === 'sqlite')
  if (sqlite === undefined) throw new Error('no sqlite engine')
  const connection = useEngine(sqlite)

  const POST_COLUMNS = new Set([
    'id',
    'title',
    'slug',
    'body',
    'status',
    'author_id',
    'category_id',
    'published_on',
    'meta',
    'view_count',
    'created_at',
    'updated_at',
    'deleted_at',
  ])
  const VALID_ALIAS = /^[a-z](?:[a-z0-9]|_(?!_)){0,49}$/
  const UNITS = new Set(['hour', 'day', 'week', 'month'])
  /** Strings an attacker would try, plus anything at all. */
  const hostile = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      'status; DROP TABLE posts; --',
      'status"',
      '"status"',
      'status) OR (1=1',
      "day', c) --",
      'view_count/*',
      'n__count',
      'Total',
      '',
      ' status',
      'stat\u0000us',
      'Status',
      'id`',
      '1=1',
    ),
  )

  async function refusedBeforeSql(attempt: () => Promise<unknown>): Promise<void> {
    let statements = 0
    const stop = connection().onQuery(() => {
      statements++
    })
    let error: unknown
    try {
      await attempt()
    } catch (caught) {
      error = caught
    } finally {
      stop()
    }
    expect(error).toBeInstanceOf(OrmUsageError)
    expect(statements).toBe(0)
  }

  const loose = (spec: unknown) => () =>
    Reflect.apply(Post.query().aggregate, Post.query(), [spec]) as Promise<unknown>

  test('aliases', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostile.filter((name) => !VALID_ALIAS.test(name)),
        async (alias) => {
          await refusedBeforeSql(loose({ values: { [alias]: count() } }))
          await refusedBeforeSql(loose({ by: { [alias]: 'status' }, values: { n: count() } }))
        },
      ),
      { numRuns: 200 },
    )
  })

  test('group, aggregate and bucket columns', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostile.filter((name) => !POST_COLUMNS.has(name)),
        async (column) => {
          await refusedBeforeSql(loose({ by: { g: column }, values: { n: count() } }))
          await refusedBeforeSql(loose({ values: { s: { kind: 'sum', column } } }))
          await refusedBeforeSql(loose({ values: { s: sum(column as 'view_count') } }))
          await refusedBeforeSql(
            loose({ by: { d: bucket(column as 'created_at', 'day') }, values: { n: count() } }),
          )
          await refusedBeforeSql(() => Post.query().sum(column as 'view_count'))
          await refusedBeforeSql(() =>
            Reflect.apply(Post.query().selectRows, Post.query(), [column]).get(),
          )
        },
      ),
      { numRuns: 200 },
    )
  })

  test('bucket units and time zones', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostile.filter((unit) => !UNITS.has(unit)),
        hostile.filter((zone) => zone !== 'UTC'),
        async (unit, zone) => {
          await refusedBeforeSql(
            loose({
              by: { d: { kind: 'bucket', column: 'created_at', unit, timeZone: 'UTC' } },
              values: { n: count() },
            }),
          )
          await refusedBeforeSql(
            loose({
              by: { d: { kind: 'bucket', column: 'created_at', unit: 'day', timeZone: zone } },
              values: { n: count() },
            }),
          )
        },
      ),
      { numRuns: 200 },
    )
  })

  test('order directions and order aliases', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostile.filter((direction) => direction !== 'asc' && direction !== 'desc'),
        hostile.filter((alias) => alias !== 'n' && alias !== 'status'),
        async (direction, alias) => {
          await refusedBeforeSql(
            loose({
              by: { status: 'status' },
              values: { n: count() },
              orderBy: [['n', direction]],
            }),
          )
          await refusedBeforeSql(
            loose({ by: { status: 'status' }, values: { n: count() }, orderBy: [[alias, 'asc']] }),
          )
        },
      ),
      { numRuns: 200 },
    )
  })

  test('hidden columns are refused in every position, like unknown ones', async () => {
    for (const hidden of ['password', 'api_token', 'backup_phrase', 'internal_note']) {
      const userLoose = (spec: unknown) => () =>
        Reflect.apply(User.query().aggregate, User.query(), [spec]) as Promise<unknown>
      await refusedBeforeSql(userLoose({ by: { h: hidden }, values: { n: count() } }))
      await refusedBeforeSql(userLoose({ values: { h: max(hidden as 'id') } }))
      await refusedBeforeSql(() => User.query().max(hidden as 'id'))
      await refusedBeforeSql(() =>
        Reflect.apply(User.query().selectRows, User.query(), [hidden]).get(),
      )
    }
  })
})
