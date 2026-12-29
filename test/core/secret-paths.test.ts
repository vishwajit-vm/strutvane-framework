/**
 * Secret path segments (framework#56): a package registers `team-invitations/{token}` and the
 * token never reaches a log record, the error page or a problem's `instance`.
 *
 * The registry is process-wide and only grows, like `registerSensitiveKeys`; vitest isolates
 * test files, so the rules registered here stay in this file. The first test runs before any
 * registration on purpose.
 *
 * Attack-style cases: encoded literals and separators, double encoding, backslashes, empty and dot
 * segments, repeated segments, very long paths and linear time, and a property test.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { createErrorRegistry } from '../../src/core/errors/registry.ts'
import {
  createLogger,
  redactSecretPaths,
  registerSecretPathSegments,
} from '../../src/core/index.ts'
import { hasSecretPathRules, MAX_SECRET_PATH_RULES } from '../../src/core/logger/secret-paths.ts'
import { createMessages } from '../../src/core/messages/catalog.ts'
import { redactPath } from '../../src/exceptions/error-report.ts'
import { ExceptionHandler, ExceptionsConfig } from '../../src/exceptions/handler.ts'
import { createSanitizer, redactString } from '../../src/logging/index.ts'
import { MemoryLogger } from '../app/helpers.ts'
import { SHOP_BASE } from '../exceptions/helpers.ts'

const TOKEN = 'Tq9vX2mN4pL8sR1w'

describe('before any registration', () => {
  test('nothing is changed and nothing is read', () => {
    expect(hasSecretPathRules()).toBe(false)
    const text = `/api/auth/team-invitations/${TOKEN}`
    expect(redactSecretPaths(text)).toBe(text)
    expect(redactString(text)).toBe(text)
  })
})

describe('registration', () => {
  test.each([
    ['', 'not a valid segment'],
    ['team-invitations', 'no secret segment'],
    ['{token}', 'literal segment'],
    ['{a}/{b}', 'literal segment'],
    ['team-invitations//{token}', 'not a valid segment'],
    ['team invitations/{token}', 'not a valid segment'],
    ['team-*/{token}', 'not a valid segment'],
    ['../{token}', 'not a valid segment'],
    ['x/{to-ken}', 'not a valid segment'],
    ['x/{1token}', 'not a valid segment'],
    ['x%2Fy/{token}', 'not a valid segment'],
    [`${'a/'.repeat(16)}{token}`, 'more than 16 segments'],
  ])('refuses %j (%s)', (pattern, message) => {
    expect(() => registerSecretPathSegments([pattern])).toThrow(TypeError)
    expect(() => registerSecretPathSegments([pattern])).toThrow(message)
  })

  test('refuses malformed rules and except values, with a hint', () => {
    const bad: unknown[] = [
      null,
      42,
      { pattern: 7 },
      { pattern: 'x/{token}', except: 'accept' },
      { pattern: 'x/{token}', except: [''] },
      { pattern: 'x/{token}', except: ['a/b'] },
      { pattern: 'x/{token}', except: [1] },
      { pattern: 'x/{token}', except: Array.from({ length: 33 }, (_, i) => `v${i}`) },
    ]
    for (const rule of bad)
      expect(() => registerSecretPathSegments([rule as string])).toThrow(TypeError)
    expect(() => registerSecretPathSegments('x/{token}' as unknown as string[])).toThrow(
      'pass an array',
    )
    // Nothing half-registered: a batch with one bad rule registers none of it.
    expect(() => registerSecretPathSegments(['ok-first/{token}', '{only}'])).toThrow(TypeError)
    expect(hasSecretPathRules()).toBe(false)
  })

  test('the rules used by the rest of this file', () => {
    registerSecretPathSegments([
      { pattern: '/team-invitations/{token}/', except: ['accept'] },
      'email-link/{token}',
      'share/{team}/files/{token}',
      '{code}/confirm-device',
    ])
    // The same rule again (other spelling, same meaning) is harmless.
    registerSecretPathSegments([{ pattern: 'Team-Invitations/{token}', except: ['accept'] }])
    expect(hasSecretPathRules()).toBe(true)
  })
})

