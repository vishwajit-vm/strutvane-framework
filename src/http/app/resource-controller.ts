/**
 * Controllers: a plain `Controller` base (Laravel's empty `App\Http\Controllers\Controller`), and
 * `ResourceController`, which gives a model the five API actions with:
 *
 * - **index:** the model's own list query (search, sort, filters, pagination, every name checked
 *   against its allow-lists), behind the policy's `viewAny`, with the policy's **list scope**
 *   (`viewScope`, the SQL form of `view`) and `indexConstraints` ANDed in, and every row checked
 *   against `view` once more: a list never shows a row `view` refuses;
 * - **show / update / destroy:** the route-bound record, behind `view` / `update` / `delete`;
 *   a record the user may not `view` answers exactly like a missing one (404, `visible()`);
 * - **store / update:** form-request validation (yours, or derived from the metadata), unknown
 *   fields refused, mass assignment only through the model's `fillable`, every foreign key the
 *   client sends must name a row the caller may `view`, unique checks with a friendly 422, and a
 *   409 when a race still hits the unique index. The write and a re-read of the row through
 *   `view` (and `update`, after an update) share one transaction: a row the write moved out of
 *   the caller's reach is rolled back with a 403;
 * - **package write checks:** every store and update runs the `resource.beforeWrite` hook handlers
 *   (integration map §4, e.g. `@strutvane/auth`'s field-level write rules) before anything is
 *   written; a refusal stores nothing (`runBeforeWrite`);
 * - **field-level read rules:** the policy's `readableFields(user)` limits what lists, single
 *   records and included relations return, and what may be filtered, sorted or searched;
 * - **deny by default:** the policy is the controller's `policy`, else the registered or
 *   discovered one (`app/policies/post.policy.ts`); a missing method denies.
 *
 * It is a normal class you own and override, not a black box: every step is a protected method.
 * It talks to the ORM only through the {@link ResourceModel} contract.
 *
 * @module
 */

import {
  allows,
  authorize,
  DENY_ALL_POLICY,
  hasAdminRole,
  listScope,
  needsViewScope,
  type Policy,
  PolicyDenial,
  readableFieldsFor,
  unscopedViewMessage,
} from '../../auth/gate.ts'
import { PolicyRegistryToken } from '../../auth/policies.ts'
import type { IssueInput } from '../../core/errors/errors.ts'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  StrutvaneError,
  ValidationError,
} from '../../core/errors/errors.ts'
import { camelCase } from '../../core/inflection.ts'
import { resourceTypeOf } from '../../core/resource-type.ts'
import { HooksToken, LoggerToken } from '../../core/tokens.ts'
import { ormConfig } from '../../database/orm/config.ts'
import { ReferenceViolationError } from '../../database/orm/constraint-errors.ts'
import { MAX_PAGE_DEPTH, maxListPageSize } from '../../database/orm/resource.ts'
import { tableState } from '../../database/schema/registry.ts'
import { BootError } from '../../foundation/boot-error.ts'
import { currentApplication } from '../../foundation/current.ts'
import type { AuthUser } from '../../foundation/registry.ts'
import { UrlGeneratorToken } from '../../routing/url.ts'
import type { FormRequest } from '../../validation/form-request.ts'
import { MetadataRequest } from '../../validation/from-metadata.ts'
import { uniqueCombinationIssue } from '../errors.ts'
import { actorOwnedColumns, ownerValue } from './actor-owner.ts'
import { adminOnlyWithHint } from './admin-only-hint.ts'
import type { HttpContext } from './context.ts'
import { generatedResourcesAccess } from './generated-resources.ts'
import { mayOnSomeRows } from './manifest-relations.ts'
import {
  bulkForbidden,
  type ExportBatch,
  exportStream,
  isKeyValue,
  isRefusal,
  itemIssues,
  narrowQuery,
  readBatch,
} from './resource-extras-support.ts'
import type {
  Constraint,
  CountAccess,
  FieldCast,
  IncludeAccess,
  ResourceMetadata,
  ResourceModel,
  ResourceReadAccess,
  ResourceRecord,
  ResourceReference,
} from './resource-model.ts'
import { roleMapPolicy } from './role-map-policy.ts'
import { ServedPoliciesToken } from './served-policies.ts'

/**
 * Laravel's base controller: empty on purpose. Extend it so every controller has one place to add
 * shared helpers later.
 *
 * @example
 * export class HomeController extends Controller {
 *   index(ctx: HttpContext): Response { return ctx.html('<div id="root"></div>') }
 * }
 */
export abstract class Controller {}

/**
 * The record type a resource model serves.
 *
 * @example
 * type R = RecordOf<typeof Post> // Post
 */
export type RecordOf<TModel> = TModel extends ResourceModel<infer TRecord> ? TRecord : never

/** A policy that denies everything: what a resource without any policy gets. */
const DENY_ALL: Policy<unknown> = DENY_ALL_POLICY

/** What `GET /posts/options` accepts besides `filter[…]` (RFC-0046 §4.1). */
const OPTIONS_PARAMETERS: ReadonlySet<string> = new Set([
  'search',
  'sort',
  'page[number]',
  'page[size]',
])
/** What `GET /posts/count` accepts besides `filter[…]` (RFC-0046 §4.2). */
const COUNT_PARAMETERS: ReadonlySet<string> = new Set(['search'])
/** What `GET /posts/export` accepts besides `filter[…]` (RFC-0046 §4.3). */
const EXPORT_PARAMETERS: ReadonlySet<string> = new Set(['format', 'search', 'sort', 'fields'])
/** Rows per export batch: one page of the list API. */
const EXPORT_BATCH = 100
/** A client that doesn't read the export for this long is cut off (RFC-0046 §4.3). */
const EXPORT_IDLE_MS = 30_000
/** Casts whose plain-number values are written to CSV as numbers, not neutralised. */
const NUMERIC_CASTS: ReadonlySet<FieldCast> = new Set(['integer', 'number', 'decimal'])

/**
 * Unique values seen so far in one batch, so two items that would collide with each other are
 * reported (`unique` on the later item) before anything is written: each item's own check only
 * sees what the table already holds.
 */
class BatchUniques {
  readonly #unique: readonly string[]
  readonly #seen = new Map<string, Set<string>>()

  constructor(meta: ResourceMetadata) {
    this.#unique = meta.fields.filter((field) => field.unique).map((field) => field.name)
  }

  check(
    values: Readonly<Record<string, unknown>>,
    prefix: readonly (string | number)[],
  ): IssueInput[] {
    const issues: IssueInput[] = []
    for (const name of this.#unique) {
      const value = values[name]
      if (typeof value !== 'string' && typeof value !== 'number') continue
      const seen = this.#seen.get(name) ?? new Set<string>()
      this.#seen.set(name, seen)
      const key = String(value)
      if (seen.has(key)) issues.push({ path: [...prefix, name], code: 'unique' })
      seen.add(key)
    }
    return issues
  }
}

/** A table name made safe for a `Content-Disposition` file name. */
function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_') || 'export'
}

/** "Any of nothing": a constraint no row meets (a list scope of `'none'`). */
const NO_ROWS: Constraint = Object.freeze({ anyOf: Object.freeze([]) })

/**
 * Admins may do everything, everyone else nothing (blueprint §5). Admin means `hasAdminRole()`:
 * `roles` includes `admin`. Generated resources now use {@link generatedPolicy}, which is
 * exactly this unless `config/auth.ts` opts in to the role map (`generatedResources: 'role-map'`).
 *
 * @example
 * await allows(ADMIN_ONLY, 'delete', user, post) // true only for an admin
 */
export const ADMIN_ONLY: Policy<unknown> = Object.freeze({
  before: (user: AuthUser | null): boolean => hasAdminRole(user),
})

/** One role-map policy per table, so the same model always resolves to the same object. */
const roleMapPolicies = new Map<string, Policy<unknown>>()

/**
 * The policy of a generated resource without `app/policies/<model>.policy.ts`. By default
 * {@link ADMIN_ONLY}, as in every release before 0.5.6. With `generatedResources: 'role-map'` in
 * `config/auth.ts` (opt in; `generated-resources.ts`), the role map of the bound
 * PermissionProvider decides, admins always (acceptance B-02; `role-map-policy.ts`); without a
 * provider that is admins only again. Read from the current app on every call.
 *
 * @example
 * await allows(generatedPolicy(Project), 'create', teamOwner) // true only with the opt-in and owner: ['*']
 */
export function generatedPolicy(model: ResourceModel<ResourceRecord>): Policy<unknown> {
  const table = model.metadata().table
  if (generatedResourcesAccess() !== 'role-map') {
    // Decides exactly like ADMIN_ONLY, and also logs once per app why a signed-in non-admin
    // (a team owner, say) was refused and how to let them in (acceptance #126,
    // `admin-only-hint.ts`). One object per table, like the role-map policies.
    let policy = adminOnlyPolicies.get(table)
    if (policy === undefined) {
      policy = adminOnlyWithHint({ name: model.name, table })
      adminOnlyPolicies.set(table, policy)
    }
    return policy
  }
  let policy = roleMapPolicies.get(table)
  if (policy === undefined) {
    policy = roleMapPolicy(table)
    roleMapPolicies.set(table, policy)
  }
  return policy
}

