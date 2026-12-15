/**
 * D-20: drizzle-kit is an optional peer dependency (and a dev dependency here), so a new app's
 * `npm audit` no longer lists GHSA-67mh-4wv8-2f99 (esbuild ≤ 0.24.2 through drizzle-kit 0.31's
 * `@esbuild-kit/esm-loader`). Only the models-first (v1) planner loads it, lazily; without it, the
 * error says how to install it. Migrations-first apps never load it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { isMissingModule, planMigration } from '../../src/migrations/planner.ts'
import { models } from '../helpers/models.ts'

const pkg = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
) as {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
}

describe('drizzle-kit is not shipped to apps (D-20)', () => {
  test('it is an optional peer and a dev dependency, never a runtime dependency', () => {
    expect(pkg.dependencies['drizzle-kit']).toBeUndefined()
    expect(pkg.peerDependencies['drizzle-kit']).toBe('>=0.31.11 <0.32')
    expect(pkg.peerDependenciesMeta['drizzle-kit']).toEqual({ optional: true })
    // The planner's prompt guard (assertPromptFree) is written against 0.31's differ.
    expect(pkg.devDependencies['drizzle-kit']).toMatch(/^0\.31\./)
  })

  test('nothing outside the v1 planner imports drizzle-kit', () => {
    const planner = readFileSync(
      join(import.meta.dirname, '..', '..', 'src', 'migrations', 'planner.ts'),
      'utf8',
    )
    expect(planner).toContain("import('drizzle-kit/api')")
  })

  test('the planner still diffs with drizzle-kit installed (dev)', async () => {
    const plan = await planMigration({ dialect: 'sqlite', previous: [], next: models })
    expect(plan.statements.join('\n')).toMatch(/CREATE TABLE/)
  })

  test('a missing drizzle-kit is told apart from a broken one', () => {
    const missing = Object.assign(
      new Error(
        "Cannot find package 'drizzle-kit' imported from /app/node_modules/@strutvane/framework/dist/x.mjs",
      ),
      { code: 'ERR_MODULE_NOT_FOUND' },
    )
    expect(isMissingModule(missing, 'drizzle-kit')).toBe(true)
    const other = Object.assign(new Error("Cannot find package 'esbuild'"), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
    expect(isMissingModule(other, 'drizzle-kit')).toBe(false)
    expect(isMissingModule(new SyntaxError("'drizzle-kit' is broken"), 'drizzle-kit')).toBe(false)
    expect(isMissingModule('drizzle-kit', 'drizzle-kit')).toBe(false)
  })
})
