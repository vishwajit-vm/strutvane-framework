/**
 * Addresses: strict bare addresses only, names as objects, IDN to punycode, and every injection
 * shape refused with a field name (never the value) in the error.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  checkDisplayName,
  isValidAddress,
  parseAddress,
  parseAddresses,
} from '../../src/mail/address.ts'
import { thrown } from './helpers.ts'

describe('mail addresses', () => {
  it('accepts plain addresses, user records and { address, name }', () => {
    expect(parseAddress('ada@example.com', 'to')).toEqual({ address: 'ada@example.com' })
    expect(parseAddress({ email: 'ada@example.com', name: 'Ada' }, 'to')).toEqual({
      address: 'ada@example.com',
      name: 'Ada',
    })
    expect(parseAddress({ address: 'a.b+tag@sub.example.co.uk', name: null }, 'to')).toEqual({
      address: 'a.b+tag@sub.example.co.uk',
    })
    expect(parseAddress({ address: 'x@example.com', name: '' }, 'to')).toEqual({
      address: 'x@example.com',
    })
    expect(parseAddress("o'brien!#$%&*/=?^_`{|}~-@localhost", 'to').address).toBe(
      "o'brien!#$%&*/=?^_`{|}~-@localhost",
    )
  })

  it('lowercases the domain and converts an internationalised one to punycode', () => {
    expect(parseAddress('Ada@EXAMPLE.com', 'to').address).toBe('Ada@example.com')
    expect(parseAddress('ada@bücher.example', 'to').address).toBe('ada@xn--bcher-kva.example')
  })

  it.each([
    ['', 'empty'],
    ['Ada <ada@example.com>', 'a name inside a string'],
    ['ada@example.com, eve@evil.test', 'a list inside a string'],
    ['ada@@example.com', 'two @'],
    ['ada', 'no @'],
    ['"ada"@example.com', 'a quoted local part'],
    ['a..b@example.com', 'a double dot'],
    ['.a@example.com', 'a leading dot'],
    ['ada @example.com', 'a space'],
    ['ada@[127.0.0.1]', 'an address literal'],
    ['ada@127.0.0.1', 'an IP address'],
    ['ada@-example.com', 'a label starting with -'],
    ['ada@exa_mple.com', 'an underscore in the domain'],
    ['ada@example..com', 'an empty label'],
    ['ädä@example.com', 'a non-ASCII local part (SMTPUTF8)'],
    [`${'a'.repeat(65)}@example.com`, 'a local part over 64'],
    [`a@${'b'.repeat(64)}.com`, 'a label over 63'],
    [
      `${'a'.repeat(64)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.com`,
      'over 254',
    ],
  ])('refuses %j (%s)', (value) => {
    expect(isValidAddress(value)).toBe(false)
    const error = thrown(() => parseAddress(value, 'to[3]'))
    expect(error.code).toBe('mail_invalid_message')
    expect(error.reason).toBe('invalid_address')
    expect(error.params).toEqual({ reason: 'invalid_address', field: 'to[3]' })
    if (value.length > 3) expect(error.message).not.toContain(value)
  })

  it('refuses every SMTP command and header injection shape', () => {
    for (const value of [
      'ada@example.com\r\nRCPT TO:<eve@evil.test>',
      'ada@example.com>\r\nDATA',
      'ada@example.com\nBcc: eve@evil.test',
      'ada@exa\0mple.com',
      'ada@example.com>',
      '<ada@example.com',
    ])
      expect(thrown(() => parseAddress(value, 'to')).reason).toBe('invalid_address')
  })

  it('refuses display names with line breaks (header_injection) or control characters', () => {
    expect(
      thrown(() =>
        parseAddress({ address: 'a@example.com', name: 'Ada\r\nBcc: e@evil.test' }, 'to'),
      ).reason,
    ).toBe('header_injection')
    expect(thrown(() => checkDisplayName('A\u0007da', 'from')).reason).toBe('invalid_header')
    expect(thrown(() => checkDisplayName('A'.repeat(257), 'from')).reason).toBe('invalid_header')
  })

  it('refuses inputs that are not an address shape', () => {
    for (const value of [42, null, { mail: 'a@example.com' }, { email: 'a@example.com', name: 3 }])
      expect(thrown(() => parseAddress(value as unknown as string, 'cc[0]')).params).toMatchObject({
        field: 'cc[0]',
      })
  })

  it('parses lists with indexed field names', () => {
    expect(parseAddresses(undefined, 'to')).toEqual([])
    expect(parseAddresses('a@example.com', 'to')).toHaveLength(1)
    expect(thrown(() => parseAddresses(['a@example.com', 'bad'], 'bcc')).params).toMatchObject({
      field: 'bcc[1]',
    })
  })

  it('never accepts a line break, whatever surrounds it (property)', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom('\r', '\n', '\0'),
        fc.string(),
        (before, breaker, after) => !isValidAddress(`${before}${breaker}${after}`),
      ),
    )
  })

  it('anything it accepts is safe inside <...> on an SMTP command line (property)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (value) => {
        if (!isValidAddress(value)) return true
        const address = parseAddress(value, 'to').address
        // Printable ASCII only (no space or control), and none of the characters that end or
        // split an address on a command line or in a header.
        return [...address].every(
          (char) => char > ' ' && char <= '~' && !'<>,;:\\"()[]'.includes(char),
        )
      }),
      { numRuns: 2000 },
    )
  })
})