describe('what is hidden', () => {
  test.each([
    [`/team-invitations/${TOKEN}`, '/team-invitations/{token}'],
    [`/api/auth/team-invitations/${TOKEN}`, '/api/auth/team-invitations/{token}'],
    [`/team-invitations/${TOKEN}/`, '/team-invitations/{token}/'],
    [`/team-invitations/${TOKEN}/decline`, '/team-invitations/{token}/decline'],
    [`team-invitations/${TOKEN}`, 'team-invitations/{token}'],
    [
      `https://app.test/team-invitations/${TOKEN}?page=2#top`,
      'https://app.test/team-invitations/{token}?page=2#top',
    ],
    [`/email-link/${TOKEN}`, '/email-link/{token}'],
    [`/share/acme/files/${TOKEN}`, '/share/{team}/files/{token}'],
    [`/${TOKEN}/confirm-device`, '/{code}/confirm-device'],
    // A matching segment glued to other text is a different segment: left alone.
    [`/my-team-invitations/${TOKEN}`, `/my-team-invitations/${TOKEN}`],
    ['/team-invitations', '/team-invitations'],
    ['/team-invitations/', '/team-invitations/'],
  ])('%s → %s', (input, expected) => {
    expect(redactSecretPaths(input)).toBe(expected)
  })

  test('except values are real routes; anything else in that place is a secret', () => {
    expect(redactSecretPaths('/team-invitations/accept')).toBe('/team-invitations/accept')
    expect(redactSecretPaths('/team-invitations/accept/')).toBe('/team-invitations/accept/')
    // Compared exactly: a router is case-sensitive, so ACCEPT is a token to it.
    expect(redactSecretPaths('/team-invitations/ACCEPT')).toBe('/team-invitations/{token}')
    // Encoded, it is no longer the literal route as written: hidden (more, never less).
    expect(redactSecretPaths('/team-invitations/%61ccept')).toBe('/team-invitations/{token}')
    expect(redactSecretPaths('/team-invitations/accepted')).toBe('/team-invitations/{token}')
  })

  test('free text: every path in a message, a request line, JSON and a list', () => {
    expect(redactSecretPaths(`GET /api/auth/team-invitations/${TOKEN} 500 12ms`)).toBe(
      'GET /api/auth/team-invitations/{token} 500 12ms',
    )
    expect(
      redactSecretPaths(`{"path":"/team-invitations/${TOKEN}","next":"/email-link/${TOKEN}"}`),
    ).toBe('{"path":"/team-invitations/{token}","next":"/email-link/{token}"}')
    expect(redactSecretPaths(`<a href='/team-invitations/${TOKEN}'>join</a>`)).toBe(
      "<a href='/team-invitations/{token}'>join</a>",
    )
    expect(redactSecretPaths(`back to ?next=/team-invitations/${TOKEN}`)).toBe(
      'back to ?next=/team-invitations/{token}',
    )
    expect(redactSecretPaths(`a /team-invitations/${TOKEN}\n b /team-invitations/x`)).toBe(
      'a /team-invitations/{token}\n b /team-invitations/{token}',
    )
  })

  test('text without a matching path comes back as the same string', () => {
    for (const text of ['', 'hello', '/api/users/42', 'a/b/c', '100%', `token ${TOKEN}`]) {
      expect(redactSecretPaths(text)).toBe(text)
    }
  })

  test('idempotent: redacting twice changes nothing more', () => {
    const once = redactSecretPaths(`/team-invitations/${TOKEN} /share/a/files/${TOKEN}`)
    expect(redactSecretPaths(once)).toBe(once)
  })
})

