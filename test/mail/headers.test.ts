/**
 * Header encoding: printable ASCII stays as it is, anything else becomes RFC 2047 words that
 * decode back exactly; folding keeps lines short; values with line breaks are refused.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  assertCustomHeaderName,
  assertHeaderValue,
  encodeDisplayName,
  encodeText,
  foldHeader,
  formatAddresses,
  mimeParameter,
} from '../../src/mail/headers.ts'
import { thrown } from './helpers.ts'

/** Decode RFC 2047 B-words back to text (what a mail client does). */
function decodeAll(value: string): string {
  if (!value.startsWith('=?')) return value
  return Buffer.concat(
    value.split(' ').map((word) => Buffer.from(word.slice(10, -2), 'base64')),
  ).toString('utf8')
}

describe('mail headers', () => {
  it('leaves printable ASCII alone and encodes the rest as UTF-8 words', () => {
    expect(encodeText('Your invoice #42')).toBe('Your invoice #42')
    expect(encodeText('Grüße')).toBe('=?UTF-8?B?R3LDvMOfZQ==?=')
    // "=?" in plain text would be read as an encoded word by a client: encode it too.
    expect(encodeText('a =?x?= b')).toMatch(/^=\?UTF-8\?B\?/)
    expect(decodeAll(encodeText('Grüße, Ada'))).toBe('Grüße, Ada')
  })

  it('splits long text into words of at most 75 characters, never inside a character (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 300 }), (text) => {
        const encoded = encodeText(`ü${text}`)
        return (
          encoded.split(' ').every((word) => word.length <= 75) && decodeAll(encoded) === `ü${text}`
        )
      }),
    )
  })

  it('writes display names as atoms, quoted strings or encoded words', () => {
    expect(encodeDisplayName('Ada Lovelace')).toBe('Ada Lovelace')
    expect(encodeDisplayName('Lovelace, Ada')).toBe('"Lovelace, Ada"')
    expect(encodeDisplayName('Ada "the first" \\ L')).toBe('"Ada \\"the first\\" \\\\ L"')
    expect(encodeDisplayName(' padded')).toBe('" padded"')
    expect(encodeDisplayName('Zoë')).toBe('=?UTF-8?B?Wm/Dqw==?=')
    expect(
      formatAddresses([{ address: 'a@example.com', name: 'A, B' }, { address: 'c@example.com' }]),
    ).toBe('"A, B" <a@example.com>, c@example.com')
  })

  it('writes MIME parameters quoted, or RFC 2231-encoded', () => {
    expect(mimeParameter('filename', 'report.pdf')).toBe('filename="report.pdf"')
    expect(mimeParameter('filename', 'a "b".txt')).toBe(`filename*=UTF-8''a%20%22b%22.txt`)
    expect(mimeParameter('filename', 'Bericht für Mai.pdf')).toBe(
      `filename*=UTF-8''Bericht%20f%C3%BCr%20Mai.pdf`,
    )
    expect(mimeParameter('name', "it's*100%.txt")).toBe(`name="it's*100%.txt"`)
    expect(mimeParameter('name', "ü'*%")).toBe(`name*=UTF-8''%C3%BC%27%2A%25`)
  })

  it('folds long headers at spaces under 78 characters, with CRLF', () => {
    const folded = foldHeader('Subject', Array.from({ length: 30 }, (_, i) => `word${i}`).join(' '))
    const lines = folded.split('\r\n')
    expect(lines.at(-1)).toBe('')
    for (const line of lines.slice(0, -1)) expect(line.length).toBeLessThanOrEqual(78)
    expect(lines.slice(1, -1).every((line) => line.startsWith(' '))).toBe(true)
    expect(foldHeader('X', 'short')).toBe('X: short\r\n')
  })

  it('refuses a single unbreakable piece over 998 characters', () => {
    expect(thrown(() => foldHeader('X-Long', 'a'.repeat(1000))).reason).toBe('invalid_header')
  })

  it('refuses CR, LF and NUL as header_injection, other controls as invalid_header', () => {
    for (const value of ['a\r\nBcc: x@evil.test', 'a\nb', 'a\rb', 'a\0b'])
      expect(thrown(() => assertHeaderValue(value, 'subject')).reason).toBe('header_injection')
    expect(thrown(() => assertHeaderValue('a\u001bb', 'subject')).reason).toBe('invalid_header')
    expect(thrown(() => assertHeaderValue('a'.repeat(999), 'subject')).reason).toBe(
      'invalid_header',
    )
    expect(() => assertHeaderValue('tab\tis fine', 'subject')).not.toThrow()
  })

  it('accepts custom header names, refuses structural ones and bad names', () => {
    expect(() => assertCustomHeaderName('X-Campaign', 'headers')).not.toThrow()
    expect(() => assertCustomHeaderName('List-Unsubscribe', 'headers')).not.toThrow()
    for (const name of ['Bcc', 'content-type', 'From', 'Return-Path', 'MIME-Version'])
      expect(thrown(() => assertCustomHeaderName(name, 'headers')).reason).toBe('invalid_header')
    expect(thrown(() => assertCustomHeaderName('X-A: b', 'headers')).reason).toBe('invalid_header')
    expect(thrown(() => assertCustomHeaderName('X-A\r\nBcc', 'headers')).reason).toBe(
      'header_injection',
    )
    expect(thrown(() => assertCustomHeaderName('', 'headers')).reason).toBe('invalid_header')
  })
})
