import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type CompileCacheDeps,
  compileCacheDir,
  enableCompileCache,
  type FolderFacts,
  isPrivateFolder,
} from '../../src/console/compile-cache.ts'
import { appFolder, cleanupFolders, ROOT, writeFiles } from '../commands/helpers.ts'

afterEach(cleanupFolders)

const STATUS = { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 }
const USER = { uid: 1000, gid: 1000 }
const installedBin = (root: string): string =>
  pathToFileURL(join(root, 'node_modules', '@strutvane', 'framework', 'dist', 'console', 'bin.mjs'))
    .href

/** A private folder of USER: what our own 0700 folders look like. */
const PRIVATE: FolderFacts = {
  isDirectory: true,
  isSymbolicLink: false,
  uid: 1000,
  gid: 1000,
  mode: 0o40700,
}

interface Fake extends CompileCacheDeps {
  readonly enabled: string[]
  readonly made: [string, number][]
}

/** Fake dependencies: Node answers `status`; `facts` describes folders by their last segment. */
function fake(
  options: {
    status?: number
    directory?: string
    env?: Record<string, string>
    facts?: Record<string, Partial<FolderFacts>>
    user?: CompileCacheDeps['user']
    makeDirectory?: CompileCacheDeps['makeDirectory']
  } = {},
): Fake {
  const enabled: string[] = []
  const made: [string, number][] = []
  return {
    enabled,
    made,
    constants: { compileCacheStatus: STATUS },
    enableCompileCache: (dir) => {
      enabled.push(dir)
      const status = options.status ?? STATUS.ENABLED
      return options.directory === undefined ? { status } : { status, directory: options.directory }
    },
    env: options.env ?? {},
    makeDirectory:
      options.makeDirectory ??
      ((path, mode) => {
        made.push([path, mode])
      }),
    inspect: (path) => ({ ...PRIVATE, ...options.facts?.[path.split(/[\\/]/).pop() ?? ''] }),
    user: 'user' in options ? options.user : USER,
  }
}

describe('compileCacheDir', () => {
  it('is node_modules/.cache/strutvane/compile-cache next to the installed framework', () => {
    const root = join(ROOT, 'some-app')
    expect(compileCacheDir(installedBin(root))).toBe(
      join(root, 'node_modules', '.cache', 'strutvane', 'compile-cache'),
    )
  })

  it('uses the nearest node_modules that holds @strutvane/framework (nested installs)', () => {
    const nested = join(ROOT, 'app', 'node_modules', 'tool')
    expect(compileCacheDir(installedBin(nested))).toBe(
      join(nested, 'node_modules', '.cache', 'strutvane', 'compile-cache'),
    )
  })

  it('is undefined for a copy that is not installed (this repository, a linked checkout)', () => {
    expect(compileCacheDir(pathToFileURL(join(ROOT, 'src', 'console', 'bin.ts')).href)).toBe(
      undefined,
    )
    const lookalike = join(ROOT, 'x', '@strutvane', 'framework', 'dist', 'bin.mjs')
    expect(compileCacheDir(pathToFileURL(lookalike).href)).toBe(undefined)
    const unscoped = join(ROOT, 'node_modules', 'framework', 'dist', 'bin.mjs')
    expect(compileCacheDir(pathToFileURL(unscoped).href)).toBe(undefined)
  })
})

describe('isPrivateFolder: may a folder hold code this process runs?', () => {
  it.each<[string, Partial<FolderFacts>, boolean]>([
    ['our own 0700 folder', {}, true],
    ['0755, ours', { mode: 0o40755 }, true],
    [
      'group-writable, our own primary group (user-private groups, umask 002)',
      { mode: 0o40775 },
      true,
    ],
    ['group-writable, another group (chgrp 0 && chmod g=u)', { mode: 0o40775, gid: 0 }, false],
    ['writable by everyone (chmod -R 777)', { mode: 0o40777 }, false],
    ['other-writable, sticky like /tmp', { mode: 0o41777 }, false],
    ['owned by another user (a container that ran as root)', { uid: 0 }, false],
    ['a symbolic link or junction', { isSymbolicLink: true }, false],
    ['a file', { isDirectory: false }, false],
  ])('%s → %s', (_label, facts, expected) => {
    expect(isPrivateFolder({ ...PRIVATE, ...facts }, USER)).toBe(expected)
  })

  it('without owners (Windows) only the kind of entry counts', () => {
    expect(isPrivateFolder({ ...PRIVATE, uid: 0, mode: 0o40777 }, undefined)).toBe(true)
    expect(isPrivateFolder({ ...PRIVATE, isSymbolicLink: true }, undefined)).toBe(false)
  })
})

