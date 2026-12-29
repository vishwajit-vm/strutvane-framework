/**
 * Which designs `node strut design:use` may install: derived from the catalogue, never a list in
 * this package (strutvane-framework#83, RFC-0028 §4 "Known exception", decision #156).
 *
 * **Why.** Blueprint 18 §3.3 says nothing should hard-code a package name. `design:use` used to
 * carry `DESIGNS = ['crisp', 'vivid']`, so every new design (Strata) needed a framework release.
 * Now a design is any catalogue package that says it is one:
 *
 * - its name is `@strutvane/design-<id>` (the first-party scope, the same catalogue `node strut
 *   add` lists), and
 * - its package.json declares `"strutvane": { "kind": "design", "id": "<id>" }` with the same id.
 *
 * **Still an install allowlist (fail closed).** The list decides what gets installed, so every
 * doubt is a refusal, before anything is installed or written:
 *
 * - a malformed id (anything but `[a-z][a-z0-9-]*`, at most 40 characters) never reaches npm;
 * - a name the registry does not know is `unknown_design`;
 * - a package without the `strutvane` block, with another `kind`, or with another `id` is
 *   refused (`design_not_declared`, `design_id_mismatch`): the catalogue must say it is a design;
 * - when the registry can't be asked (offline, a proxy, npm missing, an unreadable answer) the
 *   command stops (`design_catalogue_unavailable`) instead of guessing. A design that is already
 *   installed is checked from its own package.json in `node_modules`, so switching back to it
 *   works offline.
 *
 * **The first-party fallback.** {@link KNOWN_DESIGNS} (crisp, strata, vivid: the designs RFC-0028
 * and ADR-0024 ship) is the catalogue's fallback, not its source of truth. A known design is used
 * when the registry can't be asked (the install itself then talks to the registry, exactly as
 * `design:use crisp` / `vivid` always did) and when its package has no `strutvane` block at all
 * (`@strutvane/design-vivid@0.5.0` was published before the block existed). A known design whose
 * block says something else (another `kind` or `id`) is still refused: a declaration that
 * contradicts the name is never overridden.
 *
 * Text from the registry is untrusted: ids are checked against the pattern above, and anything
 * echoed in a message goes through {@link printable}.
 *
 * @module
 */
import type { CommandContext, Project } from '../framework/command.ts'
import { CliError } from '../framework/errors.ts'
import { EXIT } from '../framework/exit-codes.ts'
import { printable } from '../framework/printable.ts'
import { readInstalledPackage, strutvaneField } from '../project/project.ts'
import { CATALOGUE_URL, searchCatalogue } from './catalogue.ts'
import { installSpec } from './packages.ts'

/** Every design package's name starts with this; the rest is the design id. */
const DESIGN_PREFIX = '@strutvane/design-'

/** A design id: what `design:use` takes and `config/ui.ts` records. */
const DESIGN_ID = /^[a-z][a-z0-9-]{0,39}$/

/** At most this many catalogue candidates are checked when listing designs for a hint. */
const MAX_LISTED = 20

/**
 * The first-party designs (RFC-0028, ADR-0024): the catalogue's fallback for a design that is not
 * installed yet when the registry can't be asked, or whose release predates the `strutvane`
 * block. Any other design is found from its own package.json, so a new one needs no change here.
 */
export const KNOWN_DESIGNS: readonly string[] = ['crisp', 'strata', 'vivid']

/** Whether `id` is one of the first-party {@link KNOWN_DESIGNS}. */
export function isKnownDesign(id: string): boolean {
  return KNOWN_DESIGNS.includes(id)
}

/** A design the catalogue declares. */
export interface DesignEntry {
  /** The id (`strata`), as `config/ui.ts` records it. */
  readonly id: string
  /** Its npm package (`@strutvane/design-strata`). */
  readonly package: string
}

/** Why a package is not a usable design (each is its own CLI error code). */
export type DesignRefusal = 'design_not_declared' | 'design_id_mismatch'

/** The outcome of {@link checkDesignManifest}. */
export type DesignCheck =
  | { readonly ok: true; readonly design: DesignEntry }
  | { readonly ok: false; readonly code: DesignRefusal; readonly declared?: string }

/** Whether `value` is a well-formed design id (safe to put in a package name and a command). */
export function isDesignId(value: string): boolean {
  return DESIGN_ID.test(value)
}

/** The package of a design: `strata` → `@strutvane/design-strata`. */
export function designPackage(id: string): string {
  return `${DESIGN_PREFIX}${id}`
}

/** The design id of a package name, or `undefined` when it is not a well-formed design package. */
export function designIdOf(packageName: string): string | undefined {
  if (!packageName.startsWith(DESIGN_PREFIX)) return undefined
  const id = packageName.slice(DESIGN_PREFIX.length)
  return isDesignId(id) ? id : undefined
}

