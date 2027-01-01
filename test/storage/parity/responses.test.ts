/**
 * RFC-0048 §2.4–§2.5: downloads, inline responses and signed-link response overrides, attacked
 * with header injection, active content and tampered links.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FileNotFoundError } from '../../../src/storage/body.ts'
import {
  contentDispositionHeader,
  parseContentDisposition,
} from '../../../src/storage/disposition.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'
import { serveSignedFile } from '../../../src/storage/serve-signed.ts'
import { SECRET } from './helpers.ts'

const NOW = Date.parse('2027-01-01T00:00:00.000Z')
const disk = () =>
  createMemoryDisk({ name: 'files', signingSecret: SECRET, now: () => new Date(NOW) })

describe('download() and response()', () => {
  it('download sends the file as an attachment with nosniff, CSP and no-store', async () => {
    const d = disk()
    await d.put('reports/q1.pdf', '%PDF-1.7 body', { contentType: 'application/pdf' })
    const res = await d.download('reports/q1.pdf')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="q1.pdf"')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(await res.text()).toBe('%PDF-1.7 body')
  })

  it('response() is inline only for display-safe types; active content is always an attachment', async () => {
    const d = disk()
    await d.put('a.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), {
      contentType: 'image/png',
    })
    expect((await d.response('a.png')).headers.get('content-disposition')).toMatch(/^inline;/)
    await d.put('page.txt', '<script>alert(1)</script>', { contentType: 'text/plain' })
    const res = await d.response('page.txt')
    expect(res.headers.get('content-type')).not.toMatch(/html/)
  })

  it('a non-ASCII or hostile name becomes a safe single header value', async () => {
    const d = disk()
    await d.put('x.pdf', '%PDF', { contentType: 'application/pdf' })
    const res = await d.download('x.pdf', { name: 'Bericht für Mai.pdf' })
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="Bericht f_r Mai.pdf"; filename*=UTF-8''Bericht%20f%C3%BCr%20Mai.pdf`,
    )
    const evil = await d.download('x.pdf', { name: '../../a"\r\nSet-Cookie: x=1;.pdf' })
    const header = evil.headers.get('content-disposition') ?? ''
    expect(header).not.toMatch(/[\r\n]/)
    expect(header).not.toContain('..')
    expect(evil.headers.get('set-cookie')).toBeNull()
  })

  it('extra headers: token names only, no CR/LF/NUL, protected headers refused', async () => {
    const d = disk()
    await d.put('x.txt', 'x', { contentType: 'text/plain' })
    expect(
      (await d.download('x.txt', { headers: { 'X-Trace': 'abc' } })).headers.get('x-trace'),
    ).toBe('abc')
    await expect(d.download('x.txt', { headers: { 'X-A': 'a\r\nSet-Cookie: b' } })).rejects.toThrow(
      TypeError,
    )
    await expect(d.download('x.txt', { headers: { 'Bad Name': 'a' } })).rejects.toThrow(TypeError)
    for (const name of [
      'Content-Type',
      'content-disposition',
      'X-Content-Type-Options',
      'Cache-Control',
    ])
      await expect(d.download('x.txt', { headers: { [name]: 'text/html' } })).rejects.toThrow(
        TypeError,
      )
    await expect(d.download('missing.txt')).rejects.toBeInstanceOf(FileNotFoundError)
  })
})

describe('Content-Disposition parsing and writing (fuzzed)', () => {
  it('never produces a header with control characters or an unquoted break-out', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 300 }),
        fc.constantFrom('inline', 'attachment'),
        (name, type) => {
          const header = contentDispositionHeader(type as 'inline' | 'attachment', name)
          // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting none are present.
          expect(header).not.toMatch(/[\u0000-\u001f\u007f]/)
          expect(header.startsWith(`${type}; filename="`)).toBe(true)
          const quoted = /filename="([^"]*)"/.exec(header)?.[1] ?? ''
          expect(quoted).not.toMatch(/["\\;%]/)
        },
      ),
      { numRuns: 500 },
    )
  })

  it('parse accepts only inline/attachment with at most one filename, refuses everything else', () => {
    expect(parseContentDisposition('inline')).toEqual({ type: 'inline' })
    expect(parseContentDisposition('attachment; filename="q1.pdf"')).toEqual({
      type: 'attachment',
      filename: 'q1.pdf',
    })
    for (const bad of [
      'form-data',
      'attachment; filename="a"; filename="b"',
      "attachment; filename*=UTF-8''x",
      'attachment; filename="a\\"b"',
      'inline\r\nSet-Cookie: a=b',
      `attachment; filename="${'a'.repeat(300)}"`,
      'attachment; size=3',
    ])
      expect(parseContentDisposition(bad)).toBeUndefined()
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (value) => {
        const parsed = parseContentDisposition(value)
        if (parsed?.filename !== undefined) {
          expect(parsed.filename).not.toMatch(/[/\\]/)
          // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting none are present.
          expect(parsed.filename).not.toMatch(/[\u0000-\u001f\u007f]/)
        }
      }),
      { numRuns: 500 },
    )
  })
})

describe('signed links with response overrides', () => {
  const serve = (d: ReturnType<typeof disk>, url: string, at = NOW) =>
    serveSignedFile(new Request(new URL(url, 'http://app.test')), {
      disk: d,
      secret: SECRET,
      now: () => at,
    })

  it('serves the asked disposition and type, signed', async () => {
    const d = disk()
    await d.put('reports/q1.pdf', '%PDF-1.7', { contentType: 'application/pdf' })
    const url = await d.temporaryUrl('reports/q1.pdf', {
      contentDisposition: 'attachment; filename="Quarter 1.pdf"',
    })
    const res = await serve(d, url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Quarter 1.pdf"')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('an override asking for HTML is still sent as an attachment octet-stream', async () => {
    const d = disk()
    await d.put('n.txt', '<script>alert(1)</script>', { contentType: 'text/plain' })
    const url = await d.temporaryUrl('n.txt', {
      contentType: 'text/html',
      contentDisposition: 'inline',
    })
    const res = await serve(d, url)
    expect(res.headers.get('content-type')).not.toMatch(/html/)
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/)
  })

  it('adding, removing or changing an override after signing is refused (403)', async () => {
    const d = disk()
    await d.put('a.pdf', '%PDF', { contentType: 'application/pdf' })
    const signed = new URL(
      await d.temporaryUrl('a.pdf', { contentDisposition: 'attachment' }),
      'http://app.test',
    )
    const changed = new URL(signed)
    changed.searchParams.set('response-content-disposition', 'inline')
    await expect(serve(d, changed.toString())).rejects.toMatchObject({ status: 403 })
    const removed = new URL(signed)
    removed.searchParams.delete('response-content-disposition')
    await expect(serve(d, removed.toString())).rejects.toMatchObject({ status: 403 })
    const plain = new URL(await d.temporaryUrl('a.pdf'), 'http://app.test')
    plain.searchParams.set('response-content-type', 'text/html')
    await expect(serve(d, plain.toString())).rejects.toMatchObject({ status: 403 })
    expect((await serve(d, signed.toString())).status).toBe(200)
  })

  it('an expired link is refused', async () => {
    const d = disk()
    await d.put('a.pdf', '%PDF', { contentType: 'application/pdf' })
    const url = await d.temporaryUrl('a.pdf', { expiresInSeconds: 60 })
    await expect(serve(d, url, NOW + 61_000)).rejects.toMatchObject({ status: 403 })
  })
})
