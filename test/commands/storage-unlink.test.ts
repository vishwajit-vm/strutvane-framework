/**
 * `node strut storage:unlink` (RFC-0048 §6): removes only the links storage:link made, never a real
 * folder, never the target's files, never outside the app; running it twice succeeds.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { unlinkStorage } from '../../src/console/commands/app/storage-link.ts'
import { appFolder, cleanupFolders, strut } from './helpers.ts'

afterEach(cleanupFolders)

describe('storage:unlink', () => {
  it('removes the link, keeps the files, and reports missing the second time', async () => {
    const base = appFolder()
    expect((await strut(['storage:link'], { cwd: base })).code).toBe(0)
    writeFileSync(join(base, 'storage', 'app', 'public', 'keep.txt'), 'x')
    const first = await strut(['storage:unlink', '--json'], { cwd: base })
    expect(first.code, first.stderr).toBe(0)
    expect(first.json().data).toEqual({ links: [{ link: 'public/storage', status: 'removed' }] })
    expect(() => lstatSync(join(base, 'public', 'storage'))).toThrow()
    expect(existsSync(join(base, 'storage', 'app', 'public', 'keep.txt'))).toBe(true)
    const second = await strut(['storage:unlink', '--json'], { cwd: base })
    expect(second.code).toBe(0)
    expect(second.json().data).toEqual({ links: [{ link: 'public/storage', status: 'missing' }] })
  })

  it('leaves a real folder alone with an error', async () => {
    const base = appFolder()
    mkdirSync(join(base, 'public', 'storage'), { recursive: true })
    writeFileSync(join(base, 'public', 'storage', 'mine.txt'), 'x')
    const result = await strut(['storage:unlink'], { cwd: base })
    expect(result.code).not.toBe(0)
    expect(result.stderr + result.stdout).toMatch(/real folder/)
    expect(existsSync(join(base, 'public', 'storage', 'mine.txt'))).toBe(true)
  })

  it('refuses a link path outside the app', () => {
    const root = realpathSync(appFolder())
    expect(() => unlinkStorage(root, '../escape')).toThrow(/outside the app/)
  })
})
