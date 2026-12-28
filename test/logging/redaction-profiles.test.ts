/**
 * Redaction profiles (RFC-0029 §4): one redactor, a closed set of named profiles instead of copies
 * or a public rule list.
 *
 * - Tripwires pin each profile, rule by rule, so a refactor can't change what a profile hides.
 * - The public options can't weaken redaction except through a named profile: a `disable` or
 *   `redact: false` slipped in from untyped code is ignored.
 * - An unknown profile throws `invalid_redaction_profile`, never a silent fallback.
 * - The parity corpus: what the add-ons' hand-copied redactors hid (activity-log, agent-tools,
 *   inspector, queue-dashboard, observability) is hidden by the framework, under both profiles.
 * - A property test: random secrets of every rule inside random text; `records` hides all of them
 *   except a bare `Basic …` / `Token …`.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import {
  createSanitizer,
  type PatternRule,
  REDACTED,
  REDACTION_PROFILES,
  type RedactionProfile,
  RedactionProfileError,
  redactString,
} from '../../src/logging/index.ts'
import { LEAK, RULES, SECRETS } from './fixtures/pattern-secrets.ts'

/** The rules each profile must leave visible; every other rule hides its secret. */
const VISIBLE: Readonly<Record<RedactionProfile, readonly PatternRule[]>> = {
  strict: [],
  records: ['basicAuth', 'tokenAuth'],
}

describe('profile tripwires: each rule, each profile', () => {
  for (const profile of REDACTION_PROFILES) {
    for (const rule of RULES) {
      const hidden = !VISIBLE[profile].includes(rule)
      test(`${profile}: ${rule} is ${hidden ? 'hidden' : 'kept'}`, () => {
        const text = `before ${SECRETS[rule]} after`
        const out = redactString(text, { profile })
        const sanitized = createSanitizer({ profile })(text)
        if (hidden) {
          expect(out).not.toContain(LEAK[rule])
          expect(sanitized).not.toContain(LEAK[rule])
        } else {
          expect(out).toBe(text)
          expect(sanitized).toBe(text)
        }
      })
    }
  }

  test('the default is strict', () => {
    for (const rule of RULES) {
      const text = `x ${SECRETS[rule]} y`
      expect(redactString(text)).toBe(redactString(text, { profile: 'strict' }))
      expect(createSanitizer()(text)).toBe(createSanitizer({ profile: 'strict' })(text))
    }
  })

  test('records keeps business words, but still hides Bearer, URL credentials and JWTs', () => {
    const text = 'Plan: Basic subscription; Token holders: 12; auth Bearer abcdefghijklmnop1234'
    expect(redactString(text, { profile: 'records' })).toBe(
      `Plan: Basic subscription; Token holders: 12; auth Bearer ${REDACTED}`,
    )
    expect(redactString('Basic subscription', { profile: 'strict' })).toBe(`Basic ${REDACTED}`)
  })

  test('the profile also applies to keys (unchanged) and to card numbers stored as numbers', () => {
    const sanitize = createSanitizer({ profile: 'records' })
    expect(sanitize({ password: 'x', plan: 'Basic subscription', card: 4111111111111111 })).toEqual(
      { password: REDACTED, plan: 'Basic subscription', card: '[REDACTED:pan]' },
    )
  })
})

