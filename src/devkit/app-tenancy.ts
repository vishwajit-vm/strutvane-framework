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
 *   A computed value (`enabled: env('TEAMS')`) throws, and so does every other way of producing
 *   the default export or a key: `export { x as default }`, a default export that is not the
 *   object literal itself, a computed key (`['enabled']`), a getter or a method, a key spelled
 *   with escapes, more than one default export, or an import in the file (`import type` is fine).
 *   `config/index.ts` may use the imported settings only as the key's value.
 * - Only code counts: an `export default` inside a string or a comment is not the export. When
 *   the only `export default` text is inside a string, the reader can't be sure and throws.
 * - A missing `config/tenancy.ts` (with no `tenancy` key in `config/index.ts`), a file with no
 *   default export at all, or `enabled` left out all mean off, exactly as at runtime.
 *
 * @module
 */
import { literalEnd, withoutComments, withoutStrings } from '../support/source-text.ts'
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

/**
 * What {@link installTenancy} needs from an installer's context: an `InstallerContext` fits as it
 * is (its `fs` sees files staged earlier in the same run, its `answers` hold the flags).
 *
 * @example
 * const context: InstallTenancyContext = { fs: stagedFs, answers: { tenancy: true } }
 */
export interface InstallTenancyContext {
  /** The app's files, read through the installer's staged file system. */
  readonly fs: ReadableAppFs
  /** The installer's answers; only a boolean `tenancy` (`--tenancy` / `--no-tenancy`) counts. */
  readonly answers: Readonly<Record<string, unknown>>
}

/**
 * The answer an add-on installer needs before it writes a table: `{ column }` when the table must
 * carry a tenant column (`t.tenant(column)`), `undefined` when the app has no teams
 * (framework#151).
 *
 * **Why:** eight add-on installers once parsed `config/tenancy.ts` with their own regular
 * expressions, missed the JSON-style form the installer writes (`"enabled": true`) and built
 * tables without the tenant column in teams apps, which the ORM then refused at runtime
 * (`tenant_scope_missing`). This is {@link readAppTenancy} plus the flags, so every installer
 * gives the same answer as the app and the framework's own generators.
 *
 * Precedence:
 * 1. `--no-tenancy` (the answer `tenancy: false`): `undefined`, whatever the files say.
 * 2. `--tenancy` (`tenancy: true`): teams are on. The column is the one `config/tenancy.ts` names
 *    (even while it still says `enabled: false`), else `tenant_id`; a file it can't read for
 *    certain also gives `tenant_id`, because the flag already answered the question that matters.
 * 3. No boolean answer: {@link readAppTenancy} decides, and its `tenancy_unreadable` propagates so
 *    the installer can ask for the flag instead of guessing.
 *
 * @example
 * import { installTenancy } from '@strutvane/framework/devkit'
 * const tenancy = await installTenancy(ctx) // inside defineInstaller({ install(ctx) { … } })
 * // tenancy === undefined → no tenant column; otherwise t.tenant(tenancy.column)
 */
export async function installTenancy(
  context: InstallTenancyContext,
): Promise<AppTenancy | undefined> {
  const answer = context.answers['tenancy']
  if (answer === false) return undefined
  if (answer !== true) return readAppTenancy(context.fs)
  const text = await readIfExists(context.fs, TENANCY_FILE)
  if (text === undefined) return { column: DEFAULT_TENANT_COLUMN }
  try {
    const entries = tenancyFileEntries(withoutComments(text))
    return { column: entries === undefined ? DEFAULT_TENANT_COLUMN : columnOf(entries) }
  } catch (error) {
    if (error instanceof DevkitError && error.code === 'tenancy_unreadable')
      return { column: DEFAULT_TENANT_COLUMN }
    throw error
  }
}

/** The `tenancy` key of `config/index.ts` must be the skeleton's import of `./tenancy.ts`. */
function checkConfigIndex(code: string): void {
  const found = defaultExport(code)
  if (found.kind === 'none') return
  // Not `export default { … }`: the runtime gets its config tree some way we can't follow, so the
  // tree could hold a tenancy key under any spelling (a spread, a helper, another module). Refuse
  // whatever the text says, never read it as "no tenancy key".
  if (found.kind === 'other')
    throw unreadable(
      CONFIG_INDEX,
      `${found.why}, so its tenancy key cannot be read (keep the skeleton's \`export default { … }\` object)`,
    )
  const entries = topLevelEntries(found.body)
  const opaque = entries.find((entry) => entry.key === undefined && !entry.spread)
  if (opaque !== undefined)
    throw unreadable(
      CONFIG_INDEX,
      `its default export has a member whose name can't be read as text (\`${shorten(opaque.value)}\`); it could be the tenancy key`,
    )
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
  // The imported settings may appear only in the import and the key's value (an object key of
  // the same name doesn't count): any other use (an assignment such as `settings.enabled = true`)
  // could change what the runtime reads.
  const uses = withoutStrings(code).match(
    new RegExp(`(?<![\\w$.])${escapeIdentifier(local)}(?![\\w$]|\\s*:(?!:))`, 'g'),
  )
  if ((uses?.length ?? 0) > 2)
    throw unreadable(
      CONFIG_INDEX,
      `it uses the imported tenancy settings (\`${local}\`) outside the tenancy key, which could change them`,
    )
}