/** The explicit `?include=` names a request may give (the model refuses more, 422). */
const MAX_EXPLICIT_INCLUDES = 5

/** `a, b,a` → `['a', 'b']`: a comma-separated query parameter, trimmed and without repeats. */
function listParameter(raw: string | null): string[] {
  if (raw === null || raw === '') return []
  return [...new Set(raw.split(',').map((part) => part.trim()))]
}

/** One admins-only policy per table, with its once-per-app log hint (#126). */
const adminOnlyPolicies = new Map<string, Policy<unknown>>()

/**
 * The policy that guards a *related* model (an include, a referenced row, a pivot's parent):
 * the one its own API is served under, resolved like boot resolves it (`served-policies.ts`).
 * A model no route serves uses `app/policies`, else admins only; a model served under differing
 * policies, or behind a route gate (`can:…`, a role-style alias), admins only: related checks
 * consult the policy, so a rule that lives in route middleware can't be replayed here. Never
 * looser than the related model's own API (review H-1).
 */
async function relatedPolicy(model: ResourceModel<ResourceRecord>): Promise<Policy<unknown>> {
  const container = currentApplication('ResourceController').container
  const served = container.has(ServedPoliciesToken)
    ? await container.make(ServedPoliciesToken).policyFor(model)
    : undefined
  if (served !== undefined) return served ?? ADMIN_ONLY
  return (await container.make(PolicyRegistryToken).discover(model)) ?? ADMIN_ONLY
}

/**
 * The policy the related query forms of RFC-0046 §5 (related list routes, nested and `*`
 * includes, counts) use for a related model: its {@link relatedPolicy} when the model's own API
 * lists it under that policy alone, else admins only. A model no route lists (`except: ['index']`,
 * no route, `static readonly api = false`), or whose controller narrows its lists
 * (`indexConstraints()`) or turns `relatedQueries` off, can't be listed through another resource
 * more widely than through its own API (security review of RFC-0046 part 2). Plain one-level
 * includes keep {@link relatedPolicy}.
 */
async function relatedListPolicy(model: ResourceModel<ResourceRecord>): Promise<Policy<unknown>> {
  const container = currentApplication('ResourceController').container
  const listed = container.has(ServedPoliciesToken)
    ? await container.make(ServedPoliciesToken).listedAlike?.(model.metadata().table)
    : undefined
  return listed === true ? relatedPolicy(model) : ADMIN_ONLY
}

/**
 * `resource.beforeWrite` (integration map §4): the last check before a create or update reaches
 * the database. `@strutvane/auth` registers `auth.fieldWrite` here to refuse (403) a write that
 * sends a field the actor may not write. Until framework#44 only the v1 runtime ran it, so on a
 * v2 app those rules silently refused nothing.
 *
 * It runs after the policy allowed the action (for an update, after the row was found and
 * `update` allowed it) and validation, and before reference checks, `prepareForStore` /
 * `prepareForUpdate` and any write, so a refused write leaves nothing behind. The payload is the
 * v1 one: `resource` (the model name), `type` (its permission prefix, `InvoiceLine` →
 * `invoiceLine`), `action`, `actor`, `tenantId`, and `input`, a frozen copy of the validated
 * fields the client sent (never what server code adds later). Handlers run in registration order
 * and can refuse but not change the write. Fail closed: a handler's error is never swallowed. A
 * Strutvane error (auth's `ForbiddenError`) becomes that problem, anything else a 500, and no
 * later handler runs, so a refusal can't be overruled (deny wins).
 *
 * Module-private on purpose: a subclass overriding a protected step must not be able to skip it.
 */
async function runBeforeWrite(
  model: ResourceModel<ResourceRecord>,
  action: 'create' | 'update',
  input: Readonly<Record<string, unknown>>,
  ctx: HttpContext,
): Promise<void> {
  const hooks = currentApplication('ResourceController').container.make(HooksToken)
  const metadata = model.metadata()
  await hooks.run('resource.beforeWrite', {
    resource: metadata.model,
    // The permission resource name, from the table like the catalog and role maps (not the class
    // name), so a model with a custom `table` is named the same everywhere.
    type: resourceTypeOf(metadata.table),
    action,
    actor: ctx.user,
    tenantId: ctx.tenant?.id,
    input: Object.freeze({ ...input }),
  })
}

/**
 * The base for CRUD controllers. Set `model`; set `policy` or let it be discovered; optionally
 * `storeRequest`, `updateRequest`, `indexConstraints()` and `prepareForStore()`.
 *
 * @example
 * export class PostController extends ResourceController<typeof Post> {
 *   protected readonly model = Post
 * }
 * // routes/api.ts: Route.apiResource('posts', PostController)
 */
export abstract class ResourceController<
  TModel extends ResourceModel<ResourceRecord>,
