/**
 * The `TenantDirectory` contract suite (RFC-0029 §8.6): what every directory must do, as
 * runner-agnostic cases. `@strutvane/auth` runs it against its teams-backed directory; an app that
 * binds its own runs it too:
 *
 * ```ts
 * import { tenantDirectoryContract } from '@strutvane/framework/testing'
 * for (const contractCase of tenantDirectoryContract()) {
 *   test(contractCase.name, () => contractCase.run(makeDirectory))
 * }
 * ```
 *
 * Each case throws (`node:assert`) on a violation, so it works with Vitest, Jest or `node:test`.
 *
 * @module
 */
import assert from 'node:assert/strict'
import type { TenantDirectory, TenantDirectoryPage } from '../contracts/tenant-directory.ts'
import { runWithTenant } from '../database/orm/tenancy.ts'

/**
 * A fresh directory over its own tenants, and the means to change them during a run (the paging
 * promise is about tenants created and deleted while a command pages).
 *
 * @example
 * const setup: TenantDirectorySetup = { directory, addTenant, removeTenant, cleanup: async () => {} }
 */
export interface TenantDirectorySetup {
  readonly directory: TenantDirectory
  /** Create a tenant (a team, an organisation) and return its id. */
  addTenant(): Promise<string>
  /** Delete a tenant. */
  removeTenant(id: string): Promise<void>
  cleanup(): Promise<void>
}

/**
 * Builds a fresh directory with no tenants.
 *
 * @example
 * const make: TenantDirectoryFactory = async () => ({ directory, addTenant, removeTenant, cleanup })
 */
export type TenantDirectoryFactory = () => Promise<TenantDirectorySetup>

/**
 * One contract case.
 *
 * @example
 * await contractCase.run(make)
 */
export interface TenantDirectoryContractCase {
  readonly name: string
  run(make: TenantDirectoryFactory): Promise<void>
}

/**
 * Options for {@link tenantDirectoryContract}.
 *
 * @example
 * tenantDirectoryContract({ tenants: 25, pageSize: 4 })
 */
export interface TenantDirectoryContractOptions {
  /** Tenants created before paging. Default 12. */
  readonly tenants?: number
  /** The `limit` asked for each page. Default 5. */
  readonly pageSize?: number
}

/** A runaway guard: no honest directory needs more pages than this for the suite's tenants. */
const MAX_PAGES = 10_000

async function withDirectory(
  make: TenantDirectoryFactory,
  work: (setup: TenantDirectorySetup) => Promise<void>,
): Promise<void> {
  const setup = await make()
  try {
    await work(setup)
  } finally {
    await setup.cleanup()
  }
}

/** Check one page's shape: ids only, each a tenant id `runWithTenant()` accepts. */
function checkPage(page: TenantDirectoryPage, limit: number): void {
  const keys = Object.keys(page).filter((key) => key !== 'ids' && key !== 'nextCursor')
  assert.deepEqual(keys, [], 'a page holds ids and nextCursor only (ids only: no tenant data)')
  assert.ok(Array.isArray(page.ids), 'ids is an array')
  assert.ok(page.ids.length <= limit, `a page holds at most limit (${limit}) ids`)
  for (const id of page.ids) {
    assert.equal(typeof id, 'string', 'every id is a string')
    assert.doesNotThrow(() => runWithTenant(id, () => undefined), `runWithTenant accepts ${id}`)
  }
  if (page.nextCursor !== undefined) assert.equal(typeof page.nextCursor, 'string')
}

/** Page through everything; `between` runs after each page (to change tenants mid-run). */
async function listAll(
  directory: TenantDirectory,
  limit: number,
  between: (pageIndex: number, listed: readonly string[]) => Promise<void> = async () => undefined,
): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const page = await directory.list({ limit, ...(cursor === undefined ? {} : { cursor }) })
    checkPage(page, limit)
    ids.push(...page.ids)
    if (page.nextCursor === undefined) return ids
    cursor = page.nextCursor
    await between(pageIndex, ids)
  }
  assert.fail(`list() never ended: still a nextCursor after ${MAX_PAGES} pages`)
}

/**
 * The contract cases. Run each one against a fresh directory.
 *
 * @example
 * for (const c of tenantDirectoryContract()) test(c.name, () => c.run(make))
 */
export function tenantDirectoryContract(
  options: TenantDirectoryContractOptions = {},
): readonly TenantDirectoryContractCase[] {
  const tenants = options.tenants ?? 12
  const pageSize = options.pageSize ?? 5
  const seed = async (setup: TenantDirectorySetup): Promise<string[]> => {
    const ids: string[] = []
    for (let i = 0; i < tenants; i++) ids.push(await setup.addTenant())
    return ids
  }
  return [
    {
      name: 'an empty directory has one empty page',
      run: (make) =>
        withDirectory(make, async ({ directory }) => {
          const page = await directory.list()
          checkPage(page, Number.POSITIVE_INFINITY)
          assert.deepEqual(page.ids, [])
          assert.equal(page.nextCursor, undefined)
        }),
    },
    {
      name: 'lists every tenant exactly once, ids only, each accepted by runWithTenant',
      run: (make) =>
        withDirectory(make, async (setup) => {
          const created = await seed(setup)
          const listed = await listAll(setup.directory, pageSize)
          assert.equal(new Set(listed).size, listed.length, 'no id is listed twice')
          assert.deepEqual(
            [...listed].map((id) => id.toLowerCase()).sort(),
            created.map((id) => id.toLowerCase()).sort(),
            'every tenant, and nothing else',
          )
        }),
    },
    {
      name: 'the order is stable: two runs list the same ids in the same order',
      run: (make) =>
        withDirectory(make, async (setup) => {
          await seed(setup)
          const first = await listAll(setup.directory, pageSize)
          const second = await listAll(setup.directory, pageSize)
          const whole = await listAll(setup.directory, tenants + 1)
          assert.deepEqual(second, first)
          assert.deepEqual(whole, first, 'the page size does not change the order')
        }),
    },
    {
      name: 'paging promise: tenants added and removed mid-run never cause a skip or a repeat',
      run: (make) =>
        withDirectory(make, async (setup) => {
          const created = await seed(setup)
          const removed = new Set<string>()
          // Between pages, in turn: delete an original tenant already visited (an offset cursor
          // then skips one), and create a tenant (an offset cursor then repeats one). Every
          // original tenant never deleted must still be visited exactly once.
          const listed = await listAll(setup.directory, pageSize, async (pageIndex, seen) => {
            if (pageIndex % 2 === 1) {
              await setup.addTenant()
              return
            }
            const visited = seen.find((id) => created.includes(id) && !removed.has(id))
            if (visited !== undefined) {
              removed.add(visited)
              await setup.removeTenant(visited)
            }
          })
          assert.equal(new Set(listed).size, listed.length, 'no id is visited twice')
          const visited = new Set(listed.map((id) => id.toLowerCase()))
          for (const id of created)
            if (!removed.has(id))
              assert.ok(visited.has(id.toLowerCase()), `${id} existed throughout and was skipped`)
        }),
    },
  ]
}
