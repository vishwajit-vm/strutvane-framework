/**
 * MIME encoding: structure, 7-bit output, CRLF only, short lines, no Bcc header, quoted-printable
 * and base64 that decode back exactly, the size limit.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { Attachment } from '../../src/mail/attachment.ts'
import { buildMessage, DEFAULT_MAIL_LIMITS } from '../../src/mail/message.ts'
import { base64Lines, encodeMessage, quotedPrintable, rfc5322Date } from '../../src/mail/mime.ts'
import { NOW, outgoing, thrown } from './helpers.ts'

/** Decode quoted-printable (RFC 2045) back to text. */
function decodeQp(text: string): string {
  const joined = text.replace(/=\r\n/g, '')
  const bytes: number[] = []
  for (let index = 0; index < joined.length; index++) {
    const char = joined[index] ?? ''
    if (char === '=') {
      bytes.push(Number.parseInt(joined.slice(index + 1, index + 3), 16))
      index += 2
    } else bytes.push(char.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Whether text holds a C0 control character or DEL. */
function hasControl(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)
}

function text(raw: Uint8Array): string {
  return Buffer.from(raw).toString('latin1')
}

describe('MIME encoding', () => {
  it('writes the headers in order, a Message-ID on the From domain, and never Bcc', async () => {
    const mail = await outgoing({
      to: [{ address: 'ada@example.com', name: 'Ada' }],
      cc: 'cc@example.com',
      bcc: 'secret-audit@example.com',
      replyTo: 'help@example.com',
      subject: 'Hello',
      text: 'Hi',
      headers: { 'X-Campaign': 'Welcome' },
    })
    const raw = text(mail.encoded.raw)
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'))
    expect(head.split('\r\n').map((line) => line.split(':')[0])).toEqual([
      'Date',
      'From',
      'Reply-To',
      'To',
      'Cc',
      'Subject',
      'Message-ID',
      'MIME-Version',
      'X-Campaign',
      'Content-Type',
      'Content-Transfer-Encoding',
    ])
    expect(head).toContain('Date: Fri, 27 Nov 2026 08:00:00 +0000')
    expect(head).toContain('From: Sender <sender@example.com>')
    expect(mail.encoded.messageId).toMatch(/^<[0-9a-f-]{36}@example\.com>$/)
    expect(raw).not.toContain('secret-audit')
    // No Bcc header line. Not a plain "bcc" substring check: the random hex Message-ID and
    // MIME boundary contain "bcc" in about 1 run in 80, which made this test flaky.
    expect(raw).not.toMatch(/^bcc\s*:/im)
    expect(mail.encoded.envelope).toEqual({
      from: 'sender@example.com',
      recipients: ['ada@example.com', 'cc@example.com', 'secret-audit@example.com'],
    })
  })

  it('deduplicates envelope recipients case-insensitively', async () => {
    const mail = await outgoing({
      to: ['a@example.com', 'A@example.com'],
      cc: 'a@EXAMPLE.com',
      subject: 's',
      text: 't',
    })
    expect(mail.encoded.envelope.recipients).toEqual(['a@example.com'])
  })

  it('builds single, alternative and mixed structures', async () => {
    const single = text(
      (await outgoing({ to: 'a@example.com', subject: 's', html: '<p>x</p>' })).encoded.raw,
    )
    expect(single).toContain('Content-Type: text/html; charset=utf-8')
    expect(single).not.toContain('multipart')

    const alternative = text(
      (await outgoing({ to: 'a@example.com', subject: 's', text: 'x', html: '<p>x</p>' })).encoded
        .raw,
    )
    expect(alternative).toMatch(/Content-Type: multipart\/alternative; boundary="=_sv_alt_/)
    expect(alternative.indexOf('text/plain')).toBeLessThan(alternative.indexOf('text/html'))

    const mixed = text(
      (
        await outgoing({
          to: 'a@example.com',
          subject: 's',
          text: 'x',
          html: '<p>x</p>',
          attachments: [Attachment.fromData(new Uint8Array([0, 1, 2, 255]), 'data.bin')],
        })
      ).encoded.raw,
    )
    expect(mixed).toMatch(/^Content-Type: multipart\/mixed; boundary="(=_sv_mixed_[0-9a-f]+)"/m)
    expect(mixed).toContain('Content-Type: application/octet-stream; name="data.bin"')
    expect(mixed).toContain('Content-Disposition: attachment; filename="data.bin"')
    expect(mixed).toContain('AAEC/w==')
    const boundary = /boundary="(=_sv_mixed_[0-9a-f]+)"/.exec(mixed)?.[1] ?? ''
    expect(mixed.trimEnd().endsWith(`--${boundary}--`)).toBe(true)
  })

  it('adds charset to text attachments and encodes non-ASCII filenames (RFC 2231)', async () => {
    const raw = text(
      (
        await outgoing({
          to: 'a@example.com',
          subject: 's',
          text: 'x',
          attachments: [Attachment.fromData('a,b', 'Bericht für Mai.csv')],
        })
      ).encoded.raw,
    ).replace(/\r\n /g, ' ') // unfold headers
    expect(raw).toContain(
      "Content-Type: text/csv; charset=utf-8; name*=UTF-8''Bericht%20f%C3%BCr%20Mai.csv",
    )
    expect(raw).toContain("filename*=UTF-8''Bericht%20f%C3%BCr%20Mai.csv")
  })

  it('is 7-bit, CRLF-only, with every line under 998 octets (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: 'grapheme', maxLength: 400 }),
        fc.string({ unit: 'grapheme', maxLength: 2000 }),
        fc
          .string({ unit: 'grapheme', maxLength: 60 })
          .filter((value) => !hasControl(value.replaceAll('\t', '')) && value.trim() !== ''),
        async (body, htmlBody, subject) => {
          const mail = await outgoing({
            to: {
              address: 'a@example.com',
              name: subject.slice(0, 50).replaceAll('\t', ''),
            },
            subject,
            text: body === '' ? 'x' : body,
            html: htmlBody === '' ? '<p></p>' : htmlBody,
          })
          const raw = mail.encoded.raw
          if (raw.some((byte) => byte > 127)) return false
          const source = text(raw)
          if (/\r(?!\n)|(?<!\r)\n/.test(source)) return false
          return source.split('\r\n').every((line) => line.length <= 998)
        },
      ),
      { numRuns: 150 },
    )
  })

  it('quoted-printable round-trips and keeps lines at most 76 characters (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 500 }), (value) => {
        const encoded = quotedPrintable(value)
        const expected = value
          .replace(/\r\n|\r/g, '\n')
          .split('\n')
          .join('\r\n')
        return (
          encoded.split('\r\n').every((line) => line.length <= 76) && decodeQp(encoded) === expected
        )
      }),
      { numRuns: 500 },
    )
    expect(quotedPrintable('a \nb\t')).toBe('a=20\r\nb=09')
    expect(quotedPrintable('.\n.x')).toBe('=2E\r\n=2Ex')
    expect(quotedPrintable('a=b')).toBe('a=3Db')
  })

  it('base64 lines are 76 characters', () => {
    const lines = base64Lines(new Uint8Array(200).fill(7)).split('\r\n')
    expect(lines.slice(0, -1).every((line) => line.length === 76)).toBe(true)
    expect(base64Lines(new Uint8Array())).toBe('')
  })

  it('formats dates in UTC', () => {
    expect(rfc5322Date(Date.UTC(2026, 0, 4, 3, 5, 9))).toBe('Sun, 04 Jan 2026 03:05:09 +0000')
  })

  it('refuses a message over the size limit (too_large)', async () => {
    const message = await buildMessage(
      { to: 'a@example.com', subject: 's', text: 'x'.repeat(5000) },
      { address: 'f@example.com' },
      DEFAULT_MAIL_LIMITS,
    )
    const error = thrown(() => encodeMessage(message, { now: NOW, maxBytes: 4000 }))
    expect(error.reason).toBe('too_large')
    expect(error.params).toMatchObject({ limit: 4000 })
    const fixed = encodeMessage(message, { now: NOW, maxBytes: 1e6, random: () => 'r' })
    expect(fixed.messageId).toBe('<r@example.com>')
  })
})