> extends Controller {
  /** The model class this controller serves. */
  protected abstract readonly model: TModel
  /** The policy that guards every action; when unset, the registered or discovered one. */
  protected readonly policy: Policy<RecordOf<TModel>> | undefined = undefined
  /** Validation for `store`; derived from the metadata when not set. */
  protected readonly storeRequest: FormRequest<object> | undefined = undefined
  /** Validation for `update`; derived from the metadata when not set. */
  protected readonly updateRequest: FormRequest<object> | undefined = undefined
  /**
   * RFC-0046 §5.1, §5.2, §5.4: `?include=*`, nested `?include=orders.items` and `?withCount=`.
   * On by default (each is still governed by the related policies and caps); `false` answers
   * them 422 as not allowed, leaving plain one-level includes as they are.
   */
  protected readonly relatedQueries: boolean = true

  /**
   * `GET /posts`: one page of the records this user may see.
   *
   * @example
   * // GET /api/posts?search=hello&sort=-created_at&filter[status]=published
   */
  async index(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    await authorize(policy, 'viewAny', ctx.user)
    const access = await this.readAccess(ctx, policy)
    const constraints = [
      ...(await this.scopeConstraints(policy, ctx.user)),
      ...(await this.indexConstraints(ctx)),
    ]
    const page = await this.model.paginate(ctx.query, constraints, access)
    // The scope is `view` in SQL; `view` itself still has the last word on every row.
    const data: RecordOf<TModel>[] = []
    for (const record of page.data as readonly RecordOf<TModel>[])
      if (await allows(policy, 'view', ctx.user, record)) data.push(record)
    // A row dropped here means viewScope and view disagree: a total would count rows the caller
    // can't see, so it is left out rather than reported.
    const meta = data.length === page.data.length ? page.meta : withoutTotals(page.meta)
    return ctx.json({ data, meta })
  }

  /**
   * `GET /posts/{post}`: the bound record, if the policy's `view` allows it.
   *
   * @example
   * // GET /api/posts/hello-world
   */
  async show(ctx: HttpContext): Promise<Response> {
    const record = await this.visible(ctx)
    await this.present(ctx, record)
    return ctx.json({ data: record }, 200, this.truncatedHeader(ctx))
  }

  /**
   * `GET /customers/{customer}/orders` (RFC-0046 §5.3): one page of the rows a `hasMany` or
   * `belongsToMany` relation links to the bound record, registered with
   * `Route.apiResource(..., { relations: ['orders'] })`. The parent must be one this user may
   * `view` (404 otherwise, as `show`); the rows follow the related model's own policy (`viewAny`
   * or 403, its list scope, its `view` per row, its readable fields, its includes and counts), and
   * the related index's query parameters apply.
   *
   * @example
   * // GET /api/customers/7/orders?sort=-created_at&page[size]=20
   */
  async related(ctx: HttpContext): Promise<Response> {
    const parent = await this.visible(ctx)
    const relation = ctx.route?.relation
    const related = relation === undefined ? undefined : this.toManyRelation(relation)
    if (relation === undefined || related === undefined || this.model.paginateRelated === undefined)
      throw new NotFoundError(this.label())
    const policy = await relatedListPolicy(related)
    await authorize(policy, 'viewAny', ctx.user)
    const access = await this.accessFor(ctx, related, policy)
    const constraints = await this.scopeConstraints(policy, ctx.user)
    const page = await this.model.paginateRelated(parent, relation, ctx.query, constraints, access)
    const data: ResourceRecord[] = []
    for (const record of page.data)
      if (await allows(policy, 'view', ctx.user, record)) data.push(record)
    const meta = data.length === page.data.length ? page.meta : withoutTotals(page.meta)
    return ctx.json({ data, meta })
  }

  /**
   * Whether this controller lists its model under the policy alone (RFC-0046 §5): it doesn't
   * narrow lists with `indexConstraints()` and keeps `relatedQueries` on. Related queries from
   * other resources reach this model with its policy only when every controller serving it says
   * yes; otherwise admins only, since they can't replay this controller's own narrowing.
   *
   * @example
   * controller.listsUnderPolicyAlone() // false when indexConstraints() is overridden
   */
  listsUnderPolicyAlone(): boolean {
    return (
      this.relatedQueries && this.indexConstraints === ResourceController.prototype.indexConstraints
    )
  }

  /** The related model of an allow-listed `hasMany` / `belongsToMany` relation, else `undefined`. */
  private toManyRelation(relation: string): ResourceModel<ResourceRecord> | undefined {
    const kind = this.model.metadata().relations?.find((entry) => entry.name === relation)?.kind
    if (kind !== 'hasMany' && kind !== 'belongsToMany') return undefined
    return this.model.includable?.(relation)
  }

  /**
   * `POST /posts`: validate, check uniques, create, and answer 201 with a `Location` header.
   *
   * @example
   * // POST /api/posts {"title": "Hello"}
   */
  async store(ctx: HttpContext): Promise<Response> {
    await authorize(await this.resolvedPolicy(), 'create', ctx.user)
    const request = this.storeRequest ?? this.defaultRequest('create')
    const input = this.massAssignable(await request.validate(ctx))
    await runBeforeWrite(this.model, 'create', input, ctx)
    await this.assertReferencesVisible(input, ctx)
    const values = await this.prepareForStore({ ...input }, ctx)
    await this.assertPivotParentsUpdatable(ctx, [values])
    await this.assertLinkIsNew(values, undefined)
    await this.assertUnique(values, undefined)
    const record = await this.model.transaction(async () => {
      const created = (await this.withConflictHandling(() =>
        this.model.createFromValidated(values),
      )) as RecordOf<TModel>
      // `view` only: a policy may allow creating rows it never lets anyone change.
      await this.assertStillReachable(ctx, created, ['view'])
      return created
    })
    await this.present(ctx, record, false)
    return ctx.json({ data: record }, 201, this.locationHeader(ctx, record))
  }

  /**
   * `PUT/PATCH /posts/{post}`: validate (every field optional), check uniques, save.
   *
   * @example
   * // PATCH /api/posts/hello-world {"status": "published"}
   */
  async update(ctx: HttpContext): Promise<Response> {
    const record = await this.visible(ctx)
    await authorize(await this.resolvedPolicy(), 'update', ctx.user, record)
    const request = this.updateRequest ?? this.defaultRequest('update')
    const input = this.massAssignable(await request.validate(ctx))
    await runBeforeWrite(this.model, 'update', input, ctx)
    await this.assertReferencesVisible(input, ctx)
    const values = await this.prepareForUpdate({ ...input }, record, ctx)
    // A moved link changes the parents before and after: both need `update` (RFC-0009 §5).
    await this.assertPivotParentsUpdatable(ctx, [this.pivotKeysOf(record), values])
    await this.assertLinkIsNew(values, record)
    await this.assertUnique(values, record)
    await this.model.transaction(async () => {
      await this.withConflictHandling(() => record.updateFromValidated(values))
      await this.assertStillReachable(ctx, record, ['view', 'update'])
    })
    await this.present(ctx, record)
    return ctx.json({ data: record }, 200, this.truncatedHeader(ctx))
  }

  /**
   * `DELETE /posts/{post}`: delete (softly when the table has `deleted_at`), then 204.
   *
   * @example
   * // DELETE /api/posts/hello-world
   */
  async destroy(ctx: HttpContext): Promise<Response> {
    const record = await this.visible(ctx)
    await authorize(await this.resolvedPolicy(), 'delete', ctx.user, record)
    await this.assertPivotParentsUpdatable(ctx, [this.pivotKeysOf(record)])
    try {
      await record.delete()
    } catch (error) {
      // 409 in this resource's own label ("This customer is still referenced…", H-03), so a
      // label set in the metadata is used too; the generic mapping only knows the table.
      if (error instanceof ReferenceViolationError && error.kind === 'in_use')
        throw new ConflictError('record_in_use', { resource: this.label() }, { cause: error })
      throw error
    }
    return ctx.noContent()
  }

  /**
   * `POST /posts/{post}/restore`: bring a soft-deleted record back, if the policy's `view` and
   * `restore` allow it. The route binds with trashed rows (`.withTrashed()`, which the generated
   * resource routes set); on a table without soft deletes there is nothing to restore (404).
   *
   * @example
   * // routes: Route.post('/posts/{post}/restore', [PostController, 'restore']).withTrashed()
   */
  async restore(ctx: HttpContext): Promise<Response> {
    const record = await this.visible(ctx)
    await authorize(await this.resolvedPolicy(), 'restore', ctx.user, record)
    if (this.model.metadata().softDeletes !== true || typeof record.restore !== 'function')
      throw new NotFoundError(this.label())
    await this.withConflictHandling(async () => {
      await record.restore?.()
    })
    await this.present(ctx, record)
    return ctx.json({ data: record }, 200, this.truncatedHeader(ctx))
  }

  // RFC-0046: the resource extras. Each is registered only when the app asks (`extras` on the
  // resource route, written by `migrate` with `resourceExtras: true` in config/api.ts), and each
  // reuses the single-row steps above, so a subclass's protected overrides apply to them too.

  /**
   * `GET /posts/options`: `{ id, title }` pages for a picker (RFC-0046 §4.1). The same rules as
   * `index` (`viewAny`, list scope, `indexConstraints`, `view` per row); `title` is the title
   * field only when the caller may read it, else the id, so a picker never shows an unreadable
   * field.
   *
   * @example
   * // GET /api/customers/options?search=acme
   */
  async options(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    await authorize(policy, 'viewAny', ctx.user)
    const query = narrowQuery(ctx.query, OPTIONS_PARAMETERS, true)
    const max = Math.min(ormConfig().maxOptionsPerPage, maxListPageSize())
    const size = query.get('page[size]')
    if (size !== null && !(/^\d{1,4}$/.test(size) && Number(size) >= 1 && Number(size) <= max))
      throw new ValidationError([
        { path: ['query', 'page', 'size'], code: 'invalid_page_size', params: { max } },
      ])
    if (size === null) query.set('page[size]', String(max))
    const meta = this.model.metadata()
    const title = this.optionsTitle(await readableFieldsFor(policy, ctx.user))
    if (!query.has('sort')) {
      const sortable = meta.fields.find((field) => field.name === title)?.sortable === true
      query.set('sort', title !== undefined && sortable ? title : meta.primaryKey)
    }
    const access: ResourceReadAccess = {
      readable: [meta.primaryKey, ...(title === undefined ? [] : [title])],
      includes: new Map(),
    }
    const page = await this.model.paginate(
      query,
      [...(await this.scopeConstraints(policy, ctx.user)), ...(await this.indexConstraints(ctx))],
      access,
    )
    const data: { id: unknown; title: string }[] = []
    for (const record of page.data as readonly RecordOf<TModel>[]) {
      if (!(await allows(policy, 'view', ctx.user, record))) continue
      const id = record.routeKey(meta.primaryKey)
      const shown = title === undefined ? undefined : record.routeKey(title)
      data.push({ id, title: shown === null || shown === undefined ? String(id) : String(shown) })
    }
    return ctx.json({ data, meta: withoutTotals(page.meta) })
  }

  /**
   * `GET /posts/count`: how many rows `index` would list for these filters and this search
   * (RFC-0046 §4.2). Like `page[total]`, it trusts the policy's `viewScope` to say what `view`
   * says (boot refuses a `view` without one).
   *
   * @example
   * // GET /api/orders/count?filter[status]=open → { "data": { "count": 12 } }
   */
  async count(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    await authorize(policy, 'viewAny', ctx.user)
    return ctx.json({ data: { count: await this.countRows(ctx, policy, ctx.query) } })
  }

  /**
   * `GET /posts/export?format=csv|json`: every row `index` would list, streamed (RFC-0046 §4.3).
   * Needs `viewAny` and the policy's `export`; only readable fields; CSV cells are neutralised
   * against formula injection; more than {@link exportLimit} rows is a 422 before the first byte.
   *
   * @example
   * // GET /api/orders/export?format=csv&filter[status]=open
   */
  async export(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    await authorize(policy, 'viewAny', ctx.user)
    await authorize(policy, 'export', ctx.user)
    const query = narrowQuery(ctx.query, EXPORT_PARAMETERS, true)
    const format = query.get('format') ?? 'csv'
    if (format !== 'csv' && format !== 'json')
      throw new ValidationError([{ path: ['query', 'format'], code: 'invalid_export_format' }])
    query.delete('format')
    const max = this.exportLimit()
    const counted = new URLSearchParams(query)
    counted.delete('sort')
    counted.delete('fields')
    const rows = await this.countRows(ctx, policy, counted)
    if (rows > max) throw new StrutvaneError('export_too_large', { status: 422, params: { max } })
    const meta = this.model.metadata()
    const readable = await readableFieldsFor(policy, ctx.user)
    const access: ResourceReadAccess = { readable, includes: new Map() }
    const requested = query.get('fields')
    const columns =
      requested !== null && requested.trim() !== ''
        ? requested.split(',').map((name) => name.trim())
        : meta.fields
            .filter(
              (field) => !field.hidden && (readable === undefined || readable.includes(field.name)),
            )
            .map((field) => field.name)
    const numeric = columns.map((name) =>
      NUMERIC_CASTS.has(meta.fields.find((field) => field.name === name)?.cast ?? 'string'),
    )
    const constraints = [
      ...(await this.scopeConstraints(policy, ctx.user)),
      ...(await this.indexConstraints(ctx)),
    ]
    const size = Math.min(EXPORT_BATCH, maxListPageSize())
    const user = ctx.user
    // Checked here, before the first byte: the same page call every batch makes, so a bad
    // `fields` or `sort` is a clean 422 instead of an aborted download.
    const first = await this.exportPage(query, constraints, access, size, 1, policy, user)
    const container = currentApplication('ResourceController.export()').container
    const config = ormConfig()
    const body = exportStream({
      format,
      columns,
      numeric,
      page: (number) =>
        number === 1
          ? Promise.resolve(first)
          : this.exportPage(query, constraints, access, size, number, policy, user),
      maxRows: max,
      totalTimeoutMs: config.exportTimeoutSeconds * 1000,
      idleTimeoutMs: EXPORT_IDLE_MS,
      logger: container.make(LoggerToken),
      resource: meta.table,
    })
    const day = new Date().toISOString().slice(0, 10)
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
        'content-disposition': `attachment; filename="${safeFileName(meta.table)}-${day}.${format}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  /**
   * `POST /posts/bulk` `{ "data": [ … ] }`: create every item or none (RFC-0046 §4.4). Each item
   * goes through what `store` does; issues name the item (`["data", 2, "email"]`); a refused item
   * is a 403 `bulk_forbidden` naming it.
   *
   * @example
   * // POST /api/orders/bulk {"data": [{"number": "A-1"}, {"number": "A-2"}]}
   */
  async bulkStore(ctx: HttpContext): Promise<Response> {
    await authorize(await this.resolvedPolicy(), 'create', ctx.user)
    const items = readBatch(await ctx.body(), 'data', this.bulkLimit())
    const request = this.storeRequest ?? this.defaultRequest('create')
    const issues: IssueInput[] = []
    const seen = new BatchUniques(this.model.metadata())
    const prepared: Record<string, unknown>[] = []
    for (const [index, item] of items.entries()) {
      try {
        const itemCtx = ctx.forBody(item)
        const input = this.massAssignable(await request.validate(itemCtx))
        await runBeforeWrite(this.model, 'create', input, itemCtx)
        await this.assertReferencesVisible(input, ctx)
        const values = await this.prepareForStore({ ...input }, ctx)
        await this.assertPivotParentsUpdatable(ctx, [values])
        await this.assertLinkIsNew(values, undefined)
        await this.assertUnique(values, undefined)
        issues.push(...seen.check(values, ['data', index]))
        prepared.push(values)
      } catch (error) {
        if (isRefusal(error)) throw bulkForbidden(index, error)
        if (!(error instanceof ValidationError)) throw error
        issues.push(...itemIssues(error, ['data', index]))
      }
    }
    if (issues.length > 0) throw new ValidationError(issues)
    const records = await this.inBatch(async (at) => {
      const created: RecordOf<TModel>[] = []
      for (const [index, values] of prepared.entries()) {
        at(index)
        const record = (await this.withConflictHandling(() =>
          this.model.createFromValidated(values),
        )) as RecordOf<TModel>
        await this.assertStillReachable(ctx, record, ['view'])
        created.push(record)
      }
      return created
    })
    for (const record of records) await this.present(ctx, record, false)
    return ctx.json({ data: records }, 201)
  }

  /**
   * `PATCH /posts/bulk` `{ "data": [ { "id": 12, … }, … ] }`: update every item or none
   * (RFC-0046 §4.4). `id` is the primary key value; the other keys are validated like a single
   * `PATCH`. A missing or hidden row is `not_found` on its `id`, the same id twice `duplicate_item`.
   *
   * @example
   * // PATCH /api/orders/bulk {"data": [{"id": 12, "status": "shipped"}]}
   */
  async bulkUpdate(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    const items = readBatch(await ctx.body(), 'data', this.bulkLimit())
    const request = this.updateRequest ?? this.defaultRequest('update')
    const issues: IssueInput[] = []
    const ids = new Set<string>()
    const seen = new BatchUniques(this.model.metadata())
    const prepared: {
      readonly record: RecordOf<TModel>
      readonly values: Record<string, unknown>
    }[] = []
    for (const [index, item] of items.entries()) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        issues.push({ path: ['data', index], code: 'invalid_body' })
        continue
      }
      const { id, ...fields } = item as Readonly<Record<string, unknown>>
      const found = await this.batchRecord(ctx, policy, id, ids, ['data', index, 'id'], false)
      if ('issue' in found) {
        issues.push(found.issue)
        continue
      }
      try {
        await authorize(policy, 'update', ctx.user, found.record)
        const itemCtx = ctx.forBody(fields)
        const input = this.massAssignable(await request.validate(itemCtx))
        await runBeforeWrite(this.model, 'update', input, itemCtx)
        await this.assertReferencesVisible(input, ctx)
        const values = await this.prepareForUpdate({ ...input }, found.record, ctx)
        await this.assertPivotParentsUpdatable(ctx, [this.pivotKeysOf(found.record), values])
        await this.assertLinkIsNew(values, found.record)
        await this.assertUnique(values, found.record)
        issues.push(...seen.check(values, ['data', index]))
        prepared.push({ record: found.record, values })
      } catch (error) {
        if (isRefusal(error)) throw bulkForbidden(index, error)
        if (!(error instanceof ValidationError)) throw error
        issues.push(...itemIssues(error, ['data', index]))
      }
    }
    if (issues.length > 0) throw new ValidationError(issues)
    await this.inBatch(async (at) => {
      for (const [index, { record, values }] of prepared.entries()) {
        at(index)
        await this.withConflictHandling(() => record.updateFromValidated(values))
        await this.assertStillReachable(ctx, record, ['view', 'update'])
      }
    })
    const records = prepared.map((entry) => entry.record)
    for (const record of records) await this.present(ctx, record, false)
    return ctx.json({ data: records })
  }

  /**
   * `POST /posts/bulk/delete` `{ "ids": [12, 13] }`: delete every row or none (RFC-0046 §4.4),
   * each through what `destroy` checks. A `POST`, because a `DELETE` body has no defined meaning.
   *
   * @example
   * // POST /api/orders/bulk/delete {"ids": [12, 13]}
   */
  async bulkDestroy(ctx: HttpContext): Promise<Response> {
    const policy = await this.resolvedPolicy()
    const records = await this.batchRecords(ctx, policy, 'delete', false)
    for (const [index, record] of records.entries()) {
      try {
        await this.assertPivotParentsUpdatable(ctx, [this.pivotKeysOf(record)])
      } catch (error) {
        if (isRefusal(error)) throw bulkForbidden(index, error)
        throw error
      }
    }
    await this.inBatch(async (at) => {
      for (const [index, record] of records.entries()) {
        at(index)
        await this.asInUse(() => record.delete())
      }
    })
    return ctx.noContent()
  }

  /**
   * `GET /posts/trashed`: the index over soft-deleted rows (RFC-0046 §4.5), for a caller whose
   * policy may restore or force-delete some of them. Each row needs `view` and `restore` or
   * `forceDelete`. 404 on a table that doesn't soft-delete, or a model that can't list its trash.
   *
   * @example
   * // GET /api/customers/trashed?sort=-deleted_at
   */
  async trashed(ctx: HttpContext): Promise<Response> {
    const paginateTrashed = this.model.paginateTrashed
    if (this.model.metadata().softDeletes !== true || paginateTrashed === undefined)
      throw new NotFoundError(this.label())
    const policy = await this.resolvedPolicy()
    await authorize(policy, 'viewAny', ctx.user)
    if (
      !mayOnSomeRows(policy as Policy<unknown>, 'restore', ctx.user) &&
      !mayOnSomeRows(policy as Policy<unknown>, 'forceDelete', ctx.user)
    )
      throw new ForbiddenError({
        cause: new PolicyDenial(
          `The ${this.label()} trash lists rows the user may restore or delete for good, and the policy allows neither (add restore() or forceDelete()).`,
        ),
      })
    const access = await this.readAccess(ctx, policy)
    const constraints = [
      ...(await this.scopeConstraints(policy, ctx.user)),
      ...(await this.indexConstraints(ctx)),
    ]
    const page = await paginateTrashed.call(this.model, ctx.query, constraints, access)
    const data: RecordOf<TModel>[] = []
    for (const record of page.data as readonly RecordOf<TModel>[])
      if (
        (await allows(policy, 'view', ctx.user, record)) &&
        ((await allows(policy, 'restore', ctx.user, record)) ||
          (await allows(policy, 'forceDelete', ctx.user, record)))
      )
        data.push(record)
    // Never a total: it would count every trashed row in the view scope, including the ones this
    // user may neither restore nor delete for good (a count of rows the page itself hides).
    return ctx.json({ data, meta: withoutTotals(page.meta) })
  }

  /**
   * `DELETE /posts/{post}/force`: delete a row for good, soft-deleted or not (RFC-0046 §4.5).
   * Binds trashed rows; `view` (else 404) and `forceDelete` (else 403); 409 while referenced.
   *
   * @example
   * // DELETE /api/customers/7/force
   */
  async forceDestroy(ctx: HttpContext): Promise<Response> {
    if (this.model.metadata().softDeletes !== true) throw new NotFoundError(this.label())
    const record = await this.visible(ctx)
    await authorize(await this.resolvedPolicy(), 'forceDelete', ctx.user, record)
    const forceDelete = record.forceDelete
    if (typeof forceDelete !== 'function') throw new NotFoundError(this.label())
    await this.assertPivotParentsUpdatable(ctx, [this.pivotKeysOf(record)])
    await this.asInUse(() => forceDelete.call(record))
    return ctx.noContent()
  }

  /**
   * `POST /posts/bulk/restore` `{ "ids": [7, 8] }`: restore every row or none (RFC-0046 §4.5).
   * Each id is bound with trashed rows; `view` (else `not_found`) and `restore` (else 403). A row
   * that isn't deleted comes back unchanged.
   *
   * @example
   * // POST /api/customers/bulk/restore {"ids": [7, 8]}
   */
  async bulkRestore(ctx: HttpContext): Promise<Response> {
    if (this.model.metadata().softDeletes !== true) throw new NotFoundError(this.label())
    const policy = await this.resolvedPolicy()
    const records = await this.batchRecords(ctx, policy, 'restore', true)
    // The same answer as the single restore route for a model that can't restore: a 404, never a
    // 200 that restored nothing.
    const restores = records.map((record) => record.restore)
    if (restores.some((restore) => typeof restore !== 'function'))
      throw new NotFoundError(this.label())
    await this.inBatch(async (at) => {
      for (const [index, record] of records.entries()) {
        at(index)
        await this.withConflictHandling(async () => {
          await restores[index]?.call(record)
        })
      }
    })
    for (const record of records) await this.present(ctx, record, false)
    return ctx.json({ data: records })
  }

  /**
   * The most items one bulk request may carry: the ORM's `maxBatchSize` (default 100). Override to
   * lower it for this resource; a larger value is capped at the ORM's.
   *
   * @example
   * protected override bulkLimit() { return 20 }
   */
  protected bulkLimit(): number {
    return ormConfig().maxBatchSize
  }

  /**
   * The most rows one export may hold: the ORM's `maxExportRows` (default 10,000). Override to
   * lower it for this resource.
   *
   * @example
   * protected override exportLimit() { return 1_000 }
   */
  protected exportLimit(): number {
    return ormConfig().maxExportRows
  }

  /**
   * The field a picker shows as `title`: the metadata's title field when this user may read it and
   * it isn't hidden, else `undefined` (the picker shows the id). Override to pick another field;
   * return one the user may read.
   *
   * @example
   * protected override optionsTitle(readable) { return readable === undefined || readable.includes('code') ? 'code' : undefined }
   */
  protected optionsTitle(readable: readonly string[] | undefined): string | undefined {
    const meta = this.model.metadata()
    const title = meta.titleField
    if (title === undefined || title === meta.primaryKey) return undefined
    const field = meta.fields.find((candidate) => candidate.name === title)
    if (field === undefined || field.hidden) return undefined
    return readable === undefined || readable.includes(title) ? title : undefined
  }

  /** How many rows the index would list for `query` (its filters and search only). */
  private async countRows(
    ctx: HttpContext,
    policy: Policy<RecordOf<TModel>>,
    source: URLSearchParams,
  ): Promise<number> {
    const query = narrowQuery(source, COUNT_PARAMETERS, true)
    query.set('page[size]', '1')
    query.set('page[total]', 'true')
    const readable = await readableFieldsFor(policy, ctx.user)
    const page = await this.model.paginate(
      query,
      [...(await this.scopeConstraints(policy, ctx.user)), ...(await this.indexConstraints(ctx))],
      { readable, includes: new Map() },
    )
    const total = (page.meta['page'] as { readonly total?: unknown } | undefined)?.total
    if (typeof total !== 'number')
      throw new TypeError(
        `${this.model.name}.paginate() did not report a total for page[total]=true.`,
      )
    return total
  }

  /** One export batch as JSON objects, each row checked with `view`; `last` after the final page. */
  private async exportPage(
    query: URLSearchParams,
    constraints: readonly Constraint[],
    access: ResourceReadAccess,
    size: number,
    number: number,
    policy: Policy<RecordOf<TModel>>,
    user: AuthUser | null,
  ): Promise<ExportBatch> {
    // Never past the list API's page depth (the row cap is at most that deep anyway).
    if (number * size > MAX_PAGE_DEPTH) return { rows: [], last: true }
    const paged = new URLSearchParams(query)
    paged.set('page[size]', String(size))
    paged.set('page[number]', String(number))
    const page = await this.model.paginate(paged, constraints, access)
    const rows: Readonly<Record<string, unknown>>[] = []
    for (const record of page.data as readonly RecordOf<TModel>[])
      if (await allows(policy, 'view', user, record))
        rows.push(record.toJSON() as Readonly<Record<string, unknown>>)
    const more = (page.meta['page'] as { readonly hasMore?: unknown } | undefined)?.hasMore
    return { rows, last: more !== true }
  }

  /**
   * Bind the rows a `{ "ids": [...] }` batch names and check each like the single route does:
   * `view` (else `not_found` on `["ids", i]`) and `ability` (else 403 `bulk_forbidden`).
   */
  private async batchRecords(
    ctx: HttpContext,
    policy: Policy<RecordOf<TModel>>,
    ability: 'delete' | 'restore',
    withTrashed: boolean,
  ): Promise<RecordOf<TModel>[]> {
    const ids = readBatch(await ctx.body(), 'ids', this.bulkLimit())
    const issues: IssueInput[] = []
    const seen = new Set<string>()
    const records: RecordOf<TModel>[] = []
    for (const [index, id] of ids.entries()) {
      const found = await this.batchRecord(ctx, policy, id, seen, ['ids', index], withTrashed)
      if ('issue' in found) {
        issues.push(found.issue)
        continue
      }
      if (!(await allows(policy, ability, ctx.user, found.record)))
        throw bulkForbidden(index, new PolicyDenial(`${ability}() refused item ${index}.`))
      records.push(found.record)
    }
    if (issues.length > 0) throw new ValidationError(issues)
    return records
  }

  /**
   * One row a batch names by id, if the user may `view` it. A missing, hidden or other-tenant row
   * is the same `not_found` issue, so a batch is no oracle for ids (RFC-0046 §3).
   */
  private async batchRecord(
    ctx: HttpContext,
    policy: Policy<RecordOf<TModel>>,
    id: unknown,
    seen: Set<string>,
    path: readonly (string | number)[],
    withTrashed: boolean,
  ): Promise<{ readonly record: RecordOf<TModel> } | { readonly issue: IssueInput }> {
    if (id === undefined || id === null) return { issue: { path, code: 'required' } }
    if (!isKeyValue(id)) return { issue: { path, code: 'invalid_type' } }
    const key = String(id)
    if (seen.has(key)) return { issue: { path, code: 'duplicate_item' } }
    seen.add(key)
    const record = (await this.model.resolveRouteBinding(key, undefined, {
      withTrashed,
    })) as RecordOf<TModel> | null
    if (record === null || !(await allows(policy, 'view', ctx.user, record)))
      return { issue: { path, code: 'not_found' } }
    return { record }
  }

  /**
   * Run a batch's writes in one transaction: any error rolls every row back. A refusal raised
   * while writing (a row the write moved out of reach) becomes `bulk_forbidden` naming the item.
   */
  private async inBatch<TResult>(
    work: (at: (index: number) => void) => Promise<TResult>,
  ): Promise<TResult> {
    let current = 0
    try {
      return await this.model.transaction(() =>
        work((index) => {
          current = index
        }),
      )
    } catch (error) {
      if (isRefusal(error)) throw bulkForbidden(current, error)
      throw error
    }
  }

  /** A delete that fails because the row is still referenced: 409 `record_in_use`. */
  private async asInUse(write: () => Promise<void>): Promise<void> {
    try {
      await write()
    } catch (error) {
      if (error instanceof ReferenceViolationError && error.kind === 'in_use')
        throw new ConflictError('record_in_use', { resource: this.label() }, { cause: error })
      throw error
    }
  }

  /**
   * What this user may read, decided from the policies before any row is loaded: the policy's
   * readable fields, and for every `?include=` the related model's own policy, deny by default.
   * An include needs `viewAny` there (403 otherwise) and shows only the related rows that
   * policy's list scope and `view` allow, with its readable fields: an include must never show
   * rows or fields the related resource's own API would refuse (security review F-02). Names the
   * model refuses are left to the model, which reports them as 422 `include_not_allowed`.
   *
   * @example
   * const access = await this.readAccess(ctx, await this.resolvedPolicy())
   */
  protected async readAccess(
    ctx: HttpContext,
    policy: Policy<RecordOf<TModel>>,
  ): Promise<ResourceReadAccess> {
    return this.accessFor(ctx, this.model, policy as Policy<unknown>)
  }

  /**
   * {@link readAccess} for any model: this controller's own, or the related model a related list
   * route serves (RFC-0046 §5.3), whose includes and counts are decided by their own policies.
   *
   * Every hop of an include path needs `viewAny` on its model's policy (403 otherwise) and is
   * limited by that policy's list scope, `view` and readable fields (RFC-0046 §5.2). `*` stands
   * for the allow-listed relations whose policy allows `viewAny`; the others are left out without
   * a word, so the answer doesn't tell a refused relation from a missing one (§5.1). A count needs
   * `viewAny` and counts only what the list scope keeps (§5.4). Requests past a cap are left to the
   * model, which refuses them before any policy runs here, so a huge `?include=` can't make this
   * call every policy.
   *
   * @example
   * const access = await this.accessFor(ctx, Order, await relatedPolicyOf(Order))
   */
  protected async accessFor(
    ctx: HttpContext,
    model: ResourceModel<ResourceRecord>,
    policy: Policy<unknown>,
  ): Promise<ResourceReadAccess> {
    const includes = new Map<string, IncludeAccess>()
    const decide = async (
      path: string,
      related: ResourceModel<ResourceRecord>,
      listing: boolean,
    ): Promise<void> => {
      if (includes.has(path)) return
      // The policy the related resource's own API is served under, so an include never shows
      // more than listing that resource would; the new forms (nested, `*`) only reach a model
      // its own API lists under that policy alone.
      const included = listing ? await relatedListPolicy(related) : await relatedPolicy(related)
      await authorize(included, 'viewAny', ctx.user)
      includes.set(path, {
        constraints: await this.scopeConstraints(included, ctx.user),
        readable: await readableFieldsFor(included, ctx.user),
        visible: (record) => allows(included, 'view', ctx.user, record),
      })
    }
    const config = ormConfig()
    const parts = listParameter(ctx.query.get('include'))
    const explicit = parts.filter((part) => part !== '*')
    if (model.includable !== undefined && explicit.length <= MAX_EXPLICIT_INCLUDES)
      for (const path of explicit) {
        const hops = path.split('.')
        if (hops.length > config.maxIncludeDepth || (hops.length > 1 && !this.relatedQueries))
          continue
        let current: ResourceModel<ResourceRecord> | undefined = model
        let walked = ''
        for (const hop of hops) {
          const related: ResourceModel<ResourceRecord> | undefined = current?.includable?.(hop)
          if (related === undefined) break
          walked = walked === '' ? hop : `${walked}.${hop}`
          await decide(walked, related, hops.length > 1)
          current = related
        }
      }
    let wildcard: string[] | undefined
    const relations = model.metadata().relations ?? []
    if (
      parts.includes('*') &&
      this.relatedQueries &&
      relations.length <= config.maxWildcardIncludes
    ) {
      wildcard = []
      for (const { name } of relations) {
        const related = model.includable?.(name)
        if (related === undefined) continue
        if (!includes.has(name)) {
          const included = await relatedListPolicy(related)
          // Refused relations are simply absent: `*` never answers 403.
          if (!(await allows(included, 'viewAny', ctx.user))) continue
          await decide(name, related, true)
        }
        wildcard.push(name)
      }
    }
    const counts = new Map<string, CountAccess>()
    const countNames = listParameter(ctx.query.get('withCount'))
    if (this.relatedQueries && countNames.length <= config.maxRelationCounts)
      for (const name of countNames) {
        const kind = relations.find((entry) => entry.name === name)?.kind
        const related = model.includable?.(name)
        if (related === undefined || (kind !== 'hasMany' && kind !== 'belongsToMany')) continue
        const counted = await relatedListPolicy(related)
        await authorize(counted, 'viewAny', ctx.user)
        counts.set(name, { constraints: await this.scopeConstraints(counted, ctx.user) })
      }
    return {
      readable: await readableFieldsFor(policy, ctx.user),
      includes,
      ...(wildcard === undefined ? {} : { wildcard }),
      counts,
    }
  }

  /**
   * A policy's list scope as constraints: none for `'all'`, one no row meets for `'none'`.
   * Throws (a 500; boot refuses it first) when `view` reads the record without a `viewScope`.
   *
   * @example
   * const constraints = await this.scopeConstraints(policy, ctx.user)
   */
  protected async scopeConstraints<TRecord>(
    policy: Policy<TRecord>,
    user: AuthUser | null,
  ): Promise<readonly Constraint[]> {
    const scope = await listScope(policy, user)
    if (scope === 'all') return []
    if (scope === 'none') return [NO_ROWS]
    return scope
  }

  /**
   * Apply `?include=` / `?fields=` and the read access to a single record, when the model
   * supports them. `withQuery: false` (after a store) applies only the field-level read rules.
   *
   * @example
   * await this.present(ctx, record)
   */
  protected async present(
    ctx: HttpContext,
    record: RecordOf<TModel>,
    withQuery = true,
  ): Promise<void> {
    if (this.model.present === undefined) return
    const policy = await this.resolvedPolicy()
    if (!withQuery) {
      const readable = await readableFieldsFor(policy, ctx.user)
      await this.model.present(record, new URLSearchParams(), { readable, includes: new Map() })
      return
    }
    const shown = await this.model.present(record, ctx.query, await this.readAccess(ctx, policy))
    if (shown !== undefined && shown.truncated.length > 0)
      truncatedIncludes.set(ctx, shown.truncated)
  }

  /**
   * The `Strutvane-Truncated-Includes` header when {@link present} cut a `belongsToMany` include
   * at its per-parent cap (RFC-0009 §7, `maxIncludedPerParent`); no header otherwise.
   *
   * @example
   * return ctx.json({ data: record }, 200, this.truncatedHeader(ctx))
   */
  protected truncatedHeader(ctx: HttpContext): Record<string, string> {
    const names = truncatedIncludes.get(ctx)
    return names === undefined ? {} : { [TRUNCATED_INCLUDES_HEADER]: names.join(',') }
  }

  /**
   * A pure pivot's foreign keys as stored on `record` (RFC-0009 §5); `{}` for any other resource.
   *
   * @example
   * this.pivotKeysOf(link) // { product_id: 3, tag_id: 9 }
   */
  protected pivotKeysOf(record: RecordOf<TModel>): Record<string, unknown> {
    const meta = this.model.metadata()
    if (meta.pivot !== true) return {}
    const keys: Record<string, unknown> = {}
    for (const field of meta.fields) {
      if (field.references === undefined) continue
      try {
        keys[field.name] = record.routeKey(field.name)
      } catch {
        // Unreadable: leave it out, and the check below fails closed on the missing parent.
        keys[field.name] = undefined
      }
    }
    return keys
  }

  /**
   * Writes to a **pure pivot** need `update` on both parent rows the link names (RFC-0009 §5): a
   * link between a product and a tag shows up on both sides (`?include=tags` on the product,
   * `?include=products` on the tag), and a pure pivot has no owning side. Each value set is the
   * link's foreign keys at one moment (the body of a create; before and after an update; the
   * stored row of a delete). A parent the caller may not update (or can't be found) answers 403
   * and nothing is written. Each parent model's own policy decides: the one its own API is served under (`relatedPolicy`).
   * Not a pivot: nothing to check.
   *
   * @example
   * await this.assertPivotParentsUpdatable(ctx, [values])
   */
  protected async assertPivotParentsUpdatable(
    ctx: HttpContext,
    links: readonly Readonly<Record<string, unknown>>[],
  ): Promise<void> {
    const meta = this.model.metadata()
    if (meta.pivot !== true) return
    const checked = new Set<string>()
    for (const link of links) {
      for (const field of meta.fields) {
        if (field.references === undefined || !Object.hasOwn(link, field.name)) continue
        const value = link[field.name]
        const key = JSON.stringify([field.name, value])
        if (checked.has(key)) continue
        checked.add(key)
        const target = this.model.reference?.(field.name)
        const parent =
          target === undefined || (typeof value !== 'string' && typeof value !== 'number')
            ? null
            : await target.model.resolveRouteBinding(String(value), target.key)
        const policy = target === undefined ? ADMIN_ONLY : await relatedPolicy(target.model)
        if (parent === null || !(await allows(policy, 'update', ctx.user, parent)))
          throw new ForbiddenError({
            cause: new PolicyDenial(
              `${this.label()} links ${field.references} rows, and changing a link needs update on both linked rows; ${target?.model.name ?? field.references} ${String(value)} can't be updated by this user.`,
            ),
          })
      }
    }
  }

  /**
   * A **pure pivot** stores each link once (RFC-0011): a create, or an update that moves a link,
   * onto a pair of ids that is already linked answers 422 `validation_failed` with one
   * `unique_combination` issue (path `[]`, `params.fields` the two keys in column order), exactly
   * what a unique index on both keys answers (the ORM's `UniqueViolationError`, mapped by
   * `uniqueCombinationIssue` since acceptance H-04), so a client sees one shape with or without
   * the index (RFC-0011 §3a: "both paths change together"). RFC-0009's
   * pure-pivot detection doesn't require that index, so the controller checks; where the index
   * exists it still settles a race between two requests. The lookup runs tenant-scoped like
   * every query, and only after the caller has passed the pivot's policy and `update` on both
   * parents, so it tells them nothing about records they can't change. Not a pivot, or a key that
   * isn't a plain id: nothing to check (validation already decided).
   *
   * @example
   * await this.assertLinkIsNew(values, undefined) // store
   */
  protected async assertLinkIsNew(
    values: Readonly<Record<string, unknown>>,
    current: RecordOf<TModel> | undefined,
  ): Promise<void> {
    const meta = this.model.metadata()
    if (meta.pivot !== true) return
    const keys = meta.fields.filter((field) => field.references !== undefined)
    // An update that sends neither key leaves the link where it is.
    if (current !== undefined && !keys.some((key) => Object.hasOwn(values, key.name))) return
    const link = current === undefined ? values : { ...this.pivotKeysOf(current), ...values }
    const constraints: Constraint[] = []
    for (const key of keys) {
      const value = link[key.name]
      if (typeof value !== 'string' && typeof value !== 'number') return
      constraints.push({ column: key.name, equals: value })
    }
    // Two rows at most: the current one (an update) and the clash.
    const page = await this.model.paginate(new URLSearchParams({ 'page[size]': '2' }), constraints)
    const self = current === undefined ? undefined : String(current.routeKey(meta.primaryKey))
    const clash = (page.data as readonly RecordOf<TModel>[]).some(
      (row) => self === undefined || String(row.routeKey(meta.primaryKey)) !== self,
    )
    if (clash)
      throw new ValidationError([uniqueCombinationIssue(keys.map((key) => key.name))], {
        cause: new Error(
          `${this.label()} already links these rows (${keys.map((key) => `${key.name}=${String(link[key.name])}`).join(', ')}); remove the existing link or pick another record.`,
        ),
      })
  }

  /**
   * Every foreign key the client sent must name a row the caller may `view` under the related
   * model's own policy (the one its own API is served under: `relatedPolicy`). Missing
   * and not visible answer alike, 422 `not_found` on the field, so ids can't be probed. Values
   * set by server code (`prepareForStore`) are trusted and not checked.
   *
   * @example
   * await this.assertReferencesVisible(input, ctx)
   */
  protected async assertReferencesVisible(
    input: Readonly<Record<string, unknown>>,
    ctx: HttpContext,
  ): Promise<void> {
    const issues: IssueInput[] = []
    for (const field of this.model.metadata().fields) {
      if (field.references === undefined || !Object.hasOwn(input, field.name)) continue
      const value = input[field.name]
      if (value === null || value === undefined) continue
      if (!(await this.referenceVisible(field.name, value, ctx.user)))
        issues.push({ path: [field.name], code: 'not_found' })
    }
    if (issues.length > 0) throw new ValidationError(issues)
  }

  /** Does `value` in the foreign key `column` name a row `user` may view? Fails closed. */
  private async referenceVisible(
    column: string,
    value: unknown,
    user: AuthUser | null,
  ): Promise<boolean> {
    const target = this.model.reference?.(column)
    if (target === undefined || (typeof value !== 'string' && typeof value !== 'number'))
      return false
    const found = await target.model.resolveRouteBinding(String(value), target.key)
    if (found === null) return false
    return allows(await relatedPolicy(target.model), 'view', user, found)
  }

  /**
   * Inside the write's transaction: read the row again and require `abilities` on what is now
   * stored. A write that moved the row out of the caller's reach (another owner, status or
   * tenant) throws 403, which rolls the transaction back, so it is never committed.
   *
   * @example
   * await this.assertStillReachable(ctx, record, ['view', 'update'])
   */
  protected async assertStillReachable(
    ctx: HttpContext,
    record: RecordOf<TModel>,
    abilities: readonly ('view' | 'update')[],
  ): Promise<void> {
    const key = this.model.metadata().primaryKey
    const fresh = await this.model.resolveRouteBinding(String(record.routeKey(key)), key)
    const policy = await this.resolvedPolicy()
    for (const ability of abilities)
      if (fresh === null || !(await allows(policy, ability, ctx.user, fresh)))
        throw new ForbiddenError({
          cause: new PolicyDenial(
            `After this write ${policy.constructor.name}.${ability}() no longer allows this ${this.label()} for the user, so the write was rolled back.`,
          ),
        })
  }

  /**
   * Extra list conditions, for rows this user may see. Default: none.
   *
   * @example
   * protected override indexConstraints(ctx: HttpContext): Constraint[] {
   *   return [{ anyOf: [{ column: 'status', equals: 'published' }, { column: 'author_id', equals: ctx.user?.id ?? null }] }]
   * }
   */
  protected indexConstraints(
    _ctx: HttpContext,
  ): readonly Constraint[] | Promise<readonly Constraint[]> {
    return []
  }

  /**
   * Adjust validated values before insert, for example to set the owner from the signed-in user.
   * This is server code: it may set columns the client can't (`author_id`).
   *
   * @example
   * protected override prepareForStore(values, ctx) { return { ...values, author_id: ctx.requireUser().id } }
   */
  protected prepareForStore(
    values: Record<string, unknown>,
    _ctx: HttpContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    return values
  }

  /**
   * Adjust validated values before an update.
   *
   * @example
   * protected override prepareForUpdate(values) { return { ...values, edited: true } }
   */
  protected prepareForUpdate(
    values: Record<string, unknown>,
    _record: RecordOf<TModel>,
    _ctx: HttpContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    return values
  }

  /**
   * The resource this controller serves. The app checks it at boot (internal tables are refused).
   *
   * @example
   * new PostController().resourceMetadata().table // 'posts'
   */
  resourceMetadata(): ResourceMetadata {
    return this.model.metadata()
  }

  /**
   * The model class, for boot checks and policy discovery.
   *
   * @example
   * new PostController().resourceModel().name // 'Post'
   */
  resourceModel(): ResourceModel<ResourceRecord> {
    return this.model
  }

  /**
   * The controller's own `policy`, if it set one (boot uses it to skip discovery).
   *
   * @example
   * controller.explicitPolicy() // PostPolicy instance or undefined
   */
  explicitPolicy(): Policy<RecordOf<TModel>> | undefined {
    return this.policy
  }

  /**
   * The policy in force: the controller's own, else the registered or discovered one
   * (`app/policies/<model>.policy.ts`, found once and cached), else one that denies everything.
   *
   * @example
   * await authorize(await this.resolvedPolicy(), 'publish', ctx.user, post)
   */
  protected async resolvedPolicy(): Promise<Policy<RecordOf<TModel>>> {
    if (this.policy !== undefined) return this.policy
    const registry = currentApplication(this.constructor.name).container.make(PolicyRegistryToken)
    const policy = await registry.discover(this.model)
    return (policy ?? this.fallbackPolicy() ?? DENY_ALL) as Policy<RecordOf<TModel>>
  }

  /**
   * The policy when neither the controller nor `app/policies` has one. `undefined` (the default)
   * makes boot fail with `missing_policy`, so a hand-written controller can't go live unguarded.
   * Generated controllers ({@link resourceController}) answer {@link generatedPolicy}: admins
   * only, or with `generatedResources: 'role-map'` in `config/auth.ts` the role map of the bound
   * PermissionProvider, admins always. Deny by default either way, until the app writes its
   * policy (blueprint §5).
   *
   * @example
   * protected override fallbackPolicy() { return ADMIN_ONLY }
   */
  fallbackPolicy(): Policy<RecordOf<TModel>> | undefined {
    return undefined
  }

  /**
   * The bound record, if the user may `view` it. A record the user may not see answers exactly
   * like a missing one (Laravel's `denyAsNotFound`), so the ids and slugs of hidden rows can't be
   * probed through show, update, delete or custom actions (security review F-23). A record the
   * user *can* see but not change still gets an honest 403 from the next check.
   *
   * @example
   * const post = await this.visible(ctx) // then: await authorize(await this.resolvedPolicy(), 'update', …)
   */
  protected async visible(ctx: HttpContext): Promise<RecordOf<TModel>> {
    const record = this.bound(ctx)
    if (await allows(await this.resolvedPolicy(), 'view', ctx.user, record)) return record
    throw new NotFoundError(this.label())
  }

  /**
   * The record bound to the route's last parameter (binding already answered 404 if it didn't
   * exist).
   *
   * @example
   * const post = this.bound(ctx)
   */
  protected bound(ctx: HttpContext): RecordOf<TModel> {
    const parameter = this.parameterName(ctx)
    const record = ctx.bound(parameter)
    if (record === undefined)
      throw new BootError(
        'model_not_bound',
        `${this.constructor.name} needs {${parameter}} bound to ${this.model.name} on ${ctx.route?.uri ?? ctx.url.pathname}.`,
        `Add it in bootstrap/app.ts: withRouting({ bindings: { ${parameter}: ${this.model.name} } }).`,
      )
    return record as RecordOf<TModel>
  }

  /**
   * The route parameter holding the record (the last one in the path: `post` in /posts/{post}).
   *
   * @example
   * this.parameterName(ctx) // 'post'
   */
  protected parameterName(ctx: HttpContext): string {
    return Object.keys(ctx.params).at(-1) ?? ''
  }

  /**
   * The singular label in lower case, for messages (`post`).
   *
   * @example
   * this.label() // 'post'
   */
  protected label(): string {
    return this.model.metadata().label.singular.toLowerCase()
  }

  /**
   * The default form request, derived from the metadata and narrowed by the model's `fillable`.
   *
   * @example
   * this.defaultRequest('create')
   */
  protected defaultRequest(mode: 'create' | 'update'): FormRequest<object> {
    return new MetadataRequest(this.model.metadata(), mode, this.model.fillable)
  }

  /**
   * Mass assignment only through `fillable`: when the model lists it, a validated key outside it
   * is refused (422 `unknown_field`), even if a hand-written form request accepted it.
   *
   * @example
   * const input = this.massAssignable(await request.validate(ctx))
   */
  protected massAssignable(input: object): Record<string, unknown> {
    const values = { ...(input as Record<string, unknown>) }
    const fillable = this.model.fillable
    if (fillable === undefined) return values
    const refused: IssueInput[] = Object.keys(values)
      .filter((key) => !fillable.includes(key))
      .map((key) => ({ path: [key], code: 'unknown_field' }))
    if (refused.length > 0) throw new ValidationError(refused)
    return values
  }

  /**
   * Check unique columns before writing, so a duplicate is a friendly 422 on the right field
   * instead of a driver error. A race between two requests still hits the unique index; that is
   * caught by {@link withConflictHandling} as a 409.
   *
   * @example
   * await this.assertUnique(values, undefined)
   */
  protected async assertUnique(
    values: Readonly<Record<string, unknown>>,
    current: RecordOf<TModel> | undefined,
  ): Promise<void> {
    const resource = this.model.metadata()
    const issues: IssueInput[] = []
    const exceptKey = current?.routeKey(resource.primaryKey)
    for (const field of resource.fields) {
      const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined
      if (!field.unique || (typeof value !== 'string' && typeof value !== 'number')) continue
      if (await this.model.isTaken(field.name, value, exceptKey))
        issues.push({ path: [field.name], code: 'unique' })
    }
    if (issues.length > 0) throw new ValidationError(issues)
  }

  /**
   * Run a write and turn a unique-index violation into a 409 `conflict`. The error text differs
   * per engine (SQLite "UNIQUE constraint failed", MySQL "Duplicate entry"/1062, PostgreSQL 23505).
   *
   * @example
   * await this.withConflictHandling(() => record.updateFromValidated(values))
   */
  protected async withConflictHandling<TResult>(write: () => Promise<TResult>): Promise<TResult> {
    try {
      return await write()
    } catch (error) {
      const code = (error as { readonly code?: unknown } | null)?.code
      if (
        error instanceof Error &&
        (/UNIQUE constraint failed|Duplicate entry/.test(error.message) ||
          code === '23505' ||
          code === 'ER_DUP_ENTRY')
      )
        throw new ConflictError('conflict', undefined, { cause: error })
      throw error
    }
  }

  /**
   * `Location: /api/posts/hello-world` when the resource has a named `show` route.
   *
   * @example
   * this.locationHeader(ctx, record) // { location: '/api/posts/hello-world' }
   */
  protected locationHeader(ctx: HttpContext, record: RecordOf<TModel>): Record<string, string> {
    const storeName = ctx.route?.name
    if (storeName === undefined || !storeName.endsWith('.store')) return {}
    const showName = `${storeName.slice(0, -'.store'.length)}.show`
    const urls = currentApplication('ResourceController.store()').container.make(UrlGeneratorToken)
    const parameters = urls.parameters(showName)
    const last = parameters.at(-1)
    if (last === undefined) return {}
    const params: Record<string, string | ResourceRecord> = { [last]: record }
    // A nested show route needs its parents from this request; a shallow one needs none.
    for (const name of parameters.slice(0, -1)) params[name] = ctx.param(name)
    return { location: urls.route(showName, params) }
  }
}

