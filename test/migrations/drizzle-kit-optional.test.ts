/**
 * Acceptance B-12 (0.5.7): every new app reported "moderate severity vulnerabilities" in
 * `npm audit`, all from drizzle-kit's `@esbuild-kit/*` chain, while only the deprecated v1
 * (model-first) planner uses drizzle-kit. drizzle-kit is now an optional peer dependency:
 * - the package manifest never lists it as a runtime dependency again (the whole class: a
 *   v1-only tool must not be installed into every app);
 * - a project without it gets a message naming the install command, never Node's bare
 *   "Cannot find package";
 * - any other load failure is rethrown as it is (a broken install must not read as "missing").
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadDrizzleKit } from '../../src/migrations/planner.ts'

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>
}

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest

/** Node's own error for a package that is not installed (ESM or CommonJS). */
function missing(code: 'ERR_MODULE_NOT_FOUND' | 'MODULE_NOT_FOUND', specifier: string): Error {
  return Object.assign(
    new Error(`Cannot find package '${specifier}' imported from /app/node_modules/x.mjs`),
    { code },
  )
}

describe('drizzle-kit is an optional peer dependency (B-12)', () => {
  it('is not a runtime dependency, but an optional peer and a dev dependency', () => {
    expect(manifest.dependencies ?? {}).not.toHaveProperty('drizzle-kit')
    expect(manifest.peerDependencies?.['drizzle-kit']).toMatch(/^\^0\.31\./)
    expect(manifest.peerDependenciesMeta?.['drizzle-kit']?.optional).toBe(true)
    // The dev pin is inside the peer range, so the tests exercise a version apps may install.
    expect(manifest.devDependencies?.['drizzle-kit']).toBe(
      manifest.peerDependencies?.['drizzle-kit']?.slice(1),
    )
  })

  it('no runtime dependency pulls in a dev-server tool chain (esbuild, tsx, @esbuild-kit)', () => {
    const runtime = Object.keys(manifest.dependencies ?? {})
    for (const name of runtime) expect(name).not.toMatch(/^(?:esbuild|tsx|@esbuild-kit\/.*)$/)
  })

  it('loads drizzle-kit when it is installed', async () => {
    const kit = await loadDrizzleKit(() => import('drizzle-kit/api'))
    expect(typeof kit.generateMigration).toBe('function')
  })

  it.each([
    ['ERR_MODULE_NOT_FOUND', 'drizzle-kit'],
    ['ERR_MODULE_NOT_FOUND', 'drizzle-kit/api'],
    ['MODULE_NOT_FOUND', 'drizzle-kit'],
  ] as const)('a missing drizzle-kit (%s, %s) names the install command', async (code, spec) => {
    const cause = missing(code, spec)
    const failure = loadDrizzleKit(() => Promise.reject(cause))
    await expect(failure).rejects.toThrow(/npm install --save-dev drizzle-kit@"\^0\.31\.\d+"/)
    await expect(failure).rejects.toThrow(/Schema builder/)
    await expect(failure).rejects.toMatchObject({ cause })
  })

  it('rethrows every other failure unchanged', async () => {
    const other = [
      missing('ERR_MODULE_NOT_FOUND', 'esbuild'), // a dependency OF drizzle-kit is missing
      Object.assign(new Error("Cannot find package 'drizzle-kit-extra'"), {
        code: 'ERR_MODULE_NOT_FOUND',
      }),
      new SyntaxError('Unexpected token in drizzle-kit/api.mjs'),
      'not an error',
    ]
    for (const error of other)
      await expect(loadDrizzleKit(() => Promise.reject(error))).rejects.toBe(error)
  })
})
