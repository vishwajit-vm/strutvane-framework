/**
 * Grouped `aggregate()` (RFC-0014 §1–§5) on every engine: group keys, UTC buckets, ordering with
 * NULLs last and ties by the keys, top N, `maxGroups` (refused, never truncated), scoping
 * (Invariant S: tenant, soft deletes, relation builders) and the attacks on aliases, units, time
 * zones and column names. Every aggregate result is also compared with an in-memory fold of `get()`.
 */
import { describe, expect, test } from 'vitest'
import {
  AggregateTooManyGroupsError,
  avg,
  bucket,
  type Connection,
  configureOrm,
  count,
  max,
  min,
  OrmUsageError,
  runWithTenant,
  sql,
  sum,
} from '../../../src/database/index.ts'
import { readBucket } from '../../../src/database/orm/aggregate-spec.ts'
import { toDatabase } from '../../../src/database/orm/casts.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { User } from './fixtures/app/models/user.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const CREATED_AT = { name: 'created_at', kind: 'timestamp', nullable: false } as const
const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

async function rejectionOf(attempt: () => Promise<unknown>): Promise<unknown> {
  try {
    await attempt()
  } catch (error) {
    return error
  }
  return undefined
}

function codeOf(error: unknown): string | undefined {
  return error instanceof OrmUsageError || error instanceof AggregateTooManyGroupsError
    ? error.code
    : undefined
}

/**
 * Posts across boundary instants: Sunday 23:59:59.999 → Monday, month end, 29 Feb, hour edges.
 * Returns the created rows' (status, view_count, created_at).
 */
async function seedRows(connection: Connection): Promise<void> {
  const ada = await makeUser('Ada')
  const rows: readonly (readonly [string, 'draft' | 'published', number, string, string | null])[] =
    [
      ['a', 'draft', 9, '2024-02-29T10:15:00.000Z', '2024-02-29'],
      ['b', 'published', 10, '2024-02-29T10:59:59.999Z', null],
      ['c', 'published', 100, '2024-03-03T23:59:59.999Z', '2024-03-03'], // a Sunday
      ['d', 'draft', 3, '2024-03-04T00:00:00.000Z', '2024-03-04'], // the next Monday
      ['e', 'published', 7, '2024-03-31T23:30:00.000Z', '2024-03-31'],
      ['f', 'draft', 1, '2024-04-01T00:00:00.000Z', null],
    ]
  for (const [title, status, views, createdAt, publishedOn] of rows) {
    const post = await makePost(ada, title, status)
    post.forceFill({ view_count: views, published_on: publishedOn })
    await post.save()
    // created_at is managed by the ORM: set the boundary instant directly, in its stored form.
    const stored = toDatabase('posts', CREATED_AT, new Date(createdAt), connection.grammar.dialect)
    await connection.run(sql`UPDATE posts SET created_at = ${stored} WHERE id = ${post.id}`)
  }
}