describe('attacks: the token never survives another spelling of the same route', () => {
  test.each([
    // Encoded literal segments: the router decodes them, so the matcher does too.
    [`/team%2Dinvitations/${TOKEN}`, '/team%2Dinvitations/{token}'],
    [`/%74eam-invitations/${TOKEN}`, '/%74eam-invitations/{token}'],
    // Case: hidden whatever the router's case rule.
    [`/TEAM-INVITATIONS/${TOKEN}`, '/TEAM-INVITATIONS/{token}'],
    // Encoded slashes: one raw segment holding the literal and the token is hidden whole.
    [`/team-invitations%2F${TOKEN}`, '/{token}'],
    [`/team-invitations%2f${TOKEN}`, '/{token}'],
    [`/api/team-invitations%2F${TOKEN}%2Fmore`, '/api/{token}'],
    [`/team-invitations/${TOKEN}%2Fextra`, '/team-invitations/{token}'],
    // Double encoding.
    [`/team-invitations%252F${TOKEN}`, '/{token}'],
    // Backslashes, raw and encoded (the WHATWG URL parser treats `\` as `/`).
    [`\\team-invitations\\${TOKEN}`, '\\team-invitations\\{token}'],
    [`/team-invitations%5C${TOKEN}`, '/{token}'],
    // Empty segments.
    [`/team-invitations//${TOKEN}`, '/team-invitations//{token}'],
    [`//team-invitations///${TOKEN}`, '//team-invitations///{token}'],
    // Dot segments, as written and as resolved.
    // `.` itself takes the token's place as written; resolved, the token is hidden too.
    [`/team-invitations/./${TOKEN}`, '/team-invitations/{token}/{token}'],
    [`/team-invitations/x/../${TOKEN}`, '/team-invitations/{token}/../{token}'],
    [`/team-invitations/x/%2e%2e/${TOKEN}`, '/team-invitations/{token}/%2e%2e/{token}'],
    [`/x/../team-invitations/${TOKEN}`, '/x/../team-invitations/{token}'],
    // Repeated segments: every position is tried on the original text.
    [`/team-invitations/team-invitations/${TOKEN}`, '/team-invitations/{token}/{token}'],
    [
      `/team-invitations/accept/team-invitations/${TOKEN}`,
      '/team-invitations/accept/team-invitations/{token}',
    ],
    [`/email-link/team-invitations/${TOKEN}`, '/email-link/{token}/{token}'],
  ])('%s', (input, expected) => {
    const out = redactSecretPaths(input)
    expect(out).toBe(expected)
    expect(out).not.toContain(TOKEN)
  })

  test('malformed percent-encoding never throws and never stops the match', () => {
    expect(redactSecretPaths(`/team-invitations/%zz${TOKEN}`)).toBe('/team-invitations/{token}')
    expect(redactSecretPaths(`/team-invitations/${TOKEN}%E0%A4%A`)).toBe(
      '/team-invitations/{token}',
    )
    expect(redactSecretPaths('/a/%E0%A4%A/%/%%/b')).toBe('/a/%E0%A4%A/%/%%/b')
  })

  test('property: a token after a registered segment never appears in the output', () => {
    const segment = fc.stringMatching(/^[a-z0-9-]{1,12}$/)
    const token = fc.stringMatching(/^[A-Z][A-Za-z0-9_-]{7,40}$/)
    const separator = fc.constantFrom('/', '\\', '//', '%2F', '%2f', '%5C', '/./')
    const literal = fc.constantFrom('team-invitations', 'TEAM-invitations', 'team%2Dinvitations')
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 6 }),
        literal,
        separator,
        token,
        fc.array(segment, { maxLength: 3 }),
        fc.constantFrom('', '?x=1', '#frag', ' 500', '"'),
        (before, lit, sep, secret, after, tail) => {
          const path = `/${[...before, lit].join('/')}${sep}${secret}${after.map((s) => `/${s}`).join('')}${tail}`
          expect(redactSecretPaths(path)).not.toContain(secret)
          expect(redactString(path)).not.toContain(secret)
        },
      ),
      { numRuns: 500 },
    )
  })
})

