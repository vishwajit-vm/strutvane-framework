/**
 * RFC-0048 §5: `Storage.fake()` / `Storage.persistentFake()` swap one app's disk only, and the
 * assertions pass and fail as documented.
 */
import { AssertionError } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createContainer } from '../../../src/core/container.ts'
import { Storage } from '../../../src/facades/storage.ts'
import { runInApplication } from '../../../src/foundation/current.ts'
import { fakeDisk, persistentFakeDisk } from '../../../src/storage/fake.ts'
import { createStorageManager } from '../../../src/storage/manager.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'
import { StorageManagerToken } from '../../../src/tokens.ts'

const folders: string[] = []
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true, maxRetries: 5 })
})

const manager = () =>
  createStorageManager({
    default: 'local',
    disks: [
      createMemoryDisk({ name: 'local', exposure: 'private' }),
      createMemoryDisk({ name: 'reports', exposure: 'private' }),
    ],
  })

describe('fakeDisk', () => {
  it('replaces the named disk in that manager only, keeping its exposure', async () => {
    const m = manager()
    const other = manager()
    const original = m.disk('reports')
    await original.put('old.txt', 'x')
    const fake = fakeDisk(m, 'reports')
    expect(m.disk('reports')).toBe(fake)
    expect(m.isPrivate('reports')).toBe(true)
    expect(await fake.exists('old.txt')).toBe(false)
    expect(other.disk('reports')).not.toBe(fake)
    expect(fakeDisk(m).name).toBe('local')
    expect(await fake.temporaryUrl('a.txt')).toContain('signature=')
  })

  it('assertions pass and fail with AssertionError', async () => {
    const fake = fakeDisk(manager(), 'reports')
    await fake.assertEmpty()
    await fake.put('2027/q1.pdf', '%PDF-1', { contentType: 'application/pdf' })
    await fake.put('2027/q2.pdf', '%PDF-2', { contentType: 'application/pdf' })
    await fake.put('2027/sub/x.pdf', '%PDF-3', { contentType: 'application/pdf' })
    await fake.assertExists('2027/q1.pdf')
    await fake.assertExists(['2027/q1.pdf', '2027/q2.pdf'], undefined)
    await fake.assertExists('2027/q1.pdf', '%PDF-1')
    await fake.assertExists('2027/q1.pdf', new TextEncoder().encode('%PDF-1'))
    await fake.assertMissing('2027/q3.pdf')
    await fake.assertCount('2027', 2)
    await fake.assertCount('2027', 3, { recursive: true })
    await fake.assertDirectoryEmpty('2028')
    await expect(fake.assertExists('nope.pdf')).rejects.toBeInstanceOf(AssertionError)
    await expect(fake.assertExists('2027/q1.pdf', 'other')).rejects.toBeInstanceOf(AssertionError)
    await expect(fake.assertMissing('2027/q1.pdf')).rejects.toBeInstanceOf(AssertionError)
    await expect(fake.assertCount('2027', 5)).rejects.toBeInstanceOf(AssertionError)
    await expect(fake.assertDirectoryEmpty('2027')).rejects.toBeInstanceOf(AssertionError)
    await expect(fake.assertEmpty()).rejects.toBeInstanceOf(AssertionError)
  })

  it('refuses names that could not be a folder', () => {
    expect(() => fakeDisk(manager(), '../x')).toThrow(TypeError)
    expect(() => persistentFakeDisk(manager(), 'a/b', '.')).toThrow(TypeError)
  })
})

describe('persistentFakeDisk', () => {
  it('stores under storage/framework/testing/disks/<name> and keeps files between fakes', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sv-fake-'))
    folders.push(base)
    const first = persistentFakeDisk(manager(), 'reports', base)
    await first.put('kept.txt', 'x')
    expect(
      existsSync(join(base, 'storage', 'framework', 'testing', 'disks', 'reports', 'kept.txt')),
    ).toBe(true)
    const second = persistentFakeDisk(manager(), 'reports', base)
    await second.assertExists('kept.txt')
    expect(second.path('kept.txt')).toContain('testing')
  })
})

describe('Storage facade', () => {
  it('fake() swaps the disk of the current app; the shortcuts use the default disk', async () => {
    const container = createContainer()
    const m = manager()
    container.value(StorageManagerToken, m)
    const base = mkdtempSync(join(tmpdir(), 'sv-fake-facade-'))
    folders.push(base)
    await runInApplication({ container, basePath: base }, async () => {
      const fake = Storage.fake()
      await Storage.put('a.txt', 'one', { contentType: 'text/plain' })
      await fake.assertExists('a.txt', 'one')
      await Storage.append('a.txt', 'two')
      await Storage.prepend('a.txt', 'zero')
      expect(await new Response(await Storage.get('a.txt')).text()).toBe('zero\none\ntwo')
      expect(await Storage.copy('a.txt', 'dir/b.txt')).toMatchObject({ key: 'dir/b.txt' })
      expect(await Storage.move('dir/b.txt', 'dir/c.txt')).toMatchObject({ key: 'dir/c.txt' })
      expect(await Storage.files()).toEqual(['a.txt'])
      expect(await Storage.allFiles()).toEqual(['a.txt', 'dir/c.txt'])
      expect(await Storage.directories()).toEqual(['dir'])
      expect(await Storage.allDirectories()).toEqual(['dir'])
      expect(await Storage.missing('zzz')).toBe(true)
      expect(await Storage.exists('a.txt')).toBe(true)
      await Storage.put('j.json', '{"a":1}', { contentType: 'application/json' })
      expect(await Storage.json('j.json')).toEqual({ a: 1 })
      await Storage.setVisibility('a.txt', 'public')
      expect(await Storage.getVisibility('a.txt')).toBe('public')
      expect((await Storage.download('a.txt')).headers.get('content-disposition')).toMatch(
        /attachment/,
      )
      expect(await Storage.temporaryUrl('a.txt')).toContain('signature=')
      expect(await Storage.url('a.txt')).toBe('/storage/local/a.txt')
      expect(() => Storage.path('a.txt')).toThrow()
      await Storage.makeDirectory('empty')
      await Storage.deleteMany(['j.json'])
      await Storage.deleteDirectory('dir')
      await Storage.delete('a.txt')
      await fake.assertEmpty()
      expect(Storage.names()).toEqual(['local', 'reports'])
      expect(Storage.isPrivate('local')).toBe(true)
      expect(Storage.disk('reports').name).toBe('reports')
      expect(Storage.forTenant('0190a0b0-0000-7000-8000-000000000001').name).toBe('local')
      const persistent = Storage.persistentFake('reports')
      await persistent.put('p.txt', 'x')
      expect(
        existsSync(join(base, 'storage', 'framework', 'testing', 'disks', 'reports', 'p.txt')),
      ).toBe(true)
      expect(() => Storage.build({ driver: 'memory' })).toThrow(/without config/)
    })
  })
})
