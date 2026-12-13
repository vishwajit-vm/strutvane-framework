/**
 * `selectRows()` (RFC-0014 §1): plain, frozen, typed rows with the model's casts, scoped like
 * `get()`. Attacks: hidden and unknown columns (same answer as missing), identifier injection,
 * soft-deleted rows, another tenant's rows, and combining it with relations or aggregates.
 */
import { describe, expect, test } from 'vitest'
import { count, OrmUsageError, runWithTenant } from '../../../src/database/index.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { User } from './fixtures/app/models/user.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

function codeOf(attempt: () => unknown): string | undefined {
  try {
    attempt()
  } catch (error) {
    return error instanceof OrmUsageError ? error.code : 'not-an-orm-usage-error'
  }
  return undefined
}

async function asyncCodeOf(attempt: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt()
  } catch (error) {
    return error instanceof OrmUsageError ? error.code : 'not-an-orm-usage-error'
  }
  return undefined
}

function suite(engine: Engine): void {
  useEngine(engine)

  test('returns frozen plain rows with only the asked columns, casts applied', async () => {
    const ada = await makeUser('Ada')
    await makePost(ada, 'First', 'published')
    await makePost(ada, 'Second')
    const rows = await Post.query()
      .selectRows('id', 'title', 'status', 'created_at', 'id')
      .orderBy('title')
      .get()
    expect(rows.map((row) => Object.keys(row))).toEqual([
      ['id', 'title', 'status', 'created_at'],
      ['id', 'title', 'status', 'created_at'],
    ])
    expect(rows.map((row) => [row.title, row.status])).toEqual([
      ['First', 'published'],
      ['Second', 'draft'],
    ])
    expect(rows[0]?.created_at).toBeInstanceOf(Date)
    expect(typeof rows[0]?.id).toBe('number')
    expect(Object.isFrozen(rows[0])).toBe(true)
    expect(rows[0]).not.toHaveProperty('save')
  })

  test('first(), paginate() and decimals work on plain rows', async () => {
    await runWithTenant(A, async () => {
      await Project.create({ name: 'Apollo', budget: '100.50' })
      expect(await Project.query().selectRows('name', 'budget').first()).toEqual({
        name: 'Apollo',
        budget: '100.50',
      })
      const page = await Project.query().selectRows('name').paginate(10)
      expect(page.data).toEqual([{ name: 'Apollo' }])
    })
  })

  test("soft-deleted rows and another tenant's rows never appear", async () => {
    const ada = await makeUser('Ada')
    const gone = await makePost(ada, 'Gone')
    await makePost(ada, 'Kept')
    await gone.delete()
    expect(await Post.query().selectRows('title').get()).toEqual([{ title: 'Kept' }])
    await runWithTenant(A, () => Project.create({ name: 'Apollo', budget: '1.00' }))
    await runWithTenant(B, () => Project.create({ name: 'Borealis secret', budget: '2.00' }))
    expect(
      await runWithTenant(A, () =>
        Project.query()
          .where('name', 'Borealis secret')
          .orWhere('budget', '>', '0')
          .selectRows('name')
          .get(),
      ),
    ).toEqual([{ name: 'Apollo' }])
  })

  test('hidden, unknown and injected column names are refused alike', () => {
    for (const name of [
      'password',
      'api_token',
      'backup_phrase',
      'internal_note',
      'nowhere',
      'id) FROM users; --',
    ]) {
      const query = User.query()
      expect(codeOf(() => Reflect.apply(query.selectRows, query, ['id', name]))).toBe(
        'unknown_column',
      )
    }
  })

  test('relations, aggregates, cursor pages and an empty list are refused', async () => {
    expect(codeOf(() => Post.query().with('author').selectRows('id'))).toBe('invalid_select')
    expect(codeOf(() => Post.query().withCount('tags').selectRows('id'))).toBe('invalid_select')
    expect(codeOf(() => Post.query().selectRows('id').with('author'))).toBe('invalid_select')
    expect(codeOf(() => Post.query().selectRows('id').withCount('tags'))).toBe('invalid_select')
    expect(codeOf(() => Reflect.apply(Post.query().selectRows, Post.query(), []))).toBe(
      'invalid_select',
    )
    expect(
      await asyncCodeOf(() =>
        Post.query()
          .selectRows('id')
          .aggregate({ values: { n: count() } }),
      ),
    ).toBe('invalid_aggregate')
    expect(await asyncCodeOf(() => Post.query().selectRows('id').cursorPaginate(10))).toBe(
      'invalid_select',
    )
  })
}

describe.each(engines)('selectRows on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
