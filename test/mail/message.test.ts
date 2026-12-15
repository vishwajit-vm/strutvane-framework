/**
 * Building a message: every field checked once, limits applied, attachments resolved (real files:
 * missing, folder, too large, growing while read, unsafe names).
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Attachment } from '../../src/mail/attachment.ts'
import {
  buildMessage,
  DEFAULT_MAIL_LIMITS,
  envelopeRecipients,
  type MailLimits,
  type MessageDraft,
} from '../../src/mail/message.ts'
import { rejection } from './helpers.ts'

const FROM = { address: 'from@example.com', name: 'App' }
const base: MessageDraft = { to: 'ada@example.com', subject: 'Hi', text: 'Hello' }
const folders: string[] = []

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'sv-mail-'))
  folders.push(path)
  return path
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const path of folders.splice(0))
    rmSync(path, { recursive: true, force: true, maxRetries: 5 })
})

function build(draft: MessageDraft, limits: MailLimits = DEFAULT_MAIL_LIMITS) {
  return buildMessage(draft, FROM, limits)
}

describe('buildMessage', () => {
  it('builds a frozen message with the default From and checked headers', async () => {
    const message = await build({ ...base, cc: 'c@example.com', headers: { 'X-Tag': 'a' } })
    expect(message.from).toEqual(FROM)
    expect(message.to).toEqual([{ address: 'ada@example.com' }])
    expect(message.headers).toEqual({ 'X-Tag': 'a' })
    expect(Object.isFrozen(message)).toBe(true)
    expect(Object.isFrozen(message.to)).toBe(true)
    expect(envelopeRecipients(message)).toEqual(['ada@example.com', 'c@example.com'])
  })

  it('uses the draft From over the default, and needs one of them', async () => {
    expect((await build({ ...base, from: 'own@example.com' })).from.address).toBe('own@example.com')
    const error = await rejection(buildMessage(base, undefined, DEFAULT_MAIL_LIMITS))
    expect(error.reason).toBe('missing_from')
    expect(error.hint).toContain('MAIL_FROM_ADDRESS')
  })

  it.each([
    [{ ...base, to: undefined }, 'no_recipients'],
    [{ ...base, subject: undefined }, 'missing_subject'],
    [{ ...base, subject: '   ' }, 'missing_subject'],
    [{ ...base, subject: 'x'.repeat(999) }, 'invalid_header'],
    [{ ...base, subject: 'Hi\r\nBcc: eve@evil.test' }, 'header_injection'],
    [{ ...base, text: undefined }, 'no_content'],
    [{ ...base, text: '', html: '' }, 'no_content'],
    [{ ...base, replyTo: 'not an address' }, 'invalid_address'],
    [{ ...base, headers: { Bcc: 'eve@evil.test' } }, 'invalid_header'],
    [{ ...base, headers: { 'X-A': 'a\nb' } }, 'header_injection'],
    [{ ...base, headers: { 'X-A': 'a', 'x-a': 'b' } }, 'invalid_header'],
    [{ ...base, headers: { 'X-A': 3 as unknown as string } }, 'invalid_header'],
  ] as const)('refuses %j as %s', async (draft, reason) => {
    expect((await rejection(build(draft))).reason).toBe(reason)
  })

  it('caps custom headers at 50', async () => {
    const headers = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`X-H${i}`, 'v']))
    expect((await rejection(build({ ...base, headers }))).reason).toBe('invalid_header')
  })

  it('applies the recipient and attachment-count limits', async () => {
    const limits = { ...DEFAULT_MAIL_LIMITS, recipients: 2, attachments: 1 }
    const tooMany = await rejection(
      build({ ...base, to: ['a@example.com', 'b@example.com'], bcc: 'c@example.com' }, limits),
    )
    expect(tooMany.reason).toBe('too_many_recipients')
    expect(tooMany.params).toMatchObject({ count: 3, limit: 2 })
    const attachments = [Attachment.fromData('a', 'a.txt'), Attachment.fromData('b', 'b.txt')]
    expect((await rejection(build({ ...base, attachments }, limits))).reason).toBe(
      'too_many_attachments',
    )
  })
})

describe('attachments', () => {
  it('reads data and files, guessing the content type from the name', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'terms.pdf'), '%PDF-1.7 test')
    const message = await build({
      ...base,
      attachments: [
        Attachment.fromData(new Uint8Array([1, 2]), 'blob'),
        Attachment.fromData('x', 'photo.JPG'),
        Attachment.fromPath(join(dir, 'terms.pdf')),
        Attachment.fromPath(join(dir, 'terms.pdf'), {
          as: 'Our terms.pdf',
          contentType: 'Application/PDF',
        }),
      ],
    })
    expect(message.attachments.map((entry) => [entry.filename, entry.contentType])).toEqual([
      ['blob', 'application/octet-stream'],
      ['photo.JPG', 'image/jpeg'],
      ['terms.pdf', 'application/pdf'],
      ['Our terms.pdf', 'application/pdf'],
    ])
    expect(Buffer.from(message.attachments[2]?.content ?? []).toString()).toBe('%PDF-1.7 test')
  })

  it('refuses unsafe filenames and content types', async () => {
    for (const [attachment, reason] of [
      [Attachment.fromData('x', 'a\r\nContent-Type: text/html'), 'header_injection'],
      [Attachment.fromData('x', '../../etc/passwd'), 'attachment'],
      [Attachment.fromData('x', 'dir\\file.txt'), 'attachment'],
      [Attachment.fromData('x', '   '), 'attachment'],
      [Attachment.fromData('x', `${'a'.repeat(256)}.txt`), 'attachment'],
      [Attachment.fromData('x', 'a.txt', { contentType: 'text/html; charset=x' }), 'attachment'],
      [
        Attachment.fromData('x', 'a.txt', { contentType: 'text/plain\r\nX: y' }),
        'header_injection',
      ],
    ] as const) {
      const error = await rejection(build({ ...base, attachments: [attachment] }))
      expect(error.reason).toBe(reason)
      expect(error.params).toMatchObject({ field: expect.stringMatching(/^attachments\[0\]/) })
    }
  })

  it('refuses data and files over the attachment limit, before reading a file', async () => {
    const limits = { ...DEFAULT_MAIL_LIMITS, attachmentBytes: 10 }
    expect(
      (
        await rejection(
          build({ ...base, attachments: [Attachment.fromData('x'.repeat(11), 'a.txt')] }, limits),
        )
      ).reason,
    ).toBe('too_large')
    const dir = folder()
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(11))
    const error = await rejection(
      build({ ...base, attachments: [Attachment.fromPath(join(dir, 'big.txt'))] }, limits),
    )
    expect(error.reason).toBe('too_large')
    expect(error.params).toMatchObject({ limit: 10 })
  })

  it('refuses a missing file and a folder', async () => {
    const dir = folder()
    mkdirSync(join(dir, 'sub'))
    for (const path of [join(dir, 'missing.txt'), join(dir, 'sub')])
      expect(
        (await rejection(build({ ...base, attachments: [Attachment.fromPath(path)] }))).reason,
      ).toBe('attachment')
  })

  it('refuses a file that grows while it is read (never a truncated attachment)', async () => {
    const dir = folder()
    const path = join(dir, 'growing.log')
    writeFileSync(path, 'start')
    const real = await open(path, 'r')
    const proto = Object.getPrototypeOf(real) as { read: (...args: unknown[]) => unknown }
    await real.close()
    const original = proto.read
    let grown = false
    vi.spyOn(proto, 'read').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (!grown) {
        grown = true
        appendFileSync(path, ' and more')
      }
      return original.apply(this, args)
    })
    const error = await rejection(build({ ...base, attachments: [Attachment.fromPath(path)] }))
    expect(error.reason).toBe('attachment')
    expect(error.hint).toContain('changed while it was being read')
  })
})
