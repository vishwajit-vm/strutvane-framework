/**
 * RFC-0042 W1: `Builder.update(values)` and `Builder.lockForUpdate()` on every engine (MySQL,
 * MariaDB, PostgreSQL in containers; PGlite and SQLite in process).
 *
 * What is proven:
 * - update() counts **matched** rows (a value set to itself still counts), so it works as a
 *   compare-and-set; two racing transactions: exactly one wins;
 * - it is scoped exactly like get(): soft deletes, global scopes, the tenant (a crafted OR can't
 *   widen it), RLS under a non-owner role; a property test checks it matches the rows get() returns;
 * - values go through the model's casts and JSON serialisation; updated_at comes from the app clock;
 * - every refused shape throws its code before any SQL runs;
 * - lockForUpdate(): refused outside a transaction and on counts, aggregates, pages and joins; a
 *   second locker waits for the first to commit (pooled engines); the lock-the-parent cap pattern
 *   never exceeds its cap under concurrency.
 */
import fc from 'fast-check'
import { afterEach, describe, expect, test } from 'vitest'
import { createTestClock, systemClock } from '../../../src/core/clock.ts'
import {
  configureOrm,
  OrmUsageError,
  runWithTenant,
  sql,
  TenantRequiredError,
  transaction,
} from '../../../src/database/index.ts'
import { Post, PublishedPost } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { Task } from './fixtures/app/models/task.ts'
import { User } from './fixtures/app/models/user.ts'
import { execute } from './support/ddl.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'
const asA = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(A, fn)
const asB = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(B, fn)

afterEach(() => {
  configureOrm({ clock: systemClock })
})

/** The error `work` throws, or a failure when it doesn't. */
async function thrown(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work()
  } catch (error) {
    return error
  }
  throw new Error('expected an error')
}