/** In-memory reference: the UTC start of a bucket, as the database must return it. */
function bucketStart(date: Date, unit: 'hour' | 'day' | 'week' | 'month'): string {
  const iso = date.toISOString()
  if (unit === 'hour') return `${iso.slice(0, 13)}:00:00Z`
  if (unit === 'day') return iso.slice(0, 10)
  if (unit === 'month') return `${iso.slice(0, 7)}-01`
  const day = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`)
  const offset = (day.getUTCDay() + 6) % 7 // Monday = 0
  return new Date(day.getTime() - offset * 86_400_000).toISOString().slice(0, 10)
}

function suite(engine: Engine): void {
  const connection = useEngine(engine)
  const seed = (): Promise<void> => seedRows(connection())

  test('group by a column, default order by the key, values exact', async () => {
    await seed()
    const rows = await Post.query().aggregate({
      by: { status: 'status' },
      values: {
        posts: count(),
        views: sum('view_count'),
        top: max('view_count'),
        mean: avg('view_count'),
      },
    })
    expect(rows).toEqual([
      { status: 'draft', posts: 3, views: '13', top: 9, mean: '4.3333' },
      { status: 'published', posts: 3, views: '117', top: 100, mean: '39.0000' },
    ])
    expect(Object.isFrozen(rows[0])).toBe(true)
  })

  test.each(['hour', 'day', 'week', 'month'] as const)(
    'bucket(created_at, %s) matches the in-memory UTC reference',
    async (unit) => {
      await seed()
      const rows = await Post.query().aggregate({
        by: { start: bucket('created_at', unit, { timeZone: 'UTC' }) },
        values: { n: count() },
      })
      const expected = new Map<string, number>()
      for (const post of await Post.query().get()) {
        if (post.created_at === null) continue
        const key = bucketStart(post.created_at, unit)
        expected.set(key, (expected.get(key) ?? 0) + 1)
      }
      const reference = [...expected.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, n]) => ({
          start: new Date(unit === 'hour' ? key : `${key}T00:00:00.000Z`),
          n,
        }))
      expect(rows).toEqual(reference)
    },
  )

  test('a date column buckets to YYYY-MM-DD text, NULL keys sort last', async () => {
    await seed()
    const rows = await Post.query().aggregate({
      by: { week: bucket('published_on', 'week') },
      values: { n: count() },
    })
    expect(rows).toEqual([
      { week: '2024-02-26', n: 2 },
      { week: '2024-03-04', n: 1 },
      { week: '2024-03-25', n: 1 },
      { week: null, n: 2 },
    ])
  })

  test('orderBy an aggregate uses the number, not its text (9 < 10 < 100), with a top N', async () => {
    await seed()
    const rows = await Post.query().aggregate({
      by: { title: 'title' },
      values: { views: sum('view_count') },
      orderBy: [['views', 'desc']],
      limit: 3,
    })
    expect(rows.map((row) => row.title)).toEqual(['c', 'b', 'a'])
    expect(rows.map((row) => row.views)).toEqual(['100', '10', '9'])
  })

  test('NULL keys sort last; ties in the ordered value fall back to the keys', async () => {
    await seed()
    const asc = await Post.query().aggregate({
      by: { status: 'status', published: bucket('published_on', 'month') },
      values: { n: count('published_on') },
      orderBy: [['n', 'asc']],
    })
    // Groups with n = 0 (NULL published_on) first by count, ties broken by status then month.
    expect(asc.map((row) => [row.status, row.published, row.n])).toEqual([
      ['draft', null, 0],
      ['published', null, 0],
      ['draft', '2024-02-01', 1],
      ['draft', '2024-03-01', 1],
      ['published', '2024-03-01', 2],
    ])
  })

  test('without by: exactly one row, also on an empty set', async () => {
    expect(
      await Post.query().aggregate({ values: { total: sum('view_count'), n: count() } }),
    ).toEqual([{ total: null, n: 0 }])
    await seed()
    expect(
      await Post.query().aggregate({
        values: { total: sum('view_count'), first: min('created_at') },
      }),
    ).toEqual([{ total: '130', first: new Date('2024-02-29T10:15:00.000Z') }])
  })

  test('a grouped aggregate over an empty set is []', async () => {
    expect(
      await Post.query().aggregate({ by: { status: 'status' }, values: { n: count() } }),
    ).toEqual([])
  })

  test('maxGroups + 1 groups are refused, never truncated; exactly maxGroups pass', async () => {
    await seed()
    const error = await rejectionOf(() =>
      Post.query().aggregate({ by: { title: 'title' }, values: { n: count() } }, { maxGroups: 5 }),
    )
    expect(error).toBeInstanceOf(AggregateTooManyGroupsError)
    expect(codeOf(error)).toBe('aggregate_too_many_groups')
    const six = await Post.query().aggregate(
      { by: { title: 'title' }, values: { n: count() } },
      { maxGroups: 6 },
    )
    expect(six).toHaveLength(6)
    configureOrm({ maxAggregateGroups: 2 })
    try {
      await expect(
        Post.query().aggregate({ by: { status: 'status' }, values: { n: count() } }),
      ).resolves.toHaveLength(2)
      await expect(
        Post.query().aggregate({ by: { title: 'title' }, values: { n: count() } }),
      ).rejects.toBeInstanceOf(AggregateTooManyGroupsError)
    } finally {
      configureOrm({ maxAggregateGroups: 10_000 })
    }
  })

  test('scoping: soft deletes, tenants (with orWhere) and relation builders', async () => {
    await seed()
    const top = await Post.query().where('title', 'c').firstOrFail()
    await top.delete()
    const rows = await Post.query().aggregate({
      by: { status: 'status' },
      values: { views: sum('view_count') },
    })
    expect(rows).toEqual([
      { status: 'draft', views: '13' },
      { status: 'published', views: '17' },
    ])
    const grace = await makeUser('Grace')
    await makePost(grace, 'g', 'published')
    const ada = await User.query().where('name', 'Ada').firstOrFail()
    expect(await ada.posts().aggregate({ values: { n: count() } })).toEqual([{ n: 5 }])

    await runWithTenant(A, () => Project.create({ name: 'Apollo', budget: '100.00' }))
    await runWithTenant(B, () => Project.create({ name: 'Borealis secret', budget: '999.00' }))
    const leaked = await runWithTenant(A, () =>
      Project.query()
        .where('name', 'Borealis secret')
        .orWhere('budget', '>', '0')
        .aggregate({ by: { name: 'name' }, values: { total: sum('budget') } }),
    )
    expect(leaked).toEqual([{ name: 'Apollo', total: '100.00' }])
  })

  test('aggregate() equals an in-memory fold of get() for the same builder', async () => {
    await seed()
    const query = () => Post.query().where('view_count', '>=', 3).orWhere('status', 'draft')
    const rows = await query().aggregate({
      by: { status: 'status' },
      values: { n: count(), views: sum('view_count') },
    })
    const folded = new Map<string, { n: number; views: number }>()
    for (const post of await query().get()) {
      const entry = folded.get(post.status) ?? { n: 0, views: 0 }
      folded.set(post.status, { n: entry.n + 1, views: entry.views + post.view_count })
    }
    expect(rows).toEqual(
      [...folded.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([status, { n, views }]) => ({ status, n, views: String(views) })),
    )
  })

  // RFC-0014 §5/§6.3: the PostgreSQL bucket SQL must not read the session time zone. PGlite is one
  // session, so SET TIME ZONE there changes exactly the session the aggregate runs in.
  test.runIf(engine.name === 'pglite').each(['America/Los_Angeles', 'Pacific/Kiritimati'])(
    'PostgreSQL buckets ignore a %s session (timestamp and date columns)',
    async (zone) => {
      await seed()
      const spec = {
        by: {
          month: bucket('created_at', 'month'),
          week: bucket('created_at', 'week'),
          hour: bucket('created_at', 'hour'),
          published: bucket('published_on', 'week'),
        },
        values: { n: count() },
      } as const
      const utc = await Post.query().aggregate(spec)
      await connection().run(sql`SELECT set_config('TimeZone', ${zone}, false)`)
      try {
        const shown = await connection().run(sql`SELECT current_setting('TimeZone') AS zone`)
        expect(shown.rows[0]?.['zone']).toBe(zone)
        expect(await Post.query().aggregate(spec)).toEqual(utc)
      } finally {
        await connection().run(sql`SET TIME ZONE 'UTC'`)
      }
      // The month boundary instant (31 Mar 23:30 UTC) stays in March in every zone.
      expect(utc.some((row) => row.month?.toISOString() === '2024-03-01T00:00:00.000Z')).toBe(true)
    },
  )

  describe('attacks and misuse (refused before any SQL)', () => {
    const misuse: readonly (readonly [string, () => Promise<unknown>, string])[] = [
      [
        'alias with SQL',
        () => Post.query().aggregate({ values: { 'n"; DROP TABLE posts; --': count() } }),
        'invalid_aggregate',
      ],
      [
        'upper-case alias',
        () => Post.query().aggregate({ values: { Total: count() } }),
        'invalid_aggregate',
      ],
      [
        'helper-looking alias',
        () => Post.query().aggregate({ values: { n__count: count() } }),
        'invalid_aggregate',
      ],
      [
        'alias in by and values',
        () => Post.query().aggregate({ by: { n: 'status' }, values: { n: count() } }),
        'invalid_aggregate',
      ],
      [
        'unknown group column',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { s: 'status; --' }, values: { n: count() } },
          ]) as Promise<unknown>,
        'unknown_column',
      ],
      [
        'hidden group column',
        () =>
          Reflect.apply(User.query().aggregate, User.query(), [
            { by: { p: 'password' }, values: { n: count() } },
          ]) as Promise<unknown>,
        'unknown_column',
      ],
      [
        'hidden value column',
        () =>
          Reflect.apply(User.query().aggregate, User.query(), [
            { values: { m: max('api_token') } },
          ]) as Promise<unknown>,
        'unknown_column',
      ],
      [
        'text group key',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { b: 'body' }, values: { n: count() } },
          ]) as Promise<unknown>,
        'not_aggregatable',
      ],
      [
        'raw timestamp group key',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { t: 'created_at' }, values: { n: count() } },
          ]) as Promise<unknown>,
        'not_aggregatable',
      ],
      [
        'bucket unit injection',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            {
              by: {
                d: { kind: 'bucket', column: 'created_at', unit: "day', c) --", timeZone: 'UTC' },
              },
              values: { n: count() },
            },
          ]) as Promise<unknown>,
        'invalid_bucket',
      ],
      [
        'bucket time zone',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            {
              by: {
                d: { kind: 'bucket', column: 'created_at', unit: 'day', timeZone: 'Europe/Berlin' },
              },
              values: { n: count() },
            },
          ]) as Promise<unknown>,
        'invalid_bucket',
      ],
      [
        'hour on a date column',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { d: bucket('published_on', 'hour') }, values: { n: count() } },
          ]) as Promise<unknown>,
        'invalid_bucket',
      ],
      [
        'bucket on a number',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { d: bucket('view_count', 'day') }, values: { n: count() } },
          ]) as Promise<unknown>,
        'invalid_bucket',
      ],
      [
        'order by an exact avg',
        () =>
          Post.query().aggregate({
            by: { status: 'status' },
            values: { m: avg('view_count') },
            orderBy: [['m', 'desc']],
          }),
        'invalid_aggregate',
      ],
      [
        'order by an unknown alias',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { status: 'status' }, values: { n: count() }, orderBy: [['nope', 'asc']] },
          ]) as Promise<unknown>,
        'invalid_aggregate',
      ],
      [
        'order direction injection',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { by: { status: 'status' }, values: { n: count() }, orderBy: [['n', 'desc; DROP']] },
          ]) as Promise<unknown>,
        'invalid_aggregate',
      ],
      [
        'limit above maxGroups',
        () =>
          Post.query().aggregate(
            { by: { status: 'status' }, values: { n: count() }, limit: 11 },
            { maxGroups: 10 },
          ),
        'invalid_aggregate',
      ],
      [
        'limit without by',
        () => Post.query().aggregate({ values: { n: count() }, limit: 1 }),
        'invalid_aggregate',
      ],
      [
        'orderBy without by',
        () => Post.query().aggregate({ values: { n: count() }, orderBy: [['n', 'desc']] }),
        'invalid_aggregate',
      ],
      [
        'builder limit',
        () =>
          Post.query()
            .limit(10)
            .aggregate({ values: { n: count() } }),
        'invalid_aggregate',
      ],
      [
        'builder offset',
        () =>
          Post.query()
            .offset(1)
            .aggregate({ values: { n: count() } }),
        'invalid_aggregate',
      ],
      [
        'after with()',
        () =>
          Post.query()
            .with('author')
            .aggregate({ values: { n: count() } }),
        'invalid_aggregate',
      ],
      [
        'after withCount()',
        () =>
          Post.query()
            .withCount('tags')
            .aggregate({ values: { n: count() } }),
        'invalid_aggregate',
      ],
      ['empty values', () => Post.query().aggregate({ values: {} }), 'invalid_aggregate'],
      [
        'not a spec',
        () =>
          Reflect.apply(Post.query().aggregate, Post.query(), [
            { values: { n: 'COUNT(*)' } },
          ]) as Promise<unknown>,
        'invalid_aggregate',
      ],
      [
        'maxGroups out of range',
        () => Post.query().aggregate({ values: { n: count() } }, { maxGroups: 0 }),
        'invalid_aggregate',
      ],
    ]

    test.each(misuse)('%s', async (_name, attempt, code) => {
      expect(codeOf(await rejectionOf(attempt))).toBe(code)
    })
  })
}

describe.each(engines)('grouped aggregates on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})

describe('readBucket (pure)', () => {
  test('parses the documented formats and fails closed on anything else', () => {
    expect(readBucket('2024-03-04', 'week', 'timestamp')).toEqual(
      new Date('2024-03-04T00:00:00.000Z'),
    )
    expect(readBucket('2024-03-04T05:00:00Z', 'hour', 'timestamp')).toEqual(
      new Date('2024-03-04T05:00:00.000Z'),
    )
    expect(readBucket('2024-03-04', 'day', 'date')).toBe('2024-03-04')
    expect(readBucket(null, 'day', 'date')).toBeNull()
    for (const bad of ['2024-3-4', '2024-03-04T05:30:00Z', 'x', '2024-03-04 00:00:00']) {
      expect(() => readBucket(bad, bad.includes('T') ? 'hour' : 'day', 'timestamp')).toThrow(
        /unexpected format/,
      )
    }
  })
})