describe('cost: linear in the length of the text', () => {
  // A quadratic matcher takes seconds to minutes on these; a linear one takes milliseconds. The
  // bound is generous so a loaded CI machine doesn't flake.
  const BOUND_MS = 1_500
  const timed = (run: () => unknown): number => {
    const started = performance.now()
    run()
    return performance.now() - started
  }
  // The flag says whether the token at the end is still on the invitation route (and so must be
  // hidden): `/team-invitations/../../x` resolves to `/x`, where it is not a secret.
  const hostile: ReadonlyArray<readonly [string, string, boolean]> = [
    ['1 MB of repeated literal segments', `${'/team-invitations'.repeat(60_000)}/${TOKEN}`, true],
    ['1 MB of slashes', `${'/'.repeat(1_000_000)}team-invitations/${TOKEN}`, true],
    ['1 MB of `.` segments', `/team-invitations${'/.'.repeat(500_000)}/${TOKEN}`, true],
    ['1 MB of `..` segments', `/team-invitations${'/..'.repeat(330_000)}/${TOKEN}`, false],
    ['1 MB of %2F', `/team-invitations${'%2F'.repeat(330_000)}${TOKEN}`, true],
    ['1 MB of malformed %', `/team-invitations/${'%'.repeat(1_000_000)}`, false],
    ['1 MB of one segment', `/team-invitations/${'a'.repeat(1_000_000)}`, false],
    ['1 MB of words', 'team-invitations '.repeat(60_000), false],
  ]
  for (const [name, text, hides] of hostile) {
    test(name, () => {
      let out = ''
      expect(timed(() => (out = redactSecretPaths(text)))).toBeLessThan(BOUND_MS)
      if (hides) expect(out).not.toContain(TOKEN)
    })
  }

  test('doubling the input roughly doubles the time (not four times)', () => {
    const unit = `/team-invitations/${TOKEN}`
    const small = unit.repeat(20_000)
    const large = unit.repeat(80_000)
    redactSecretPaths(small) // warm up
    const best = (text: string): number =>
      Math.min(...Array.from({ length: 3 }, () => timed(() => redactSecretPaths(text))))
    // 4× the input: linear is ~4×, quadratic ~16×. 10× leaves room for a noisy machine.
    expect(best(large)).toBeLessThan(Math.max(best(small), 1) * 10)
  })
})

describe('every place that writes a path hides the segment', () => {
  test('the logging pipeline: messages, nested fields, errors', () => {
    const sanitize = createSanitizer()
    const out = JSON.stringify(
      sanitize({
        message: `Opened /team-invitations/${TOKEN}`,
        nested: {
          url: `https://app.test/api/auth/team-invitations/${TOKEN}`,
          list: [`/email-link/${TOKEN}`],
        },
        error: new Error(`not found: /team-invitations/${TOKEN}`),
      }),
    )
    expect(out).not.toContain(TOKEN)
    expect(out).toContain('/team-invitations/{token}')
  })

  test("core's fallback logger", () => {
    const lines: string[] = []
    const log = createLogger({ sink: (line) => lines.push(line), level: 'debug' })
    log.info(`GET /team-invitations/${TOKEN}`, { path: `/email-link/${TOKEN}` })
    expect(lines.join('\n')).not.toContain(TOKEN)
    expect(lines.join('\n')).toContain('{token}')
  })

  test('the error page: path and query values that hold a path, hidden before the cut', () => {
    expect(redactPath(`http://x/team-invitations/${TOKEN}?page=2`)).toBe(
      '/team-invitations/{token}?page=2',
    )
    expect(redactPath(`http://x/login?next=%2Fteam-invitations%2F${TOKEN}`)).not.toContain(TOKEN)
  })

  test("the exception handler: the log record's path and the problem's instance", async () => {
    const logger = new MemoryLogger()
    const handler = new ExceptionHandler(new ExceptionsConfig(), {
      showDetails: false,
      environment: 'testing',
      basePath: SHOP_BASE,
      logger,
      messages: createMessages(),
      errors: createErrorRegistry(),
    })
    const response = await handler.render(new Error('boom'), {
      request: new Request(`http://localhost/api/auth/team-invitations/${TOKEN}?x=1`),
      nonce: 'bm9uY2U',
      requestId: 'req-1',
      locale: 'en',
      wantsJson: true,
    })
    const body = (await response.json()) as { instance: string }
    expect(body.instance).toBe('/api/auth/team-invitations/{token}')
    expect(JSON.stringify(logger.entries)).not.toContain(TOKEN)
    expect(JSON.stringify(logger.entries)).toContain('/api/auth/team-invitations/{token}')
  })
})

describe('limits', () => {
  test(`at most ${MAX_SECRET_PATH_RULES} rules (a registration in a loop fails loudly)`, () => {
    const many = Array.from({ length: MAX_SECRET_PATH_RULES }, (_, i) => `limit-${i}/{token}`)
    expect(() => registerSecretPathSegments(many)).toThrow(RangeError)
    // Refused whole: the rules registered earlier still work, none of these was added.
    expect(redactSecretPaths('/limit-1/abc')).toBe('/limit-1/abc')
    expect(redactSecretPaths(`/team-invitations/${TOKEN}`)).toBe('/team-invitations/{token}')
  })
})
