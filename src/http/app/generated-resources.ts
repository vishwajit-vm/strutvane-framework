/**
 * Who may use a generated CRUD resource that has no `app/policies/<model>.policy.ts`: the
 * `generatedResources` setting of `config/auth.ts` (acceptance B-02, 0.5.6).
 *
 * - `'admin-only'` (the default, what every release before 0.5.6 did): admins only.
 * - `'role-map'` (opt in): the role map of the bound `PermissionProvider` decides
 *   (`role-map-policy.ts`), admins always. Without a provider it is admins only again.
 *
 * Why opt in and not the new default: in an app whose roles grant `*` patterns (the skeleton's
 * `member` role has `*.viewAny`, `*.view`, `*.create`), switching on upgrade would hand those
 * roles every policy-less resource without anyone deciding it. `node strut permissions` lists,
 * per role, what the opt-in would open before you turn it on.
 *
 * The names follow `newModelDefaults` (`'inherit-role-patterns'` / `'admin-only'`) in the same file.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Token, token } from '../../core/container.ts'
import { BootError } from '../../foundation/boot-error.ts'
import type { ConfigRepository } from '../../foundation/config.ts'
import { maybeCurrentApplication } from '../../foundation/current.ts'

/**
 * The two answers of `generatedResources` in `config/auth.ts`.
 *
 * @example
 * const access: GeneratedResourcesAccess = 'role-map'
 */
export type GeneratedResourcesAccess = 'admin-only' | 'role-map'

const ACCESS: ReadonlySet<string> = new Set<GeneratedResourcesAccess>(['admin-only', 'role-map'])

/**
 * The app's setting, bound at boot. Read through {@link generatedResourcesAccess}, which answers
 * `'admin-only'` whenever it is missing (fail closed).
 */
export const GeneratedResourcesToken: Token<GeneratedResourcesAccess> =
  token<GeneratedResourcesAccess>('strutvane.generatedResources')

/**
 * Validate a `generatedResources` value: `undefined` is the default, `'admin-only'`; anything
 * else that isn't one of the two names stops the boot, so a typo can never open resources.
 *
 * @example
 * parseGeneratedResources('role-map') // 'role-map'
 * parseGeneratedResources('rolemap') // throws BootError invalid_generated_resources
 */
export function parseGeneratedResources(value: unknown): GeneratedResourcesAccess {
  if (value === undefined) return 'admin-only'
  if (typeof value === 'string' && ACCESS.has(value)) return value as GeneratedResourcesAccess
  throw new BootError(
    'invalid_generated_resources',
    `config/auth.ts sets generatedResources to ${JSON.stringify(value)}.`,
    "Use 'admin-only' (the default: resources without a policy file serve admins only) or 'role-map' (the roles of config/auth.ts decide, admins always).",
  )
}

/**
 * The setting of the app at `basePath`: `auth.generatedResources` in the config tree when the app
 * lists `auth` there, else the plain-data `config/auth.ts` (what `@strutvane/auth` reads). A file
 * that can't be loaded counts as the default (the auth package reports it itself).
 *
 * @example
 * await readGeneratedResources('/srv/blog', config) // 'admin-only'
 */
export async function readGeneratedResources(
  basePath: string,
  config: ConfigRepository,
): Promise<GeneratedResourcesAccess> {
  const auth = await readAuthConfig(basePath, config)
  const value: unknown =
    typeof auth === 'object' && auth !== null ? Reflect.get(auth, 'generatedResources') : undefined
  return parseGeneratedResources(value)
}

/**
 * The auth settings of the app at `basePath`, from the same place {@link readGeneratedResources}
 * reads them: `auth` in the config tree when the app lists it there, else the plain-data
 * `config/auth.ts`. `undefined` when neither exists or the file can't be loaded.
 *
 * @example
 * Reflect.get(await readAuthConfig('/srv/blog', config) ?? {}, 'roles')
 */
export async function readAuthConfig(basePath: string, config: ConfigRepository): Promise<unknown> {
  return config.has('auth') ? config.get('auth') : await authFile(basePath)
}

async function authFile(basePath: string): Promise<unknown> {
  const file = join(basePath, 'config', 'auth.ts')
  if (!existsSync(file)) return undefined
  try {
    const module = (await import(pathToFileURL(file).href)) as { readonly default?: unknown }
    return module.default
  } catch {
    // Not this module's file to report on: the auth package loads it and says what is wrong.
    return undefined
  }
}

/**
 * The current app's setting, or `'admin-only'` outside an app or when it was never bound.
 *
 * @example
 * generatedResourcesAccess() // 'admin-only'
 */
export function generatedResourcesAccess(): GeneratedResourcesAccess {
  const container = maybeCurrentApplication()?.container
  return container?.has(GeneratedResourcesToken) === true
    ? container.make(GeneratedResourcesToken)
    : 'admin-only'
}
