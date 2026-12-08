/**
 * `withSignal()` / `timeout()` (RFC-0014 §4), first slice: lifecycle rules 1 and 4 on every engine.
 * A fired signal or an expired timeout throws before the statement is sent, for every terminal
 * call; a statement that finished is returned. (Server-side cancel is not wired yet: NEXT.md.)
 */
import { describe, expect, test } from 'vitest'
import { count, QueryAbortedError } from '../../../src/database/index.ts'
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
  useEngine(engine)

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
