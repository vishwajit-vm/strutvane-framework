/**
 * Type-level tests for RFC-0042 K1. Every `@ts-expect-error` must really be an error, so misuse
 * fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { compareSecret } from '../../src/core/index.ts'
import { type ReplaceEnvSecretOptions, replaceEnvSecret } from '../../src/devkit/index.ts'
import type { Encrypter } from '../../src/security/encrypter.ts'

/** Wraps code that must type-check but never run. */
function typeOnly(_check: () => void): void {}

describe('secret helpers', () => {
  it('compareSecret takes anything presented, a string expected, and answers a boolean', () => {
    expectTypeOf(compareSecret).toEqualTypeOf<(presented: unknown, expected: string) => boolean>()
    typeOnly(() => {
      compareSecret(undefined, 'x')
      compareSecret(['a'], 'x')
      // @ts-expect-error: the expected secret is a string (from .env)
      compareSecret('x', undefined)
    })
  })

  it('replaceEnvSecret resolves to the new secret', () => {
    expectTypeOf(replaceEnvSecret).returns.toEqualTypeOf<Promise<string>>()
    expectTypeOf<ReplaceEnvSecretOptions>().toEqualTypeOf<{
      readonly bytes?: number
      readonly create?: boolean
    }>()
    typeOnly(() => {
      void replaceEnvSecret('/app', 'TOKEN', { bytes: 48, create: true })
      // @ts-expect-error: unknown option
      void replaceEnvSecret('/app', 'TOKEN', { overwriteExample: true })
      // @ts-expect-error: the key is required
      void replaceEnvSecret('/app')
    })
  })

  it('decryptStringWithKeyInfo returns the value and the stale flag, read-only', () => {
    expectTypeOf<ReturnType<Encrypter['decryptStringWithKeyInfo']>>().toEqualTypeOf<{
      readonly value: string
      readonly stale: boolean
    }>()
    typeOnly(() => {
      const result = ({} as Encrypter).decryptStringWithKeyInfo('sv1.a.b')
      // @ts-expect-error: the result is read-only
      result.stale = false
    })
  })
})
