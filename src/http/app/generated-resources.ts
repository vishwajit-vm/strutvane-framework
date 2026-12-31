/**
 * Who may use a generated CRUD resource that has no `app/policies/<model>.policy.ts`: the
 * `generatedResources` setting of `config/api.ts` (acceptance B-02, 0.5.6; moved in 0.6).
 *
 * - `'admin-only'` (the default, what every release before 0.5.6 did): admins only.
 * - `'role-map'` (opt in): the role map of the bound `PermissionProvider` decides
 *   (`role-map-policy.ts`), admins always. Without a provider it is admins only again.
 *
 * Why opt in and not the new default: in an app whose roles grant `*` patterns (the skeleton's
 * `member` role has `*.viewAny`, `*.view`, `*.create`), switching on upgrade would hand those
 * roles every policy-less resource without anyone deciding it. `node strut permissions` lists,
 * per role, what the opt-in would open before you turn it on. RFC-0027 §10 Q1 keeps it opt in for
 * 0.6.
 *
 * **Why `config/api.ts` (0.6, RFC-0027 §10 Q2):** 0.5.6 read the key from the app's
 * `config/auth.ts`, a file the auth package owns. That read is not one of the six connections of
 * docs/17 §2 (D23), so it moves to a file the framework owns: `config/api.ts`, which RFC-0010
 * already gives the framework for API settings that are not routing. 0.6 still reads the old key,
 * with one warning per boot naming the new place; 0.7 stops reading it. When both files set it they
 * must agree, or boot stops, so the framework and the auth package can never act on two different
 * answers (the same rule RFC-0010 gives `config/api.ts` `prefix`).
 *
 * The names follow `newModelDefaults` (`'inherit-role-patterns'` / `'admin-only'`) in the auth file.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type GeneratedResourcesAccess, GeneratedResourcesToken } from '../../core/tokens.ts'
import { BootError } from '../../foundation/boot-error.ts'
import type { ConfigRepository } from '../../foundation/config.ts'
import { readConfigFile } from '../../foundation/config-file.ts'
import { maybeCurrentApplication } from '../../foundation/current.ts'
import type { EnvSource } from '../../foundation/env.ts'

export { type GeneratedResourcesAccess, GeneratedResourcesToken }

const ACCESS: ReadonlySet<string> = new Set<GeneratedResourcesAccess>(['admin-only', 'role-map'])

/** The file a `generatedResources` value came from: the framework's own, or the 0.5.x place. */
export type GeneratedResourcesSource = 'config/api.ts' | 'config/auth.ts'

/**
 * Validate a `generatedResources` value: `undefined` is the default, `'admin-only'`; anything
 * else that isn't one of the two names stops the boot, so a typo can never open resources.
 *
 * @example
 * parseGeneratedResources('role-map') // 'role-map'
 * parseGeneratedResources('rolemap') // throws BootError invalid_generated_resources
 */
export function parseGeneratedResources(
  value: unknown,
  source: GeneratedResourcesSource = 'config/api.ts',
): GeneratedResourcesAccess {
  if (value === undefined) return 'admin-only'
  if (typeof value === 'string' && ACCESS.has(value)) return value as GeneratedResourcesAccess
  throw new BootError(
    'invalid_generated_resources',
    `${source} sets generatedResources to ${JSON.stringify(value)}.`,
    "Use 'admin-only' (the default: resources without a policy file serve admins only) or 'role-map' (the role map of the permission provider decides, admins always), in config/api.ts.",
  )
}

/** Where {@link readGeneratedResources} reads from, and where it reports. */
export interface GeneratedResourcesReadOptions {
  /** The raw environment, for a `config/api.ts` that is a `defineConfig` file not in the tree. */
  readonly env: EnvSource
  /** Receives the one deprecation warning when the value still comes from `config/auth.ts`. */
  readonly warn: (message: string) => void
}

/**
 * The setting of the app at `basePath`, read at boot:
 *
 * 1. `api.generatedResources`: the config tree when the app lists `api` there, else
 *    `config/api.ts` (plain data or a `defineConfig` file);
 * 2. else, until 0.7, `auth.generatedResources` (the config tree, else the plain-data
 *    `config/auth.ts`) with one warning naming `config/api.ts`;
 * 3. else `'admin-only'`.
 *
 * Both set and equal: the value, with the warning (remove the old key once the auth package reads
 * the framework's setting). Both set and different: boot stops (`invalid_generated_resources`),
 * naming both values. A `config/auth.ts` that can't be loaded counts as not setting it (the auth
 * package reports that file itself); a `config/api.ts` that throws stops the boot.
 *
 * @example
 * await readGeneratedResources('/srv/blog', config, { env: process.env, warn: logger.warn }) // 'admin-only'
 */
export async function readGeneratedResources(
  basePath: string,
  config: ConfigRepository,
  options: GeneratedResourcesReadOptions,
): Promise<GeneratedResourcesAccess> {
  const api = config.has('api')
    ? config.get('api')
    : await readConfigFile(basePath, 'api', options.env)
  const current = keyOf(api)
  const legacy = keyOf(await readAuthConfig(basePath, config))
  if (legacy === undefined) return parseGeneratedResources(current, 'config/api.ts')
  const old = parseGeneratedResources(legacy, 'config/auth.ts')
  if (current === undefined) {
    options.warn(
      `config/auth.ts sets generatedResources: '${old}'. That key moved to config/api.ts in framework 0.6 and is no longer read from config/auth.ts from 0.7. Add generatedResources: '${old}' to config/api.ts (listed in config/index.ts), then remove it from config/auth.ts once your permission package (@strutvane/auth) reads the framework's setting.`,
    )
    return old
  }
  const now = parseGeneratedResources(current, 'config/api.ts')
  if (now !== old)
    throw new BootError(
      'invalid_generated_resources',
      `config/api.ts sets generatedResources to '${now}', but config/auth.ts sets it to '${old}'.`,
      `Keep one answer: set it in config/api.ts and remove generatedResources from config/auth.ts (or make both say the same until your permission package reads config/api.ts's setting).`,
    )
  options.warn(
    `config/auth.ts still sets generatedResources ('${old}', the same as config/api.ts). The framework reads config/api.ts; remove the key from config/auth.ts once your permission package (@strutvane/auth) reads the framework's setting. config/auth.ts is no longer read for it from 0.7.`,
  )
  return now
}

/** `generatedResources` of a config object, or `undefined` when it isn't an object or lacks it. */
function keyOf(settings: unknown): unknown {
  return typeof settings === 'object' && settings !== null
    ? Reflect.get(settings, 'generatedResources')
    : undefined
}

/**
 * The auth settings of the app at `basePath`: `auth` in the config tree when the app lists it
 * there, else the plain-data `config/auth.ts`. `undefined` when neither exists or the file can't be
 * loaded.
 *
 * Deprecated reads, kept until 0.7 (RFC-0027 §10 Q2): the old place of `generatedResources`
 * (above), and the role names of the `node strut permissions` report when the permission provider
 * has no `roleNames()`.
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
