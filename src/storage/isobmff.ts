/**
 * ISO base media file format (ISO/IEC 14496-12, "ISO-BMFF") type detection from the `ftyp` box.
 *
 * MP4, QuickTime, 3GP, HEIC/HEIF and AVIF all share one container: a file starts with a box
 * `[size:u32][type:'ftyp'][major brand:4][minor version:u32][compatible brands:4 × n]`. Only the
 * **brands** say what is inside. Reading just the `ftyp` type made every HEIC or AVIF photo look
 * like `video/mp4` (framework#90), so an upload rule such as `video/*` accepted phone photos, and
 * image-only processing (metadata stripping, dimension checks) never ran on them.
 *
 * The parser reads only the bytes it is given, never past them, and never throws: a truncated,
 * undersized or oversized box is answered with what can be read safely, or `undefined`.
 *
 * @module
 */

/** The MIME type for each known brand. Brands are four bytes, case-sensitive, space-padded. */
const BRANDS: ReadonlyMap<string, string> = new Map([
  // HEIF with HEVC (IANA image/heic). Sequences and multi-layer variants are still pictures to
  // an upload rule: they carry the same metadata, so they get the same image handling.
  ...['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs'].map(
    (b) => [b, 'image/heic'] as const,
  ),
  // Generic HEIF image and image-sequence brands (IANA image/heif).
  ...['mif1', 'mif2', 'msf1'].map((b) => [b, 'image/heif'] as const),
  // AV1 image file format (image and sequence).
  ...['avif', 'avis'].map((b) => [b, 'image/avif'] as const),
  // MPEG-4 video, its ISO and DASH/CMAF profiles, and vendor variants written as MP4.
  ...[
    'isom',
    'iso2',
    'iso3',
    'iso4',
    'iso5',
    'iso6',
    'iso7',
    'iso8',
    'iso9',
    'mp41',
    'mp42',
    'mp71',
    'avc1',
    'M4V ',
    'M4VH',
    'M4VP',
    'F4V ',
    'F4P ',
    'dash',
    'cmfc',
    'cmf2',
    'mmp4',
    'MSNV',
    'NDAS',
    'NDSC',
    'NDSH',
    'NDSM',
    'NDSP',
    'NDSS',
    'NDXC',
    'NDXH',
    'NDXM',
    'NDXP',
    'NDXS',
  ].map((b) => [b, 'video/mp4'] as const),
  // MPEG-4 audio (iTunes audio, audiobooks, protected audio, Flash audio).
  ...['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B '].map((b) => [b, 'audio/mp4'] as const),
  ...['3gp4', '3gp5', '3gp6', '3gp7', '3ge6', '3ge7', '3gg6', '3gs6', '3gs7'].map(
    (b) => [b, 'video/3gpp'] as const,
  ),
  ...['3g2a', '3g2b', '3g2c'].map((b) => [b, 'video/3gpp2'] as const),
  ['qt  ', 'video/quicktime'],
])

/** Generic HEIF brands: the file is HEIF, and a compatible brand may say which codec. */
const GENERIC_HEIF: ReadonlySet<string> = new Set(['mif1', 'mif2', 'msf1'])

/**
 * The most compatible brands read. A real `ftyp` lists a handful; the cap keeps the work
 * constant however large a forged box claims to be.
 */
const MAX_COMPATIBLE_BRANDS = 64

/** Header (8) + major brand (4) + minor version (4): the smallest valid `ftyp` box. */
const MIN_FTYP_SIZE = 16

/** The `ftyp` brands of a file head. */
export interface FtypBrands {
  readonly major: string
  readonly compatible: readonly string[]
}

const brandAt = (head: Uint8Array, offset: number): string =>
  String.fromCharCode(
    head[offset] as number,
    head[offset + 1] as number,
    head[offset + 2] as number,
    head[offset + 3] as number,
  )

