/**
 * Text checks over TypeScript source must not be fooled by comments (acceptance F-01,
 * 2026-12-01: a comment naming `routes/resources.gen.ts` made migrate skip linking it).
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { importsGeneratedRoutes } from '../../src/runtime/resource-generation.ts'
import { withoutComments, withoutStrings } from '../../src/support/source-text.ts'

describe('withoutComments', () => {
  test('blanks line and block comments, keeping offsets and line breaks', () => {
    const source = 'a // one\n/* two\nthree */ b\n/** doc */c'
    const out = withoutComments(source)
    expect(out).toHaveLength(source.length)
    expect(out.split('\n')).toHaveLength(source.split('\n').length)
    expect(out.replace(/\s+/g, ' ').trim()).toBe('a b c')
  })

  test('keeps comment markers inside strings and templates', () => {
    const source = `const a = '// no'; const b = "/* no */"; const c = \`// \${x} no\`; const d = 'it\\'s // no'`
    expect(withoutComments(source)).toBe(source)
  })

  test('an unterminated comment or string runs to its natural end', () => {
    expect(withoutComments('a /* open').trim()).toBe('a')
    expect(withoutComments("a = 'open\nb // c")).toBe("a = 'open\nb     ")
  })

  test('never changes the length, and the result has no comment left (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('/', '*', "'", '"', '`', '\\', '\n', 'a', ' ') }),
        (source) => {
          const out = withoutComments(source)
          expect(out).toHaveLength(source.length)
          // Running it again changes nothing: what is left is code and literals only.
          expect(withoutComments(out)).toBe(out)
        },
      ),
    )
  })
})

describe('importsGeneratedRoutes: only a real, used import counts', () => {
  const linked =
    "import { defineRoutes } from '@strutvane/framework'\nimport resources from './resources.gen.ts'\nexport default defineRoutes([...resources])\n"

  test.each([
    ['the linked shape', linked, true],
    ['a .js specifier', linked.replace('.gen.ts', '.gen.js'), true],
    ['no extension', linked.replace('.gen.ts', '.gen'), true],
    ['another local name', linked.replace(/resources\b(?!\.gen)/g, 'crud'), true],
    ['CRLF line endings', linked.replaceAll('\n', '\r\n'), true],
  ])('%s → linked', (_name, source, expected) => {
    expect(importsGeneratedRoutes(source)).toBe(expected)
  })

  test.each([
    ['no file', undefined],
    [
      'a comment naming the file',
      '// added by migrate (routes/resources.gen.ts)\nexport default defineRoutes([])\n',
    ],
    [
      'a commented-out import',
      "// import resources from './resources.gen.ts'\nexport default defineRoutes([...resources])\n",
    ],
    [
      'an import inside a block comment',
      "/*\nimport resources from './resources.gen.ts'\n*/\nexport default defineRoutes([])\n",
    ],
    [
      'a string that mentions it',
      'const note = "import resources from \'./resources.gen.ts\'"\nexport default defineRoutes([])\n',
    ],
    [
      'imported but never used',
      "import resources from './resources.gen.ts'\nexport default defineRoutes([])\n",
    ],
    [
      'used only in a comment',
      "import resources from './resources.gen.ts'\nexport default defineRoutes([/* ...resources */])\n",
    ],
    [
      'another file of a similar name',
      "import resources from './resources.gen.old.ts'\nexport default defineRoutes([...resources])\n",
    ],
    [
      'a file in another folder',
      "import resources from '../resources.gen.ts'\nexport default defineRoutes([...resources])\n",
    ],
  ])('%s → not linked', (_name, source) => {
    expect(importsGeneratedRoutes(source)).toBe(false)
  })
})

describe('source-text.ts stays a leaf (RFC-0029 §2: devkit reads source text with it)', () => {
  // devkit may import only contracts (CLAUDE.md "Boundaries"); it may use this helper only because
  // the helper imports nothing at all. Any import here would break that.
  test('imports nothing', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(
      new URL('../../src/support/source-text.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/^\s*(import|export)\s[^;]*\bfrom\s/m)
    expect(source).not.toMatch(/\bimport\s*\(/)
  })
})

describe('withoutStrings: string contents are blanked, offsets kept', () => {
  test('quotes stay, contents become spaces, code is untouched', () => {
    expect(withoutStrings("const a = 'export default {}'")).toBe("const a = '                 '")
    expect(withoutStrings('a = "x" + `y\nz`')).toBe('a = " " + ` \n `')
    expect(withoutStrings("a = 'it\\'s'")).toBe("a = '     '")
  })

  test('an unterminated string is blanked to the line break', () => {
    expect(withoutStrings("a = 'open\nb = 1")).toBe("a = '    \nb = 1")
    expect(withoutStrings("'")).toBe("'")
  })

  test('length is always kept (property)', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', "'", '"', '`', '\\', '\n', ' ') }),
        (text) => {
          return withoutStrings(text).length === text.length
        },
      ),
    )
  })
})
