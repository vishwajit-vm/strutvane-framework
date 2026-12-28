/**
 * ISO-BMFF (`ftyp`) detection (framework#90): every brand family gets its own type, so a HEIC or
 * AVIF photo is never `video/mp4`, and the box parser never throws or reads past the head it is
 * given, whatever a forged box claims.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { ftypMime, isFtyp, readFtypBrands } from '../../src/storage/isobmff.ts'
import { detectMime, mimeMatches, SNIFF_BYTES } from '../../src/storage/mime.ts'

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0))
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]

/** A minimal `ftyp` box: size, type, major brand, minor version 0, compatible brands. */
function ftyp(major: string, compatible: readonly string[] = [], size?: number): Uint8Array {
  const body = [...ascii(major), ...u32(0), ...compatible.flatMap(ascii)]
  return new Uint8Array([...u32(size ?? 8 + body.length), ...ascii('ftyp'), ...body])
}

/**
 * A view that throws on any index at or past its length, so a test fails on an over-read
 * instead of silently getting `undefined`.
 */
function strict(bytes: Uint8Array): Uint8Array {
  return new Proxy(bytes, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) >= target.length)
        throw new RangeError(`over-read at ${prop} (length ${target.length})`)
      const value: unknown = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

describe('detectMime: ftyp brands (framework#90)', () => {
  // The brands real encoders write (major brand, compatible brands), one fixture per family.
  const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['image/heic', 'heic', ['mif1', 'heic']], // iPhone photo
    ['image/heic', 'heix', ['mif1', 'heix']], // 10-bit HEIC
    ['image/heic', 'heim', ['mif1', 'heim']],
    ['image/heic', 'heis', ['mif1', 'heis']],
    ['image/heic', 'hevc', ['msf1', 'hevc']], // HEIC sequence (burst, live photo still)
    ['image/heic', 'mif1', ['mif1', 'heic']], // generic major, codec in the compatible list
    ['image/heif', 'mif1', ['mif1', 'miaf']], // generic HEIF, no codec brand
    ['image/heif', 'msf1', ['msf1']],
    ['image/avif', 'avif', ['avif', 'mif1', 'miaf', 'MA1B']], // libavif
    ['image/avif', 'avis', ['avis', 'msf1', 'iso8', 'mif1', 'miaf']], // animated AVIF
    ['image/avif', 'mif1', ['avif', 'mif1', 'miaf']], // generic major, AVIF compatible
    ['video/mp4', 'isom', ['isom', 'iso2', 'avc1', 'mp41']], // ffmpeg
    ['video/mp4', 'mp41', ['mp41', 'isom']],
    ['video/mp4', 'mp42', ['mp42', 'isom']],
    ['video/mp4', 'M4V ', ['M4V ', 'M4A ', 'mp42', 'isom']],
    ['video/mp4', 'dash', ['iso6', 'mp41']],
    ['audio/mp4', 'M4A ', ['M4A ', 'mp42', 'isom']],
    ['video/quicktime', 'qt  ', ['qt  ']],
    ['video/3gpp', '3gp4', ['3gp4', 'isom']],
    ['video/3gpp2', '3g2a', ['3g2a']],
  ]

  it.each(cases)('%s for major brand %j', (mime, major, compatible) => {
    expect(detectMime(ftyp(major, compatible))).toBe(mime)
  })

  it('reads the major brand alone when the box lists no compatible brands', () => {
    expect(detectMime(ftyp('heic'))).toBe('image/heic')
    expect(detectMime(ftyp('mp42'))).toBe('video/mp4')
  })

  it('falls back to compatible brands, image brands first, for an unknown major brand', () => {
    expect(detectMime(ftyp('zzzz', ['isom', 'heic']))).toBe('image/heic')
    expect(detectMime(ftyp('zzzz', ['mp42', 'mif1']))).toBe('image/heif')
    expect(detectMime(ftyp('zzzz', ['iso6', 'mp41']))).toBe('video/mp4')
  })

  it('answers application/octet-stream for unknown brands, never a guess', () => {
    expect(detectMime(ftyp('zzzz'))).toBe('application/octet-stream')
    expect(detectMime(ftyp('crx ', ['crx ']))).toBe('application/octet-stream')
  })

  it('answers application/octet-stream for a malformed or truncated box', () => {
    expect(detectMime(new Uint8Array([0, 0, 0, 24, ...ascii('ftyp')]))).toBe(
      'application/octet-stream',
    ) // no major brand
    expect(detectMime(ftyp('heic', [], 12))).toBe('application/octet-stream') // size below 16
    expect(detectMime(ftyp('heic', [], 8))).toBe('application/octet-stream')
  })

  it('keeps an HEIC or AVIF photo out of video rules and inside image rules', () => {
    const photo = detectMime(ftyp('heic', ['mif1', 'heic']))
    expect(mimeMatches(photo, ['video/*'])).toBe(false)
    expect(mimeMatches(photo, ['image/*'])).toBe(true)
    expect(mimeMatches(detectMime(ftyp('avif', ['mif1'])), ['video/mp4'])).toBe(false)
  })

  it('reads brands that follow a 64-bit box size', () => {
    const body = [...ascii('avif'), ...u32(0), ...ascii('mif1')]
    const large = new Uint8Array([
      ...u32(1),
      ...ascii('ftyp'),
      ...u32(0),
      ...u32(16 + body.length),
      ...body,
    ])
    expect(detectMime(large)).toBe('image/avif')
    // A size too large for a JavaScript number is read only as far as the head goes.
    const huge = new Uint8Array([
      ...u32(1),
      ...ascii('ftyp'),
      ...u32(0xffffffff),
      ...u32(0),
      ...body,
    ])
    expect(detectMime(huge)).toBe('image/avif')
    // A 64-bit size below the minimum box is malformed.
    const tiny = new Uint8Array([...u32(1), ...ascii('ftyp'), ...u32(0), ...u32(8), ...body])
    expect(detectMime(tiny)).toBe('application/octet-stream')
  })

  it('reads a size-0 box ("to the end of the file") as far as the head goes', () => {
    expect(detectMime(ftyp('zzzz', ['heic'], 0))).toBe('image/heic')
  })

  it('reads compatible brands only inside the box, not from the next box', () => {
    // The box says 16 bytes (no compatible brands); the bytes after it belong to another box.
    const bytes = new Uint8Array([...ftyp('zzzz', [], 16), ...ascii('heic')])
    expect(readFtypBrands(bytes)?.compatible).toEqual([])
    expect(detectMime(bytes)).toBe('application/octet-stream')
  })

  it('caps the compatible brands read from an oversized box', () => {
    const many = Array.from({ length: 200 }, () => 'zzzz')
    const brands = readFtypBrands(ftyp('zzzz', [...many, 'heic']))
    expect(brands?.compatible.length).toBe(64)
    expect(detectMime(ftyp('zzzz', [...many, 'heic']))).toBe('application/octet-stream')
  })
})

