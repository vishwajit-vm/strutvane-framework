/**
 * "Did you mean …?" helpers (`support/str.ts` closestMatch, `database/orm/suggest.ts` closest):
 * still suggest for real typos, and skip names longer than 64 characters, whose edit distance
 * would only burn CPU (a huge field name sent in a request, say).
 */
import { describe, expect, test } from 'vitest'
import { closest } from '../../src/database/orm/suggest.ts'
import { closestMatch, MAX_SUGGESTION_INPUT } from '../../src/support/str.ts'

describe.each([
  ['closestMatch', closestMatch],
  ['closest', (input: string, candidates: readonly string[]) => closest(input, candidates)],
] as const)('%s', (_name, suggest) => {
  test('suggests for a typo', () => {
    expect(suggest('titel', ['title', 'slug'])).toBe('title')
  })

  test('says nothing for a name longer than the limit, even one a letter off a candidate', () => {
    const long = 'a'.repeat(MAX_SUGGESTION_INPUT)
    expect(suggest(long, [long])).toBe(long)
    expect(suggest(`${long}b`, [long])).toBeUndefined()
    expect(suggest('x'.repeat(100_000), ['title'])).toBeUndefined()
  })
})
