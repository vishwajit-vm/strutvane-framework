/**
 * RFC-0042 E2: ORM timestamps come from one clock (`configureOrm({ clock })`, the app's
 * `ClockToken`), on every write path and every engine. A test clock then shows one time in rows,
 * logs and events instead of two, and the default stays the system clock.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { createTestClock, systemClock } from '../../../src/core/clock.ts'
import { configureOrm } from '../../../src/database/index.ts'
import { ormConfig, ormNow } from '../../../src/database/orm/config.ts'
import { Post } from './fixtures/app/models/post.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const START = Date.UTC(2031, 4, 6, 7, 8, 9, 123)

afterEach(() => {
  configureOrm({ clock: systemClock })
})

/** The row as stored, read back from the database (not the instance's own copy). */
async function stored(id: number): Promise<Post> {
  const found = await Post.query().withTrashed().find(id)
  if (found === undefined) throw new Error(`post ${id} is gone`)
  return found
}

const time = (value: Date | null | undefined): number | undefined => value?.getTime()

function suite(engine: Engine): void {
  useEngine(engine)

  test('create, save, soft delete and restore all write the configured clock', async () => {
    const clock = createTestClock(START)
    configureOrm({ clock })
    const post = await makePost(await makeUser('Ada'), 'Clocked')
    let row = await stored(post.id)
    expect(time(row.created_at)).toBe(START)
    expect(time(row.updated_at)).toBe(START)

    clock.advance(60_000)
    post.title = 'Clocked again'
    await post.save()
    row = await stored(post.id)
    expect(time(row.created_at)).toBe(START)
    expect(time(row.updated_at)).toBe(START + 60_000)

    clock.advance(60_000)
    await post.delete()
    row = await stored(post.id)
    expect(time(row.deleted_at)).toBe(START + 120_000)

    await post.restore()
    expect((await stored(post.id)).deleted_at).toBeNull()
  })

  test('the default clock is the system clock', async () => {
    expect(ormConfig().clock).toBe(systemClock)
    const before = Date.now()
    const post = await makePost(await makeUser('Grace'), 'Real time')
    const after = Date.now()
    const created = time((await stored(post.id)).created_at) ?? Number.NaN
    // MySQL keeps milliseconds (DATETIME(3)); allow the rounding of engines that keep less.
    expect(created).toBeGreaterThanOrEqual(before - 1_000)
    expect(created).toBeLessThanOrEqual(after + 1_000)
  })
}

describe.each(engines)('ORM timestamps on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})

describe('the ORM clock setting', () => {
  test('a clock that is not a Clock is refused by configureOrm', () => {
    for (const clock of [null, {}, { now: 5 }, 'now'])
      expect(() => configureOrm({ clock: clock as never })).toThrow(/clock must be a Clock/)
    expect(ormConfig().clock).toBe(systemClock)
  })

  test('a clock that returns no finite number is refused before anything is written', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, '2031']) {
      configureOrm({ clock: { now: () => value as number } })
      expect(() => ormNow()).toThrow(RangeError)
    }
  })
})
