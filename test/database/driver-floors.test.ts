/**
 * The lowest database-driver versions the framework's manifest accepts.
 *
 * Why: `mysql2` 3.24.6 and earlier are affected by GHSA-f763-mv98-7rv9, an SQL injection in the
 * client-side escaping when the server runs with `NO_BACKSLASH_ESCAPES`. The framework pins that
 * mode on every MySQL/MariaDB session (`sessionSettings` in `src/database/db/mysql-driver.ts`), so
 * an app that sends its own `connection.query(sql, values)` through an old driver would be exposed.
 * The framework's peer range is the only place an app learns the safe floor, so a later edit that
 * lowers it (or a devDependency that tests against a vulnerable copy) must fail here, not in an app.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as {
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

/** The first `mysql2` release this project accepts (the advisory's fix plus later hardening). */
const MYSQL2_FLOOR = [3, 27, 0] as const

/** `[major, minor, patch]` of a plain `X.Y.Z` version, or `undefined` if it isn't one. */
function triple(version: string): readonly [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** True when `version` is the floor or later. */
function atLeastFloor(version: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    const have = version[i] ?? 0
    const need = MYSQL2_FLOOR[i] ?? 0
    if (have !== need) return have > need
  }
  return true
}

describe('mysql2 version floor (GHSA-f763-mv98-7rv9)', () => {
  it('the peer range is a single ">=X.Y.Z" floor at or above 3.27.0', () => {
    const range = manifest.peerDependencies['mysql2']
    const floor = /^>=(\d+\.\d+\.\d+)$/.exec(range ?? '')?.[1]
    expect(
      floor,
      `peerDependencies.mysql2 is "${String(range)}"; expected ">=3.27.0" or higher`,
    ).toBeDefined()
    const parsed = triple(floor ?? '')
    expect(parsed !== undefined && atLeastFloor(parsed)).toBe(true)
  })

  it('the tests run against a patched devDependency', () => {
    const parsed = triple(manifest.devDependencies['mysql2'] ?? '')
    expect(parsed !== undefined && atLeastFloor(parsed)).toBe(true)
  })

  it('the comparison refuses the vulnerable versions and accepts the fixed ones', () => {
    for (const bad of ['3.24.6', '3.26.7', '2.99.99'])
      expect(atLeastFloor(triple(bad) ?? [0, 0, 0])).toBe(false)
    for (const good of ['3.27.0', '3.27.1', '4.0.0'])
      expect(atLeastFloor(triple(good) ?? [0, 0, 0])).toBe(true)
  })
})