/**
 * Does the package's `strutvane` field declare it a design, with the id its name implies? Pure:
 * reads only the value it is given (from `node_modules` or from the registry).
 *
 * @example
 * checkDesignManifest('@strutvane/design-strata', { kind: 'design', id: 'strata' })
 * // { ok: true, design: { id: 'strata', package: '@strutvane/design-strata' } }
 * checkDesignManifest('@strutvane/design-vivid', undefined)
 * // { ok: false, code: 'design_not_declared' }
 */
export function checkDesignManifest(packageName: string, strutvane: unknown): DesignCheck {
  const id = designIdOf(packageName)
  if (
    id === undefined ||
    typeof strutvane !== 'object' ||
    strutvane === null ||
    Array.isArray(strutvane) ||
    Reflect.get(strutvane, 'kind') !== 'design'
  )
    return { ok: false, code: 'design_not_declared' }
  const declared: unknown = Reflect.get(strutvane, 'id')
  if (declared !== id)
    return {
      ok: false,
      code: 'design_id_mismatch',
      declared: typeof declared === 'string' ? printable(declared, 40) : '',
    }
  return { ok: true, design: { id, package: packageName } }
}

/**
 * {@link checkDesignManifest}, plus the first-party fallback: a known design with no `strutvane`
 * block at all (a release from before the block) is accepted. A block that says something else is
 * still refused.
 *
 * @example
 * checkCatalogueManifest('@strutvane/design-vivid', undefined) // ok (vivid 0.5.0 has no block)
 * checkCatalogueManifest('@strutvane/design-plain', undefined) // design_not_declared
 */
export function checkCatalogueManifest(packageName: string, strutvane: unknown): DesignCheck {
  const check = checkDesignManifest(packageName, strutvane)
  if (check.ok || strutvane !== undefined) return check
  const id = designIdOf(packageName)
  return id !== undefined && isKnownDesign(id)
    ? { ok: true, design: { id, package: packageName } }
    : check
}

/** The first-party fallback entry for `packageName`, or `undefined` when it is not known. */
function knownEntry(packageName: string): DesignEntry | undefined {
  const id = designIdOf(packageName)
  return id !== undefined && isKnownDesign(id) ? { id, package: packageName } : undefined
}

/** What the registry said about one package's `strutvane` field. */
type RegistryAnswer =
  | { readonly found: true; readonly strutvane: unknown }
  | { readonly found: false }
  | { readonly unavailable: string }

/**
 * Ask the registry for the `strutvane` field of `spec` (`npm view <spec> strutvane --json`). The
 * spec is a design package name (checked by the caller) with an optional dist-tag from
 * {@link installSpec}, so nothing the user typed reaches the command line unchecked.
 */
async function registryField(
  ctx: CommandContext,
  project: Project,
  spec: string,
): Promise<RegistryAnswer> {
  let result: Awaited<ReturnType<CommandContext['services']['spawn']>>
  try {
    result = await ctx.services.spawn('npm', ['view', spec, 'strutvane', '--json'], {
      cwd: project.root,
      stdio: 'pipe',
    })
  } catch (error) {
    return { unavailable: printable(error instanceof Error ? error.message : String(error), 120) }
  }
  if (result.code !== 0) {
    const code = npmErrorCode(result.stdout)
    if (code === 'E404') return { found: false }
    return { unavailable: code ?? `npm exited with code ${result.code}` }
  }
  const text = result.stdout.trim()
  // npm prints nothing (exit 0) for a package that has no such field.
  if (text === '') return { found: true, strutvane: undefined }
  try {
    return { found: true, strutvane: JSON.parse(text) as unknown }
  } catch {
    return { unavailable: 'the registry answer was not JSON' }
  }
}

/** The `error.code` of an `npm --json` failure (`{ "error": { "code": "E404" } }`), if any. */
function npmErrorCode(stdout: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const error: unknown = Reflect.get(parsed, 'error')
    if (typeof error !== 'object' || error === null) return undefined
    const code: unknown = Reflect.get(error, 'code')
    return typeof code === 'string' ? printable(code, 40) : undefined
  } catch {
    return undefined
  }
}

/** The outcome of checking one package against the catalogue. */
type PackageCheck =
  | DesignCheck
  | { readonly ok: false; readonly code: 'unknown_design' }
  | { readonly ok: false; readonly code: 'design_catalogue_unavailable'; readonly detail: string }

/** Check one package against the registry (the catalogue) alone. */
async function checkPublished(
  ctx: CommandContext,
  project: Project,
  packageName: string,
): Promise<PackageCheck> {
  const answer = await registryField(ctx, project, installSpec(packageName, ctx.version))
  if ('unavailable' in answer) {
    // A first-party design needs no registry answer to be allowed: the install asks the registry.
    const known = knownEntry(packageName)
    if (known !== undefined) return { ok: true, design: known }
    return { ok: false, code: 'design_catalogue_unavailable', detail: answer.unavailable }
  }
  if (!answer.found) return { ok: false, code: 'unknown_design' }
  return checkCatalogueManifest(packageName, answer.strutvane)
}

