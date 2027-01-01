/**
 * RFC-0048 §2.2 and §7: the local disk's natives (rename, real folders, modes) and its
 * `permissions` map.
 */
import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertLocalPermissions,
  createLocalDisk,
  DEFAULT_LOCAL_PERMISSIONS,
  localDiskSidecar,
} from '../../../src/storage/local-disk.ts'
import { cleanup, SECRET, tempFolder, text } from './helpers.ts'

afterEach(cleanup)
const posix = process.platform !== 'win32'

describe('local disk natives', () => {
  it('path() returns the file inside the root; unsafe keys are refused', () => {
    const root = tempFolder()
    const d = createLocalDisk({ root })
    expect(d.path('a/b.txt')).toBe(join(root, 'a', 'b.txt'))
    expect(() => d.path('../etc/passwd')).toThrow()
  })

  it('move renames and keeps the metadata; the old metadata is gone', async () => {
    const root = tempFolder()
    const d = createLocalDisk({ root })
    await d.put('in/a.txt', 'hello', { contentType: 'text/plain', visibility: 'public' })
    const moved = await d.move('in/a.txt', 'out/b.txt')
    expect(moved).toMatchObject({ key: 'out/b.txt', visibility: 'public' })
    expect(existsSync(join(root, 'in', 'a.txt'))).toBe(false)
    expect(await d.stat('in/a.txt')).toBeUndefined()
    expect((await d.stat('out/b.txt'))?.contentType).toMatch(/^text\/plain/)
    expect(await text(await d.get('out/b.txt'))).toBe('hello')
  })

  it('a file dropped in by hand (no metadata) moves and stays private', async () => {
    const root = tempFolder()
    const d = createLocalDisk({ root })
    mkdirSync(join(root, 'raw'))
    writeFileSync(join(root, 'raw', 'x.bin'), 'abc')
    const moved = await d.move('raw/x.bin', 'raw/y.bin')
    expect(moved).toMatchObject({ key: 'raw/y.bin', visibility: 'private', size: 3 })
  })

  it('directories lists real (also empty) folders, never symlinks or the legacy sidecar folders', async () => {
    const root = tempFolder()
    const outside = tempFolder()
    const d = createLocalDisk({ root })
    await d.makeDirectory('empty/inner')
    await d.put('full/f.txt', 'x')
    mkdirSync(join(root, '.strutvane-meta'))
    mkdirSync(join(root, 'Has Space'))
    try {
      symlinkSync(outside, join(root, 'escape'), 'junction')
    } catch {
      // No permission to make links here: the rest of the test still runs.
    }
    expect(await d.directories()).toEqual(['empty', 'full'])
    expect(await d.allDirectories()).toEqual(['empty', 'empty/inner', 'full'])
    expect(await d.directories('nope')).toEqual([])
  })

  it('deleteDirectory removes the folder and its metadata', async () => {
    const root = tempFolder()
    const d = createLocalDisk({ root })
    await d.put('gone/a.txt', 'x', { visibility: 'public' })
    await d.deleteDirectory('gone')
    expect(existsSync(join(root, 'gone'))).toBe(false)
    expect(existsSync(join(localDiskSidecar(root).meta, 'gone'))).toBe(false)
    expect(await d.exists('gone/a.txt')).toBe(false)
  })

  it('temporaryUrl carries the signed overrides', async () => {
    const d = createLocalDisk({ root: tempFolder(), signingSecret: SECRET })
    await d.put('a.pdf', '%PDF', { contentType: 'application/pdf' })
    const url = await d.temporaryUrl('a.pdf', { contentDisposition: 'attachment' })
    expect(url).toContain('response-content-disposition=attachment')
  })
})

describe('links inside a local root lead nowhere outside it', () => {
  const linkOut = (root: string, name: string): string | undefined => {
    const outside = tempFolder()
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    mkdirSync(join(outside, 'sub'))
    try {
      symlinkSync(outside, join(root, name), 'junction')
    } catch {
      return undefined // no permission to make links here
    }
    return outside
  }

  it('deleteDirectory, setVisibility, directories and move refuse to follow a link out', async () => {
    const root = tempFolder()
    const d = createLocalDisk({ root, permissions: { file: { public: 0o644, private: 0o600 } } })
    const outside = linkOut(root, 'link')
    if (outside === undefined) return
    await expect(d.deleteDirectory('link/sub')).rejects.toThrow(/link/)
    await expect(d.deleteDirectory('link')).rejects.toThrow(/link/)
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true)
    linkOut(root, 'again')
    await expect(d.directories('again')).rejects.toThrow(/link/)
    await expect(d.move('again/secret.txt', 'mine.txt')).rejects.toThrow(/link/)
    await d.put('ok.txt', 'x')
    await expect(d.move('ok.txt', 'again/ok.txt')).rejects.toThrow(/link/)
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true)
  })
})

