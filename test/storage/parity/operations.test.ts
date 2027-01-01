/**
 * RFC-0048 §2: every `Filesystem` operation on the memory disk, the local disk and a disk with no
 * natives (the generic fallbacks), so the three agree.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { FileNotFoundError } from '../../../src/storage/body.ts'
import { filesystem, isFilesystem } from '../../../src/storage/filesystem.ts'
import { UnsafeKeyError } from '../../../src/storage/keys.ts'
import { cleanup, DISKS, minimalDisk, text } from './helpers.ts'

afterEach(cleanup)

describe.each(DISKS)('Filesystem operations on the %s disk', (_label, make) => {
  const disk = () => filesystem(make())

  it('is a view: same object per disk, instanceof-neutral, read-only members', () => {
    const raw = make()
    const view = filesystem(raw)
    expect(filesystem(raw)).toBe(view)
    expect(filesystem(view)).toBe(view)
    expect(isFilesystem(view)).toBe(true)
    expect(isFilesystem(minimalDisk())).toBe(false)
    expect(Reflect.set(view, 'copy', () => 1)).toBe(false)
    expect(Reflect.deleteProperty(view, 'put')).toBe(false)
    expect('copyTo' in view).toBe(true)
  })

  it('survives Object.freeze / preventExtensions (instanceof keeps working)', () => {
    const view = disk()
    expect(Object.isFrozen(view)).toBe(false)
    expect(() => Object.freeze(view)).toThrow(TypeError)
    expect(Reflect.preventExtensions(view)).toBe(false)
    expect(Object.isExtensible(view)).toBe(true)
    expect(() => Object.getPrototypeOf(view)).not.toThrow()
    expect(Reflect.setPrototypeOf(view, null)).toBe(false)
  })

  it('copy keeps content, type and visibility; the source stays', async () => {
    const d = disk()
    await d.put('a/x.txt', 'hello', { contentType: 'text/plain', visibility: 'public' })
    const copied = await d.copy('a/x.txt', 'b/y.txt')
    expect(copied.key).toBe('b/y.txt')
    expect(copied.contentType).toMatch(/^text\/plain/)
    expect(copied.visibility).toBe('public')
    expect(await text(await d.get('b/y.txt'))).toBe('hello')
    expect(await d.exists('a/x.txt')).toBe(true)
  })

  it('copy/move onto the same key is a no-op returning the file; a missing source throws', async () => {
    const d = disk()
    await d.put('same.txt', 'x')
    expect((await d.copy('same.txt', 'same.txt')).key).toBe('same.txt')
    expect((await d.move('same.txt', 'same.txt')).key).toBe('same.txt')
    expect(await text(await d.get('same.txt'))).toBe('x')
    await expect(d.copy('nope.txt', 'b.txt')).rejects.toBeInstanceOf(FileNotFoundError)
    await expect(d.move('nope.txt', 'b.txt')).rejects.toBeInstanceOf(FileNotFoundError)
  })

  it('move replaces the target and removes the source', async () => {
    const d = disk()
    await d.put('from.txt', 'new', { contentType: 'text/plain' })
    await d.put('to.txt', 'old-content')
    const moved = await d.move('from.txt', 'to.txt')
    expect(moved.key).toBe('to.txt')
    expect(await text(await d.get('to.txt'))).toBe('new')
    expect(await d.missing('from.txt')).toBe(true)
    expect((await d.stat('to.txt'))?.size).toBe(3)
  })

  it('prepend and append add a separator, create the file when missing, keep the type', async () => {
    const d = disk()
    await d.append('log.txt', 'one')
    await d.append('log.txt', 'two')
    await d.prepend('log.txt', 'zero')
    expect(await text(await d.get('log.txt'))).toBe('zero\none\ntwo')
    await d.append('log.txt', 'three', { separator: '' })
    expect(await text(await d.get('log.txt'))).toBe('zero\none\ntwothree')
    await d.put('typed.csv', 'a,b', { contentType: 'text/csv' })
    const after = await d.append('typed.csv', '1,2')
    expect(after.contentType).toMatch(/^text\/csv/)
  })

  it('json parses, returns undefined when missing, refuses prototype keys and oversized files', async () => {
    const d = disk()
    await d.put('c.json', JSON.stringify({ a: 1, list: [1, 2] }), {
      contentType: 'application/json',
    })
    expect(await d.json('c.json')).toEqual({ a: 1, list: [1, 2] })
    expect(await d.json('missing.json')).toBeUndefined()
    await d.put('proto.json', '{"__proto__": {"polluted": true}}', {
      contentType: 'application/json',
    })
    await expect(d.json('proto.json')).rejects.toThrow()
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    await d.put('big.json', JSON.stringify({ s: 'x'.repeat(2000) }), {
      contentType: 'application/json',
    })
    await expect(d.json('big.json', { maxBytes: 100 })).rejects.toBeInstanceOf(RangeError)
    await d.put('bad.json', '{nope', { contentType: 'application/json' })
    await expect(d.json('bad.json')).rejects.toThrow()
  })

  it('deleteMany deletes every key, ignores missing ones, validates all keys first', async () => {
    const d = disk()
    await d.put('a.txt', '1')
    await d.put('b.txt', '2')
    await d.put('c.txt', '3')
    await expect(d.deleteMany(['a.txt', '../c.txt'])).rejects.toBeInstanceOf(UnsafeKeyError)
    expect(await d.exists('a.txt')).toBe(true)
    await d.deleteMany(['a.txt', 'b.txt', 'gone.txt'])
    expect(await d.files()).toEqual(['c.txt'])
  })

  it('files / allFiles / directories / allDirectories', async () => {
    const d = disk()
    for (const k of ['top.txt', 'a/1.txt', 'a/b/2.txt', 'a/b/c/3.txt', 'z/4.txt']) await d.put(k, k)
    expect(await d.files()).toEqual(['top.txt'])
    expect(await d.files('a')).toEqual(['a/1.txt'])
    expect(await d.files('a/')).toEqual(['a/1.txt'])
    expect(await d.allFiles('a')).toEqual(['a/1.txt', 'a/b/2.txt', 'a/b/c/3.txt'])
    expect(await d.directories()).toEqual(['a', 'z'])
    expect(await d.directories('a')).toEqual(['a/b'])
    expect(await d.allDirectories()).toEqual(['a', 'a/b', 'a/b/c', 'z'])
    expect(await d.allDirectories('a')).toEqual(['a/b', 'a/b/c'])
    await expect(d.files('', { max: 2, recursive: true })).rejects.toBeInstanceOf(RangeError)
  })

  it('deleteDirectory removes everything below the folder and nothing beside it', async () => {
    const d = disk()
    for (const k of ['a/1.txt', 'a/b/2.txt', 'ab/keep.txt', 'keep.txt']) await d.put(k, k)
    await d.deleteDirectory('a')
    expect(await d.allFiles()).toEqual(['ab/keep.txt', 'keep.txt'])
    await d.deleteDirectory('never-existed')
    await expect(d.deleteDirectory('')).rejects.toBeInstanceOf(TypeError)
  })

  it('makeDirectory accepts a folder and refuses unsafe or empty names', async () => {
    const d = disk()
    await d.makeDirectory('reports/2027')
    await expect(d.makeDirectory('')).rejects.toBeInstanceOf(TypeError)
    await expect(d.makeDirectory('../out')).rejects.toBeInstanceOf(UnsafeKeyError)
  })

  it('get/setVisibility round-trip and validate the value', async () => {
    const d = disk()
    await d.put('v.txt', 'x')
    expect(await d.getVisibility('v.txt')).toBe('private')
    await d.setVisibility('v.txt', 'public')
    expect(await d.getVisibility('v.txt')).toBe('public')
    expect(await text(await d.get('v.txt'))).toBe('x')
    await d.setVisibility('v.txt', 'public')
    await d.setVisibility('v.txt', 'private')
    expect(await d.getVisibility('v.txt')).toBe('private')
    await expect(d.setVisibility('v.txt', 'world' as never)).rejects.toBeInstanceOf(TypeError)
    await expect(d.getVisibility('none.txt')).rejects.toBeInstanceOf(FileNotFoundError)
  })

  it('temporaryUrl validates options and uses a custom builder when set', async () => {
    const d = disk()
    await d.put('t.txt', 'x')
    expect(await d.temporaryUrl('t.txt')).toContain('signature=')
    await expect(d.temporaryUrl('t.txt', { expiresInSeconds: 0 })).rejects.toBeInstanceOf(
      RangeError,
    )
    await expect(
      d.temporaryUrl('t.txt', { expiresInSeconds: 60 * 60 * 24 * 365 }),
    ).rejects.toBeInstanceOf(RangeError)
    await expect(
      d.temporaryUrl('t.txt', { contentDisposition: 'attachment; filename="a\r\nb"' }),
    ).rejects.toThrow()
    const seen: unknown[] = []
    d.buildTemporaryUrlsUsing((request) => {
      seen.push(request)
      return `https://cdn.example.test/${request.key}?exp=${request.expiresInSeconds}`
    })
    expect(await d.temporaryUrl('t.txt', { expiresInSeconds: 60, contentType: 'text/plain' })).toBe(
      'https://cdn.example.test/t.txt?exp=60',
    )
    expect(seen[0]).toMatchObject({ key: 't.txt', expiresInSeconds: 60, contentType: 'text/plain' })
    d.buildTemporaryUrlsUsing(() => '')
    await expect(d.temporaryUrl('t.txt')).rejects.toBeInstanceOf(TypeError)
    d.buildTemporaryUrlsUsing(undefined)
    expect(await d.temporaryUrl('t.txt')).toContain('signature=')
    expect(() => d.buildTemporaryUrlsUsing('x' as never)).toThrow(TypeError)
  })

  it('every key-taking operation refuses unsafe keys before touching the disk', async () => {
    const d = disk()
    for (const bad of ['../x', '/abs', 'a\\b', 'a/../b', 'a\u0000b']) {
      await expect(d.copy(bad, 'ok.txt')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.copy('ok.txt', bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.move(bad, 'ok.txt')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.append(bad, 'x')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.json(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.setVisibility(bad, 'public')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.download(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.temporaryUrl(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      expect(() => d.path(bad)).toThrow()
      await expect(d.put(bad, 'x')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.get(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.exists(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.stat(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.delete(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.url(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.missing(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(d.getVisibility(bad)).rejects.toBeInstanceOf(UnsafeKeyError)
    }
    await expect(d.list('../')).rejects.toBeInstanceOf(UnsafeKeyError)
  })
})

describe('a disk that declares readOnly but forgets to check it', () => {
  it('is covered by the view for put, delete and every write operation', async () => {
    const raw = { ...minimalDisk('sloppy'), readOnly: true }
    const view = filesystem(raw)
    for (const write of [
      () => view.put('a.txt', 'x'),
      () => view.delete('a.txt'),
      () => view.copy('a.txt', 'b.txt'),
      () => view.deleteMany(['a.txt']),
    ])
      await expect(write()).rejects.toMatchObject({ code: 'storage_read_only' })
    expect(await raw.exists('a.txt')).toBe(false)
  })

  it('a disk without key validation still never sees an unsafe key through the view', async () => {
    const seen: string[] = []
    const inner = minimalDisk('naive')
    const naive = {
      ...inner,
      get: async (k: string) => {
        seen.push(k)
        return inner.get(k)
      },
    }
    await expect(filesystem(naive).get('../../etc/passwd')).rejects.toBeInstanceOf(UnsafeKeyError)
    expect(seen).toEqual([])
  })
})
