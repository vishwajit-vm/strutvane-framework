/**
 * The tenancy an app declares, read as **text** and never run (RFC-0029 §2.2–§2.3).
 *
 * **Why text:** installers and generators run before the app can boot, and must never execute
 * app code. `config/tenancy.ts` is plain data on purpose (`node strut migrate` and `db:seed`
 * import it the same way), so its answer can be read from the source.
 *
 * **Why one reader:** before this, the console's generators and five add-on installers each
 * parsed the file with their own regular expressions, and each guessed "off" for anything it
 * didn't understand. A wrong "off" makes an installer write a table without the tenant column
 * into a teams app. This reader is the single implementation, and it **never guesses "off"**: it
 * answers only when the files say so for certain, and throws `tenancy_unreadable` otherwise.
 *
 * What the runtime reads, and therefore what this mirrors (`configureTenancy`, CONSISTENCY #90):
 * the `tenancy` key of `config/index.ts` when the app lists one, else `config/tenancy.ts`. So:
 *
 * - `config/index.ts` may give `tenancy` only the skeleton's value: the default import of
 *   `./tenancy.ts`, bare or wrapped as `defineConfig(() => imported)`. Anything else (another
 *   file, an inline object, a spread that could carry the key) throws.
 * - `config/tenancy.ts` must `export default { … }` an object literal whose `enabled` is the
 *   literal `true` or `false`, and whose `column` (when teams are on) is a literal identifier.
 *   A computed value (`enabled: env('TEAMS')`) throws.
 * - A missing `config/tenancy.ts` (with no `tenancy` key in `config/index.ts`), a file without a
 *   default export, or `enabled` left out all mean off, exactly as at runtime.
 *
 * @module
 */
import { literalEnd, withoutComments } from '../support/source-text.ts'
import { DevkitError } from './errors.ts'

/** The tenant column `t.tenant()` uses when `config/tenancy.ts` names none. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

/** Where the tenancy switch lives, relative to the app root. */
export const TENANCY_FILE = 'config/tenancy.ts'

/** The config index whose `tenancy` key the runtime reads first. */
const CONFIG_INDEX = 'config/index.ts'

/**
 * The read half of a file system: what {@link readAppTenancy} needs. A devkit `StagedFs` fits, so
 * a dry run sees its own staged edits; the console passes one backed by the disk.
 *
 * @example
 * const fs: ReadableAppFs = { exists: async (p) => p === 'config/tenancy.ts', read: async () => 'export default { enabled: false }' }
 */
export interface ReadableAppFs {
  /** Whether the project-relative `path` exists. */
  exists(path: string): Promise<boolean>
  /** The UTF-8 text of the project-relative `path`. */
  read(path: string): Promise<string>
}

/**
 * The app's tenancy, as installers and generators need it.
 *
 * @example
 * const tenancy: AppTenancy = { column: 'team_id' }
 */
export interface AppTenancy {
  /** The tenant column every team table carries (`config/tenancy.ts` `column`). */
  readonly column: string
}

/**
 * The texts {@link tenancyFromSources} decides from; `undefined` for a file that doesn't exist.
 *
 * @example
 * const sources: TenancySources = { tenancy: 'export default { enabled: true }', index: undefined }
 */
export interface TenancySources {
  /** `config/tenancy.ts`. */
  readonly tenancy: string | undefined
  /** `config/index.ts`. */
  readonly index: string | undefined
}

/**
 * The tenancy the app declares: `{ column }` when teams are on, `undefined` when they are off or
 * `config/tenancy.ts` is missing. Throws `DevkitError` `tenancy_unreadable` when the answer
 * can't be read with certainty; an installer then asks for its own `--tenancy` / `--no-tenancy`
 * flag, which always wins over this reader.
 *
 * @example
 * import { readAppTenancy } from '@strutvane/framework/devkit'
 * const tenancy = await readAppTenancy(context.fs) // { column: 'tenant_id' } in a teams app
 */
