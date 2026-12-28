/**
 * The model catalog's lookup rules (RFC-0029 §6.3), on `AppModelCatalog` with a served map the
 * test controls. The end-to-end proof, with real routes and a real database (a served class's
 * global scope hides a row a generic class would show), is test/database/orm/model-catalog.test.ts.
 */
import { describe, expect, test } from 'vitest'
import { packageModel } from '../../src/database/index.ts'
import { AppModelCatalog, type ModelCatalogSource } from '../../src/foundation/model-catalog.ts'
import { Application, ModelCatalogToken, ServiceProvider } from '../../src/index.ts'
import { APP_KEY } from '../app/helpers.ts'
import { makeTempDir } from '../helpers/temp-dir.ts'

const Invoices = packageModel('invoices')
const OtherInvoices = packageModel('invoices')
const Notes = packageModel('notes')
const Tags = packageModel('tags')

function catalog(
  served: ReadonlyMap<object, unknown> = new Map(),
  options: { booted?: boolean } = {},
): { readonly catalog: AppModelCatalog; readonly warnings: string[]; builds: () => number } {
  const warnings: string[] = []
  let builds = 0
  const source: ModelCatalogSource = {
    served: async () => {
      builds++
      await new Promise((resolve) => setTimeout(resolve, 5))
      return served
    },
    assertBooted: () => {
      if (options.booted === false)
        throw Object.assign(new Error('not booted'), { code: 'not_booted' })
    },
    warn: (message) => warnings.push(message),
  }
  return { catalog: new AppModelCatalog(source), warnings, builds: () => builds }
}

describe('ModelCatalog.forTable', () => {
  test('a served model is found; a table nobody serves or registers is not', async () => {
    const { catalog: models } = catalog(
      new Map<object, unknown>([[Invoices, { view: () => true }]]),
    )
    expect((await models.forTable('invoices'))?.model).toBe(Invoices)
    expect(await models.forTable('payments')).toBeUndefined()
  })

  test('a registered model is found', async () => {
    const { catalog: models } = catalog()
    models.register(Notes)
    expect((await models.forTable('notes'))?.model).toBe(Notes)
  })

  test('two classes for one table answer undefined, with one warning naming both', async () => {
    const { catalog: models, warnings } = catalog(new Map<object, unknown>([[Invoices, {}]]))
    models.register(OtherInvoices)
    models.register(Tags)
    expect(await models.forTable('invoices')).toBeUndefined()
    expect(await models.forTable('invoices')).toBeUndefined()
    expect((await models.forTable('tags'))?.model).toBe(Tags)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('"invoices"')
    expect(warnings[0]).toContain('(table invoices) and ')
  })

  test('registering the class the API already serves is not ambiguous', async () => {
    const { catalog: models, warnings } = catalog(new Map<object, unknown>([[Invoices, {}]]))
    models.register(Invoices)
    expect((await models.forTable('invoices'))?.model).toBe(Invoices)
    expect(warnings).toEqual([])
  })

  test('a model the API serves to admins only (null policy) answers undefined', async () => {
    const { catalog: models } = catalog(new Map<object, unknown>([[Invoices, null]]))
    models.register(Invoices)
    expect(await models.forTable('invoices')).toBeUndefined()
  })

  test('served entries that are not ORM classes are skipped', async () => {
    const { catalog: models } = catalog(
      new Map<object, unknown>([[{ table: 'invoices', options: {} }, {}]]),
    )
    expect(await models.forTable('invoices')).toBeUndefined()
  })

  test('register() after freeze throws model_catalog_frozen; a non-class throws too', () => {
    const { catalog: models } = catalog()
    expect(() => models.register({ table: 'notes', options: {} })).toThrow(
      expect.objectContaining({ code: 'invalid_model_class' }),
    )
    models.freeze()
    expect(() => models.register(Notes)).toThrow(
      expect.objectContaining({ code: 'model_catalog_frozen' }),
    )
  })

  test('forTable() before boot throws', async () => {
    const { catalog: models } = catalog(new Map(), { booted: false })
    await expect(models.forTable('invoices')).rejects.toMatchObject({ code: 'not_booted' })
  })

  test('concurrent first calls share one build; a failed build is not kept', async () => {
    const counted = catalog(new Map<object, unknown>([[Invoices, {}]]))
    const answers = await Promise.all([
      counted.catalog.forTable('invoices'),
      counted.catalog.forTable('invoices'),
      counted.catalog.forTable('notes'),
    ])
    expect(answers.map((answer) => answer?.model)).toEqual([Invoices, Invoices, undefined])
    expect(counted.builds()).toBe(1)

    let calls = 0
    const flaky = new AppModelCatalog({
      served: async () => {
        calls++
        if (calls === 1) throw new Error('controller failed to build')
        return new Map<object, unknown>([[Invoices, {}]])
      },
      assertBooted: () => undefined,
      warn: () => undefined,
    })
    await expect(flaky.forTable('invoices')).rejects.toThrow('controller failed to build')
    expect((await flaky.forTable('invoices'))?.model).toBe(Invoices)
  })
})

describe('ModelCatalogToken on the Application', () => {
  test('bound before providers register; frozen once the kernel boots; lookups need boot', async () => {
    const seen: { registered?: boolean; frozen?: unknown } = {}
    class AppModels extends ServiceProvider {
      override register(app: Application): void {
        app.make(ModelCatalogToken).register(Notes)
        seen.registered = true
      }
      override boot(app: Application): void {
        try {
          app.make(ModelCatalogToken).register(Tags)
        } catch (error) {
          seen.frozen = error
        }
      }
    }
    const app = Application.configure({
      basePath: makeTempDir('sv-model-catalog-'),
      env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY },
    })
      .withProviders([AppModels])
      .create()
    await expect(app.make(ModelCatalogToken).forTable('notes')).rejects.toMatchObject({
      code: 'not_booted',
    })
    await app.boot()
    expect(seen.registered).toBe(true)
    expect(seen.frozen).toMatchObject({ code: 'model_catalog_frozen' })
    expect((await app.make(ModelCatalogToken).forTable('notes'))?.model).toBe(Notes)
    expect(await app.make(ModelCatalogToken).forTable('tags')).toBeUndefined()
    await app.shutdown()
  })
})
