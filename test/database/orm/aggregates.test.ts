/**
 * Scalar aggregates (RFC-0014 §1, §2, §3): `sum`, `avg`, `min`, `max` and `count(column)`.
 *
 * Runs on every engine. Besides the happy path it attacks the surface: hidden and unknown columns
 * (same answer, no oracle), identifier injection through the column name, a tenant reading another
 * tenant's rows through an aggregate, soft-deleted rows, wrong column kinds, exact decimal text that
 * a JavaScript `number` would round, and the SQLite precision limit.
 */
import { describe, expect, test } from 'vitest'
import { OrmUsageError, runWithTenant } from '../../../src/database/index.ts'
import {
  exactAverage,
  exactSum,
  isAggregateOverflow,
  planAggregate,
  safeCount,
} from '../../../src/database/orm/aggregates.ts'
import { aggregateSql } from '../../../src/database/sql/compile.ts'
import { mysqlGrammar, sqliteGrammar } from '../../../src/database/sql/grammar.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { User } from './fixtures/app/models/user.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'
const asA = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(A, fn)
const asB = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(B, fn)

async function rejectionOf(attempt: () => Promise<unknown>): Promise<unknown> {
  try {
    await attempt()
  } catch (error) {
    return error
  }
  return undefined
}

async function seedPosts(): Promise<void> {
  const ada = await makeUser('Ada')
  const views = [3, 10, 100]
  for (const [index, count] of views.entries()) {
    const post = await makePost(ada, `Post ${String(index)}`, index === 0 ? 'draft' : 'published')
    post.forceFill({ view_count: count })
    await post.save()
  }
}

