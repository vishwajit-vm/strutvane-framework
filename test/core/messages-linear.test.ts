/**
 * The message parser's cost and limits.
 *
 * - Same output as before: the previous recursive parser is kept as a reference
 *   (`fixtures/format-reference.ts`) and both are compared on fixed and random templates, for text,
 *   `missing` and `malformed`.
 * - Cost: every template of the largest parsed length formats in milliseconds, whatever its shape
 *   (deep unclosed nesting, runs of `{`, unterminated plurals, thousands of options), and the cost
 *   grows linearly with the length.
 * - Limits: plurals nest at most MESSAGE_MAX_DEPTH levels and at most MESSAGE_MAX_TEMPLATE_LENGTH
 *   characters are parsed; beyond either the text stays literal and the result is `malformed`.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import {
  formatMessage,
  MESSAGE_MAX_DEPTH,
  MESSAGE_MAX_TEMPLATE_LENGTH,
  type MessageParam,
} from '../../src/core/messages/format.ts'
import { referenceFormatMessage } from './fixtures/format-reference.ts'

type Params = Readonly<Record<string, MessageParam | undefined>>

const LOCALES = ['en', 'ru', 'de', 'ar', 'not a locale!!'] as const

function expectSameAsReference(template: string, params: Params, locale: string): void {
  expect(formatMessage(template, params, locale)).toEqual(
    referenceFormatMessage(template, params, locale),
  )
}

/** A well-formed plural nested `levels` deep around `inner`. */
function nested(levels: number, inner = '# x'): string {
  let out = inner
  for (let i = 0; i < levels; i++) out = `{n, plural, one {one} other {${out}}}`
  return out
}

describe('same output as the previous parser', () => {
  const fixed = [
    '',
    'plain text',
    '} # } stray closers and pounds at the top',
    'Hi {name}, total {amount}',
    '{ name }',
    '{a.b-c_d}',
    '{1bad}',
    '{a b}',
    '{',
    '{{',
    '{}',
    '{{name}}',
    'a { b',
    '{bad name}',
    '{n, select, a {x}}',
    '{n, plural, one {x}}',
    '{n, plural, one {x} other',
    '{n, plural, one {x} other {y}',
    '{n, plural, other {y}} tail',
    '{n, plural, other {y}}}',
    '{n,plural,other{#}}',
    '{n , plural , =0 {zero} =1 {one exact} one {one} other {# many}}',
    '{n, plural, =01 {padded} other {#}}',
    '{n, plural, other {first} other {second}}',
    '{n, plural, one {a} one {b} other {c}}',
    '{n, plural, zero {z} two {t} few {f} many {m} other {o}}',
    '{n, plural, bogus {x} other {y}}',
    '{n, plural,other{a{b}c}}',
    '{n, plural, other {{n, plural, other {#}}}}',
    '{n, plural, other {{who} has # {d, plural, one {# day} other {# days}}}}',
    '{n, plural, other {{ unclosed inner}}',
    '{n, plural, other {x}} {n, plural, other {',
    '{n, plural, other {x}',
    '{n, plural, other {x}\n}',
    '{n,\tplural,\nother\n{x}\n}',
    '{n, plural, other {# #}} #',
    '{n, plural, one {a}other {b}}',
    '{n, plural, other{a}, one{b}}',
    '{a, b, c}',
    '{a, plural}',
    '{a, plural, }',
    '{a, plural, other}',
    '{a,plural,other{'.repeat(6),
    `${'{a,plural,other{'.repeat(6)}}`,
    `${'{a,plural,other{'.repeat(6)}${'}'.repeat(6)}`,
    nested(MESSAGE_MAX_DEPTH),
    nested(MESSAGE_MAX_DEPTH + 1),
    nested(MESSAGE_MAX_DEPTH + 3),
    '{constructor} {toString, plural, other {#}}',
    '{a\u00a0}',
    '{n, plural,\u00a0other\u2003{x}}',
  ]

  test.each(fixed)('%j', (template) => {
    const params: Params = { n: 1, a: 2, name: 'Ann', amount: 1250.5, who: 'Bo', d: 3 }
    for (const locale of LOCALES) {
      expectSameAsReference(template, params, locale)
      expectSameAsReference(template, {}, locale)
    }
  })

  test('PROPERTY: random templates render identically (text, missing, malformed)', () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom(
            '{',
            '}',
            ',',
            '#',
            '=',
            '=1',
            ' ',
            '\n',
            'a',
            'n',
            '1',
            'plural',
            'select',
            'one',
            'few',
            'other',
            'x',
            '{n, plural, ',
            'other {',
          ),
          maxLength: 24,
        }),
        fc.dictionary(
          fc.constantFrom('a', 'n'),
          fc.oneof(fc.string({ maxLength: 4 }), fc.integer(), fc.double(), fc.boolean()),
        ),
        fc.constantFrom(...LOCALES),
        (template, params, locale) => {
          expect(formatMessage(template, params, locale)).toEqual(
            referenceFormatMessage(template, params, locale),
          )
        },
      ),
      { numRuns: 3_000 },
    )
  })
})

