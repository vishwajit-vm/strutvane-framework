/**
 * The policy of a generated CRUD resource that has no `app/policies/<model>.policy.ts`, when the
 * app opts in with `generatedResources: 'role-map'` in `config/auth.ts` (acceptance B-02,
 * 2026-12-15; `generated-resources.ts`): **the role map decides**, through the bound
 * `PermissionProvider` (`@strutvane/auth` builds it from `config/auth.ts` `roles`).
 *
 * Without the opt-in such a resource answers only admins (`ADMIN_ONLY`): with teams on, the team
 * `owner` (`'*'`) gets 403 on every request and the platform admin `tenant_required`, so a new
 * resource is usable by nobody until a policy file or the opt-in exists.
 *
 * | Ability | Asks the provider |
 * |---|---|
 * | `viewAny`, `create` | `can(actor, '<type>.<ability>')` |
 * | `view`, `update`, `delete`, `restore` | `can(actor, '<type>.<ability>', { type, id, record })` |
 * | list scope (`viewScope`) | `filterFor(actor, '<type>.view', type)`, as list conditions |
 *
 * `<type>` is the resource name of the table (`projects` → `project`, `resource-catalog.ts`).
 * Admins (`hasAdminRole`) keep everything, as with `ADMIN_ONLY`, so no app loses access.
 *
 * **Fail closed:** a filter the list conditions can't express exactly is narrowed, never widened:
 * an unsupported part of an `and` makes the list empty, an unsupported alternative of an `or` is
 * dropped, and an actor value that is missing or null matches nothing. Every row of a list is
 * checked with `view` as well (the controller does that), so the API never shows a row the
 * provider would refuse. A class policy, when the app writes one, decides alone (the role map no
 * longer applies to that model): that is what `make:policy` writes and says.
 *
 * @module
 */

import { hasAdminRole, type Policy, type ViewScope } from '../../auth/gate.ts'
import type { Actor, Permission } from '../../contracts/actor.ts'
import type { PermissionProvider, ResourceRef } from '../../contracts/permission.ts'
import type { ResourceColumnType, ResourceDescription } from '../../contracts/resource-catalog.ts'
import { PermissionProviderToken } from '../../core/tokens.ts'
import { currentApplication } from '../../foundation/current.ts'
import type { AuthUser } from '../../foundation/registry.ts'
import { asType, scopeFromFilter } from './filter-scope.ts'
import { describeTable, resourceTypeOf } from './resource-catalog.ts'

/**
 * The filter translation lives in `filter-scope.ts` (shared with the v2 `resource.beforeQuery`
 * wiring); re-exported here, where it was first written.
 */
export { asType, scopeFromFilter } from './filter-scope.ts'

/** The aliases the contract reserves (`contracts/resource-catalog.ts`, "Field names"). */
const TENANT_ALIAS = 'tenantId'
const OWNER_ALIAS = 'ownerId'

/**
 * The actor a provider expects, built from the request's user: only the contract's fields (`id`,
 * `type`, `roles`, `tenantId`, `attrs`), checked one by one, when the user has an id and a list
 * of roles; else `null` (anonymous), which every deny-by-default provider refuses.
 *
 * @example
 * actorOf({ id: '7', type: 'user', roles: ['owner'], tenantId: 't1', attrs: {} })
 */
export function actorOf(user: AuthUser | null): Actor | null {
  if (user === null || typeof user !== 'object') return null
  const id: unknown = Reflect.get(user, 'id')
  const roles: unknown = Reflect.get(user, 'roles')
  if ((typeof id !== 'string' && typeof id !== 'number') || !Array.isArray(roles)) return null
  const type: unknown = Reflect.get(user, 'type')
  const tenantId: unknown = Reflect.get(user, 'tenantId')
  const attrs: unknown = Reflect.get(user, 'attrs')
  // The contract's fields only: anything else on the user object (an e-mail, a session, a
  // password hash a custom resolver left there) never reaches the provider.
  return Object.freeze({
    id: String(id),
    type: type === 'service' || type === 'system' ? type : 'user',
    roles: roles.filter((role): role is string => typeof role === 'string'),
    ...(typeof tenantId === 'string' && tenantId !== '' ? { tenantId } : {}),
    attrs: typeof attrs === 'object' && attrs !== null ? (attrs as Record<string, unknown>) : {},
  }) as Actor
}

