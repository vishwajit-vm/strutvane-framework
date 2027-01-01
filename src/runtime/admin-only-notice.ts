/**
 * The note `node strut migrate` prints when it registers resources that only admins can use yet
 * (acceptance #126). Generated resources without a policy file serve admins only (deny by
 * default); in a teams app that is why team owners and members get 403, and nothing said so.
 *
 * Config and policy files are read as text, never run: generation can't execute app code.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { policyFile } from '../auth/policies.ts'
import { withoutComments } from '../support/source-text.ts'
import type { GeneratedResource } from './resource-generation.ts'

/** `generatedResources: 'role-map'` written as code (comments blanked) in a config file. */
const ROLE_MAP_OPT_IN = /\bgeneratedResources\s*:\s*(['"`])role-map\1/

/**
 * Does the app opt in to the role map for generated resources? Read as text, never run
 * (generation can't execute app code), from `config/auth.ts` and `config/api.ts` (where 0.6
 * moves the key). Used only to word a hint, never to decide access: the booted app reads the
 * real setting and fails closed.
 */
function optsInToRoleMap(root: string): boolean {
  return ['auth.ts', 'api.ts'].some((name) => {
    const file = join(root, 'config', name)
    return existsSync(file) && ROLE_MAP_OPT_IN.test(withoutComments(readFileSync(file, 'utf8')))
  })
}

/**
 * The note `migrate` prints after announcing new resources that only admins can use yet
 * (acceptance #126): resources served by the generated controller, with no policy file, in an
 * app that signs people in (`config/auth.ts`) and hasn't opted in to the role map. In a teams
 * app that is why team owners and members get 403, and nothing said so. `undefined` when there
 * is nothing to say.
 *
 * The default stays admins only (deny by default); this only names the two ways to open it.
 *
 * @example
 * adminOnlyNotice(root, generation.added)
 * // "Only admins can use Product yet: it has no policy file, so team owners and members get 403 …"
 */
export function adminOnlyNotice(
  root: string,
  added: readonly GeneratedResource[],
): string | undefined {
  if (!existsSync(join(root, 'config', 'auth.ts')) || optsInToRoleMap(root)) return undefined
  const names = added
    .filter((resource) => !resource.ownController && policyFile(root, resource.model) === undefined)
    .map((resource) => resource.model)
  const [first] = names
  if (first === undefined) return undefined
  const teams = existsSync(join(root, 'config', 'tenancy.ts'))
  const refused = teams
    ? 'team owners and members get 403 (forbidden) on them'
    : 'other signed-in users get 403 (forbidden) on them'
  return `Only admins can use ${names.join(', ')} yet: ${names.length === 1 ? 'it has' : 'they have'} no policy file, so ${refused}. Write the rules in a policy (node strut make:policy ${first}), or let the roles of config/auth.ts decide with generatedResources: 'role-map' there (node strut permissions lists what that would open first).`
}