describe('cost: linear in the template length', () => {
  // The previous parser needed minutes or more for several of these; a linear one needs a few
  // milliseconds. The bound is generous so a loaded CI machine (with coverage on) doesn't flake.
  const BOUND_MS = 500
  const MAX = MESSAGE_MAX_TEMPLATE_LENGTH
  const fill = (unit: string, tail = ''): string =>
    unit.repeat(Math.floor((MAX - tail.length) / unit.length)) + tail

  const shapes: ReadonlyArray<readonly [string, string]> = [
    ['unclosed nested plurals', fill('{a,plural,other{')],
    ['unclosed nested plurals with one closer', fill('{a,plural,other{', '}')],
    ['unclosed nested plurals with many closers', fill('{a,plural,other{', '}'.repeat(600))],
    ['nested plurals with other options', fill('{a, plural, one {x} few {', '}')],
    ['nested plurals without other', fill('{a,plural,one{', '}'.repeat(600))],
    ['runs of `{`', '{'.repeat(MAX)],
    ['runs of `{,`', fill('{,')],
    ['`{a,` repeated', fill('{a,')],
    ['`{a, plural,` repeated', fill('{a, plural,')],
    ['a long name then runs of `{`', `{${'a'.repeat(MAX / 2 - 2)},${'{'.repeat(MAX / 2 - 1)}`],
    ['thousands of options', `{n,plural,${'one{x}'.repeat(1_600)}other{y}}`],
    ['thousands of unclosed options', `{n,plural,${'one{'.repeat(2_400)}`],
    ['thousands of placeholders', fill('{a}')],
    ['a branch full of pounds', `{n,plural,other{${'#'.repeat(MAX - 20)}}}`],
    ['blank runs between options', `{n,plural,${' '.repeat(MAX - 40)}other{y}}`],
  ]

  test.each(shapes)('%s: formats within the bound', (_name, template) => {
    expect(template.length).toBeLessThanOrEqual(MAX)
    // Warm up once so the bound measures the parser, not the first compilation.
    formatMessage(template.slice(0, 200), { a: 1, n: 2 })
    const started = performance.now()
    const result = formatMessage(template, { a: 1, n: 2 })
    const elapsed = performance.now() - started
    expect(typeof result.text).toBe('string')
    expect(elapsed).toBeLessThan(BOUND_MS)
  })

  test('4× the nesting costs about 4× the time, not exponentially more', () => {
    const timed = (template: string): number => {
      const runs = Array.from({ length: 3 }, () => {
        const started = performance.now()
        formatMessage(template)
        return performance.now() - started
      })
      return Math.min(...runs)
    }
    const small = '{a,plural,other{'.repeat(150)
    const large = '{a,plural,other{'.repeat(600)
    timed(small) // warm-up
    // 4× the input: linear is ~4×. 10× leaves room for a noisy machine.
    expect(timed(large)).toBeLessThan(Math.max(timed(small), 1) * 10)
  })
})

describe('limits fail closed', () => {
  test(`plurals nest up to ${MESSAGE_MAX_DEPTH} levels`, () => {
    const result = formatMessage(nested(MESSAGE_MAX_DEPTH), { n: 2 })
    expect(result).toEqual({ text: '2 x', missing: [], malformed: false })
  })

  test('one level deeper is not parsed as a plural and is reported as malformed', () => {
    const result = formatMessage(nested(MESSAGE_MAX_DEPTH + 1), { n: 2 })
    expect(result.malformed).toBe(true)
    // The innermost `{` past the limit is literal, so its closing braces show up as text. (The exact
    // text is the previous parser's, checked in "same output as the previous parser".)
    expect(result.text).not.toBe('2 x')
    expect(result.text).toContain('}')
  })

  test(`templates up to ${MESSAGE_MAX_TEMPLATE_LENGTH} characters are parsed`, () => {
    const template = `{a}${'x'.repeat(MESSAGE_MAX_TEMPLATE_LENGTH - 3)}`
    const result = formatMessage(template, { a: 'A' })
    expect(result.malformed).toBe(false)
    expect(result.text.startsWith('Ax')).toBe(true)
  })

  test('a longer template is returned unchanged and reported as malformed', () => {
    const template = `{a}${'x'.repeat(MESSAGE_MAX_TEMPLATE_LENGTH - 2)}`
    expect(formatMessage(template, { a: 'A' })).toEqual({
      text: template,
      missing: [],
      malformed: true,
    })
  })

  test('a template without placeholders is its own text', () => {
    expect(formatMessage('50% off } # today')).toEqual({
      text: '50% off } # today',
      missing: [],
      malformed: false,
    })
  })
})
