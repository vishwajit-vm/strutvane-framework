/**
 * Type tests for RFC-0042 O1: `QueryEvent` has the two new required fields, and a hand-built
 * event without them no longer compiles (the listed break for test fakes).
 */
import { expectTypeOf, test } from 'vitest'
import type {
  Connection,
  ConnectionOptions,
  QueryEvent,
  UNNAMED_CONNECTION,
} from '../../src/database/index.ts'

test('QueryEvent carries startedAt and connection', () => {
  expectTypeOf<QueryEvent['startedAt']>().toEqualTypeOf<number>()
  expectTypeOf<QueryEvent['connection']>().toEqualTypeOf<string>()
  expectTypeOf<Connection['name']>().toEqualTypeOf<string>()
  expectTypeOf<ConnectionOptions>().toEqualTypeOf<{ readonly name?: string }>()
  expectTypeOf<typeof UNNAMED_CONNECTION>().toEqualTypeOf<'unnamed'>()
})

test('a fake event must set both fields', () => {
  const complete: QueryEvent = {
    sql: 'SELECT 1',
    params: [],
    durationMs: 1,
    startedAt: 0,
    connection: 'default',
  }
  expectTypeOf(complete).toEqualTypeOf<QueryEvent>()
  // @ts-expect-error: startedAt and connection are required from 0.7.0
  const old: QueryEvent = { sql: 'SELECT 1', params: [], durationMs: 1 }
  expectTypeOf(old).toEqualTypeOf<QueryEvent>()
})