function suite(engine: Engine): void {
  useEngine(engine)

  describe('exact sums and averages', () => {
    test('a decimal sum is exact text at the column scale (no float rounding)', async () => {
      await asA(async () => {
        // 0.1 + 0.2 in a JS number is 0.30000000000000004; the exact sum must be "0.30".
        await Project.create({ name: 'One', budget: '0.10' })
        await Project.create({ name: 'Two', budget: '0.20' })
        await Project.create({ name: 'Three', budget: '-1.05' })
        expect(await Project.query().sum('budget')).toBe('-0.75')
        expect(await Project.query().whereIn('name', ['One', 'Two']).sum('budget')).toBe('0.30')
      })
    })

    test('an integer sum is exact text with no decimals', async () => {
      await seedPosts()
      expect(await Post.query().sum('view_count')).toBe('113')
      expect(await Post.query().where('status', 'published').sum('view_count')).toBe('110')
    })

    test('avg is computed exactly, half away from zero, with scale + 4 decimals', async () => {
      await seedPosts()
      // (3 + 10 + 100) / 3 = 37.666666… → 37.6667 (scale 0 + 4 decimals)
      expect(await Post.query().avg('view_count')).toBe('37.6667')
      await asA(async () => {
        await Project.create({ name: 'One', budget: '10.00' })
        await Project.create({ name: 'Two', budget: '0.01' })
        await Project.create({ name: 'Three', budget: '0.00' })
        // 10.01 / 3 = 3.336666… → 3.336667 (scale 2 + 4)
        expect(await Project.query().avg('budget')).toBe('3.336667')
      })
    })

    test('an empty set gives null for sum/avg/min/max and 0 for count', async () => {
      expect(await Post.query().sum('view_count')).toBeNull()
      expect(await Post.query().avg('view_count')).toBeNull()
      expect(await Post.query().min('created_at')).toBeNull()
      expect(await Post.query().max('view_count')).toBeNull()
      expect(await Post.query().count('category_id')).toBe(0)
    })

    test('scalar aggregates ignore limit, offset and order, like count()', async () => {
      await seedPosts()
      expect(
        await Post.query().orderBy('view_count', 'desc').limit(1).offset(1).sum('view_count'),
      ).toBe('113')
    })
  })

  describe('min, max and count(column)', () => {
    test('min/max come back through the row casts', async () => {
      await seedPosts()
      expect(await Post.query().min('view_count')).toBe(3)
      expect(await Post.query().max('view_count')).toBe(100)
      const first = await Post.query().min('created_at')
      expect(first).toBeInstanceOf(Date)
      await asA(async () => {
        await Project.create({ name: 'One', budget: '12.50' })
        await Project.create({ name: 'Two', budget: '7.25' })
        expect(await Project.query().max('budget')).toBe('12.50')
        expect(await Project.query().min('budget')).toBe('7.25')
      })
    })

    test('count(column) counts non-NULL values only', async () => {
      await seedPosts()
      expect(await Post.query().count()).toBe(3)
      expect(await Post.query().count('category_id')).toBe(0)
      expect(await Post.query().count('view_count')).toBe(3)
    })
  })

  describe('scoping (Invariant S)', () => {
    test('soft-deleted rows are left out, and come back with withTrashed()/onlyTrashed()', async () => {
      await seedPosts()
      const doomed = await Post.query().where('view_count', 100).firstOrFail()
      await doomed.delete()
      expect(await Post.query().sum('view_count')).toBe('13')
      expect(await Post.query().max('view_count')).toBe(10)
      expect(await Post.query().withTrashed().sum('view_count')).toBe('113')
      expect(await Post.query().onlyTrashed().sum('view_count')).toBe('100')
    })

    test("a tenant never aggregates another tenant's rows, even through orWhere", async () => {
      await asA(() => Project.create({ name: 'Apollo', budget: '100.00' }))
      await asB(() => Project.create({ name: 'Borealis secret', budget: '999.00' }))
      expect(await asA(() => Project.query().sum('budget'))).toBe('100.00')
      expect(await asA(() => Project.query().max('budget'))).toBe('100.00')
      expect(await asA(() => Project.query().count('budget'))).toBe(1)
      // The developer's OR is wrapped in parentheses before the tenant condition is AND-ed on.
      expect(
        await asA(() =>
          Project.query()
            .where('name', 'Borealis secret')
            .orWhere('budget', '>', '0')
            .sum('budget'),
        ),
      ).toBe('100.00')
      expect(await asB(() => Project.query().avg('budget'))).toBe('999.000000')
    })

    test('a tenant table refuses an aggregate without an active tenant (fail closed)', async () => {
      await expect(Project.query().sum('budget')).rejects.toThrow()
    })

    test('relation builders keep their join and foreign-key scope', async () => {
      await seedPosts()
      const grace = await makeUser('Grace')
      const other = await makePost(grace, 'Other')
      other.forceFill({ view_count: 5000 })
      await other.save()
      const ada = await User.query().where('name', 'Ada').firstOrFail()
      expect(await ada.posts().sum('view_count')).toBe('113')
      expect(await grace.posts().max('view_count')).toBe(5000)
    })
  })

  describe('attacks on the column name', () => {
    const attempts = [
      'view_count) FROM users; --',
      'view_count"',
      'posts.view_count',
      '*',
      'nowhere',
    ] as const

    test.each(attempts)('%s is refused as unknown_column before any SQL', async (name) => {
      // Reflect.apply: a name chosen at run time, as JS (or a request) could pass it.
      for (const fn of ['sum', 'avg', 'min', 'max', 'count'] as const) {
        const query = Post.query()
        const error = await rejectionOf(() => Reflect.apply(query[fn], query, [name]))
        expect(error).toBeInstanceOf(OrmUsageError)
        expect((error as OrmUsageError).code).toBe('unknown_column')
      }
    })

    test('hidden columns answer exactly like missing ones, in every aggregate', async () => {
      await makeUser('Ada')
      const missing = await rejectionOf(() => {
        const query = User.query()
        return Reflect.apply(query.max, query, ['nowhere'])
      })
      for (const fn of ['sum', 'avg', 'min', 'max', 'count'] as const) {
        for (const hidden of ['password', 'api_token', 'backup_phrase', 'internal_note']) {
          const query = User.query()
          const error = await rejectionOf(() => Reflect.apply(query[fn], query, [hidden]))
          expect(error).toBeInstanceOf(OrmUsageError)
          expect((error as OrmUsageError).code).toBe('unknown_column')
          // Word for word the answer a missing column gets (no hint lists a hidden column).
          expect((error as Error).message).toBe(
            (missing as Error).message.replace('nowhere', hidden),
          )
        }
      }
    })

    test('wrong column kinds are refused with not_aggregatable', async () => {
      const cases: readonly (readonly ['sum' | 'avg' | 'min' | 'max', string])[] = [
        ['sum', 'title'],
        ['avg', 'status'],
        ['sum', 'created_at'],
        ['min', 'title'],
        ['max', 'meta'],
        ['min', 'status'],
      ]
      for (const [fn, column] of cases) {
        const query = Post.query()
        const error = await rejectionOf(() => Reflect.apply(query[fn], query, [column]))
        expect(error).toBeInstanceOf(OrmUsageError)
        expect((error as OrmUsageError).code).toBe('not_aggregatable')
      }
      const users = User.query()
      const boolean = await rejectionOf(() => Reflect.apply(users.max, users, ['is_admin']))
      expect((boolean as OrmUsageError).code).toBe('not_aggregatable')
    })
  })
}

