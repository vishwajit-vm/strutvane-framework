/**
 * `packageModel(table)` (RFC-0029 §10): the ORM's model class for a table a package owns, without
 * the app's `TableRegistry` types.
 *
 * Compile time (this project is type-checked by orm-types.test.ts): any column name compiles,
 * rows are read-only records of unknown values, and `Model('x')` for an unregistered table still
 * fails. Run time, on every engine: everything the ORM enforces still applies. The tenant guard
 * refuses a query on a tenant table with no tenant, a tenant sees only its own rows, and grouped
 * `aggregate()` works and is scoped like `get()`.
 */
import { describe, expect, expectTypeOf, test } from 'vitest'
import {
  type AnyModelClass,
  count,
  Model,
  type PackageModelInstance,
  type PackageRow,
  packageModel,
  runWithTenant,
  TenantRequiredError,
} from '../../../src/database/index.ts'
import { Project } from './fixtures/app/models/project.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

/** Compile-time checks: never called, only compiled. */
function types(): void {
  const Anything = packageModel('no_such_table_in_the_app')
  expectTypeOf(Anything).toEqualTypeOf<AnyModelClass>()
  // Any column name compiles: the package's own tests check its columns.
  Anything.query().where('anything', 1).orderBy('whatever', 'desc').whereIn('x', [1, 2])
  expectTypeOf(Anything.query().get()).resolves.toEqualTypeOf<PackageModelInstance[]>()
  expectTypeOf<PackageModelInstance>().toExtend<Readonly<Record<string, unknown>>>()
  expectTypeOf(Anything.query().aggregate({ values: { n: count() } })).resolves.toEqualTypeOf<
    readonly PackageRow[]
  >()
  expectTypeOf<PackageRow>().toEqualTypeOf<Readonly<Record<string, unknown>>>()
  const row = {} as PackageModelInstance
  // @ts-expect-error: rows are read-only
  row['name'] = 'x'
  // @ts-expect-error: values are unknown until the package validates them
  const name: string = row['name']
  void name
  // @ts-expect-error: the app's typed Model() still refuses a table the app doesn't have
  Model('no_such_table_in_the_app')
  // @ts-expect-error: options are the untyped subset; unknown options don't compile
  packageModel('reactions', { fillable: ['emoji'], scopes: {} })
}
void types

function suite(engine: Engine): void {
  useEngine(engine)
  const Projects = packageModel('projects', { fillable: ['name', 'budget'] })
  const Posts = packageModel('posts')

  test('the tenant guard refuses a packageModel query on a tenant table without a tenant', async () => {
    await expect(Projects.query().get()).rejects.toBeInstanceOf(TenantRequiredError)
    await expect(Projects.query().count()).rejects.toBeInstanceOf(TenantRequiredError)
    await expect(Projects.query().aggregate({ values: { n: count() } })).rejects.toBeInstanceOf(
      TenantRequiredError,
    )
    await expect(Projects.create({ name: 'Orphan' })).rejects.toBeInstanceOf(TenantRequiredError)
  })

  test('a tenant sees only its own rows, through every read path', async () => {
    await runWithTenant(A, () => Project.create({ name: 'Apollo', budget: '100.00' }))
    const secret = await runWithTenant(B, () =>
      Project.create({ name: 'Borealis secret', budget: '999.00' }),
    )
    await runWithTenant(A, async () => {
      const rows = await Projects.query().get()
      expect(rows.map((r) => r['name'])).toEqual(['Apollo'])
      expect(await Projects.find(secret.id)).toBeUndefined()
      expect(await Projects.query().where('name', 'Borealis secret').count()).toBe(0)
      expect(await Projects.query().aggregate({ values: { n: count() } })).toEqual([{ n: 1 }])
      const created = await Projects.create({ name: 'Ares' })
      expect(created['tenant_id']).toBe(A)
    })
  })

  test('aggregate() groups and counts on a global table, like get()', async () => {
    const author = await makeUser('Ada')
    await makePost(author, 'One')
    await makePost(author, 'Two')
    await makePost(author, 'Three', 'published')
    const rows = await Posts.query().aggregate({
      by: { status: 'status' },
      values: { n: count() },
    })
    expect(rows).toEqual([
      { status: 'draft', n: 2 },
      { status: 'published', n: 1 },
    ])
    expect(await Posts.query().where('status', 'draft').count()).toBe(2)
  })
}

describe.each(engines)('packageModel on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