/**
 * Boot checks for a resource controller's access rules, so a misconfigured resource never
 * serves a request:
 *
 * - `view_scope_missing`: the policy's `view` reads the record but there is no `viewScope`, so
 *   `index` can't be limited to the rows `view` allows (a list would show rows `view` refuses).
 * - `unresolved_reference`: a writable foreign key whose target model can't be found (no
 *   `belongsTo` on the column, whatever its name, #136), so the "caller may view the row it
 *   points at" check could never pass. When the relation exists but can't be used (the related model's options
 *   are invalid, it points at another table), the error carries that reason instead.
 *
 * @example
 * checkResourceAccess('PostController', Post, Post.metadata(), new PostPolicy())
 */
export function checkResourceAccess(
  controllerName: string,
  model: ResourceModel<ResourceRecord>,
  resource: ResourceMetadata,
  policy: Policy<never>,
): void {
  if (needsViewScope(policy))
    throw new BootError(
      'view_scope_missing',
      `${controllerName} lists ${model.name} records, but ${unscopedViewMessage(policy.constructor.name)}`,
      'A list must never show a row view() refuses, so the resource is not served until the policy says which rows it may list.',
    )
  const fillable = model.fillable
  for (const field of resource.fields) {
    const writable =
      !field.hidden &&
      field.kind !== 'id' &&
      (fillable === undefined ? field.fillable : fillable.includes(field.name))
    if (field.references === undefined || !writable) continue
    const relation = camelCase(field.name.replace(/_id$/, ''))
    let reference: ResourceReference | undefined
    try {
      reference = model.reference?.(field.name)
    } catch (error) {
      // The relation exists but can't be used (the related model's options are invalid, it
      // points at another table…): say that, with the ORM's own message, not "no relation".
      const reason = error instanceof Error ? error.message : String(error)
      // Two belongsTo on the column (#136): no relation is "the" one, so name neither as broken.
      const ambiguous = Reflect.get(Object(error), 'code') === 'ambiguous_reference'
      throw new BootError(
        'unresolved_reference',
        ambiguous
          ? `${controllerName} lets clients write ${model.name}.${field.name}, a foreign key to "${field.references}", but in ${model.name} ${reason}`
          : `${controllerName} lets clients write ${model.name}.${field.name}, a foreign key to "${field.references}", but ${model.name}.${relation}() can't be used: ${reason}`,
        `Fix the problem above (in ${model.name} or in the model its relation returns). Every id a client writes is checked against that model's view() policy, so the resource is not served until the relation works.`,
        { cause: error },
      )
    }
    if (reference === undefined) {
      throw new BootError(
        'unresolved_reference',
        `${controllerName} lets clients write ${model.name}.${field.name}, a foreign key to "${field.references}", but ${model.name} has no relation that says which model that is.`,
        `Add a belongsTo on that column to the model (any method name works), for example ${relation}() { return this.belongsTo(<Model of ${field.references}>, '${field.name}') }. Every id a client writes is checked against that model's view() policy.`,
      )
    }
  }
}