export async function readAppTenancy(fs: ReadableAppFs): Promise<AppTenancy | undefined> {
  const [tenancy, index] = await Promise.all([
    readIfExists(fs, TENANCY_FILE),
    readIfExists(fs, CONFIG_INDEX),
  ])
  return tenancyFromSources({ tenancy, index })
}

async function readIfExists(fs: ReadableAppFs, path: string): Promise<string | undefined> {
  return (await fs.exists(path)) ? fs.read(path) : undefined
}

/**
 * {@link readAppTenancy} for texts already in hand: the one rule set, synchronous, for callers
 * that read files themselves (the console's generators read the disk).
 *
 * @example
 * tenancyFromSources({ tenancy: 'export default { enabled: true, column: "team_id" }', index: undefined })
 * // { column: 'team_id' }
 */
export function tenancyFromSources(sources: TenancySources): AppTenancy | undefined {
  if (sources.index !== undefined) checkConfigIndex(withoutComments(sources.index))
  if (sources.tenancy === undefined) return undefined
  return tenancyFromFile(withoutComments(sources.tenancy))
}

/** The `tenancy` key of `config/index.ts` must be the skeleton's import of `./tenancy.ts`. */
function checkConfigIndex(code: string): void {
  const body = defaultObjectBody(code)
  // No `export default { … }`: the runtime gets its config tree some other way we can't follow.
  if (body === undefined) {
    if (/\btenancy\b/.test(code))
      throw unreadable(
        CONFIG_INDEX,
        'its default export is not an object literal, so its tenancy key cannot be read',
      )
    return
  }
  const entries = topLevelEntries(body)
  const tenancy = entries.filter((entry) => entry.key === 'tenancy')
  if (tenancy.length === 0) {
    if (entries.some((entry) => entry.spread))
      throw unreadable(
        CONFIG_INDEX,
        'a spread (`...`) in its default export could give the tenancy key a value',
      )
    return
  }
  if (tenancy.length > 1) throw unreadable(CONFIG_INDEX, 'it lists the tenancy key more than once')
  const [entry] = tenancy
  const value = entry?.value ?? ''
  const local =
    /^defineConfig\(\s*\(\s*\)\s*=>\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(value)?.[1] ??
    (/^[A-Za-z_$][\w$]*$/.test(value) ? value : undefined)
  if (local === undefined || !importsTenancyFile(code, local))
    throw unreadable(
      CONFIG_INDEX,
      "its tenancy key is not the skeleton's `tenancy: defineConfig(() => settings)` over `import settings from './tenancy.ts'`",
    )
}

/** Whether `local` is the default import of `./tenancy.ts` (or `.js`, or no extension). */
function importsTenancyFile(code: string, local: string): boolean {
  const escaped = local.replace(/\$/g, '\\$')
  return new RegExp(`\\bimport\\s+${escaped}\\s+from\\s+(['"])\\./tenancy(\\.ts|\\.js)?\\1`).test(
    code,
  )
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

/** Decide from `config/tenancy.ts` (comments already blanked). */
function tenancyFromFile(code: string): AppTenancy | undefined {
  // No default export at all: the runtime reads `undefined`, which is "no setting" (off).
  if (!/\bexport\s+default\b/.test(code)) return undefined
  const body = defaultObjectBody(code)
  if (body === undefined)
    throw unreadable(
      TENANCY_FILE,
      'its default export is not an object literal (`export default { enabled: …, column: … }`)',
    )
  const entries = topLevelEntries(body)
  if (entries.some((entry) => entry.spread))
    throw unreadable(TENANCY_FILE, 'a spread (`...`) in it could set enabled or column')
  const enabled = single(entries, 'enabled')
  if (enabled === undefined) return undefined
  if (enabled !== 'true' && enabled !== 'false')
    throw unreadable(
      TENANCY_FILE,
      `enabled is computed (\`${shorten(enabled)}\`), not the literal true or false`,
    )
  if (enabled === 'false') return undefined
  const column = single(entries, 'column')
  if (column === undefined) return { column: DEFAULT_TENANT_COLUMN }
  const name = /^(['"`])([^'"`\\$]*)\1$/.exec(column)?.[2]
  if (name === undefined)
    throw unreadable(TENANCY_FILE, `column is computed (\`${shorten(column)}\`), not a quoted name`)
  if (!IDENTIFIER.test(name))
    throw unreadable(
      TENANCY_FILE,
      `column "${shorten(name)}" is not a column name (lowercase letters, digits and _, starting with a letter or _)`,
    )
  return { column: name }
}

/** The value of `key` when it appears exactly once; throws when it appears more than once. */
function single(entries: readonly Entry[], key: string): string | undefined {
  const found = entries.filter((entry) => entry.key === key)
  if (found.length > 1) throw unreadable(TENANCY_FILE, `it sets ${key} more than once`)
  return found[0]?.value
}

/** One top-level member of an object literal. */
interface Entry {
  /** The property name (quotes removed); `undefined` for a spread or a computed key. */
  readonly key: string | undefined
  /** The value's source text, trimmed (a shorthand `tenancy` has the value `tenancy`). */
  readonly value: string
  readonly spread: boolean
}

/**
 * The text between the braces of `export default { … }` (optionally followed by `satisfies X` or
 * `as const`), or `undefined` when the default export is anything else.
 */
function defaultObjectBody(code: string): string | undefined {
  const match = /\bexport\s+default\s*\{/.exec(code)
  if (match === null) return undefined
  const open = match.index + match[0].length - 1
  const close = matchingBrace(code, open)
  if (close === undefined) return undefined
  return code.slice(open + 1, close)
}

/** The index of the `}` that closes the `{` at `open`, skipping strings and nested brackets. */
function matchingBrace(code: string, open: number): number | undefined {
  let depth = 0
  for (let index = open; index < code.length; index++) {
    const char = code[index]
    if (char === "'" || char === '"' || char === '`') {
      index = literalEnd(code, index, char) - 1
      continue
    }
    if (char === '{' || char === '(' || char === '[') depth++
    if (char === '}' || char === ')' || char === ']') {
      depth--
      if (depth === 0) return char === '}' ? index : undefined
    }
  }
  return undefined
}

/** Split an object literal's body at its top-level commas into entries. */
function topLevelEntries(body: string): Entry[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < body.length; index++) {
    const char = body[index]
    if (char === "'" || char === '"' || char === '`') {
      index = literalEnd(body, index, char) - 1
      continue
    }
    if (char === '{' || char === '(' || char === '[') depth++
    else if (char === '}' || char === ')' || char === ']') depth--
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(start, index))
      start = index + 1
    }
  }
  parts.push(body.slice(start))
  return parts
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map(entryOf)
}

function entryOf(part: string): Entry {
  if (part.startsWith('...')) return { key: undefined, value: part.slice(3).trim(), spread: true }
  const named = /^(?:(['"`])([^'"`]*)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(part)
  if (named !== null)
    return { key: named[2] ?? named[3], value: (named[4] ?? '').trim(), spread: false }
  // A shorthand property (`tenancy`) or a method/computed key we don't interpret.
  if (/^[A-Za-z_$][\w$]*$/.test(part)) return { key: part, value: part, spread: false }
  return { key: undefined, value: part, spread: false }
}

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, ' ')
  return flat.length > 60 ? `${flat.slice(0, 57)}...` : flat
}

function unreadable(file: string, why: string): DevkitError {
  return new DevkitError(
    'tenancy_unreadable',
    `Cannot tell whether this app has teams: ${file} ${why}. Installers and generators read it as text and never run it, so they will not guess. ` +
      `Write \`enabled: true\` or \`enabled: false\` (and a quoted \`column\`) in ${TENANCY_FILE}, or pass the installer's --tenancy / --no-tenancy flag.`,
  )
}
