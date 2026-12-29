/**
 * The model catalog: the app's model class for a table (RFC-0029 §6).
 *
 * **Why:** add-ons with polymorphic subjects (comments on "any record", tags, the activity log)
 * must load a record of a table they can't know at compile time, under the class the app itself
 * uses: its global scopes, accessors, connection and, above all, the policy the API serves it
 * under. Before this, comments asked the app to bind a resolver by hand, tags kept its own
 * `register()`, and activity-log fell back to a generic class that skipped all of that.
 *
 * **Where the answer comes from:**
 * - every model a `ResourceController` serves, read from the **same lazy map** the related-policy
 *   check uses (`#collectServedPolicies` in `application.ts`), so authorization and the catalog
 *   can't disagree;
 * - models the app registers for tables no route serves (`register()`, in a provider's
 *   `register()`).
 *
 * **The policy comes with the class:** each entry carries the policy the API serves the table
 * under, resolved exactly as the API resolves it (the controller's own `policy`, else
 * `app/policies`, else its `fallbackPolicy()`). A registered model no route serves gets its
 * `app/policies` policy, else one that allows nothing. Add-ons authorize with this policy only:
 * a policy found another way (a second discovery, a guess from the class name) may not be the
 * one the API enforces.
 *
 * **The policy is not a sign-in check.** The API's routes can require sign-in on top of the
 * policy (an `auth` middleware or route gate), and that requirement is not part of the entry. A
 * policy may allow a guest (`user` `null`). An add-on route that serves a table's records
 * decides itself whether guests may use it, and refuses them unless it means to be public.
 *
 * **Fail closed:** `forTable()` answers `undefined` when no class is known, when two different
 * classes claim the table (one warning names both; a served resource that isn't an ORM class
 * counts as a class too), or when the API serves the table to admins only (a route gate, or
 * controllers that disagree on the policy). An add-on must then refuse the table, never fall back
 * to a generic class. Entries are frozen and shared. `forTable()` before boot throws
 * `not_booted`; `register()` once the kernel booted throws `model_catalog_frozen`.
 *
 * @module
 */
import { DENY_ALL_POLICY, type Policy } from '../auth/gate.ts'
import { type Token, token } from '../core/index.ts'
import { ModelBase } from '../database/orm/model.ts'
import type { AnyModelClass } from '../database/orm/package-model.ts'
import { BootError } from './boot-error.ts'

/**
 * A model class as app code hands it to {@link ModelCatalog.register}: any class built with
 * `Model(…)` or `packageModel(…)`. Checked again at runtime (it must extend the ORM's base class).
 *
 * @example
 * const model: RegistrableModel = Invoice
 */
export interface RegistrableModel {
  /** The class name (`Invoice`): what `app/policies` discovery looks up. */
  readonly name: string
  readonly table: string
  readonly options: object
}

/**
 * One table's answer: the app's model class and the policy the API serves it under (frozen).
 *
 * @example
 * const { model, policy } = found
 */
export interface ModelCatalogEntry {
  /** The app's class for the table: its global scopes, accessors, events and connection apply. */
  readonly model: AnyModelClass
  /**
   * The policy to authorize every add-on action on the table with, and the only one: the
   * served controller's policy, else `app/policies`, else the controller's fallback. A
   * registered model no route serves gets its `app/policies` policy, else one that allows nothing.
   * It does not say whether the API's routes require sign-in: an add-on refuses guests itself
   * (unless it means to serve them), then calls the policy.
   */
  readonly policy: Policy<unknown>
}

/**
 * The app's model classes by table. Bound under {@link ModelCatalogToken} on the v2
 * `Application` (not on the v1 runtime).
 *
 * @example
 * if (user === null) throw new UnauthenticatedError() // the catalog never requires sign-in for you
 * const found = await app.make(ModelCatalogToken).forTable('invoices')
 * if (found === undefined) throw new NotFoundError() // refuse, never guess
 * const invoice = await found.model.query().find(subjectId)
 * await authorize(found.policy, 'view', user, invoice) // the API's policy, never another
 */
export interface ModelCatalog {
  /**
   * The app's model class for `table`, with the policy the API serves it under. `undefined` when
   * no class is known, when two classes claim the table, or when the API serves it to admins
   * only (a route gate, or controllers that disagree). Throws `not_booted` before boot.
   */
  forTable(table: string): Promise<ModelCatalogEntry | undefined>
  /**
   * Add a model no route serves. App code only, in a provider's `register()`: after the kernel
   * booted it throws `model_catalog_frozen`, so one check can't see one class and a later check
   * another. Add-ons only read the catalog (an add-on registering models another add-on reads
   * would be a connection the integration map forbids).
   */
  register(model: RegistrableModel): void
}

/**
 * The model catalog (integration map §3: the framework provides it; comments, tags and
 * activity-log read it). v2 `Application` only.
 *
 * @example
 * app.make(ModelCatalogToken).register(Invoice) // in one of the app's providers' register()
 */
export const ModelCatalogToken: Token<ModelCatalog> = token<ModelCatalog>(
  'strutvane.framework.modelCatalog',
)