describe('readFtypBrands: hostile boxes', () => {
  it('never reads past the head, whatever the box claims', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: SNIFF_BYTES }),
        fc.oneof(
          fc.constant(0),
          fc.constant(1),
          fc.integer({ min: 2, max: 40 }),
          fc.integer({ min: 0, max: 0xffffffff }),
        ),
        fc.nat({ max: SNIFF_BYTES + 32 }),
        (tail, size, cut) => {
          const full = new Uint8Array([...u32(size), ...ascii('ftyp'), ...tail])
          const head = full.subarray(0, Math.min(cut, full.length))
          const brands = readFtypBrands(strict(head))
          expect(isFtyp(strict(head))).toBe(head.length >= 8)
          if (brands === undefined) return
          expect(brands.major).toHaveLength(4)
          expect(brands.compatible.length).toBeLessThanOrEqual(64)
          for (const brand of brands.compatible) expect(brand).toHaveLength(4)
          expect(() => ftypMime(brands)).not.toThrow()
        },
      ),
      { numRuns: 2000 },
    )
  })

  it('detectMime answers a type for any ftyp head and never throws', () => {
    // Box sizes up to 2^24 - 1: a larger size's first bytes can spell an earlier signature
    // (`MZ`, `BM`, `II*\0`…), which rightly wins. The full 32-bit range is fuzzed above.
    const sizes = fc.integer({ min: 0, max: 0xffffff })
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: SNIFF_BYTES - 8 }), sizes, (tail, size) => {
        const head = new Uint8Array([...u32(size), ...ascii('ftyp'), ...tail])
        const mime = detectMime(head)
        expect(mime).toMatch(/^(image|video|audio)\/|^application\/octet-stream$/)
      }),
      { numRuns: 2000 },
    )
  })

  it('isFtyp is false for heads shorter than a box header', () => {
    expect(isFtyp(strict(new Uint8Array(ascii('\0\0\0\0ftu'))))).toBe(false)
    expect(readFtypBrands(strict(new Uint8Array()))).toBeUndefined()
  })
})
