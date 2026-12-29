/**
 * The truncation boundary, the whole class: a string is redacted BEFORE it is cut to its maximum
 * length, so a secret that crosses the cut is never partly logged. Cutting first left the start of
 * such a secret in plain text, because without its end no rule recognised it (a URL password
 * before its `@`, a Bearer token cut under 8 characters, a JWT without its second dot).
 *
 * Covered for every built-in rule, at every offset across the cut, through each place that bounds
 * logged text: the pipeline's sanitiser, core's fallback serialiser and the shared helper. Plus
 * property tests, a marker-splitting check, and a linear-time check on 10 MB hostile strings.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { REDACT_LOOKAHEAD, redactThenTruncate } from '../../src/core/logger/redact-bounded.ts'
import { serializeError, toLoggable } from '../../src/core/logger/serialize.ts'
import {
  createInternalSanitizer,
  createSanitizer,
  type PatternRule,
  redactString,
} from '../../src/logging/redact.ts'
import { LEAK, RULES, SECRETS } from './fixtures/pattern-secrets.ts'

/**
 * What must never appear, per rule: the secret part, and for a JWT the whole token (its header and
 * claims are not the signature, but a cut-off token is still a credential's contents).
 */
const NEVER_LOGGED: Readonly<Record<PatternRule, string>> = { ...LEAK, jwt: SECRETS.jwt }

/** Every substring of `secret` at least `min` characters long: a "fragment" that must not leak. */
function fragments(secret: string, min = 4): string[] {
  const out: string[] = []
  for (let i = 0; i + min <= secret.length; i++) out.push(secret.slice(i, i + min))
  return out
}

/** The first fragment of `secret` found in `text`, or `undefined`. */
const leakedFragment = (text: string, secret: string): string | undefined =>
  fragments(secret).find((f) => text.includes(f))

/**
 * A text where `secret` starts at `start`: spaces before it (no rule reads them, and a space never
 * glues onto a secret), a word after it.
 */
const placed = (secret: string, start: number): string => `${' '.repeat(start)}${secret} tail`

/** Each place that bounds logged text, with the limit it cuts at. */
const BOUNDED: ReadonlyArray<readonly [string, number, (s: string) => string]> = [
  ['the logging sanitiser', 120, (s) => String(createSanitizer({ maxStringLength: 120 })(s))],
  ['the shared helper', 120, (s) => redactThenTruncate(s, 120)],
  ['core toLoggable (8,192)', 8_192, (s) => String(toLoggable(s))],
  ['core serializeError (8,192)', 8_192, (s) => String(serializeError(new Error(s)).message)],
]

describe('a secret crossing the cut is never partly logged', () => {
  for (const [where, max, bound] of BOUNDED) {
    for (const rule of RULES) {
      test(`${rule}, through ${where}, at every offset across the cut`, () => {
        const secret = SECRETS[rule]
        // From "ends one character before the cut" to "starts one character after it".
        for (let start = max - secret.length - 1; start <= max + 1; start++) {
          const out = bound(placed(secret, start))
          const leak = leakedFragment(out, NEVER_LOGGED[rule])
          expect(
            leak,
            `offset ${start}: "${leak}" leaked in ${JSON.stringify(out.slice(-80))}`,
          ).toBe(undefined)
        }
      })
    }
  }

  test('tripwire: cutting before redacting (the old order) does leak, so the test can fail', () => {
    const max = 120
    const leaks = RULES.filter((rule: PatternRule) => {
      const secret = SECRETS[rule]
      for (let start = max - secret.length - 1; start <= max + 1; start++) {
        const text = placed(secret, start)
        const cutFirst = redactString(text.slice(0, max))
        if (leakedFragment(cutFirst, NEVER_LOGGED[rule]) !== undefined) return true
      }
      return false
    })
    // Rules whose secret needs its end to be recognised leak under the old order.
    expect(leaks).toEqual(
      expect.arrayContaining([
        'urlCredentials',
        'bearer',
        'basicAuth',
        'tokenAuth',
        'jwt',
        'pan',
        'apiKey',
      ]),
    )
  })
})