/**
 * The record a provider sees: the described columns, with values in the types the description
 * names, plus the `tenantId` / `ownerId` aliases. Columns outside the description (dates, JSON…)
 * are left out, so a rule can never compare them.
 */
function recordFor(
  description: ResourceDescription,
  record: unknown,
): Readonly<Record<string, unknown>> {
  const values: Record<string, unknown> = {}
  if (typeof record !== 'object' || record === null) return values
  for (const column of description.columns) {
    const raw: unknown = Reflect.get(record, column.name)
    values[column.name] = normalise(raw, column.type)
  }
  if (description.tenantColumn !== undefined)
    values[TENANT_ALIAS] = values[description.tenantColumn] ?? null
  if (description.ownerColumn !== undefined)
    values[OWNER_ALIAS] = values[description.ownerColumn] ?? null
  return Object.freeze(values)
}

/** A database value in the contract's type, or `null` when it can't be one (fails closed). */
function normalise(value: unknown, type: ResourceColumnType): unknown {
  return asType(value, type) ?? null
}

/** The id of a record, as text, for the `ResourceRef`. */
function idOf(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const id: unknown = Reflect.get(record, 'id')
  return typeof id === 'string' || typeof id === 'number' || typeof id === 'bigint'
    ? String(id)
    : undefined
}

/**
 * The bound `PermissionProvider` of the current app, or `undefined` when none is bound (or
 * there is no current app, as at boot, when no policy method runs). Resolved on every use: auth
 * binds it lazily and its policies load during boot.
 */
function currentProvider(): PermissionProvider | undefined {
  let container: ReturnType<typeof currentApplication>['container']
  try {
    container = currentApplication('ResourceController').container
  } catch {
    return undefined
  }
  return container.has(PermissionProviderToken)
    ? container.make(PermissionProviderToken)
    : undefined
}

/**
 * The policy of a generated resource without a class policy (see the module docs). `provider`
 * defaults to the current app's bound `PermissionProvider`; without one only admins get in
 * (what `ADMIN_ONLY` gave before), because every method then refuses.
 *
 * @example
 * const policy = roleMapPolicy('projects')
 * await allows(policy, 'create', owner) // true when the role map grants project.create
 */
export function roleMapPolicy(
  table: string,
  provider: () => PermissionProvider | undefined = currentProvider,
): Policy<unknown> {
  const type = resourceTypeOf(table)
  const permission = (ability: string): Permission => `${type}.${ability}`
  // Described on use: the schema is registered at boot, after controllers are created. A table
  // the catalog doesn't describe (not in the schema, internal, or its type shared with another
  // table) is never put to the provider: only admins get in (L-1).
  const ask = async (user: AuthUser | null, ability: string, record?: unknown) => {
    const description = describeTable(table)
    if (description === undefined) return false
    const resource: ResourceRef | undefined =
      record === undefined
        ? undefined
        : (() => {
            const id = idOf(record)
            return {
              type,
              ...(id === undefined ? {} : { id }),
              record: recordFor(description, record),
            }
          })()
    const permissions = provider()
    if (permissions === undefined) return false
    const decision = await permissions.can(actorOf(user), permission(ability), resource)
    return decision.allowed === true
  }
  class RoleMapPolicy implements Policy<unknown> {
    before(user: AuthUser | null): boolean | undefined {
      return hasAdminRole(user) ? true : undefined
    }

    viewAny(user: AuthUser | null): Promise<boolean> {
      return ask(user, 'viewAny')
    }

    view(user: AuthUser | null, record: unknown): Promise<boolean> {
      return ask(user, 'view', record)
    }

    async viewScope(user: AuthUser | null): Promise<ViewScope> {
      const description = describeTable(table)
      const permissions = provider()
      if (description === undefined || permissions === undefined) return false
      const actor = actorOf(user)
      return scopeFromFilter(
        await permissions.filterFor(actor, permission('view'), type),
        description,
        actor,
      )
    }

    create(user: AuthUser | null): Promise<boolean> {
      return ask(user, 'create')
    }

    update(user: AuthUser | null, record: unknown): Promise<boolean> {
      return ask(user, 'update', record)
    }

    delete(user: AuthUser | null, record: unknown): Promise<boolean> {
      return ask(user, 'delete', record)
    }

    restore(user: AuthUser | null, record: unknown): Promise<boolean> {
      return ask(user, 'restore', record)
    }
  }
  return new RoleMapPolicy()
}
