/**
 * The `TenantDirectory` contract (RFC-0029 §8) and its reusable suite
 * (`@strutvane/framework/testing` `tenantDirectoryContract`).
 *
 * - A reference directory (keyset cursor over sorted ids) passes every case.
 * - Directories that break a rule fail the case that guards it, so the suite can fail:
 *   an offset cursor (skips a tenant when one before the cursor is deleted), names in the page
 *   (ids only), ids `runWithTenant()` refuses, an unstable order, a page over the limit.
 * - `TenantDirectoryToken` is a core token, absent until a package binds it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import type { TenantDirectory, TenantDirectoryPage } from '../../src/contracts/index.ts'
import { createContainer } from '../../src/core/container.ts'
import { TenantDirectoryToken } from '../../src/core/index.ts'
import { type TenantDirectoryFactory, tenantDirectoryContract } from '../../src/testing/index.ts'

type Lister = (
  ids: readonly string[],
  cursor: string | undefined,
  limit: number,
) => TenantDirectoryPage

/** Keyset paging over the sorted ids: the cursor is the last id returned. */
const keyset: Lister = (ids, cursor, limit) => {
  const sorted = [...ids].sort()
  const rest = cursor === undefined ? sorted : sorted.filter((id) => id > cursor)
  const page = rest.slice(0, limit)
  const last = page.at(-1)
  return rest.length > limit && last !== undefined ? { ids: page, nextCursor: last } : { ids: page }
}

function factory(list: Lister, makeId: () => string = randomUUID): TenantDirectoryFactory {
  return async () => {
    const ids: string[] = []
    const directory: TenantDirectory = {
      list: async (options = {}) => list(ids, options.cursor, options.limit ?? 50),
    }
    return {
      directory,
      addTenant: async () => {
        const id = makeId()
        ids.push(id)
        return id
      },
      removeTenant: async (id) => {
        ids.splice(ids.indexOf(id), 1)
      },
      cleanup: async () => undefined,
    }
  }
}

const cases = tenantDirectoryContract({ tenants: 12, pageSize: 5 })
const byName = (fragment: string) => {
  const found = cases.find((contractCase) => contractCase.name.includes(fragment))
  if (found === undefined) throw new Error(`no case ${fragment}`)
  return found
}

describe('a reference directory passes the contract', () => {
  for (const contractCase of cases) test(contractCase.name, () => contractCase.run(factory(keyset)))
})

describe('the suite fails a directory that breaks a rule', () => {
  test('an offset cursor skips a tenant when one before the cursor is deleted', async () => {
    const offset: Lister = (ids, cursor, limit) => {
      const sorted = [...ids].sort()
      const start = cursor === undefined ? 0 : Number(cursor)
      const page = sorted.slice(start, start + limit)
      return start + limit < sorted.length
        ? { ids: page, nextCursor: String(start + limit) }
        : { ids: page }
    }
    await expect(byName('paging promise').run(factory(offset))).rejects.toThrow(/skipped|twice/)
  })

  test('names in the page (ids only)', async () => {
    const withNames: Lister = (ids, cursor, limit) =>
      ({
        ...keyset(ids, cursor, limit),
        names: ids.map((id) => `team ${id}`),
      }) as TenantDirectoryPage
    await expect(byName('exactly once').run(factory(withNames))).rejects.toThrow('ids only')
  })

  test('ids runWithTenant() refuses', async () => {
    let n = 0
    await expect(byName('exactly once').run(factory(keyset, () => `team-${n++}`))).rejects.toThrow(
      'runWithTenant accepts',
    )
  })

  test('an unstable order', async () => {
    let calls = 0
    const shuffled: Lister = (ids, cursor, limit) => {
      calls++
      const page = keyset(ids, cursor, limit)
      return calls > 3 ? { ...page, ids: [...page.ids].reverse() } : page
    }
    await expect(byName('stable').run(factory(shuffled))).rejects.toThrow()
  })

  test('a page over the limit', async () => {
    const greedy: Lister = (ids) => ({ ids: [...ids].sort() })
    await expect(byName('exactly once').run(factory(greedy))).rejects.toThrow('at most limit')
  })
})

describe('TenantDirectoryToken', () => {
  test('a core token, absent until a package (auth) or the app binds it', async () => {
    const container = createContainer()
    expect(container.has(TenantDirectoryToken)).toBe(false)
    const directory: TenantDirectory = { list: async () => ({ ids: [] }) }
    container.value(TenantDirectoryToken, directory)
    expect(await container.make(TenantDirectoryToken).list()).toEqual({ ids: [] })
  })
})
