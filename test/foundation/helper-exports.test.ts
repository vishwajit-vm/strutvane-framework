/**
 * RFC-0042 X1: the helpers add-ons used to copy are public, and the public functions are the very
 * functions the framework runs (not wrappers that could drift), with their documented answers.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { relationSingular as internalSingular } from '../../src/database/orm/relation-methods.ts'
import * as database from '../../src/entries/database.ts'
import { escapeHtml as debugPageEscape } from '../../src/exceptions/debug-page.ts'
import { ipBucket as internalIpBucket } from '../../src/http/app/throttle.ts'
import { escapeHtml as docsPageEscape } from '../../src/http/docs-page.ts'
import * as framework from '../../src/index.ts'
import { escapeHtml as mailEscape } from '../../src/mail/template.ts'
import { parseJsonSafely as internalParse } from '../../src/security/safe-json.ts'
import { escapeHtml } from '../../src/support/html.ts'

describe('root entry', () => {
  it('exports parseJsonSafely and JsonLimitError as the framework runs them', () => {
    expect(framework.parseJsonSafely).toBe(internalParse)
    expect(framework.parseJsonSafely('{"title":"Hi","n":[1,2]}')).toEqual({
      title: 'Hi',
      n: [1, 2],
    })
  })

  it.each([
    ['{"__proto__":{"admin":true}}', 'forbidden_json_key'],
    ['{"constructor":{"prototype":{"x":1}}}', 'forbidden_json_key'],
    ['[[[[1]]]]', 'json_too_deep'],
    ['{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6}', 'json_too_many_keys'],
    ['{"a":', 'invalid_json'],
  ])('refuses %s with %s', (text, code) => {
    let caught: unknown
    try {
      framework.parseJsonSafely(text, { maxDepth: 3, maxKeys: 5 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(framework.JsonLimitError)
    expect(caught).toMatchObject({ code })
  })

  it('never leaves a polluted prototype, whatever the input', () => {
    fc.assert(
      fc.property(fc.json(), (text) => {
        try {
          framework.parseJsonSafely(text)
        } catch (error) {
          expect(error).toBeInstanceOf(framework.JsonLimitError)
        }
        expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain('admin')
      }),
    )
  })

  it('exports ipBucket as the throttle keys guests', () => {
    expect(framework.ipBucket).toBe(internalIpBucket)
    expect(framework.ipBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
    expect(framework.ipBucket('2001:db8:1:2:ffff::1')).toBe('2001:db8:1:2::/64')
    expect(framework.ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(framework.ipBucket('203.0.113.7')).toBe('203.0.113.7')
    expect(framework.ipBucket('not an address')).toBe('not an address')
  })

  it('ipBucket puts every address of one /64 in one bucket', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), (suffix) => {
        const groups: string[] = []
        for (let shift = 48n; shift >= 0n; shift -= 16n)
          groups.push(((suffix >> shift) & 0xffffn).toString(16))
        expect(framework.ipBucket(`2001:db8:aa:bb:${groups.join(':')}`)).toBe('2001:db8:aa:bb::/64')
      }),
    )
  })
})

describe('database entry', () => {
  it('exports relationSingular as the ORM names default keys', () => {
    expect(database.relationSingular).toBe(internalSingular)
    expect(database.relationSingular('posts')).toBe('post')
    expect(database.relationSingular('categories')).toBe('category')
    expect(database.relationSingular('addresses')).toBe('address')
    expect(database.relationSingular('order_items')).toBe('order_item')
    expect(database.relationSingular('staff')).toBe('staff')
  })
})

describe('one HTML escaper', () => {
  it('the root, mail, debug page and docs page all run the same escaping', () => {
    expect(framework.escapeHtml).toBe(escapeHtml)
    expect(mailEscape).toBe(escapeHtml)
    expect(debugPageEscape).toBe(escapeHtml)
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(docsPageEscape(text)).toBe(escapeHtml(text))
        expect(escapeHtml(text)).not.toMatch(/[<>"']/)
      }),
    )
    expect(escapeHtml('<b>"Tom" & \'Jerry\'</b>')).toBe(
      '&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;',
    )
    expect(docsPageEscape(404)).toBe('404')
  })
})
