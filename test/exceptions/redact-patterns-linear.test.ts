/**
 * The debug page's own text patterns (JWTs, URL passwords): they still find what they hide, and
 * run in linear time on long inputs built to make a backtracking pattern restart at every position.
 */
import { describe, expect, test } from 'vitest'
import { JWT_IN_TEXT, URL_PASSWORD } from '../../src/exceptions/error-report.ts'

// Built at run time so no scanner mistakes the fixture for a real token.
const TOKEN = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiI3In0', 'c2lnbmF0dXJl'].join('.')

const mask = (text: string): string => text.replace(JWT_IN_TEXT, '[REDACTED]')

/** Milliseconds to run `fn` over `text`. */
function timeOf(text: string, fn: (text: string) => string = mask): number {
  const started = performance.now()
  fn(text)
  return performance.now() - started
}

// Built at run time so no scanner mistakes the fixture for a real credential.
const PASSWORD = ['hunter', '2-db-pass'].join('')
const maskUrl = (text: string): string => text.replace(URL_PASSWORD, '$1:[REDACTED]@')

describe('debug page JWT pattern', () => {
  test('masks a token in a sentence, and only the token', () => {
    expect(mask(`token ${TOKEN} expired`)).toBe('token [REDACTED] expired')
    expect(mask(`a ${TOKEN}, b ${TOKEN}.`)).toBe('a [REDACTED], b [REDACTED].')
  })

  test('a token glued to a longer run is hidden with its prefix: more hidden, never less', () => {
    expect(mask(`xyz${TOKEN}`)).toBe('[REDACTED]')
  })

  test('leaves text without a token alone', () => {
    for (const text of ['nothing to hide', 'eyJabc', 'eyJab.cd.ef', 'abcd.efgh.ijkl', 'eyJ'])
      expect(mask(text)).toBe(text)
  })

  test.each([
    ['eyJ, no dots', 'eyJ'.repeat(200_000)],
    ['eyJ runs, one dot each', 'eyJeyJeyJeyJ.'.repeat(50_000)],
    ['eyJ runs, two dots, short tail', 'eyJabcd.ab.'.repeat(60_000)],
    ['one first segment, endless second', `eyJabcdef.${'a'.repeat(600_000)}`],
  ])('runs in linear time on a long hostile input (%s)', (_name, hostile) => {
    // A quadratic pattern needs minutes for 600 KB; a linear one, milliseconds. The bound is
    // generous so a loaded CI runner never flakes.
    expect(timeOf(hostile)).toBeLessThan(1_000)
  })

  test('time grows linearly: 10x the input costs far less than 100x the time', () => {
    const small = 'eyJ'.repeat(20_000)
    const large = 'eyJ'.repeat(200_000)
    timeOf(small) // warm up the regex engine
    const ratio = timeOf(large) / Math.max(timeOf(small), 0.5)
    expect(ratio).toBeLessThan(50)
  })
})

describe('debug page URL password pattern', () => {
  test('masks the password and keeps the rest of the URL', () => {
    expect(maskUrl(`connect postgres://app:${PASSWORD}@db:5432/x failed`)).toBe(
      'connect postgres://app:[REDACTED]@db:5432/x failed',
    )
    expect(maskUrl(`jdbc:postgresql://app:${PASSWORD}@db/x`)).toBe(
      'jdbc:postgresql://app:[REDACTED]@db/x',
    )
    expect(maskUrl(`xpostgres://app:${PASSWORD}@db`)).toBe('xpostgres://app:[REDACTED]@db')
    // A scheme glued to a run that starts with a digit or a symbol is still found.
    expect(maskUrl(`1postgres://app:${PASSWORD}@db`)).toBe('1postgres://app:[REDACTED]@db')
    expect(maskUrl(`-mysql://root:${PASSWORD}@h`)).toBe('-mysql://root:[REDACTED]@h')
    expect(maskUrl('https://example.com/path')).toBe('https://example.com/path')
  })

  test.each([
    ['one long scheme run, no "://"', 'a'.repeat(600_000)],
    ['schemes with no password', 'a://'.repeat(150_000)],
    ['a long user part, no colon', `x://${'u'.repeat(600_000)}`],
    ['a long password, no "@"', `x://u:${'p'.repeat(600_000)}`],
  ])('runs in linear time on a long hostile input (%s)', (_name, hostile) => {
    expect(timeOf(hostile, maskUrl)).toBeLessThan(1_000)
  })
})