/** Page metadata without any `total` (top level or under `page`). */
function withoutTotals(meta: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const { total: _total, ...rest } = meta
  const page = rest['page']
  if (typeof page !== 'object' || page === null || !('total' in page)) return rest
  const { total: _pageTotal, ...pageRest } = page as Record<string, unknown>
  return { ...rest, page: pageRest }
}

/**
 * The response header naming the `belongsToMany` includes of a single record that were cut at
 * their per-parent cap (RFC-0009 §7). A list says the same in `meta.truncated`.
 */
export const TRUNCATED_INCLUDES_HEADER = 'Strutvane-Truncated-Includes'

/** What {@link ResourceController.present} cut, per request (read by `truncatedHeader`). */
const truncatedIncludes = new WeakMap<HttpContext, readonly string[]>()

/** One generated controller class per model, so every route of a resource shares it. */
const generatedControllers = new WeakMap<object, new () => ResourceController<never>>()

/**
 * A ready `ResourceController` for a model, with nothing to write: what the generated
 * `routes/resources.gen.ts` uses for every model without its own controller. Calling it twice
 * with the same model returns the same class, so the resource and its `restore` route share one
 * controller (and its boot checks).
 *
 * @example
 * const CustomerController = resourceController(Customer)
 * Route.apiResource('customers', CustomerController)
 */
