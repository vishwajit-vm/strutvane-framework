/**
 * RFC-0048 §3: scoped, read-only and read-through disks, and the cross-tenant rule of §2.3, with
 * property tests for prefix confinement and attack tests for read-only bypass and tenant escape.
 */
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { FileNotFoundError } from '../../../src/storage/body.ts'
import { filesystem } from '../../../src/storage/filesystem.ts'
import { UnsafeKeyError } from '../../../src/storage/keys.ts'
import { createLocalDisk } from '../../../src/storage/local-disk.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'
import { readOnlyDisk } from '../../../src/storage/read-only-disk.ts'
import { readThroughDisk } from '../../../src/storage/read-through-disk.ts'
import { normalizePrefix, scopedDisk } from '../../../src/storage/scoped-disk.ts'
import { tenantDisk } from '../../../src/storage/tenant-disk.ts'
import { cleanup, minimalDisk, SECRET, tempFolder, text } from './helpers.ts'

afterEach(cleanup)
const T1 = '0190a0b0-0000-7000-8000-000000000001'
const T2 = '0190a0b0-0000-7000-8000-000000000002'

describe('scoped disks', () => {
  it('stores under the prefix and answers with short keys', async () => {
    const parent = createMemoryDisk({ name: 's3', signingSecret: SECRET })
    const videos = scopedDisk(parent, 'path/to/videos', { name: 'videos' })
    expect(videos.name).toBe('videos')
    const stored = await videos.put('intro.mp4', 'x')
    expect(stored.key).toBe('intro.mp4')
    expect(await parent.exists('path/to/videos/intro.mp4')).toBe(true)
    await videos.put('clips/a.mp4', 'y')
    expect(await videos.allFiles()).toEqual(['clips/a.mp4', 'intro.mp4'])
    expect(await videos.directories()).toEqual(['clips'])
    expect((await videos.copy('intro.mp4', 'copy.mp4')).key).toBe('copy.mp4')
    expect((await videos.move('copy.mp4', 'moved.mp4')).key).toBe('moved.mp4')
    expect((await videos.list('', { limit: 1 })).nextCursor).toBeDefined()
    await videos.deleteDirectory('clips')
    expect(await parent.exists('path/to/videos/clips/a.mp4')).toBe(false)
    expect(await videos.temporaryUrl('intro.mp4')).toContain('path/to/videos/intro.mp4')
  })

  it('pages through the parent with short cursors, never leaving the prefix', async () => {
    const parent = createMemoryDisk({ name: 'p' })
    await parent.put('a/1.txt', '1')
    await parent.put('b/1.txt', 'outside')
    await parent.put('b/2.txt', 'outside')
    const scoped = scopedDisk(parent, 'b')
    const keys: string[] = []
    let cursor: string | undefined
    do {
      const page = await scoped.list('', { limit: 1, ...(cursor ? { cursor } : {}) })
      keys.push(...page.items.map((i) => i.key))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    expect(keys).toEqual(['1.txt', '2.txt'])
  })

  it('works on a local parent, including path()', async () => {
    const root = tempFolder()
    const scoped = scopedDisk(createLocalDisk({ root }), 'sub')
    await scoped.put('a.txt', 'x')
    expect(scoped.path('a.txt')).toContain('sub')
    expect(await scoped.directories()).toEqual([])
  })

  it('passes opaque parent cursors through, so listings on S3-style drivers do not stop after a page', async () => {
    const inner = createMemoryDisk({ name: 'p' })
    for (const k of ['jail/a.txt', 'jail/b.txt', 'jail/c.txt']) await inner.put(k, k)
    // A parent whose cursors are tokens, not keys (like S3 continuation tokens).
    const opaque = {
      ...minimalDisk('p'),
      put: inner.put,
      list: async (
        prefix: string,
        o: { readonly cursor?: string; readonly limit?: number } = {},
      ) => {
        const page = await inner.list(prefix, {
          ...(o.limit ? { limit: o.limit } : {}),
          ...(o.cursor ? { cursor: Buffer.from(o.cursor, 'base64url').toString() } : {}),
        })
        return {
          items: page.items,
          ...(page.nextCursor
            ? { nextCursor: Buffer.from(page.nextCursor).toString('base64url') }
            : {}),
        }
      },
    }
    const scoped = scopedDisk(opaque, 'jail')
    const keys: string[] = []
    let cursor: string | undefined
    do {
      const page = await scoped.list('', { limit: 1, ...(cursor ? { cursor } : {}) })
      keys.push(...page.items.map((i) => i.key))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    expect(keys).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })

  it('refuses unsafe prefixes', () => {
    for (const bad of ['', '/', '../x', '/abs', 'a\\b', 'a/../b', 'A/B'])
      expect(() => normalizePrefix(bad)).toThrow()
    expect(normalizePrefix('videos/')).toBe('videos/')
  })

  it('property: no key, however crafted, reaches the parent outside the prefix', async () => {
    const parent = createMemoryDisk({ name: 'p' })
    const scoped = scopedDisk(parent, 'jail')
    const keyParts = fc.constantFrom(
      '..',
      '.',
      '',
      'a',
      'B',
      '%2e%2e',
      'x\\y',
      ' ',
      '\u0000',
      'jail',
      '~',
    )
    await fc.assert(
      fc.asyncProperty(fc.array(keyParts, { minLength: 1, maxLength: 5 }), async (parts) => {
        const key = parts.join('/')
        try {
          await scoped.put(key, 'x')
        } catch (error) {
          expect(error).toBeInstanceOf(UnsafeKeyError)
          return
        }
        const all = (await parent.list('', { limit: 1000 })).items.map((i) => i.key)
        for (const k of all) expect(k.startsWith('jail/')).toBe(true)
      }),
      { numRuns: 300 },
    )
  })
})

describe('moving or copying a file onto itself (the same stored file)', () => {
  it('is a no-op through the same disk, a view, a scoped alias, a tenant alias and a read-only alias', async () => {
    const raw = minimalDisk('local')
    const local = filesystem(raw)
    await local.put('videos/a.mp4', 'clip')
    expect((await local.moveTo(local, 'videos/a.mp4')).key).toBe('videos/a.mp4')
    expect((await local.moveTo(raw, 'videos/a.mp4')).key).toBe('videos/a.mp4')
    const videos = scopedDisk(local, 'videos')
    await local.moveTo(videos, 'videos/a.mp4', 'a.mp4')
    await videos.moveTo(local, 'a.mp4', 'videos/a.mp4')
    await videos.moveTo(scopedDisk(raw, 'videos'), 'a.mp4')
    await local.copyTo(videos, 'videos/a.mp4', 'a.mp4')
    expect(await text(await local.get('videos/a.mp4'))).toBe('clip')
    const shared = createMemoryDisk({ name: 'shared' })
    const tenant = tenantDisk(shared, T1)
    await tenant.put('x.txt', 'mine')
    await tenant.moveTo(tenantDisk(shared, T1), 'x.txt')
    await tenant.moveTo(scopedDisk(tenant, 'sub'), 'x.txt', '../x.txt').catch(() => undefined)
    expect(await text(await tenant.get('x.txt'))).toBe('mine')
    const rt = readThroughDisk({
      name: 'rt',
      primary: shared,
      fallback: createMemoryDisk({ name: 'f' }),
    })
    await shared.put('y.txt', 'y')
    await rt.moveTo(shared, 'y.txt')
    expect(await shared.exists('y.txt')).toBe(true)
  })
})

describe('tenant disks and the cross-tenant rule', () => {
  it('copyTo/moveTo between two tenants is refused; same tenant and plain disks are allowed', async () => {
    const shared = createMemoryDisk({ name: 'local' })
    const a = tenantDisk(shared, T1)
    const b = tenantDisk(shared, T2)
    await a.put('secret.txt', 'tenant one')
    await expect(a.copyTo(b, 'secret.txt')).rejects.toMatchObject({
      code: 'storage_cross_tenant',
      status: 403,
    })
    await expect(a.moveTo(b, 'secret.txt')).rejects.toMatchObject({ code: 'storage_cross_tenant' })
    await expect(a.copyTo(shared, 'secret.txt')).rejects.toMatchObject({
      code: 'storage_cross_tenant',
    })
    await expect(filesystem(shared).copyTo(a, 'anything.txt')).rejects.toMatchObject({
      code: 'storage_cross_tenant',
    })
    expect(await b.exists('secret.txt')).toBe(false)
    const a2 = tenantDisk(createMemoryDisk({ name: 'other' }), T1)
    expect((await a.copyTo(a2, 'secret.txt')).key).toBe('secret.txt')
  })

  it('a tenant disk wrapped again (scoped, read-only) keeps its tenant', async () => {
    const shared = createMemoryDisk({ name: 'local' })
    const a = tenantDisk(shared, T1)
    const b = tenantDisk(shared, T2)
    await a.put('x.txt', 'x')
    await expect(scopedDisk(a, 'sub').copyTo(b, 'x.txt')).rejects.toMatchObject({
      code: 'storage_cross_tenant',
    })
    await expect(a.copyTo(readOnlyDisk(b), 'x.txt')).rejects.toMatchObject({
      code: 'storage_cross_tenant',
    })
    expect(() => tenantDisk(a, T2)).toThrow(/another tenant/)
  })

  it('read-through refuses primary and fallback of different tenants', () => {
    const shared = createMemoryDisk({ name: 'local' })
    expect(() =>
      readThroughDisk({
        name: 'rt',
        primary: tenantDisk(shared, T1),
        fallback: tenantDisk(shared, T2),
      }),
    ).toThrow()
  })
})

describe('read-only disks', () => {
  it('refuses every write with storage_read_only and never changes the parent', async () => {
    const parent = createMemoryDisk({ name: 'archive' })
    await parent.put('keep.txt', 'original')
    const ro = readOnlyDisk(parent)
    expect(ro.readOnly).toBe(true)
    const writes: (() => Promise<unknown>)[] = [
      () => ro.put('new.txt', 'x'),
      () => ro.delete('keep.txt'),
      () => ro.copy('keep.txt', 'c.txt'),
      () => ro.move('keep.txt', 'm.txt'),
      () => ro.append('keep.txt', 'x'),
      () => ro.prepend('keep.txt', 'x'),
      () => ro.deleteMany(['keep.txt']),
      () => ro.setVisibility('keep.txt', 'public'),
      () => ro.makeDirectory('d'),
      () => ro.deleteDirectory('d'),
      () => ro.moveTo(createMemoryDisk({ name: 'x' }), 'keep.txt'),
      () => filesystem(createMemoryDisk({ name: 'y' })).copyTo(ro, 'a.txt'),
    ]
    for (const write of writes)
      await expect(write()).rejects.toMatchObject({ code: 'storage_read_only', status: 403 })
    expect(await text(await parent.get('keep.txt'))).toBe('original')
    expect((await parent.list('', {})).items.map((i) => i.key)).toEqual(['keep.txt'])
  })

  it('reads work, and the parent and its extra capabilities are not reachable', async () => {
    const parent = Object.assign(minimalDisk('archive'), { presignUpload: () => 'write-url' })
    // The view of a raw disk forwards its extra capabilities; the read-only wrapper must not.
    expect((filesystem(parent) as unknown as typeof parent).presignUpload()).toBe('write-url')
    await parent.put('keep.txt', 'original')
    const ro = readOnlyDisk(parent) as unknown as typeof parent & {
      readOnly?: boolean
      files(): Promise<readonly string[]>
    }
    expect(await text(await ro.get('keep.txt'))).toBe('original')
    expect(await ro.files()).toEqual(['keep.txt'])
    expect((ro as { presignUpload?: unknown }).presignUpload).toBeUndefined()
    expect(Reflect.set(ro, 'readOnly', false)).toBe(false)
    expect(ro.readOnly).toBe(true)
  })

  it('works over a disk with no natives', async () => {
    const ro = readOnlyDisk(minimalDisk())
    await expect(ro.put('a.txt', 'x')).rejects.toMatchObject({ code: 'storage_read_only' })
  })
})

describe('read-through disks', () => {
  const setup = () => {
    const primary = createMemoryDisk({ name: 'new' })
    const fallback = createMemoryDisk({ name: 'old' })
    return { primary, fallback }
  }

  it('promotes a file found only on the fallback, then serves it from the primary', async () => {
    const { primary, fallback } = setup()
    await fallback.put('legacy.txt', 'old data', {
      contentType: 'text/plain',
      visibility: 'public',
    })
    const rt = readThroughDisk({ name: 'media', primary, fallback })
    expect(await rt.exists('legacy.txt')).toBe(true)
    expect(await primary.exists('legacy.txt')).toBe(false) // exists never promotes
    expect(await text(await rt.get('legacy.txt'))).toBe('old data')
    expect(await primary.exists('legacy.txt')).toBe(true)
    expect((await primary.stat('legacy.txt'))?.visibility).toBe('public')
    await expect(rt.get('none.txt')).rejects.toBeInstanceOf(FileNotFoundError)
  })

  it('writes go to the primary; deletes go to both', async () => {
    const { primary, fallback } = setup()
    await fallback.put('both.txt', 'old')
    const rt = readThroughDisk({ name: 'media', primary, fallback })
    await rt.put('new.txt', 'n')
    expect(await fallback.exists('new.txt')).toBe(false)
    await rt.delete('both.txt')
    expect(await fallback.exists('both.txt')).toBe(false)
    expect(await rt.exists('both.txt')).toBe(false)
    await fallback.put('d/a.txt', 'x')
    await rt.deleteDirectory('d')
    expect(await fallback.exists('d/a.txt')).toBe(false)
    await fallback.put('m1.txt', 'x')
    await rt.deleteMany(['m1.txt'])
    expect(await fallback.exists('m1.txt')).toBe(false)
  })

  it('a failed promotion serves the fallback and reports, or throws with throwOnPromotionFailure', async () => {
    const fallback = createMemoryDisk({ name: 'old' })
    await fallback.put('a.txt', 'from fallback')
    const broken = minimalDisk('new')
    const primary = {
      ...broken,
      put: async () => {
        throw new Error('disk full')
      },
    }
    const reported: string[] = []
    const lenient = readThroughDisk({
      name: 'media',
      primary,
      fallback,
      onPromotionFailure: (_e, key) => reported.push(key),
    })
    expect(await text(await lenient.get('a.txt'))).toBe('from fallback')
    expect(reported).toEqual(['a.txt'])
    await expect(lenient.copy('a.txt', 'b.txt')).rejects.toBeInstanceOf(Error)
    const strict = readThroughDisk({
      name: 'media',
      primary,
      fallback,
      throwOnPromotionFailure: true,
    })
    await expect(strict.get('a.txt')).rejects.toThrow('disk full')
  })

  it('never writes to the primary when read-only (promote: false, readOnlyDisk, read-only primary)', async () => {
    const fallback = createMemoryDisk({ name: 'old', url: '/old', signingSecret: SECRET })
    await fallback.put('doc.txt', 'legacy', { visibility: 'public' })
    const make = () => createMemoryDisk({ name: 'new', url: '/files', signingSecret: SECRET })
    const viaOption = make()
    const a = readThroughDisk({ name: 'rt', primary: viaOption, fallback, promote: false })
    expect(await text(await a.get('doc.txt'))).toBe('legacy')
    expect(await viaOption.exists('doc.txt')).toBe(false)
    const viaWrapper = make()
    const b = readOnlyDisk(readThroughDisk({ name: 'rt', primary: viaWrapper, fallback }))
    expect(await text(await b.get('doc.txt'))).toBe('legacy')
    await b.url('doc.txt')
    await b.temporaryUrl('doc.txt')
    expect(await viaWrapper.exists('doc.txt')).toBe(false)
    const roPrimary = make()
    const c = readThroughDisk({ name: 'rt', primary: readOnlyDisk(roPrimary), fallback })
    expect(await text(await c.get('doc.txt'))).toBe('legacy')
    expect(await roPrimary.exists('doc.txt')).toBe(false)
  })

  it('a read-only fallback makes deletes fail loudly rather than report a half erasure', async () => {
    const primary = createMemoryDisk({ name: 'new' })
    const fallback = readOnlyDisk(createMemoryDisk({ name: 'old' }))
    const rt = readThroughDisk({ name: 'media', primary, fallback })
    await expect(rt.delete('x.txt')).rejects.toMatchObject({ code: 'storage_read_only' })
  })

  it('is only private when both disks are', () => {
    const p = createMemoryDisk({ name: 'a', exposure: 'private' })
    const f = createMemoryDisk({ name: 'b', exposure: 'public' })
    expect(readThroughDisk({ name: 'x', primary: p, fallback: f }).exposure).toBeUndefined()
    const f2 = createMemoryDisk({ name: 'c', exposure: 'private' })
    expect(readThroughDisk({ name: 'x', primary: p, fallback: f2 }).exposure).toBe('private')
  })
})
