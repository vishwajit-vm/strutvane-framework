/**
 * What boot does about two tables that share one resource type (`people` and `persons` both give
 * `person`; RFC-0027 §3.3.2, §10 Q3).
 *
 * The resource catalog never describes either table of such a pair, so the role map can't apply
 * to them: a generated resource on either table serves admins only. That already fails closed,
 * so by default boot only warns. From 0.6 it is a boot error, `ambiguous_resource_type`, in the
 * one case where the warning hides a broken promise: the app opted in with
 * `generatedResources: 'role-map'` and at least one of the tables is served by the generated
 * controller without a policy file. There the developer asked for the role map, and that
 * resource would silently stay admins only. In every other case (the default `'admin-only'`, or
 * every model has a policy file or its own controller) the warning stays: stopping boot would
 * break apps for no security gain.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BootError } from '../../foundation/boot-error.ts'
import { kebabCase } from '../../support/str.ts'
import type { GeneratedResourcesAccess } from './generated-resources.ts'

/** One resource type that more than one table maps to. */
export interface AmbiguousResourceType {
  readonly type: string
  readonly tables: readonly string[]
}

/** What {@link checkAmbiguousResourceTypes} needs to know about the app. */
export interface AmbiguousResourceTypesCheck {
  /** The app's `generatedResources` setting, as bound at boot. */
  readonly access: GeneratedResourcesAccess
  /** The clashes, from `ambiguousResourceTypes()`. */
  readonly ambiguous: readonly AmbiguousResourceType[]
  /** The generated resources (`.strutvane/resources.json`): which model serves which table. */
  readonly resources: readonly { readonly model: string; readonly table: string }[]
  /**
   * `true` when the role map would never be asked about `model` anyway: it has a policy file in
   * `app/policies`, or its own controller (whose `fallbackPolicy()` decides), the same rule
   * `node strut permissions` uses.
   */
  readonly governed: (model: string) => Promise<boolean>
  /** Where the warning goes (the app's logger). */
  readonly warn: (message: string) => void
}

/**
 * Warn about every clash, or stop the boot when the role-map opt-in can't reach a policy-less
 * generated resource because of one.
 *
 * @throws {BootError} `ambiguous_resource_type` with `generatedResources: 'role-map'` and a
 * clashing table served by the generated controller without a policy file.
 * @example
 * await checkAmbiguousResourceTypes({ access, ambiguous: ambiguousResourceTypes(), resources, governed, warn })
 */
export async function checkAmbiguousResourceTypes(
  check: AmbiguousResourceTypesCheck,
): Promise<void> {
  for (const { type, tables } of check.ambiguous) {
    const names = tables.join(' and ')
    if (check.access === 'role-map') {
      const open: string[] = []
      for (const resource of check.resources)
        if (tables.includes(resource.table) && !(await check.governed(resource.model)))
          open.push(`${resource.model} (${resource.table})`)
      if (open.length > 0)
        throw new BootError(
          'ambiguous_resource_type',
          `The tables ${names} share the resource name "${type}", so the role map of generatedResources: 'role-map' can't apply to them, yet ${open.join(' and ')} has no policy file: it would serve admins only despite the opt-in.`,
          `Give each of these models a policy file (node strut make:policy <Model>), or rename one of the tables in a new migration (write the policy files first, or set generatedResources back to 'admin-only' while you migrate).`,
        )
    }
    check.warn(
      `The tables ${names} share the resource name "${type}", so the role map applies to neither (admins only) and a PermissionProvider is never asked about them. Rename one of the tables, or give each model a policy file (node strut make:policy).`,
    )
  }
}

/**
 * The {@link AmbiguousResourceTypesCheck.governed} rule for the app at `basePath`: the model has
 * its own controller (`app/http/controllers/<model>.controller.ts`, whose `fallbackPolicy()`
 * decides) or `discover` finds its policy in `app/policies`. Same rule as `node strut permissions`.
 *
 * @example
 * governedModels('/srv/app', (name) => registry.discover({ name }))('Person') // Promise<boolean>
 */
export function governedModels(
  basePath: string,
  discover: (model: string) => Promise<unknown>,
): (model: string) => Promise<boolean> {
  return async (model) =>
    existsSync(join(basePath, 'app', 'http', 'controllers', `${kebabCase(model)}.controller.ts`)) ||
    (await discover(model)) !== undefined
}
