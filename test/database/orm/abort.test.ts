/**
 * `withSignal()` / `timeout()` on the query builder (RFC-0014 §4), on every engine: a fired signal
 * or an expired timeout throws before the statement is sent, for every terminal call; a statement
 * that finished is returned; eager loads inherit the signal; a wait for the single connection of
 * SQLite/PGlite stops at the abort; on the real servers a running statement is cancelled and the
 * error names the query's table. The driver-level rules are in abort-server.test.ts.
 */
import { describe, expect, test } from 'vitest'
import { count, QueryAbortedError, sql } from '../../../src/database/index.ts'
import { assertTimeout, throwIfAborted } from '../../../src/database/orm/abort.ts'
import { Post } from './fixtures/app/models/post.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

async function errorOf(attempt: () => Promise<unknown>): Promise<unknown> {
  try {
    await attempt()
  } catch (error) {
    return error
  }
  return undefined
}

function suite(engine: Engine): void {
  const connection = useEngine(engine)

  test('eager loads of with() inherit the signal: an abort after the first statement stops them', async () => {
    const ada = await makeUser('Ada')
    await makePost(ada, 'One')
    const controller = new AbortController()
    // Fires right after the posts statement finished: that result is kept (rule 4), but the
    // users query of with('author') must not run.
    const stop = connection().onQuery(() => controller.abort(new Error('client went away')))
    let error: unknown
    try {
      error = await errorOf(() => Post.query().with('author').withSignal(controller.signal).get())
    } finally {
      stop()
    }
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as Error).message).toContain('users')
    expect((error as Error).cause).toEqual(new Error('client went away'))
    // Without an abort the same read loads the relation.
    const [post] = await Post.query().with('author').withSignal(new AbortController().signal).get()
    expect(post?.author?.name).toBe('Ada')
  })

  if (engine.name === 'sqlite' || engine.name === 'pglite') {
    test('a query waiting for the single connection stops waiting at the abort (rule 2)', async () => {
      let release: () => void = () => undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const holding = connection().transaction(() => held)
      const started = Date.now()
      const error = await errorOf(() => Post.query().timeout(50).count())
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect((error as QueryAbortedError).code).toBe('query_timed_out')
      expect(Date.now() - started).toBeLessThan(1_000)
      release()
      await holding
      // The lock that arrived late went back: the connection still works.
      expect(await Post.query().count()).toBe(0)
    })
  } else {
    test('a running statement is cancelled on the server; the error names the table', async () => {
      const ada = await makeUser('Ada')
      await makePost(ada, 'One')
      const slow =
        engine.dialect === 'postgres'
          ? sql`(SELECT 1 FROM pg_sleep(${5})) = 1`
          : sql`SLEEP(${5}) = 0`
      const started = Date.now()
      const error = await errorOf(() => Post.query().whereRaw(slow).timeout(150).get())
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(error).toBeInstanceOf(QueryAbortedError)
      expect((error as QueryAbortedError).code).toBe('query_timed_out')
      expect((error as Error).message).toContain('posts')
      expect(await Post.query().count()).toBe(1)
    })
  }

  test('a fired signal refuses every terminal call before any SQL, with its reason as cause', async () => {
    const ada = await makeUser('Ada')
    await makePost(ada, 'One')
    const controller = new AbortController()
    controller.abort(new Error('client went away'))
    const calls: readonly (readonly [string, () => Promise<unknown>])[] = [
      ['get', () => Post.query().withSignal(controller.signal).get()],
      ['first', () => Post.query().withSignal(controller.signal).first()],
      ['count', () => Post.query().withSignal(controller.signal).count()],
      ['sum', () => Post.query().withSignal(controller.signal).sum('view_count')],
      [
        'aggregate',
        () =>
          Post.query()
            .withSignal(controller.signal)
            .aggregate({ values: { n: count() } }),
      ],
      ['paginate', () => Post.query().withSignal(controller.signal).paginate(10)],
      ['cursorPaginate', () => Post.query().withSignal(controller.signal).cursorPaginate(10)],
      ['selectRows', () => Post.query().withSignal(controller.signal).selectRows('id').get()],
    ]
    for (const [name, call] of calls) {
      const error = await errorOf(call)
      expect(error, name).toBeInstanceOf(QueryAbortedError)
      expect((error as QueryAbortedError).code, name).toBe('query_aborted')
      expect((error as QueryAbortedError).timedOut, name).toBe(false)
      expect((error as Error).cause, name).toEqual(new Error('client went away'))
    }
  })

  test('a live signal changes nothing; aborting later affects only the next call (rule 4)', async () => {
    const ada = await makeUser('Ada')
    await makePost(ada, 'One')
    const controller = new AbortController()
    const query = Post.query().withSignal(controller.signal)
    expect(await query.clone().count()).toBe(1)
    controller.abort()
    await expect(query.clone().count()).rejects.toBeInstanceOf(QueryAbortedError)
  })

  test('an expired timeout gives query_timed_out; a generous one runs', async () => {
    const ada = await makeUser('Ada')
    await makePost(ada, 'One')
    expect(await Post.query().timeout(60_000).count()).toBe(1)
    const query = Post.query().timeout(1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const error = await errorOf(() => query.get())
    expect(error).toBeInstanceOf(QueryAbortedError)
    expect((error as QueryAbortedError).code).toBe('query_timed_out')
    expect((error as QueryAbortedError).timedOut).toBe(true)
  })
}

describe.each(engines)('query cancellation on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})

describe('abort helpers (pure)', () => {
  test('timeout() accepts whole milliseconds from 1 ms to one day', () => {
    expect(assertTimeout(5_000)).toBe(5_000)
    for (const bad of [0, -1, 1.5, Number.NaN, 86_400_001, Number.POSITIVE_INFINITY]) {
      expect(() => assertTimeout(bad)).toThrow(RangeError)
    }
  })

  test('throwIfAborted checks the signal first, then the deadline', () => {
    expect(() => throwIfAborted({}, 'posts')).not.toThrow()
    expect(() => throwIfAborted({ deadline: 100 }, 'posts', 99)).not.toThrow()
    expect(() => throwIfAborted({ deadline: 100 }, 'posts', 100)).toThrow(/ran out of time/)
    const controller = new AbortController()
    controller.abort()
    expect(() => throwIfAborted({ signal: controller.signal, deadline: 0 }, 'posts', 1)).toThrow(
      /cancelled by its caller/,
    )
  })

  test('withSignal() refuses something that is not an AbortSignal', () => {
    const query = Post.query()
    expect(() => Reflect.apply(query.withSignal, query, [{ aborted: false }])).toThrow(TypeError)
  })
})
