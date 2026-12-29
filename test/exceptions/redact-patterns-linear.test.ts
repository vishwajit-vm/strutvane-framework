/**
 * The text patterns of the debug page and the logs: the page's JWT pattern and the URL-password
 * rule both use (`urlCredentials`). They still find what they hide, at the boundaries a scheme
 * can sit on, and run in linear time on long inputs built to make a backtracking pattern restart
 * at every position. The page also redacts before it cuts a long message.
 */
import { describe, expect, test } from 'vitest'
import { type PatternRule, redactString } from '../../src/core/logger/redact-patterns.ts'
import { JWT_IN_TEXT } from '../../src/exceptions/error-report.ts'
import { buildReport, MAX_MESSAGE, redactText } from '../../src/exceptions/index.ts'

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

/** Only the URL-password rule, so its own cost and matches are measured. */
const ONLY_URL = {
  disable: new Set<PatternRule>([
    'jwt',
    'bearer',
    'webhook',
    'queryString',
    'keyValue',
    'apiKey',
    'privateKey',
    'pan',
  ]),
  extraPatterns: [],
}
const maskUrl = (text: string): string => redactString(text, ONLY_URL)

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

describe('the shared URL-password rule (logs and debug page)', () => {
  const scheme32 = `p${'g'.repeat(31)}`
  test.each([
    [
      'a plain URL',
      `connect postgres://app:${PASSWORD}@db:5432/x failed`,
      'connect postgres://app:[REDACTED]@db:5432/x failed',
    ],
    [
      'a scheme after a colon',
      `jdbc:postgresql://app:${PASSWORD}@db/x`,
      'jdbc:postgresql://app:[REDACTED]@db/x',
    ],
    [
      'a scheme glued to letters',
      `xpostgres://app:${PASSWORD}@db`,
      'xpostgres://app:[REDACTED]@db',
    ],
    [
      'a run starting with a digit',
      `1postgres://app:${PASSWORD}@db`,
      '1postgres://app:[REDACTED]@db',
    ],
    ['a run starting with a symbol', `-mysql://root:${PASSWORD}@h`, '-mysql://root:[REDACTED]@h'],
    [
      'a 32-character scheme',
      `${scheme32}://app:${PASSWORD}@db`,
      `${scheme32}://app:[REDACTED]@db`,
    ],
    [
      'a 33-character scheme',
      `x${scheme32}://app:${PASSWORD}@db`,
      `x${scheme32}://app:[REDACTED]@db`,
    ],
    [
      'a 40-character glued run',
      `${'a'.repeat(40)}redis://:${PASSWORD}@cache`,
      `${'a'.repeat(40)}redis://:[REDACTED]@cache`,
    ],
    [
      'a password with ":" and "@"',
      `redis://u:${PASSWORD}:x@y@cache:6379/0`,
      'redis://u:[REDACTED]@cache:6379/0',
    ],
    [
      'a password with "?"',
      `postgres://app:p?ss${PASSWORD}@db/x`,
      'postgres://app:[REDACTED]@db/x',
    ],
    [
      'a password with "#"',
      `postgres://app:p#ss${PASSWORD}@db/x`,
      'postgres://app:[REDACTED]@db/x',
    ],
    [
      'a password with a quote',
      `postgres://app:a"b${PASSWORD}@db/x`,
      'postgres://app:[REDACTED]@db/x',
    ],
    ['a password with "<"', `postgres://app:x<y${PASSWORD}@db/x`, 'postgres://app:[REDACTED]@db/x'],
    ['no password', 'https://example.com/path?a=1', 'https://example.com/path?a=1'],
  ])('%s', (_name, input, expected) => {
    expect(maskUrl(input)).toBe(expected)
    // The debug page applies the same rule.
    expect(redactText(input)).toBe(expected)
  })

  test.each([
    ['one long scheme run, no "://"', 'a'.repeat(600_000)],
    ['schemes with no password', 'a://'.repeat(150_000)],
    ['a long user part, no colon', `x://${'u'.repeat(600_000)}`],
    ['a long password, no "@"', `x://u:${'p'.repeat(600_000)}`],
    ['digit runs, no "://"', '1-'.repeat(300_000)],
    ['a password of "?" stops, no "@"', `a://u:${'p?'.repeat(300_000)}`],
    ['a user of "?" stops, no colon', `x://${'u?'.repeat(300_000)}`],
    ['schemes after "?", no password', '?x://'.repeat(150_000)],
    ['users with colons, no "@"', 'x://u:p?'.repeat(80_000)],
  ])('runs in linear time on a long hostile input (%s)', (_name, hostile) => {
    expect(timeOf(hostile, maskUrl)).toBeLessThan(1_000)
  })
})

describe('debug page: redact, then cut', () => {
  const report = (message: string) =>
    buildReport(
      new Error(message),
      {
        request: new Request('http://localhost/'),
        nonce: 'bm9uY2UtdmFsdWU',
        requestId: 'ref-1',
        locale: 'en',
        wantsJson: false,
      },
      { basePath: '/srv/app', environment: 'local' },
    )

  test('a URL password that crosses the cut is hidden, never shown in part', () => {
    const message = `${'x'.repeat(MAX_MESSAGE - 30)} postgres://app:${PASSWORD}@db:5432/x`
    const shown = report(message).message
    expect(shown).not.toContain(PASSWORD)
    expect(shown).not.toContain(PASSWORD.slice(0, 6))
    expect(shown).toMatch(/… \[\d+ more characters\]$/)
  })

  test('a short message is not cut; a long one says how much was left out', () => {
    expect(report('short').message).toBe('short')
    const long = report('y'.repeat(MAX_MESSAGE + 500)).message
    expect(long).toBe(`${'y'.repeat(MAX_MESSAGE)}… [500 more characters]`)
  })

  test('a huge message costs a bounded window', () => {
    const started = performance.now()
    const shown = report('eyJ'.repeat(2_000_000)).message
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(shown.length).toBeLessThan(MAX_MESSAGE + 64)
    expect(shown).toMatch(/\[\d+ more characters\]$/)
  })
})
