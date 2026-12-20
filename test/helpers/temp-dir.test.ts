/**
 * The shared temp-folder helper (`temp-dir.ts`): folders are tracked, removable early, and still
 * there when the file's own `afterAll` hooks run (so those can close connections first); the
 * helper's own hook, registered before them, removes them afterwards.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { makeTempDir, REMOVE_OPTIONS, removeTempDir, trackTempDir } from './temp-dir.ts'

const kept: string[] = []

// Runs before the helper's own hook (Vitest runs after-hooks in reverse order of registration and
// the helper registered its hook when it was imported): the folders must still be there.
afterAll(() => {
  for (const dir of kept) expect(existsSync(dir)).toBe(true)
})

describe('makeTempDir', () => {
  test('creates an empty folder under os.tmpdir() named after the prefix', () => {
    const dir = makeTempDir('sv-temp-dir-test-')
    kept.push(dir)
    expect(existsSync(dir)).toBe(true)
    expect(dirname(dir)).toBe(tmpdir())
    expect(basename(dir)).toMatch(/^sv-temp-dir-test-.{6}$/)
  })

  test('creates the folder in a given parent', () => {
    const parent = makeTempDir('sv-temp-dir-parent-')
    kept.push(parent)
    const child = makeTempDir('child-', parent)
    expect(dirname(child)).toBe(parent)
  })

  test('two calls never share a folder', () => {
    const a = makeTempDir('sv-temp-dir-test-')
    const b = makeTempDir('sv-temp-dir-test-')
    kept.push(a, b)
    expect(a).not.toBe(b)
  })
})

describe('removeTempDir and trackTempDir', () => {
  test('removes a folder with its contents now, and says so', () => {
    const dir = makeTempDir('sv-temp-dir-test-')
    mkdirSync(join(dir, 'nested'))
    writeFileSync(join(dir, 'nested', 'file.txt'), 'x')
    expect(removeTempDir(dir)).toBe(true)
    expect(existsSync(dir)).toBe(false)
  })

  test('a folder that is already gone counts as removed', () => {
    const dir = makeTempDir('sv-temp-dir-test-')
    expect(removeTempDir(dir)).toBe(true)
    expect(removeTempDir(dir)).toBe(true)
  })

  test('tracks a folder made some other way and returns its path', () => {
    const dir = trackTempDir(join(tmpdir(), `sv-temp-dir-tracked-${process.pid}-${Date.now()}`))
    mkdirSync(dir)
    kept.push(dir)
    expect(existsSync(dir)).toBe(true)
  })
})

test('removal retries, because Windows may hold a file for a moment', () => {
  expect(REMOVE_OPTIONS).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})
