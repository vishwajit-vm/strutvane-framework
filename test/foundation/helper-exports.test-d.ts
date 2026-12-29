/**
 * Type-level tests for the helpers RFC-0042 X1 makes public. Every `@ts-expect-error` must really
 * be an error, so misuse fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { relationSingular } from '../../src/entries/database.ts'
import {
  ipBucket,
  type JsonLimitCode,
  type JsonLimitError,
  type JsonLimits,
  parseJsonSafely,
} from '../../src/index.ts'

/** Wraps code that must type-check but never run. */
function typeOnly(_check: () => void): void {}

describe('parseJsonSafely', () => {
  it('returns unknown, so callers must check what they parsed', () => {
    expectTypeOf(parseJsonSafely).returns.toEqualTypeOf<unknown>()
    expectTypeOf<JsonLimits>().toEqualTypeOf<{
      readonly maxDepth: number
      readonly maxKeys: number
    }>()
    expectTypeOf<JsonLimitError['code']>().toEqualTypeOf<JsonLimitCode>()
    expectTypeOf<JsonLimitCode>().toEqualTypeOf<
      'invalid_json' | 'json_too_deep' | 'json_too_many_keys' | 'forbidden_json_key'
    >()
    typeOnly(() => {
      parseJsonSafely('{}')
      parseJsonSafely('{}', { maxDepth: 8, maxKeys: 100 })
      // @ts-expect-error: unknown can't be used as an object without a check
      void parseJsonSafely('{}').title
      // @ts-expect-error: both limits are required when limits are given
      parseJsonSafely('{}', { maxDepth: 8 })
      // @ts-expect-error: bytes are capped before parsing, not here
      parseJsonSafely('{}', { maxDepth: 8, maxKeys: 100, maxBytes: 10 })
      // @ts-expect-error: the input is text, not bytes
      parseJsonSafely(new Uint8Array())
    })
  })
})

describe('ipBucket and relationSingular', () => {
  it('take and return strings', () => {
    expectTypeOf(ipBucket).toEqualTypeOf<(ip: string) => string>()
    expectTypeOf(relationSingular).toEqualTypeOf<(table: string) => string>()
    typeOnly(() => {
      // @ts-expect-error: an address is a string
      ipBucket(127001)
      // @ts-expect-error: a table name is a string
      relationSingular(undefined)
    })
  })
})
