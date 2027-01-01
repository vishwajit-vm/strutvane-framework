/**
 * Why a team owner gets 403 on a generated resource (acceptance #126): a resource served by the
 * generated controller without `app/policies/<model>.policy.ts` serves admins only unless the app
 * opts in to the role map (`generatedResources: 'role-map'`). That default is deliberate (deny by
 * default, `generated-resources.ts`), but a teams app's owners and members then get a bare
 * 403 `forbidden`, and nothing told the developer which step was missing.
 *
 * The client still sees only the standard 403: telling an end user which file the developer
 * forgot would describe the app's authorization setup to anyone who asks. The hint goes to the
 * app's log instead (`node strut dev` prints it), **once per resource per app**, so it stays
 * bounded however many requests are refused and reads the same whoever sent them.
 *
 * Only a signed-in actor who is not an admin triggers it: a guest is refused before any policy
 * question matters, and an admin is allowed.
 *
 * @module
 */
import { hasAdminRole, type Policy } from '../../auth/gate.ts'
import { LoggerToken } from '../../core/tokens.ts'
import { maybeCurrentApplication } from '../../foundation/current.ts'
import type { AuthUser } from '../../foundation/registry.ts'
import { kebabCase } from '../../support/str.ts'

/** The resource a policy guards, as the hint names it. */
export interface AdminOnlyResource {
  /** The model class name, e.g. `Product`. */
  readonly name: string
  /** Its table, e.g. `products`. */
  readonly table: string
}

/** Per app (its container), the tables whose refusal was already logged. */
const logged = new WeakMap<object, Set<string>>()

/**
 * An admins-only policy, like `ADMIN_ONLY`, that logs the fix once per app the first time it
 * refuses a signed-in non-admin. The decision is exactly `ADMIN_ONLY`'s; only the log is added.
 *
 * @example
 * const policy = adminOnlyWithHint({ name: 'Product', table: 'products' })
 * await allows(policy, 'viewAny', teamOwner) // false, and the log says how to let owners in
 */
export function adminOnlyWithHint(resource: AdminOnlyResource): Policy<unknown> {
  return Object.freeze({
    before: (user: AuthUser | null): boolean => {
      if (hasAdminRole(user)) return true
      if (user !== null) logRefusal(resource)
      return false
    },
  })
}

/**
 * The hint itself: what was refused, why, and the two ways to let other roles in.
 *
 * @example
 * adminOnlyHint({ name: 'Product', table: 'products' }) // 'Product (products) refused a signed-in user …'
 */
export function adminOnlyHint(resource: AdminOnlyResource): string {
  return `${resource.name} (${resource.table}) refused a signed-in user who is not an admin: it is served by the generated controller and has no policy file, so only admins may use it (generatedResources: 'admin-only', the default). In a teams app this is why team owners and members get 403. To let other roles in, add app/policies/${kebabCase(resource.name)}.policy.ts (node strut make:policy ${resource.name}), or set generatedResources: 'role-map' in config/auth.ts so the role map decides (node strut permissions lists what that would open first). Clients only see 403 "forbidden"; this hint is logged once per resource.`
}

function logRefusal(resource: AdminOnlyResource): void {
  const container = maybeCurrentApplication()?.container
  if (container === undefined || !container.has(LoggerToken)) return
  let tables = logged.get(container)
  if (tables === undefined) {
    tables = new Set()
    logged.set(container, tables)
  }
  if (tables.has(resource.table)) return
  tables.add(resource.table)
  container.make(LoggerToken).info(adminOnlyHint(resource), { table: resource.table })
}