describe('enableCompileCache', () => {
  const root = join(ROOT, 'some-app')
  const expected = join(root, 'node_modules', '.cache', 'strutvane', 'compile-cache')

  it('creates the folder owner-only and enables the cache there', () => {
    const deps = fake()
    expect(enableCompileCache(installedBin(root), deps)).toEqual({
      enabled: true,
      directory: expected,
    })
    expect(deps.made).toEqual([[expected, 0o700]])
    expect(deps.enabled).toEqual([expected])
  })

  it.each(['.cache', 'strutvane', 'compile-cache'])(
    'refuses (and never enables) when %s is not private',
    (level) => {
      for (const facts of [{ mode: 0o40777 }, { uid: 0 }, { isSymbolicLink: true }]) {
        const deps = fake({ facts: { [level]: facts } })
        expect(enableCompileCache(installedBin(root), deps)).toEqual({
          enabled: false,
          reason: 'unsafe',
        })
        expect(deps.enabled).toEqual([])
      }
    },
  )

  it.each([
    ['STRUTVANE_COMPILE_CACHE=off', { STRUTVANE_COMPILE_CACHE: 'off' }],
    ['STRUTVANE_COMPILE_CACHE=OFF', { STRUTVANE_COMPILE_CACHE: ' OFF ' }],
    ['NODE_DISABLE_COMPILE_CACHE=1', { NODE_DISABLE_COMPILE_CACHE: '1' }],
  ])('%s: no cache, and nothing is created in node_modules', (_label, env) => {
    const deps = fake({ env })
    expect(enableCompileCache(installedBin(root), deps)).toEqual({
      enabled: false,
      reason: 'opted-out',
    })
    expect(deps.made).toEqual([])
    expect(deps.enabled).toEqual([])
  })

  it('NODE_COMPILE_CACHE: reports the folder Node already uses, creates none of its own', () => {
    const deps = fake({
      env: { NODE_COMPILE_CACHE: '/chosen' },
      status: STATUS.ALREADY_ENABLED,
      directory: '/chosen',
    })
    expect(enableCompileCache(installedBin(root), deps)).toEqual({
      enabled: true,
      directory: '/chosen',
    })
    expect(deps.made).toEqual([])
  })

  it.each([
    ['FAILED', STATUS.FAILED],
    ['DISABLED', STATUS.DISABLED],
  ])('runs without a cache when Node answers %s', (_label, status) => {
    expect(enableCompileCache(installedBin(root), fake({ status }))).toEqual({
      enabled: false,
      reason: 'refused',
    })
  })

  it('a folder that cannot be created (read-only image) means no cache, never an error', () => {
    const deps = fake({
      makeDirectory: () => {
        throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
      },
    })
    expect(enableCompileCache(installedBin(root), deps)).toEqual({
      enabled: false,
      reason: 'refused',
    })
    expect(deps.enabled).toEqual([])
  })

  it('never throws, even if Node does', () => {
    const deps: CompileCacheDeps = {
      ...fake(),
      enableCompileCache: () => {
        throw new Error('unexpected')
      },
    }
    expect(enableCompileCache(installedBin(root), deps)).toEqual({
      enabled: false,
      reason: 'refused',
    })
  })

  it('does nothing outside an install, or on a Node without the API', () => {
    const deps = fake()
    expect(enableCompileCache(pathToFileURL(join(ROOT, 'src', 'x.ts')).href, deps)).toEqual({
      enabled: false,
      reason: 'not-installed',
    })
    expect(deps.made).toEqual([])
    const { enableCompileCache: _omitted, ...withoutApi } = fake()
    expect(enableCompileCache(installedBin(root), withoutApi)).toEqual({
      enabled: false,
      reason: 'unsupported',
    })
  })

  it('with the real node:module and file system, a process writes the cache into node_modules/.cache', () => {
    const app = appFolder()
    writeFiles(app, { 'module.mjs': 'export const answer = 42\n' })
    const script = `
      const { enableCompileCache } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'console', 'compile-cache.ts')).href)})
      const outcome = enableCompileCache(${JSON.stringify(installedBin(app))})
      await import(${JSON.stringify(pathToFileURL(join(app, 'module.mjs')).href)})
      process.stdout.write(JSON.stringify(outcome))
    `
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env['NODE_COMPILE_CACHE']
    delete env['NODE_DISABLE_COMPILE_CACHE']
    delete env['STRUTVANE_COMPILE_CACHE']
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env,
    })
    expect(run.stderr).toBe('')
    const cache = join(app, 'node_modules', '.cache', 'strutvane', 'compile-cache')
    expect(JSON.parse(run.stdout)).toEqual({ enabled: true, directory: cache })
    expect(existsSync(cache)).toBe(true)
    expect(readdirSync(cache, { recursive: true }).length).toBeGreaterThan(0)
  })
})