describe.each(engines)('scalar aggregates on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})

describe('exact value helpers (pure)', () => {
  test('exactSum normalises engine text and SQLite scaled integers', () => {
    expect(exactSum('125050', 2, true)).toBe('1250.50')
    expect(exactSum('-5', 2, true)).toBe('-0.05')
    expect(exactSum('0', 2, true)).toBe('0.00')
    expect(exactSum('1250.5000', 2, false)).toBe('1250.50')
    expect(exactSum('1250.5', 2, false)).toBe('1250.50')
    expect(exactSum('-0.00', 2, false)).toBe('0.00')
    expect(exactSum('9007199254740993', 0, false)).toBe('9007199254740993')
    expect(exactSum(null, 2, false)).toBeNull()
  })

  test('exactSum fails closed on anything but plain decimal text', () => {
    for (const bad of ['1e5', '1,000', ' 1', 'NaN', '0x10', '', '1.234']) {
      expect(() => exactSum(bad, 2, false)).toThrow(/unexpected format|more decimals/)
    }
    expect(() => exactSum('12.5', 2, true)).toThrow(/fractional/)
  })

  test('exactAverage rounds half away from zero, identically for any sign', () => {
    expect(exactAverage('10.00', 3, 2)).toBe('3.333333')
    expect(exactAverage('-10.00', 3, 2)).toBe('-3.333333')
    expect(exactAverage('20.00', 3, 2)).toBe('6.666667')
    expect(exactAverage('-20.00', 3, 2)).toBe('-6.666667')
    expect(exactAverage('1', 8, 0)).toBe('0.1250')
    expect(exactAverage('0.00005', 1, 0)).toBe('0.0000')
    expect(exactAverage(null, 0, 2)).toBeNull()
    expect(exactAverage('5', 0, 0)).toBeNull()
  })

  test('safeCount refuses counts past 2^53 - 1 (never rounds)', () => {
    expect(safeCount('42', 'posts', 'id')).toBe(42)
    expect(safeCount(7n, 'posts', 'id')).toBe(7)
    expect(safeCount(null, 'posts', 'id')).toBe(0)
    expect(() => safeCount('9007199254740993', 'posts', 'id')).toThrow(/out of range/)
    expect(() => safeCount('-1', 'posts', 'id')).toThrow(/unexpected format/)
  })

  test('SQLite refuses an exact decimal sum above precision 15, accepts 15', () => {
    const column = (precision: number) =>
      ({ name: 'amount', kind: 'decimal', nullable: false, precision, scale: 2 }) as const
    expect(planAggregate('t', column(15), 'sum', 'sqlite')).toEqual({
      mode: 'exact',
      scale: 2,
      scaleFactor: '100',
    })
    expect(() => planAggregate('t', column(16), 'sum', 'sqlite')).toThrow(
      /can't be exact on SQLite/,
    )
    expect(() => planAggregate('t', column(16), 'avg', 'sqlite')).toThrow(OrmUsageError)
    // min/max stay allowed: they return the stored value.
    expect(planAggregate('t', column(16), 'max', 'sqlite')).toEqual({ mode: 'value' })
    expect(planAggregate('t', column(30), 'sum', 'postgres')).toEqual({ mode: 'exact', scale: 2 })
    expect(
      planAggregate('t', { name: 'ratio', kind: 'double', nullable: true }, 'avg', 'mysql'),
    ).toEqual({ mode: 'double' })
  })

  test('the compiler emits only a power-of-ten scale factor, and casts to CHAR on MySQL', () => {
    const column = { alias: 'projects', column: 'budget' }
    const rendered = sqliteGrammar.render(
      aggregateSql(
        { kind: 'aggregate', fn: 'sum', column, asText: true, scaleFactor: '100', as: 'aggregate' },
        sqliteGrammar,
      ),
    )
    expect(rendered.sql).toBe(
      'CAST(SUM(CAST(ROUND("projects"."budget" * 100) AS INTEGER)) AS TEXT)',
    )
    expect(
      mysqlGrammar.render(
        aggregateSql({ kind: 'aggregate', fn: 'sum', column, asText: true, as: 'a' }, mysqlGrammar),
      ).sql,
    ).toBe('CAST(SUM(`projects`.`budget`) AS CHAR)')
    expect(() =>
      aggregateSql(
        {
          kind: 'aggregate',
          fn: 'sum',
          column,
          asText: true,
          scaleFactor: '1); DROP TABLE x; --',
          as: 'a',
        },
        sqliteGrammar,
      ),
    ).toThrow(/power of ten/)
  })

  test('isAggregateOverflow recognises the engines overflow errors only', () => {
    expect(isAggregateOverflow(new Error('integer overflow'), 'sqlite')).toBe(true)
    expect(isAggregateOverflow(Object.assign(new Error('x'), { errno: 1690 }), 'mysql')).toBe(true)
    expect(isAggregateOverflow(new Error('integer overflow'), 'postgres')).toBe(false)
    expect(isAggregateOverflow('integer overflow', 'sqlite')).toBe(false)
  })
})