/** `name` with the one regular-expression character an identifier can hold (`$`) escaped. */
function escapeIdentifier(name: string): string {
  return name.replace(/\$/g, '\\$')
}

/** Whether `local` is the default import of `./tenancy.ts` (or `.js`, or no extension). */
function importsTenancyFile(code: string, local: string): boolean {
  const escaped = escapeIdentifier(local)
  return new RegExp(`\\bimport\\s+${escaped}\\s+from\\s+(['"])\\./tenancy(\\.ts|\\.js)?\\1`).test(
    code,
  )
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

/** Decide from `config/tenancy.ts` (comments already blanked). */
function tenancyFromFile(code: string): AppTenancy | undefined {
  const entries = tenancyFileEntries(code)
  // No default export at all: the runtime reads `undefined`, which is "no setting" (off).
  if (entries === undefined) return undefined
  const enabled = single(entries, 'enabled')
  if (enabled === undefined) return undefined
  if (enabled !== 'true' && enabled !== 'false')
    throw unreadable(
      TENANCY_FILE,
      `enabled is computed (\`${shorten(enabled)}\`), not the literal true or false`,
    )
  if (enabled === 'false') return undefined
  return { column: columnOf(entries) }
}

/**
 * The top-level members of `config/tenancy.ts`'s default export (comments already blanked), or
 * `undefined` when the file has no default export. Throws `tenancy_unreadable` for every shape
 * the text can't prove (an import, an export list, a spread, a computed key, …).
 */
function tenancyFileEntries(code: string): readonly Entry[] | undefined {
  // Plain data only: an import (other than `import type`) could bring code that changes the
  // exported object after the file is read (a module may even import itself).
  if (
    /(?<![\w$.])import\s*(?:\(|[\w$*{'"`])/.test(
      withoutStrings(code).replace(/\bimport\s+type\b/g, ''),
    )
  )
    throw unreadable(TENANCY_FILE, 'it imports code; keep it plain data (`import type` is fine)')
  const found = defaultExport(code)
  if (found.kind === 'none') return undefined
  if (found.kind === 'other')
    throw unreadable(
      TENANCY_FILE,
      `${found.why} (write \`export default { enabled: …, column: … }\`)`,
    )
  const entries = topLevelEntries(found.body)
  if (entries.some((entry) => entry.spread))
    throw unreadable(TENANCY_FILE, 'a spread (`...`) in it could set enabled or column')
  const opaque = entries.find((entry) => entry.key === undefined)
  if (opaque !== undefined)
    throw unreadable(
      TENANCY_FILE,
      `a member whose name can't be read as text (\`${shorten(opaque.value)}\`: a computed key, getter, method or escaped name) could set enabled or column`,
    )
  return entries
}

/** The quoted `column` of the file's members, or {@link DEFAULT_TENANT_COLUMN} when it names none. */
function columnOf(entries: readonly Entry[]): string {
  const column = single(entries, 'column')
  if (column === undefined) return DEFAULT_TENANT_COLUMN
  const name = /^(['"`])([^'"`\\$]*)\1$/.exec(column)?.[2]
  if (name === undefined)
    throw unreadable(TENANCY_FILE, `column is computed (\`${shorten(column)}\`), not a quoted name`)
  if (!IDENTIFIER.test(name))
    throw unreadable(
      TENANCY_FILE,
      `column "${shorten(name)}" is not a column name (lowercase letters, digits and _, starting with a letter or _)`,
    )
  return name
}

/** The value of `key` when it appears exactly once; throws when it appears more than once. */
function single(entries: readonly Entry[], key: string): string | undefined {
  const found = entries.filter((entry) => entry.key === key)
  if (found.length > 1) throw unreadable(TENANCY_FILE, `it sets ${key} more than once`)
  return found[0]?.value
}

/** One top-level member of an object literal. */
interface Entry {
  /**
   * The property name (quotes removed); `undefined` for a spread and for any member whose name
   * can't be read as plain text (a computed key, a getter, a method, a name with escapes).
   */
  readonly key: string | undefined
  /** The value's source text, trimmed (a shorthand `tenancy` has the value `tenancy`). */
  readonly value: string
  readonly spread: boolean
}

/** What a file's default export is, as far as text can tell. */
type DefaultExport =
  /** No default export anywhere, not even as text inside a string. */
  | { readonly kind: 'none' }
  /** Exactly one `export default { … }` whose object literal is the whole exported value. */
  | { readonly kind: 'object'; readonly body: string }
  /** Anything else, with the reason in words. */
  | { readonly kind: 'other'; readonly why: string }

/** Tokens that continue an expression onto the next line, so ASI does not end the export there. */
const CONTINUES = /^(?:[.[(?:|&+\-*/%,=<>^`]|in\b|instanceof\b)/

/** Operators that, at bracket depth 0 after a type, would make a new expression of the export. */
const VALUE_OPERATOR = /^(?:\|\||&&|[?,=+\-*/%!^~])/

/** Whether a value operator (or the word `in` / `instanceof`) starts at `index` of `text`. */
function atValueOperator(text: string, index: number): boolean {
  const rest = text.slice(index)
  if (VALUE_OPERATOR.test(rest)) return true
  return /^(?:in|instanceof)\b/.test(rest) && !/[\w$]/.test(text[index - 1] ?? '')
}

/**
 * Find the default export of `code` (comments already blanked) by scanning **code only**:
 * strings are blanked first, so a decoy `'export default { enabled: false }'` before the real
 * export is invisible. Fails closed on every shape the text can't prove (RFC-0029 §2.3).
 */
function defaultExport(code: string): DefaultExport {
  const scan = withoutStrings(code)
  if (/\bas\s+default\b/.test(scan) || /\bexport\s*\{[^}]*\bdefault\b/.test(scan))
    return {
      kind: 'other',
      why: 'it exports its default through an export list (`export { … as default }`)',
    }
  const starts = [...scan.matchAll(/\bexport\s+default\b/g)]
  if (starts.length === 0) {
    // Nothing in code. If the words appear inside a string, a regular-expression literal may have
    // hidden real code from the scan: don't answer "none" then.
    if (/\bexport\s+default\b|\bas\s+default\b/.test(code))
      return { kind: 'other', why: 'its only `export default` text is inside a string' }
    return { kind: 'none' }
  }
  if (starts.length > 1) return { kind: 'other', why: 'it has more than one `export default`' }
  const [start] = starts
  const after = (start?.index ?? 0) + (start?.[0].length ?? 0)
  const open = after + (scan.slice(after).length - scan.slice(after).trimStart().length)
  if (scan[open] !== '{')
    return { kind: 'other', why: 'its default export is not an object literal' }
  const close = matchingBrace(code, open)
  if (close === undefined)
    return { kind: 'other', why: 'its default export object literal does not close' }
  if (!endsTheExport(scan.slice(close + 1)))
    return {
      kind: 'other',
      why: 'its default export continues past the object literal, so the literal is not the whole value',
    }
  return { kind: 'object', body: code.slice(open + 1, close) }
}

/**
 * Whether `tail` (the code right after the object literal's `}`) ends the export statement with
 * the literal as its whole value: nothing but optional `satisfies T` / `as T` (erased types),
 * then `;`, a line break that ASI ends the statement at, or the end of the file. Anything it
 * can't prove is "no" (the caller then throws `tenancy_unreadable`).
 */
function endsTheExport(tail: string): boolean {
  let index = tail.length - tail.replace(/^[ \t]+/, '').length
  if (!/^(?:satisfies|as)\b/.test(tail.slice(index))) return statementEnds(tail.slice(index))
  // Inside a type: brackets (including `<…>`) nest; at depth 0 only names, `.`, `|`, `&` and
  // quotes (literal types) may appear before the statement ends.
  let depth = 0
  for (; index < tail.length; index++) {
    const char = tail[index] ?? ''
    if (depth === 0) {
      if (char === ';' || char === '\n') return statementEnds(tail.slice(index))
      if (atValueOperator(tail, index)) return false
    }
    if ('{[(<'.includes(char)) depth++
    else if ('}])>'.includes(char) && --depth < 0) return false
  }
  return depth === 0
}

/** Whether `rest` (starting at `;`, a line break, spaces or the end) ends the statement there. */
function statementEnds(rest: string): boolean {
  const trimmed = rest.replace(/^[ \t]+/, '')
  if (trimmed === '' || trimmed.startsWith(';')) return true
  if (!/^\r?\n/.test(trimmed)) return false
  return !CONTINUES.test(trimmed.trimStart())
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
  // A quoted name with a backslash (`'enab\u006ced'`) is left unread: escapes could spell any key.
  const named = /^(?:(['"`])([^'"`\\]*)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(part)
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
