import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { lazy, lazyImport, lazyRequire } from '../../src/support/lazy.ts'

describe('lazy', () => {
  it('does not run the loader until the first call', () => {
    let runs = 0
    lazy(() => ++runs)
    expect(runs).toBe(0)
  })

  it('runs the loader once and returns the same value on every call', () => {
    let runs = 0
    const value = lazy(() => ({ run: ++runs }))
    const first = value()
    expect(value()).toBe(first)
    expect(value()).toBe(first)
    expect(runs).toBe(1)
  })

  it('caches falsy values too (undefined is a loaded value, not "not loaded")', () => {
    let runs = 0
    const value = lazy(() => {
      runs++
      return undefined
    })
    value()
    value()
    expect(runs).toBe(1)
  })

  it('forgets a failed load, so the next call tries again', () => {
    let runs = 0
    const value = lazy(() => {
      runs++
      if (runs === 1) throw new Error('transient')
      return 'ok'
    })
    expect(() => value()).toThrow('transient')
    expect(value()).toBe('ok')
    expect(value()).toBe('ok')
    expect(runs).toBe(2)
  })
})

describe('lazyRequire', () => {
  it('loads an ES-module-only dependency synchronously, sharing the instance with import()', async () => {
    const oxc = lazyRequire<typeof import('oxc-parser')>('oxc-parser')
    const imported = await import('oxc-parser')
    expect(oxc().parseSync).toBe(imported.parseSync)
    expect(oxc()).toBe(oxc())
    expect(oxc().parseSync('a.ts', 'const a = 1', { sourceType: 'module' }).errors).toEqual([])
  })

  it('loads a CommonJS dependency (busboy exports a function)', () => {
    const busboy = lazyRequire<typeof import('busboy')>('busboy')
    expect(typeof busboy()).toBe('function')
  })

  it('throws Node’s own error for a missing package, on every call (failures are not cached)', () => {
    const missing = lazyRequire<unknown>('@strutvane/this-package-does-not-exist')
    for (let i = 0; i < 2; i++) {
      expect(() => missing()).toThrow(
        expect.objectContaining({ code: 'MODULE_NOT_FOUND' }) as unknown as Error,
      )
    }
  })
})

describe('lazyImport', () => {
  it('loads the ES module build of a dual package: the same instance import() gives', async () => {
    const drizzle = lazyImport<typeof import('drizzle-orm')>('drizzle-orm')
    const imported = await import('drizzle-orm')
    expect(drizzle().sql).toBe(imported.sql)
    expect(drizzle().is).toBe(imported.is)
    expect(drizzle()).toBe(drizzle())
  })

  it('is why plain require() is not enough here: it loads the second (CommonJS) copy', async () => {
    const required = lazyRequire<typeof import('drizzle-orm')>('drizzle-orm')
    const imported = await import('drizzle-orm')
    expect(required().sql).not.toBe(imported.sql)
  })

  it('loads a subpath export', async () => {
    const pgCore = lazyImport<typeof import('drizzle-orm/pg-core')>('drizzle-orm/pg-core')
    expect(pgCore().pgTable).toBe((await import('drizzle-orm/pg-core')).pgTable)
  })

  it('throws for a missing package on every call (failures are not cached)', () => {
    const missing = lazyImport<unknown>('@strutvane/this-package-does-not-exist')
    for (let i = 0; i < 2; i++) expect(() => missing()).toThrow(/this-package-does-not-exist/)
  })
})

describe('the shared support leaves stay leaves', () => {
  // devkit may import only contracts (CLAUDE.md "Boundaries"); it may use these helpers only
  // because they import nothing of ours. A relative or package import here would break that.
  it.each(['lazy.ts', 'safe-file.ts'])('%s imports only Node built-ins', (file) => {
    const source = readFileSync(new URL(`../../src/support/${file}`, import.meta.url), 'utf8')
    const specifiers = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(specifiers.length).toBeGreaterThan(0)
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/)
  })
})
