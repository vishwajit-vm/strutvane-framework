/**
 * Type tests for RFC-0042 E2: `configureOrm({ clock })` takes a core `Clock`, and only a Clock.
 */
import { expectTypeOf, test } from 'vitest'
import { type Clock, createTestClock, systemClock } from '../../src/core/index.ts'
import { configureOrm, type OrmConfig } from '../../src/database/index.ts'

test('the ORM clock is a core Clock', () => {
  expectTypeOf<OrmConfig['clock']>().toEqualTypeOf<Clock>()
  configureOrm({ clock: createTestClock() })
  configureOrm({ clock: systemClock })
  configureOrm({ clock: { now: () => Date.now() } })
  // @ts-expect-error: a clock needs now()
  configureOrm({ clock: {} })
  // @ts-expect-error: now() returns epoch milliseconds, not a Date
  configureOrm({ clock: { now: () => new Date() } })
})