describe('the cut itself', () => {
  test('never splits a redaction marker: it moves back to the marker start', () => {
    const marker = '[REDACTED:private-key]'
    const text = `${'a '.repeat(30)}-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- after`
    const redacted = redactString(text)
    const at = redacted.indexOf(marker)
    for (let max = at + 1; max < at + marker.length; max++) {
      const out = redactThenTruncate(text, max)
      expect(out).toBe(`${redacted.slice(0, at)}…[truncated ${redacted.length - at} chars]`)
    }
    // A cut right after the marker keeps it whole.
    expect(redactThenTruncate(text, at + marker.length)).toContain(marker)
  })

  test('a string that fits is returned redacted and without a note', () => {
    expect(redactThenTruncate('x postgres://app:pw@db', 100)).toBe('x postgres://app:[REDACTED]@db') // trufflehog:ignore
  })

  test('the note counts what was dropped, including what lies past the redaction window', () => {
    const max = 10
    const text = 'b'.repeat(max + REDACT_LOOKAHEAD + 5)
    expect(redactThenTruncate(text, max)).toBe(
      `${'b'.repeat(max)}…[truncated ${REDACT_LOOKAHEAD + 5} chars]`,
    )
  })

  test('a custom note (the sink keeps a bare ellipsis)', () => {
    expect(redactThenTruncate('abcdefgh', 3, undefined, () => '…')).toBe('abc…')
  })

  test('redact: false keeps the plain cut and its note', () => {
    expect(createInternalSanitizer({ redact: false, maxStringLength: 4 })('abcdefg')).toBe(
      'abcd…[truncated 3 chars]',
    )
  })
})

describe('properties', () => {
  /** Filler words that share no 4-character fragment with any sample secret. */
  const word = fc.constantFrom('lorem', 'ipsum', 'dolor', 'sit', 'amet', '\n', ',')
  const filler = fc.array(word, { maxLength: 40 }).map((w) => w.join(' '))

  test('any rule, any filler, any limit: no fragment of the secret survives', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RULES),
        filler,
        filler,
        fc.integer({ min: 1, max: 400 }),
        (rule, before, after, max) => {
          const out = redactThenTruncate(`${before} ${SECRETS[rule]} ${after}`, max)
          expect(leakedFragment(out, NEVER_LOGGED[rule])).toBe(undefined)
        },
      ),
      { numRuns: 500 },
    )
  })

  test('the kept text is always a prefix of the fully redacted text, cut outside any marker', () => {
    const text = fc
      .array(
        fc.oneof(
          word,
          fc.constantFrom(...RULES).map((r) => SECRETS[r]),
        ),
        { maxLength: 20 },
      )
      .map((parts) => parts.join(' '))
    fc.assert(
      fc.property(text, fc.integer({ min: 0, max: 600 }), (s, max) => {
        const full = redactString(s)
        const out = redactThenTruncate(s, max)
        if (full.length <= max) {
          expect(out).toBe(full)
          return
        }
        const kept = out.slice(0, out.lastIndexOf('…[truncated '))
        expect(full.startsWith(kept)).toBe(true)
        expect(kept.length).toBeLessThanOrEqual(max)
        for (const m of full.matchAll(/\[REDACTED[^\]]*\]/g)) {
          const end = m.index + m[0].length
          expect(kept.length > m.index && kept.length < end).toBe(false)
        }
      }),
      { numRuns: 500 },
    )
  })
})

describe('cost: redaction stays linear and bounded on huge strings', () => {
  // Each input once stalled or broke a pattern when redacted whole: a JWT-looking run restarted at
  // every `eyJ` (quadratic), and repeated key prefixes overflowed the regex stack at 10 MB.
  const TEN_MB = 10_000_000
  const hostile: ReadonlyArray<readonly [string, string]> = [
    ['eyJ…', 'eyJ'],
    ['?a_…', '?a_'],
    ['sk_live_…', 'sk_live_'],
    ['a://:@…', 'a://:@'],
    ['Bearer …', 'Bearer '],
    ['1 …', '1 '],
  ]
  for (const [name, unit] of hostile) {
    test(`${name} (10 MB) through the sanitiser`, () => {
      const s = unit.repeat(Math.ceil(TEN_MB / unit.length))
      const started = performance.now()
      const out = String(createSanitizer()(s))
      // Generous: the bounded window takes milliseconds; the old quadratic rule took minutes.
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(out).toMatch(/…\[truncated \d+ chars\]$/)
      expect(out.length).toBeLessThan(8_192 + 40)
    })
  }

  test('the JWT rule alone is linear: a 200 KB run of eyJ takes well under a second', () => {
    const s = 'eyJ'.repeat(70_000)
    const started = performance.now()
    expect(redactString(s)).toBe(s)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test('the JWT rule still finds a token glued to a longer run (hidden with its prefix)', () => {
    expect(redactString(`id=xyz${SECRETS.jwt} end`)).toBe('id=[REDACTED:jwt] end')
    expect(redactString(`a ${SECRETS.jwt}.`)).not.toContain(LEAK.jwt)
  })
})