/** The `OrmUsageError` code `work` throws. */
async function usageCode(work: () => Promise<unknown>): Promise<string> {
  const error = await thrown(work)
  if (!(error instanceof OrmUsageError)) throw error
  return error.code
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A promise and the function that settles it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

function suite(engine: Engine): void {
  const connection = useEngine(engine)
  const pooled = engine.name === 'mysql' || engine.name === 'mariadb' || engine.name === 'postgres'

  describe('update()', () => {
    test('returns the rows matched: a compare-and-set, also when the value is unchanged', async () => {
      const ada = await makeUser('Ada')
      const first = await makePost(ada, 'One')
      await makePost(ada, 'Two')
      await makePost(ada, 'Three', 'published')
      expect(await Post.query().where('status', 'draft').update({ body: 'drafted' })).toBe(2)
      // Same value again: matched, not changed. MySQL/MariaDB rely on CLIENT_FOUND_ROWS here.
      expect(await Post.query().where('status', 'draft').update({ body: 'drafted' })).toBe(2)
      // Compare-and-set: the first claim wins, the second matches nothing.
      const claim = () =>
        Post.query().where('id', first.id).where('status', 'draft').update({ status: 'published' })
      expect(await claim()).toBe(1)
      expect(await claim()).toBe(0)
      expect((await Post.query().where('body', 'drafted').get()).length).toBe(2)
    })

    test('soft-deleted rows are left alone unless withTrashed(); global scopes apply', async () => {
      const ada = await makeUser('Ada')
      const gone = await makePost(ada, 'Gone')
      await gone.delete()
      const draft = await makePost(ada, 'Draft')
      await makePost(ada, 'Live', 'published')
      expect(await Post.query().where('id', gone.id).update({ body: 'x' })).toBe(0)
      expect(await Post.query().withTrashed().where('id', gone.id).update({ body: 'x' })).toBe(1)
      // PublishedPost's global scope keeps the draft out, even when it is named.
      expect(await PublishedPost.query().where('id', draft.id).update({ title: 'Nope' })).toBe(0)
      expect(await PublishedPost.query().where('title', 'Live').update({ title: 'Live 2' })).toBe(1)
      expect((await Post.query().find(draft.id))?.title).toBe('Draft')
    })

    test('values go through casts and JSON serialisation, like save()', async () => {
      const ada = await makeUser('Ada')
      const post = await makePost(ada, 'Meta')
      expect(await User.query().where('id', ada.id).update({ email: '  ADA@Example.TEST ' })).toBe(
        1,
      )
      expect((await User.query().find(ada.id))?.email).toBe('ada@example.test')
      const meta = { tags: ['a', 'b'], pinned: true }
      expect(await Post.query().where('id', post.id).update({ meta })).toBe(1)
      expect((await Post.query().find(post.id))?.meta).toEqual(meta)
    })

    test('updated_at comes from the app clock; created_at is left alone', async () => {
      const start = Date.UTC(2032, 2, 3, 4, 5, 6, 789)
      const clock = createTestClock(start)
      configureOrm({ clock })
      const post = await makePost(await makeUser('Ada'), 'Clocked')
      clock.advance(90_000)
      expect(await Post.query().where('id', post.id).update({ body: 'later' })).toBe(1)
      const row = await Post.query().find(post.id)
      expect(row?.created_at?.getTime()).toBe(start)
      expect(row?.updated_at?.getTime()).toBe(start + 90_000)
    })

    test('a NOT NULL column refuses null before any SQL runs', async () => {
      const post = await makePost(await makeUser('Ada'), 'Strict')
      const error = await thrown(() =>
        Post.query()
          .where('id', post.id)
          .update({ title: null as never }),
      )
      expect(error).toBeInstanceOf(Error)
      expect((await Post.query().find(post.id))?.title).toBe('Strict')
    })

    test('refused shapes, each with its code', async () => {
      const ada = await makeUser('Ada')
      await makePost(ada, 'Shape')
      const statements: string[] = []
      const stop = connection().onQuery((event) => statements.push(event.sql))
      try {
        expect(await usageCode(() => Post.query().update({ body: 'all' }))).toBe(
          'update_without_condition',
        )
        expect(
          await usageCode(() =>
            Post.query()
              .where(() => undefined)
              .update({ body: 'all' }),
          ),
        ).toBe('update_without_condition')
        for (const column of ['id', 'created_at', 'updated_at', 'deleted_at'] as const)
          expect(
            await usageCode(() =>
              Post.query()
                .where('title', 'Shape')
                .update({ [column]: null }),
            ),
          ).toBe('update_forbidden_column')
        const shapes: readonly (() => Promise<number>)[] = [
          () => Post.query().where('title', 'Shape').orderBy('id').update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').latest().update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').limit(1).update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').offset(1).update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').with('author').update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').withCount('tags').update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').lockForUpdate().update({ body: 'x' }),
          () => Post.query().where('title', 'Shape').update({}),
          () =>
            Post.query()
              .where('title', 'Shape')
              .update({ body: undefined } as never),
          // whereHas that reads the table being updated: MySQL error 1093, refused everywhere.
          () =>
            User.query()
              .where('name', 'Ada')
              .whereHas('posts', (posts) => posts.whereHas('author' as never))
              .update({ name: 'Eve' }),
        ]
        for (const shape of shapes) expect(await usageCode(shape)).toBe('update_unsupported')
        expect(
          await usageCode(() =>
            Post.query()
              .where('title', 'Shape')
              .update({ titel: 'typo' } as never),
          ),
        ).toBe('unknown_column')
      } finally {
        stop()
      }
      // Nothing reached the database: every refusal happened before SQL was built.
      expect(statements.filter((text) => /^UPDATE/i.test(text))).toEqual([])
    })

    test('property: update() matches exactly the rows get() returns', async () => {
      const ada = await makeUser('Ada')
      const statuses = ['draft', 'published'] as const
      for (let index = 0; index < 12; index++) {
        const post = await makePost(ada, `P${index}`, statuses[index % 2])
        if (index % 3 === 0) post.view_count = index
        if (index % 4 === 0) post.body = `b${index % 3}`
        await post.save()
        if (index % 5 === 4) await post.delete()
      }
      let round = 0
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            status: fc.option(fc.constantFrom(...statuses), { nil: undefined }),
            minViews: fc.option(fc.integer({ min: 0, max: 12 }), { nil: undefined }),
            body: fc.option(fc.constantFrom('b0', 'b1', 'b2'), { nil: undefined }),
            bodyNull: fc.boolean(),
            either: fc.boolean(),
          }),
          async (filter) => {
            round += 1
            const build = () => {
              const query = Post.query().where('id', '>', 0)
              if (filter.status !== undefined) query.where('status', filter.status)
              if (filter.minViews !== undefined) query.where('view_count', '>=', filter.minViews)
              if (filter.body !== undefined)
                query.where((group) => {
                  group.where('body', filter.body ?? null)
                  if (filter.either) group.orWhere('status', 'published')
                })
              if (filter.bodyNull) query.whereNull('body')
              return query
            }
            const expected = (await build().get()).map((post) => post.id).sort((a, b) => a - b)
            const marker = `m${round}`
            expect(await build().update({ title: marker })).toBe(expected.length)
            const marked = (await Post.query().withTrashed().where('title', marker).get())
              .map((post) => post.id)
              .sort((a, b) => a - b)
            expect(marked).toEqual(expected)
          },
        ),
        { numRuns: 25 },
      )
    })

    test('two transactions race a compare-and-set: exactly one wins', async () => {
      const post = await makePost(await makeUser('Ada'), 'Race')
      const claim = () =>
        Post.query().where('id', post.id).where('status', 'draft').update({ status: 'published' })
      const firstDone = gate()
      const release = gate()
      const first = transaction(async () => {
        const won = await claim()
        firstDone.open()
        await release.wait
        return won
      })
      await firstDone.wait
      const second = transaction(claim)
      // The second claim waits on the first's row lock (pooled engines) or for the connection
      // (single-connection engines); either way it sees the committed winner.
      setTimeout(release.open, 100)
      expect(await Promise.all([first, second])).toEqual([1, 0])
    })
  })

  describe('update() and tenancy', () => {
    test("tenant A can't update tenant B's row, even with its id or a crafted OR", async () => {
      const projectB = await asB(() => Project.create({ name: 'Borealis', budget: '9.00' }))
      await asA(() => Project.create({ name: 'Apollo', budget: '1.00' }))
      await asA(async () => {
        expect(await Project.query().where('id', projectB.id).update({ name: 'Hacked' })).toBe(0)
        // The developer's conditions are parenthesised; the tenant is AND-ed outside them.
        expect(
          await Project.query()
            .where('id', projectB.id)
            .orWhere('name', 'Borealis')
            .update({ name: 'Hacked' }),
        ).toBe(0)
        expect(
          await usageCode(() =>
            Project.query()
              .where('id', projectB.id)
              .update({ tenant_id: A } as never),
          ),
        ).toBe('update_forbidden_column')
        expect(await Project.query().where('name', 'Apollo').update({ budget: '2.50' })).toBe(1)
      })
      expect((await asB(() => Project.query().find(projectB.id)))?.name).toBe('Borealis')
    })

    test('without a tenant, an update of a tenant table is refused', async () => {
      const error = await thrown(() =>
        Project.query().where('name', 'Apollo').update({ name: 'X' }),
      )
      expect(error).toBeInstanceOf(TenantRequiredError)
    })

    if (engine.dialect === 'postgres') {
      test('PostgreSQL RLS (non-owner role): a bypassed scope still updates only the tenant', async () => {
        const projectB = await asB(() => Project.create({ name: 'Borealis', budget: '9.00' }))
        await asA(() => Project.create({ name: 'Apollo', budget: '1.00' }))
        const db = connection()
        for (const statement of [
          'ALTER TABLE projects ENABLE ROW LEVEL SECURITY',
          'ALTER TABLE projects FORCE ROW LEVEL SECURITY',
          "CREATE POLICY w1_isolation ON projects AS RESTRICTIVE FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)",
          'CREATE POLICY w1_access ON projects AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)',
          'DO $$ BEGIN CREATE ROLE w1_app NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$',
          'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO w1_app',
          'SET ROLE w1_app',
        ])
          await execute(db, statement)
        try {
          const touched = await asA(() =>
            Project.query()
              .unsafeWithoutTenancy('W1 RLS backstop check')
              .where('name', '!=', 'nobody')
              .update({ name: 'Renamed' }),
          )
          expect(touched).toBe(1)
        } finally {
          await execute(db, 'RESET ROLE')
          await execute(db, 'ALTER TABLE projects NO FORCE ROW LEVEL SECURITY')
          await execute(db, 'ALTER TABLE projects DISABLE ROW LEVEL SECURITY')
        }
        expect((await asB(() => Project.query().find(projectB.id)))?.name).toBe('Borealis')
      })
    }
  })

  describe('lockForUpdate()', () => {
    test('outside a transaction it is refused', async () => {
      await makePost(await makeUser('Ada'), 'Lock')
      expect(await usageCode(() => Post.query().where('title', 'Lock').lockForUpdate().get())).toBe(
        'lock_outside_transaction',
      )
      expect(
        await usageCode(() => Post.query().where('title', 'Lock').lockForUpdate().first()),
      ).toBe('lock_outside_transaction')
    })

    test('counts, aggregates, pages and joins are refused', async () => {
      const project = await asA(() => Project.create({ name: 'Apollo', budget: '1.00' }))
      await transaction(async () => {
        const refused: readonly (() => Promise<unknown>)[] = [
          () => Post.query().lockForUpdate().count(),
          () => Post.query().lockForUpdate().count('id'),
          () => Post.query().lockForUpdate().sum('view_count'),
          () => Post.query().lockForUpdate().max('view_count'),
          () =>
            Post.query()
              .lockForUpdate()
              .aggregate({ values: { n: 'count' } } as never),
          () => Post.query().lockForUpdate().paginate(10),
          () => Post.query().lockForUpdate().cursorPaginate(10),
        ]
        for (const work of refused) expect(await usageCode(work)).toBe('lock_unsupported_query')
      })
      // A relation subquery never locks: lockForUpdate() inside its callback is refused, not ignored.
      await transaction(async () => {
        expect(
          await usageCode(() =>
            User.query()
              .whereHas('posts', (posts) => {
                posts.lockForUpdate()
              })
              .get(),
          ),
        ).toBe('lock_unsupported_query')
        expect(
          await usageCode(() =>
            User.query()
              .where('name', 'Nobody')
              .orWhere((group) => {
                group.whereHas('posts', (posts) => {
                  posts.where('title', 'x').lockForUpdate()
                })
              })
              .first(),
          ),
        ).toBe('lock_unsupported_query')
      })
      // A where() group keeps only its conditions: a lock inside it is refused, not dropped.
      await transaction(async () => {
        expect(
          await usageCode(() =>
            Post.query()
              .where((group) => {
                group.where('title', 'Lock').lockForUpdate()
              })
              .first(),
          ),
        ).toBe('lock_unsupported_query')
        expect(
          await usageCode(() =>
            Post.query()
              .where('title', 'A')
              .orWhere((group) => {
                group.where('title', 'B').lockForUpdate()
              })
              .get(),
          ),
        ).toBe('lock_unsupported_query')
      })
      // belongsToMany reads through a join with the pivot: that would lock the pivot rows too.
      await asA(() =>
        transaction(async () => {
          expect(await usageCode(() => project.labels().lockForUpdate().get())).toBe(
            'lock_unsupported_query',
          )
        }),
      )
    })

    test('inside a transaction it reads the rows, with FOR UPDATE where the engine has it', async () => {
      const post = await makePost(await makeUser('Ada'), 'Lock')
      const statements: string[] = []
      const stop = connection().onQuery((event) => statements.push(event.sql))
      try {
        const found = await transaction(() =>
          Post.query().where('id', post.id).with('author').lockForUpdate().first(),
        )
        expect(found?.id).toBe(post.id)
        expect(found?.author?.name).toBe('Ada')
      } finally {
        stop()
      }
      const locking = statements.filter((text) => text.endsWith(' FOR UPDATE'))
      if (engine.dialect === 'sqlite') {
        expect(locking).toEqual([])
        expect(statements).toContain('BEGIN IMMEDIATE')
      } else {
        // Only the posts read locks; the eager load of the author is a separate, plain read.
        expect(locking).toHaveLength(1)
        expect(locking[0]).toMatch(/FROM .posts./)
      }
    })

    if (pooled) {
      test('a second locker waits until the first transaction commits', async () => {
        const post = await makePost(await makeUser('Ada'), 'Held')
        const order: string[] = []
        const locked = gate()
        const release = gate()
        const first = transaction(async () => {
          await Post.query().where('id', post.id).lockForUpdate().firstOrFail()
          locked.open()
          await release.wait
          order.push('first commits')
        })
        await locked.wait
        const second = transaction(async () => {
          // A deadline so a broken lock can't hang the run.
          await Post.query().where('id', post.id).lockForUpdate().timeout(15_000).firstOrFail()
          order.push('second locked')
        })
        await sleep(300)
        order.push('released')
        release.open()
        await Promise.all([first, second])
        expect(order).toEqual(['released', 'first commits', 'second locked'])
      })
    }

    test('lock the parent, count, insert: concurrent transactions never exceed the cap', async () => {
      const project = await asA(() => Project.create({ name: 'Capped', budget: '1.00' }))
      const cap = 2
      const attempt = (title: string) =>
        asA(() =>
          transaction(async () => {
            await Project.query().where('id', project.id).lockForUpdate().firstOrFail()
            const count = await Task.query().where('project_id', project.id).count()
            await sleep(20)
            if (count >= cap) return false
            await Task.create({ project_id: project.id, title })
            return true
          }),
        )
      const results = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(attempt))
      expect(results.filter(Boolean)).toHaveLength(cap)
      expect(await asA(() => Task.query().where('project_id', project.id).count())).toBe(cap)
    })
  })

  test('raw statements still go through the connection unchanged', async () => {
    // The lazy SQLite BEGIN must not change what a plain transaction does.
    await transaction(async () => {
      await connection().run(sql`SELECT 1 AS one`)
    })
    expect(connection().inTransaction()).toBe(false)
  })
}

describe.each(engines)('safe writes on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
