/**
 * RFC-0042 K1: `compareSecret()`. Equal, unequal, length mismatches, unset expected values,
 * non-string input and ill-formed strings; plus a timing-safety property: every comparison hashes
 * both sides and compares 32 bytes with `timingSafeEqual`, whatever the inputs' lengths, so the
 * work done never depends on where or whether the strings differ.
 */
import * as crypto from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import * as core from '../../src/core/index.ts'
import { compareSecret } from '../../src/core/secret.ts'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

describe('compareSecret', () => {
  it('is exported from /core', () => {
    expect(core.compareSecret).toBe(compareSecret)
  })

  it('matches equal secrets and nothing else', () => {
    const secret = 'example-token-0123456789-abcdefghij'
    expect(compareSecret(secret, secret)).toBe(true)
    expect(compareSecret(`${secret}`, secret.slice(0))).toBe(true)
    expect(compareSecret(`${secret}x`, secret)).toBe(false)
    expect(compareSecret(secret.slice(0, -1), secret)).toBe(false)
    expect(compareSecret(secret.toUpperCase(), secret)).toBe(false)
    expect(compareSecret('', secret)).toBe(false)
    expect(compareSecret(' sk', 'sk')).toBe(false)
    // Composed vs decomposed é: equal on screen, different strings, so no match.
    expect(compareSecret('\u00e9', 'e\u0301')).toBe(false)
  })

  it('never matches an unset expected value, even an empty presented one', () => {
    expect(compareSecret('', '')).toBe(false)
    expect(compareSecret('anything', '')).toBe(false)
    expect(compareSecret(undefined, '')).toBe(false)
  })

  it('answers false (never throws) for non-string input', () => {
    for (const presented of [undefined, null, 0, 1, true, ['token'], { toString: () => 't' }])
      expect(compareSecret(presented, 't')).toBe(false)
    // A JS caller (or a bad cast) passing a non-string expected value.
    expect(compareSecret('t', undefined as unknown as string)).toBe(false)
    expect(compareSecret('t', 42 as unknown as string)).toBe(false)
  })

  it('refuses ill-formed strings, which UTF-8 would map to one replacement character', () => {
    // Both lone surrogates encode to EF BF BD: hashing alone would call them equal.
    expect(Buffer.from('\uD800', 'utf8').equals(Buffer.from('\uDBFF', 'utf8'))).toBe(true)
    expect(compareSecret('\uD800', '\uDBFF')).toBe(false)
    expect(compareSecret('\uD800', '\uD800')).toBe(false)
    expect(compareSecret('a', '\uDC00')).toBe(false)
  })

  it('agrees with plain string equality for every pair of non-empty, well-formed strings', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: 'grapheme' }),
        fc.string({ unit: 'grapheme', minLength: 1 }),
        (a, b) => {
          expect(compareSecret(a, b)).toBe(a === b)
          expect(compareSecret(b, b)).toBe(true)
        },
      ),
    )
  })

  it('always compares two 32-byte digests, whatever the lengths (timing safety)', () => {
    const spy = vi.mocked(crypto.timingSafeEqual)
    fc.assert(
      fc.property(
        fc.string({ maxLength: 300 }),
        fc.string({ minLength: 1, maxLength: 300 }),
        (a, b) => {
          spy.mockClear()
          compareSecret(a, b)
          if (!a.isWellFormed() || !b.isWellFormed()) return
          expect(spy).toHaveBeenCalledTimes(1)
          const [left, right] = spy.mock.calls[0] ?? []
          expect(left).toHaveLength(32)
          expect(right).toHaveLength(32)
        },
      ),
    )
  })
})
