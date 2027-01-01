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
  ValidationError,
} from '../../core/errors/errors.ts'
import { camelCase } from '../../core/inflection.ts'
import { resourceTypeOf } from '../../core/resource-type.ts'
import { HooksToken } from '../../core/tokens.ts'
import { ormConfig } from '../../database/orm/config.ts'
import { ReferenceViolationError } from '../../database/orm/constraint-errors.ts'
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
import type {
  Constraint,
  CountAccess,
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