describe('the public options cannot weaken redaction', () => {
  test('disable and redact: false from untyped code are ignored', () => {
    const untyped = {
      redact: false,
      disable: new Set<PatternRule>(RULES),
      maxStringLength: 10_000,
    } as unknown as Parameters<typeof createSanitizer>[0]
    const sanitize = createSanitizer(untyped)
    for (const rule of RULES) expect(sanitize(`x ${SECRETS[rule]} y`)).not.toContain(LEAK[rule])
    expect(sanitize({ password: 'hunter2' })).toEqual({ password: REDACTED })

    const options = { disable: new Set<PatternRule>(RULES) } as unknown as Parameters<
      typeof redactString
    >[1]
    for (const rule of RULES)
      expect(redactString(`x ${SECRETS[rule]} y`, options)).not.toContain(LEAK[rule])
  })

  test('an unknown profile throws invalid_redaction_profile, naming both profiles', () => {
    for (const profile of ['relaxed', 'STRICT', '', 'constructor', 'toString', 42, null]) {
      const options = { profile } as unknown as { profile: RedactionProfile }
      // `null` is "not given" for redactString's `??` default: only non-nullish names are refused.
      if (profile === null) {
        expect(redactString('x', options)).toBe('x')
        continue
      }
      expect(() => redactString('x', options)).toThrow(RedactionProfileError)
      expect(() => createSanitizer(options)).toThrow(
        expect.objectContaining({ code: 'invalid_redaction_profile' }),
      )
      expect(() => redactString('x', options)).toThrow("use 'strict' or 'records'")
    }
  })
})

/** A fake GitHub token, assembled at runtime so no secret-shaped literal sits in the source. */
const FAKE_GITHUB_TOKEN = ['ghp', 'abcdefghijklmnopqrstuvwx1234'].join('_')

/**
 * The parity corpus: the secrets the five add-ons' own redaction tests hid with their copied
 * patterns (RFC-0029 §4.4). Each one is hidden by the framework under both profiles, except that
 * `records` keeps the two scheme words, as activity-log's copy did.
 */
const PARITY: readonly { readonly from: string; readonly text: string; readonly secret: string }[] =
  [
    {
      from: 'activity-log',
      text: 'Authorization: Bearer eyJhbGciOi.xyz',
      secret: 'eyJhbGciOi.xyz',
    },
    {
      from: 'activity-log',
      text: 'dsn mysql://root:alSecret9@db/app', // trufflehog:ignore
      secret: 'alSecret9',
    },
    {
      from: 'agent-tools',
      text: `GITHUB=${FAKE_GITHUB_TOKEN}`,
      secret: FAKE_GITHUB_TOKEN,
    },
    { from: 'agent-tools', text: 'api_key: atSecretValue77', secret: 'atSecretValue77' },
    {
      from: 'inspector',
      text: 'GET /callback?access_token=inSecret55&x=1',
      secret: 'inSecret55',
    },
    {
      from: 'inspector',
      text: 'header x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.aW5zcGVjdG9yLXNpZw',
      secret: 'aW5zcGVjdG9yLXNpZw',
    },
    {
      from: 'queue-dashboard',
      text: 'job failed: redis://:qdSecret88@cache:6379', // trufflehog:ignore
      secret: 'qdSecret88',
    },
    {
      from: 'queue-dashboard',
      text: 'payload card 4242 4242 4242 4242 rejected',
      secret: '4242 4242 4242 4242',
    },
    {
      from: 'observability',
      text: 'span attr url=https://hooks.slack.com/services/T1/B2/obSecretHook1',
      secret: 'obSecretHook1',
    },
    {
      from: 'observability',
      text: 'conn host=db password=obPw4242 sslmode=require',
      secret: 'obPw4242',
    },
  ]

describe('parity corpus (the add-ons’ copies)', () => {
  for (const profile of REDACTION_PROFILES)
    test.each(PARITY)(`${profile}: $from hides %#`, ({ text, secret }) => {
      expect(redactString(text, { profile })).not.toContain(secret)
    })
})

describe('properties (fast-check)', () => {
  const filler = fc.stringMatching(/^[a-z ]{0,30}$/)

  test('records hides every secret except a bare Basic/Token credential', () => {
    fc.assert(
      fc.property(filler, fc.constantFrom(...RULES), filler, (before, rule, after) => {
        const text = `${before} ${SECRETS[rule]} ${after}`
        const out = redactString(text, { profile: 'records' })
        if (VISIBLE.records.includes(rule)) expect(out).toContain(LEAK[rule])
        else expect(out).not.toContain(LEAK[rule])
        expect(redactString(text, { profile: 'strict' })).not.toContain(LEAK[rule])
      }),
      { numRuns: 300 },
    )
  })
})