const u32At = (head: Uint8Array, offset: number): number =>
  (((head[offset] as number) << 24) |
    ((head[offset + 1] as number) << 16) |
    ((head[offset + 2] as number) << 8) |
    (head[offset + 3] as number)) >>>
  0

/** Whether the head starts with an `ftyp` box header (size, then the type at offset 4). */
export function isFtyp(head: Uint8Array): boolean {
  return (
    head.length >= 8 &&
    head[4] === 0x66 && // f
    head[5] === 0x74 && // t
    head[6] === 0x79 && // y
    head[7] === 0x70 // p
  )
}

/**
 * Read the brands of the leading `ftyp` box, or `undefined` when the box is malformed or the
 * head is too short to hold its major brand.
 *
 * - **Size 0** ("to the end of the file") and **size 1** (a 64-bit size after the type) are
 *   valid; the brands of a size-1 box start 8 bytes later.
 * - A size below the 16-byte minimum is malformed.
 * - A size larger than the head is read only as far as the head goes (detection gets a prefix of
 *   the file), and never more than {@link MAX_COMPATIBLE_BRANDS} compatible brands.
 *
 * @example
 * readFtypBrands(head) // { major: 'heic', compatible: ['mif1', 'heic'] }
 */
export function readFtypBrands(head: Uint8Array): FtypBrands | undefined {
  if (!isFtyp(head)) return undefined
  const size32 = u32At(head, 0)
  let start = 8 // first byte after the box header
  let boxEnd: number
  if (size32 === 1) {
    // A 64-bit size: high word, low word. Anything that doesn't fit the head is clamped below.
    if (head.length < 16) return undefined
    const high = u32At(head, 8)
    const low = u32At(head, 12)
    start = 16
    boxEnd = high > 0 ? Number.POSITIVE_INFINITY : low
    if (boxEnd < MIN_FTYP_SIZE + 8) return undefined
  } else if (size32 === 0) {
    boxEnd = Number.POSITIVE_INFINITY
  } else {
    if (size32 < MIN_FTYP_SIZE) return undefined
    boxEnd = size32
  }
  if (head.length < start + 4) return undefined
  const major = brandAt(head, start)
  const end = Math.min(boxEnd, head.length)
  const compatible: string[] = []
  for (
    let offset = start + 8; // skip the major brand and the minor version
    offset + 4 <= end && compatible.length < MAX_COMPATIBLE_BRANDS;
    offset += 4
  ) {
    compatible.push(brandAt(head, offset))
  }
  return { major, compatible }
}

/**
 * The MIME type of an ISO-BMFF file from its `ftyp` brands, or `undefined` when no brand is
 * known (the caller then answers `application/octet-stream`, never a guess).
 *
 * 1. A known, specific major brand decides (`heic`, `avif`, `mp42`, `qt  `, …).
 * 2. A generic HEIF major brand (`mif1`, `msf1`) is refined by a compatible `heic`- or
 *    `avif`-family brand, otherwise it is `image/heif`.
 * 3. An unknown major brand falls back to the compatible brands, **image brands first**: a file
 *    that declares itself compatible with an image format is treated as a picture, so it gets
 *    the image rules (an image wrongly called video skips metadata stripping; the reverse only
 *    makes a video stricter to accept).
 *
 * @example
 * ftypMime(readFtypBrands(head)) // 'image/heic'
 */
export function ftypMime(brands: FtypBrands): string | undefined {
  const major = BRANDS.get(brands.major)
  if (major !== undefined && !GENERIC_HEIF.has(brands.major)) return major
  const known = brands.compatible
    .map((brand) => (GENERIC_HEIF.has(brand) ? undefined : BRANDS.get(brand)))
    .filter((mime): mime is string => mime !== undefined)
  const image = known.find((mime) => mime.startsWith('image/'))
  if (image !== undefined) return image
  if (major !== undefined) return major // generic HEIF with no codec brand
  if (brands.compatible.some((brand) => GENERIC_HEIF.has(brand))) return 'image/heif'
  return known[0]
}