export function resourceController<TModel extends ResourceModel<ResourceRecord>>(
  model: TModel,
): new () => ResourceController<TModel> {
  const cached = generatedControllers.get(model) as
    | (new () => ResourceController<TModel>)
    | undefined
  if (cached !== undefined) return cached
  class GeneratedResourceController extends ResourceController<TModel> {
    protected readonly model: TModel = model
    override fallbackPolicy(): Policy<RecordOf<TModel>> {
      return generatedPolicy(model) as Policy<RecordOf<TModel>>
    }

    /**
     * A required `user_id`/`owner_id` → `users` that the client may not send is the signed-in
     * user (acceptance N-01; rules in `actor-owner.ts`). Without it, every create failed.
     */
    protected override prepareForStore(
      values: Record<string, unknown>,
      ctx: HttpContext,
    ): Record<string, unknown> {
      const owner = ownerValue(ctx.user)
      if (owner === undefined) return values
      const columns = tableState(model.metadata().table).columns
      const stamped = { ...values }
      for (const column of actorOwnedColumns(columns, model.fillable))
        if (!(column in stamped)) stamped[column] = owner
      return stamped
    }
  }
  // `CustomerController` in route:list, boot errors and logs, as if it were written by hand.
  Object.defineProperty(GeneratedResourceController, 'name', { value: `${model.name}Controller` })
  generatedControllers.set(
    model,
    GeneratedResourceController as unknown as new () => ResourceController<never>,
  )
  return GeneratedResourceController
}