/** Check one package: from `node_modules` when installed (works offline), else the registry. */
async function checkPackage(
  ctx: CommandContext,
  project: Project,
  packageName: string,
): Promise<PackageCheck> {
  const installed = readInstalledPackage(project.root, packageName)
  if (installed !== undefined)
    return checkCatalogueManifest(packageName, strutvaneField(installed.manifest))
  return checkPublished(ctx, project, packageName)
}

/**
 * The designs in the catalogue: `@strutvane/design-*` packages from the registry search whose
 * published package.json declares them a design (what an install would get, not an older copy
 * in `node_modules`). `undefined` when the registry can't be asked. Used for hints only; it never
 * decides what is installed.
 *
 * @example
 * await listDesigns(ctx, project) // ['crisp', 'strata', 'vivid']
 */
export async function listDesigns(
  ctx: CommandContext,
  project: Project,
): Promise<readonly string[] | undefined> {
  const entries = await searchCatalogue(ctx, project)
  if (entries === undefined) return undefined
  const candidates = entries
    .map((entry) => entry.name)
    .filter((name) => designIdOf(name) !== undefined)
    .slice(0, MAX_LISTED)
  const checks = await Promise.all(candidates.map((name) => checkPublished(ctx, project, name)))
  return checks
    .flatMap((check) => (check.ok ? [check.design.id] : []))
    .sort((a, b) => a.localeCompare(b))
}

/**
 * The `designs` parameter of a hint: the catalogue's designs together with the first-party ones,
 * and where to look for more when the registry can't list them.
 */
async function designsHint(ctx: CommandContext, project: Project): Promise<string> {
  const listed = await listDesigns(ctx, project)
  const designs = [...new Set([...(listed ?? []), ...KNOWN_DESIGNS])].sort((a, b) =>
    a.localeCompare(b),
  )
  return listed === undefined
    ? `${designs.join(', ')}; all designs: ${CATALOGUE_URL}`
    : designs.join(', ')
}

/**
 * The design called `id`, checked against the catalogue; throws a {@link CliError} (catalog
 * message with a fix) for every refusal, before anything is installed or written.
 *
 * @example
 * const design = await resolveDesign(ctx, project, 'strata') // or throws unknown_design, …
 * await runPackageManager(ctx, project, 'add', [installSpec(design.package, ctx.version)])
 */
export async function resolveDesign(
  ctx: CommandContext,
  project: Project,
  id: string,
): Promise<DesignEntry> {
  await assertDesignId(ctx, project, id)
  const packageName = designPackage(id)
  const check = await checkPackage(ctx, project, packageName)
  if (check.ok) return check.design
  switch (check.code) {
    case 'design_catalogue_unavailable':
      throw new CliError('design_catalogue_unavailable', {
        exitCode: EXIT.FAILURE,
        params: { package: packageName, detail: check.detail },
      })
    case 'unknown_design':
      throw await unknownDesign(ctx, project, id)
    default:
      throw await refusal(ctx, project, packageName, id, check)
  }
}

/**
 * Refuse a malformed design id (`unknown_design`, exit 2) before it is used anywhere: in a
 * package name, a command line or a message.
 *
 * @example
 * await assertDesignId(ctx, project, '../../evil') // throws unknown_design
 */
export async function assertDesignId(
  ctx: CommandContext,
  project: Project,
  id: string,
): Promise<void> {
  if (!isDesignId(id)) throw await unknownDesign(ctx, project, id)
}

/**
 * Check a design that was just installed, from its own package.json (the registry answer could
 * have changed between the check and the install). A package manager without `node_modules`
 * (Yarn Plug'n'Play) leaves nothing to read; the registry check then stands.
 */
export async function verifyInstalledDesign(
  ctx: CommandContext,
  project: Project,
  design: DesignEntry,
): Promise<void> {
  const installed = readInstalledPackage(project.root, design.package)
  if (installed === undefined) return
  const check = checkCatalogueManifest(design.package, strutvaneField(installed.manifest))
  if (!check.ok) throw await refusal(ctx, project, design.package, design.id, check)
}

async function unknownDesign(ctx: CommandContext, project: Project, id: string): Promise<CliError> {
  return new CliError('unknown_design', {
    exitCode: EXIT.USAGE,
    params: { name: printable(id, 40), designs: await designsHint(ctx, project) },
  })
}

async function refusal(
  ctx: CommandContext,
  project: Project,
  packageName: string,
  id: string,
  check: { readonly code: DesignRefusal; readonly declared?: string },
): Promise<CliError> {
  return new CliError(check.code, {
    exitCode: EXIT.VALIDATION,
    params: {
      package: packageName,
      id,
      declared: check.declared ?? '',
      designs: await designsHint(ctx, project),
    },
  })
}