describe('local permissions', () => {
  it.runIf(posix)(
    'applies file and folder modes per visibility, tightening before recording private',
    async () => {
      const root = tempFolder()
      const d = createLocalDisk({
        root,
        permissions: { file: { public: 0o644, private: 0o600 }, dir: { private: 0o700 } },
      })
      await d.put('a/p.txt', 'x')
      expect(statSync(join(root, 'a', 'p.txt')).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, 'a')).mode & 0o777).toBe(0o700)
      await d.setVisibility('a/p.txt', 'public')
      expect(statSync(join(root, 'a', 'p.txt')).mode & 0o777).toBe(0o644)
      await d.setVisibility('a/p.txt', 'private')
      expect(statSync(join(root, 'a', 'p.txt')).mode & 0o777).toBe(0o600)
    },
  )

  it.runIf(posix)(
    'applies Laravel default modes when permissions is not set (decision #178)',
    async () => {
      const root = tempFolder()
      const d = createLocalDisk({ root })
      await d.put('a/private.txt', 'x')
      await d.put('a/public.txt', 'x', { visibility: 'public' })
      expect(statSync(join(root, 'a', 'private.txt')).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, 'a', 'public.txt')).mode & 0o777).toBe(0o644)
      expect(statSync(join(root, 'a')).mode & 0o777).toBe(0o700)
      const meta = join(localDiskSidecar(root).meta, 'a', 'private.txt.json')
      expect(statSync(meta).mode & 0o077).toBe(0)
      await d.setVisibility('a/private.txt', 'public')
      expect(statSync(join(root, 'a', 'private.txt')).mode & 0o777).toBe(0o644)
      await d.makeDirectory('made')
      expect(statSync(join(root, 'made')).mode & 0o777).toBe(0o700)
      const pub = tempFolder()
      const publicDisk = createLocalDisk({ root: pub, visibility: 'public' })
      await publicDisk.put('img/a.png', 'x')
      expect(statSync(join(pub, 'img')).mode & 0o777).toBe(0o755)
      expect(statSync(join(pub, 'img', 'a.png')).mode & 0o777).toBe(0o644)
    },
  )

  it.runIf(posix)('a configured mode replaces only its own default', async () => {
    const root = tempFolder()
    const d = createLocalDisk({ root, permissions: { file: { public: 0o664 } } })
    await d.put('p.txt', 'x', { visibility: 'public' })
    await d.put('q.txt', 'x')
    expect(statSync(join(root, 'p.txt')).mode & 0o777).toBe(0o664)
    expect(statSync(join(root, 'q.txt')).mode & 0o777).toBe(0o600)
  })

  it("the defaults are Laravel's and frozen", () => {
    expect(DEFAULT_LOCAL_PERMISSIONS).toEqual({
      file: { public: 0o644, private: 0o600 },
      dir: { public: 0o755, private: 0o700 },
    })
    expect(Object.isFrozen(DEFAULT_LOCAL_PERMISSIONS.file)).toBe(true)
  })

  it('refuses modes that weaken the disk', () => {
    expect(() => assertLocalPermissions({ file: { public: 0o666 } })).toThrow(/every account write/)
    expect(() => assertLocalPermissions({ file: { private: 0o644 } })).toThrow(/private files/)
    expect(() => assertLocalPermissions({ dir: { private: 0o755 } })).toThrow(/private files/)
    expect(() => assertLocalPermissions({ file: { public: 0o1777 } })).toThrow(RangeError)
    expect(() => assertLocalPermissions({ file: { public: 1.5 } })).toThrow(RangeError)
    expect(() => assertLocalPermissions({ file: 'x' } as never)).toThrow(TypeError)
    expect(() => assertLocalPermissions('x' as never)).toThrow(TypeError)
    expect(() => assertLocalPermissions({ file: { public: 0o644, private: 0o600 } })).not.toThrow()
    expect(() =>
      createLocalDisk({ root: tempFolder(), permissions: { file: { private: 0o666 } } }),
    ).toThrow()
  })
})