/** What the catalog needs from the application. */
export interface ModelCatalogSource {
  /** The served-model → policy map (`null` = admins only); the related-policy check's promise. */
  readonly served: () => Promise<ReadonlyMap<object, unknown>>
  /** Throws `not_booted` before the kernel booted. */
  readonly assertBooted: () => void
  /** Where the one ambiguity warning goes. */
  readonly warn: (message: string) => void
  /** The `app/policies` policy of a registered model no route serves (`PolicyRegistry.discover`). */
  readonly discover: (model: RegistrableModel) => Promise<Policy<unknown> | undefined>
}

/** One table's answer. */
type Entry = ModelCatalogEntry | undefined

/**
 * The catalog the application binds. One build, on the first `forTable()`, shared by concurrent
 * callers; a failed build is not kept (the next call tries again).
 *
 * @example
 * const catalog = new AppModelCatalog({ served, assertBooted, warn })
 */
export class AppModelCatalog implements ModelCatalog {
  readonly #source: ModelCatalogSource
  readonly #registered = new Set<RegistrableModel>()
  #frozen = false
  #built: Promise<ReadonlyMap<string, Entry>> | undefined

  constructor(source: ModelCatalogSource) {
    this.#source = source
  }

  register(model: RegistrableModel): void {
    if (this.#frozen)
      throw new BootError(
        'model_catalog_frozen',
        `${describe(model)} was registered in the model catalog after the app booted.`,
        "Register models in a provider's register(): app.make(ModelCatalogToken).register(Model). Every lookup then sees the same classes.",
      )
    if (!isModelClass(model))
      throw new BootError(
        'invalid_model_class',
        `${describe(model)} is not a model class, so the model catalog can't hold it.`,
        "Register a class built with Model('table') or packageModel('table') (the class itself, not an instance).",
      )
    this.#registered.add(model)
  }

  /**
   * Close registration: the application calls this when the kernel boots, after every provider's
   * `register()` ran.
   */
  freeze(): void {
    this.#frozen = true
  }

  async forTable(table: string): Promise<Entry> {
    this.#source.assertBooted()
    this.#built ??= this.#build().catch((error: unknown) => {
      this.#built = undefined
      throw error
    })
    return (await this.#built).get(table)
  }

  async #build(): Promise<ReadonlyMap<string, Entry>> {
    const served = await this.#source.served()
    // Every class that claims a table: ORM classes, and served resources that aren't ORM classes
    // (a v1 model or a custom ResourceModel), which can't be handed out but still claim it.
    const classes = new Map<string, Set<object>>()
    const policies = new Map<object, Policy<unknown>>()
    const restricted = new Set<string>()
    const add = (table: string, model: object): void => {
      const known = classes.get(table)
      if (known === undefined) classes.set(table, new Set([model]))
      else known.add(model)
    }
    for (const [model, policy] of served) {
      const table = isModelClass(model) ? model.table : servedTable(model)
      // No readable table: it can't be looked up by table, so it can't be confused with one.
      if (table === undefined) continue
      add(table, model)
      if (policy === null) restricted.add(table)
      else policies.set(model, policy as Policy<unknown>)
    }
    for (const model of this.#registered) add(model.table, model)
    const entries = new Map<string, Entry>()
    for (const [table, models] of classes) {
      if (models.size > 1) {
        this.#source.warn(
          `The model catalog has ${[...models].map(describe).join(' and ')} for the table "${table}", so it answers neither: add-ons that look the table up (comments, tags, activity log) refuse it. Serve and register one class per table.`,
        )
        entries.set(table, undefined)
        continue
      }
      const [model] = models
      if (model === undefined || !isModelClass(model) || restricted.has(table)) {
        entries.set(table, undefined)
        continue
      }
      const policy = policies.get(model) ?? (await this.#source.discover(model)) ?? DENY_ALL_POLICY
      entries.set(table, Object.freeze({ model: asAnyModel(model), policy }))
    }
    return entries
  }
}

/** Whether `value` is a class built with `Model(…)` / `packageModel(…)`. */
function isModelClass(value: unknown): value is RegistrableModel {
  return typeof value === 'function' && value.prototype instanceof ModelBase
}

/**
 * The table of a served resource that isn't an ORM class (`metadata().table`), or `undefined`
 * when it has none it can tell (a broken `metadata()` claims nothing).
 */
function servedTable(model: object): string | undefined {
  try {
    const metadata: unknown = Reflect.get(model, 'metadata')
    if (typeof metadata !== 'function') return undefined
    const table: unknown = Reflect.get(Reflect.apply(metadata, model, []) ?? {}, 'table')
    return typeof table === 'string' && table !== '' ? table : undefined
  } catch {
    return undefined
  }
}

/**
 * The untyped view of a model class: the runtime object is the class itself, so its global scopes,
 * accessors, events and connection apply. Checked by {@link isModelClass} before it gets here.
 */
function asAnyModel(model: RegistrableModel): AnyModelClass {
  return model as unknown as AnyModelClass
}

function describe(model: unknown): string {
  const name = typeof model === 'function' && model.name !== '' ? model.name : 'A value'
  const table =
    typeof model === 'function' && typeof Reflect.get(model, 'table') === 'string'
      ? ` (table ${String(Reflect.get(model, 'table'))})`
      : ''
  return `${name}${table}`
}
