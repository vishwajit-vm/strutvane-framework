/**
 * `node strut migrate`, step 4 of the blueprint (§2.4): every table with a model gets a CRUD API,
 * registered through the machine-owned `routes/resources.gen.ts` that `routes/api.ts` imports
 * (acceptance FW-4: migrate generated no API and no screens).
 *
 * What is written, and who owns it:
 *
 * | File | Owner | When |
 * |---|---|---|
 * | `routes/resources.gen.ts` | the framework | rewritten whenever its content would change; its first line is a checksum of the rest, and a file edited by hand (checksum no longer matching) is **never overwritten**: migrate leaves it and says how to get the generated one back |
 * | `routes/api.ts` | you | linked **once**, when `resources.gen.ts` is first created: one import and `...resources` in its `defineRoutes([…])`. If the file has another shape, nothing is changed and the two lines to add are printed. Removing them later is respected: they are never added again |
 *
 * Per model the generated file uses the app's own controller when
 * `app/http/controllers/<model>.controller.ts` exports `<Model>Controller` (L2/L3: replace it with
 * `make:controller CustomerController --resource`), and `resourceController(Customer)` otherwise.
 * A model opts out with `static readonly api = false`. Internal tables (sessions, users, …) and
 * tables without a model never get a resource.
 *
 * **Extra routes (RFC-0046), opt in:** with `resourceExtras: true` in `config/api.ts` every model
 * served by `resourceController()` also gets `options`, `count`, `export`, `bulk` and (on a
 * soft-deleting table) `trash`, written as `extras: [...]` on its `Route.apiResource`. A model
 * chooses its own with `static readonly api = { extras: ['options', 'count'] }` (an own controller
 * gets extras only this way, because its overridden actions are not what the extras call) or
 * none with `{ extras: false }`. Without the config key nothing changes on upgrade.
 *
 * The UI needs no file of its own: `@strutvane/ui` builds its screens and sidebar from the
 * manifest the API publishes, which lists these resources (from `.strutvane/resources.json`).
 * The `registered: API … · UI … · menu "…"` line says where each new resource appears.
 *
 * Model files are read as text, never run: generation can't execute app code. The same goes
 * for the API prefix in the `registered:` line, read from `bootstrap/app.ts` (`apiPrefix`).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { camelCase, humanize, modelNameForTable, singularize } from '../core/inflection.ts'
import { RESOURCE_EXTRAS } from '../routing/resource-extras.ts'
import { RESERVED_RELATION_SEGMENTS, relationSegment } from '../routing/route.ts'
import type { ResourceExtra } from '../routing/types.ts'
import type { SchemaState, TableState } from '../schema/columns.ts'
import { isPurePivot } from '../schema/generate/metadata.ts'
import type { AppModels, ModelOptions } from '../schema/generate/model-options.ts'
import { isInternalTable } from '../schema/internal-tables.ts'
import { withoutComments } from '../support/source-text.ts'
import { kebabCase, singular } from '../support/str.ts'
import { modelFileForTable } from './model-generation.ts'

/** The machine-owned routes file, relative to the project root. */
export const RESOURCE_ROUTES_FILE = 'routes/resources.gen.ts'
const API_ROUTES_FILE = 'routes/api.ts'
const RESOURCE_MARKER = '// resource:'
/** The first line of the generated file: `// strut:generated sha256:<hex of the rest>`. */
const CHECKSUM_PREFIX = '// strut:generated sha256:'
/** The framework's default API prefix (`withRouting({ apiPrefix })` changes it). */
const DEFAULT_API_PREFIX = '/api'

/** One resource the generated file registers. */
export interface GeneratedResource {
  readonly table: string
  readonly model: string
  /** The URL segment under the API prefix (`order-items`). */
  readonly route: string
  /** The sidebar label (`Order items`). */
  readonly menu: string
  /** `true` when the app's own controller is used. */
  readonly ownController: boolean
  /** Relations with a related list route (RFC-0046 §5.3): `GET /customers/{customer}/orders`. */
  readonly relations?: readonly string[]
  /** A pure pivot table (RFC-0009): an API, but no screen or menu entry. */
  readonly pivot?: true
  /** The extra routes written for it (RFC-0046); absent when none. */
  readonly extras?: readonly ResourceExtra[]
}

/** What {@link generateResourceRoutes} did. */
export interface ResourceGeneration {
  readonly resources: readonly GeneratedResource[]
  /** Resources that were not in the previous file: the ones to announce. */
  readonly added: readonly GeneratedResource[]
  /** Files written (relative, forward slashes). */
  readonly written: readonly string[]
  /** `routes/api.ts` could not be linked automatically: the lines to add by hand. */
  readonly manualLink?: readonly string[]
  /**
   * `routes/api.ts` does not import the generated file (it was unlinked, or never linked), so
   * the generated resources are not served: the lines to add. Only set when there is at least one
   * resource and the file was not just created (then {@link manualLink} says it).
   */
  readonly unlinked?: readonly string[]
  /** `routes/resources.gen.ts` was edited by hand, so it was left as it is (nothing announced). */
  readonly handEdited?: true
  /** Models that could not be used (no export, …), with the reason. */
  readonly warnings: readonly string[]
  /**
   * Tables an API could serve but that no model maps to, so they get none (acceptance #129):
   * `migrate` names each new one with the model file to create ({@link withoutModelNotice}).
   */
  readonly withoutModel: readonly TableWithoutModel[]
}

/**
 * A table that could get a generated API (not internal, has an `id`) but has no model, so it gets
 * no API, screen or menu entry, and a pivot among them gets no link editing either.
 *
 * Why this is reported rather than fixed by writing a model: a model is owned code, written by
 * `make:migration create_<table>_table` (one table per migration). A migration that creates a
 * second table (`tags` and `product_tag` together) leaves that one without a model, and a table
 * only the app's own code reads needs none.
 */
export interface TableWithoutModel {
  readonly table: string
  /** The model class `make:migration create_<table>_table` would have written (`ProductTag`). */
  readonly model: string
  /** Its file, relative to the project root (`app/models/product-tag.ts`). */
  readonly file: string
  /**
   * Set when the table links two tables (exactly two foreign keys, like a pivot): the two tables,
   * and the columns it carries besides its keys, `id`, the tenant column and timestamps
   * (`['note', 'weight']`; empty for a pure pivot).
   */
  readonly links?: {
    readonly tables: readonly [string, string]
    readonly columns: readonly string[]
  }
}

/**
 * Write `routes/resources.gen.ts` for the app's models (and link it into `routes/api.ts` the first
 * time). Idempotent: running it twice changes nothing.
 *
 * @example
 * const result = generateResourceRoutes(root, replay.state, readAppModels(root))
 * for (const resource of result.added) out.success(registeredLine(resource, '/api'))
 */
export function generateResourceRoutes(
  root: string,
  state: SchemaState,
  models: AppModels,
): ResourceGeneration {
  const warnings: string[] = []
  const resources: (GeneratedResource & {
    readonly importLine: string
    readonly binding: string
  })[] = []
  const withoutModel: TableWithoutModel[] = []
  const relatedByDefault = relatedRoutesByDefault(root)
  const appRoutes = readAppRoutes(root)
  const optedOut = optedOutTables(root, models)
  const extrasOn = resourceExtrasEnabled(root)
  for (const table of state.tables) {
    if (!servable(table)) continue
    const options = models.tables.get(table.name)
    if (options === undefined) {
      withoutModel.push(tableWithoutModel(table))
      continue
    }
    const modelFile = join(root, ...options.file.split('/'))
    const source = existsSync(modelFile) ? readFileSync(modelFile, 'utf8') : ''
    if (/static\s+(?:readonly\s+)?api\s*=\s*false/.test(source)) continue
    const exported = exportOf(source, options.model)
    if (exported === undefined) {
      warnings.push(
        `${options.file}: ${options.model} is not exported, so it gets no API. Write \`export class ${options.model} extends Model(…)\`.`,
      )
      continue
    }
    // A writable foreign key needs a belongsTo on it, or the API refuses to boot
    // (`unresolved_reference`): say so now, with the line to add.
    for (const column of table.columns) {
      if (column.references === undefined || options.fillable?.includes(column.name) !== true)
        continue
      const warning = foreignKeyWarning(options, source, column.name, column.references.table)
      if (warning !== undefined) warnings.push(warning)
    }
    const modelImport = importPath(options.file)
    const controller = ownController(root, options.model)
    const route = table.name.replace(/_/g, '-')
    const relations = relatedRoutesFor({
      options,
      source,
      route,
      ownController: controller !== undefined,
      byDefault: relatedByDefault,
      appRoutes,
      optedOut,
      warnings,
    })
    const extras = extrasFor(
      modelExtras(source, options.file, warnings),
      extrasOn,
      controller !== undefined,
      table.columns.some((column) => column.name === 'deleted_at'),
    )
    resources.push({
      table: table.name,
      model: options.model,
      route,
      menu: humanize(table.name),
      ownController: controller !== undefined,
      ...(relations.length > 0 ? { relations } : {}),
      ...(isPurePivot(state, table) ? { pivot: true as const } : {}),
      ...(extras.length === 0 ? {} : { extras }),
      importLine:
        controller ??
        (exported === 'default'
          ? `import ${options.model} from '${modelImport}'`
          : `import { ${options.model} } from '${modelImport}'`),
      binding: singularize(table.name),
    })
  }
  const file = join(root, ...RESOURCE_ROUTES_FILE.split('/'))
  const existed = existsSync(file)
  const previous = existed ? readFileSync(file, 'utf8') : ''
  const before = new Set(
    previous
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith(RESOURCE_MARKER))
      .map((line) => line.slice(RESOURCE_MARKER.length).trim()),
  )
  const content = withChecksum(renderRoutesFile(resources, state))
  const written: string[] = []
  const plain = resources.map(({ importLine: _import, binding: _binding, ...rest }) => rest)
  if (existed && !generatedUnchanged(previous)) {
    // The developer changed the generated file: theirs now. Nothing is written or announced.
    return { resources: plain, added: [], written, handEdited: true, warnings, withoutModel }
  }
  if (content !== previous) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    written.push(RESOURCE_ROUTES_FILE)
  }
  let manualLink: readonly string[] | undefined
  let unlinked: readonly string[] | undefined
  // routes/api.ts is the developer's: linked once, when the generated file first appears.
  if (!existed) {
    const linked = linkApiRoutes(root)
    if (linked === 'linked') written.push(API_ROUTES_FILE)
    else if (linked === 'manual') manualLink = MANUAL_LINES
  } else if (plain.length > 0 && !importsGeneratedRoutes(readApiRoutes(root))) {
    // Never re-added (a removed link is the developer's choice), but never silent either: an
    // unlinked file means every generated resource answers 404 (acceptance F-01).
    unlinked = MANUAL_LINES
  }
  return {
    resources: plain,
    added: plain.filter((resource) => !before.has(resource.table)),
    written,
    ...(manualLink === undefined ? {} : { manualLink }),
    ...(unlinked === undefined ? {} : { unlinked }),
    warnings,
    withoutModel,
  }
}

/**
 * `relatedRoutes: true` in `config/api.ts` (RFC-0046 §6.2), read as text: every model served by
 * the generated controller gets a related list route per allow-listed to-many relation. Off by
 * default.
 */
function relatedRoutesByDefault(root: string): boolean {
  const file = join(root, 'config', 'api.ts')
  if (!existsSync(file)) return false
  return /\brelatedRoutes\s*:\s*true\b/.test(withoutComments(readFileSync(file, 'utf8')))
}

/**
 * What a model's `static readonly api = { relations: … }` says (RFC-0046 §6.1): a list of
 * relation names, `false` (none), `undefined` (not set), or `'unreadable'` (set, but not as a
 * plain list of string literals, so generation can't know it without running code).
 */
function apiRelationsOf(source: string): readonly string[] | false | undefined | 'unreadable' {
  const api = readApiValue(source)
  if (api.kind === 'absent' || api.kind === 'boolean') return undefined
  // Set in some form this reader doesn't know (nested braces, a variable): fail closed with a
  // warning, rather than silently treating an explicit `relations: false` as "not set".
  if (api.kind === 'unreadable') return 'unreadable'
  const body = api.body
  if (!/\brelations\s*:/.test(body)) return undefined
  if (/\brelations\s*:\s*false\b/.test(body)) return false
  const list = /\brelations\s*:\s*\[([^\]]*)\]/.exec(body)
  if (list === null) return 'unreadable'
  const items = (list[1] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  const names: string[] = []
  for (const item of items) {
    const literal = /^(['"])([A-Za-z][A-Za-z0-9]*)\1$/.exec(item)
    if (literal === null) return 'unreadable'
    names.push(literal[2] ?? '')
  }
  return names
}

interface RelatedRoutesInput {
  readonly options: ModelOptions
  readonly source: string
  readonly route: string
  readonly ownController: boolean
  readonly byDefault: boolean
  /** Every `routes/*.ts` file but the generated one, as text: an app's own route for the same path wins. */
  readonly appRoutes: string
  /** Tables whose model says `static readonly api = false`: never listed through another model. */
  readonly optedOut: ReadonlySet<string>
  readonly warnings: string[]
}

/** What a relation method name must look like to become a route segment (as `Route.apiResource` checks). */
const RELATION_METHOD = /^[a-z][A-Za-z0-9]*$/

/** Every `routes/*.ts` file except the generated one, joined (read as text, never run). */
function readAppRoutes(root: string): string {
  const folder = join(root, 'routes')
  if (!existsSync(folder)) return ''
  return readdirSync(folder)
    .filter((name) => name.endsWith('.ts') && `routes/${name}` !== RESOURCE_ROUTES_FILE)
    .sort()
    .map((name) => readFileSync(join(folder, name), 'utf8'))
    .join('\n')
}

/** Tables whose model opts out of the API (`static readonly api = false`). */
function optedOutTables(root: string, models: AppModels): ReadonlySet<string> {
  const tables = new Set<string>()
  for (const [table, options] of models.tables) {
    const file = join(root, ...options.file.split('/'))
    if (
      existsSync(file) &&
      /static\s+(?:readonly\s+)?api\s*=\s*false/.test(readFileSync(file, 'utf8'))
    )
      tables.add(table)
  }
  return tables
}

/**
 * The relations one resource gets related list routes for (RFC-0046 §5.3, §6): the model's own
 * `api.relations`, else every to-many relation when `config/api.ts` turns them on and the
 * generated controller serves the model (an app's own controller is never given routes it didn't
 * ask for). Only allow-listed `hasMany` / `belongsToMany` relations; a name the route would
 * collide on (`restore`, `force`, `edit`) or that `routes/api.ts` already serves is skipped with
 * a warning, so the generated file always boots.
 */
function relatedRoutesFor(input: RelatedRoutesInput): string[] {
  const { options, source, route, ownController, byDefault, appRoutes, optedOut, warnings } = input
  const skipped = new Set((options.skippedRelations ?? []).map((relation) => relation.name))
  const toMany = new Set(
    (options.relations ?? [])
      .filter((relation) => relation.kind === 'hasMany' || relation.kind === 'belongsToMany')
      .filter((relation) => !skipped.has(relation.name))
      .map((relation) => relation.name),
  )
  const targets = new Map(
    (options.relations ?? []).map((relation) => [relation.name, relation.table]),
  )
  const declared = apiRelationsOf(source)
  let wanted: readonly string[]
  if (declared === false) return []
  if (declared === 'unreadable') {
    // Only worth a warning when there is a relation a route could be for (an unreadable `api`
    // value is already reported once by the extras reader).
    if (toMany.size === 0) return []
    warnings.push(
      `${options.file}: ${options.model}'s api.relations is not a plain list of relation names, so it gets no related list routes. Write relations: ['orders'].`,
    )
    return []
  }
  if (declared !== undefined) {
    for (const name of declared)
      if (!toMany.has(name))
        warnings.push(
          `${options.file}: "${name}" in ${options.model}'s api.relations is not a hasMany or belongsToMany relation of it, so it gets no related list route.`,
        )
    wanted = declared.filter((name) => toMany.has(name))
  } else wanted = byDefault && !ownController ? [...toMany] : []
  return wanted.filter((name) => {
    if (!RELATION_METHOD.test(name)) {
      warnings.push(
        `${options.file}: the relation method "${name}" can't name a route segment (letters and digits, starting with a lower-case letter), so it gets no related list route.`,
      )
      return false
    }
    const target = targets.get(name)
    if (target !== undefined && optedOut.has(target)) {
      warnings.push(
        `${options.file}: ${options.model}.${name}() points at ${target}, whose model says \`static readonly api = false\`, so it gets no related list route.`,
      )
      return false
    }
    const segment = relationSegment(name)
    if (RESERVED_RELATION_SEGMENTS.has(segment)) {
      warnings.push(
        `${options.file}: the relation "${name}" would take /${route}/{id}/${segment}, which the resource already uses, so it gets no related list route. Rename the relation method.`,
      )
      return false
    }
    if (servedByApp(appRoutes, route, segment)) {
      warnings.push(
        `Your routes already serve /${route}/{…}/${segment}, so the generated related list route for ${options.model}.${name} is left out (yours wins).`,
      )
      return false
    }
    return true
  })
}

/**
 * `true` when the app's routes (as text) register the nested resource `customers.orders`, or a
 * path `/customers/{…}/orders`: the app's own route for the same URL wins (RFC-0046 §5.3).
 */
function servedByApp(apiRoutes: string, route: string, segment: string): boolean {
  if (apiRoutes === '') return false
  const text = withoutComments(apiRoutes)
  // Both are [a-z0-9-] only (a table name with dashes, a relation method's segment): nothing in
  // them means anything to a regular expression.
  const nested = new RegExp(`(['"\`])${route}\\.${segment}\\1`)
  const path = new RegExp(`/${route}/\\{[^}]*\\}/${segment}(?:['"\`/])`)
  return nested.test(text) || path.test(text)
}

/** Options for {@link registeredLine}. */
export interface RegisteredLineOptions {
  /**
   * The app has the admin UI (`@strutvane/ui`), so a resource also gets a screen and a menu entry.
   * Default `true`. `false` for an API-only app (acceptance B-18): naming a UI page and a menu
   * entry there sends people looking for screens that do not exist.
   */
  readonly ui?: boolean
}

/**
 * The DX contract's announcement for a new resource.
 *
 * @example
 * registeredLine(resource, '/api') // 'registered: API /api/customers · UI /customers · menu "Customers"'
 * registeredLine(pivot, '/api') // 'registered: API /api/product-tag (pivot table: no screen or menu entry)'
 * registeredLine(resource, '/api', { ui: false }) // 'registered: API /api/customers'
 */
export function registeredLine(
  resource: GeneratedResource,
  apiPrefix: string,
  options: RegisteredLineOptions = {},
): string {
  const prefix = `/${apiPrefix.replace(/^\/+|\/+$/g, '')}`.replace(/^\/$/, '')
  if (options.ui === false) return `registered: API ${prefix}/${resource.route}`
  if (resource.pivot === true)
    return `registered: API ${prefix}/${resource.route} (pivot table: no screen or menu entry)`
  return `registered: API ${prefix}/${resource.route} · UI /${resource.route} · menu "${resource.menu}"`
}

/** The package that draws the admin screens and sidebar from the manifest. */
const ADMIN_UI_PACKAGE = '@strutvane/ui'

/**
 * Does the app at `root` have the admin UI, i.e. does its `package.json` list `@strutvane/ui`
 * (dependencies or devDependencies)? Read as data, never run. An unreadable or malformed
 * `package.json` counts as "has a UI", the answer every app gave before 0.5.7, so a broken file
 * never hides the UI line of a full app.
 *
 * @example
 * hasAdminUi('/srv/shop') // false for an app made with `--stack api`
 */
export function hasAdminUi(root: string): boolean {
  const file = join(root, 'package.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return true
  }
  if (typeof manifest !== 'object' || manifest === null) return true
  const lists = ['dependencies', 'devDependencies'].map(
    (key) => (manifest as Readonly<Record<string, unknown>>)[key],
  )
  return lists.some(
    (list) => typeof list === 'object' && list !== null && Object.hasOwn(list, ADMIN_UI_PACKAGE),
  )
}

/**
 * The API prefix the app serves `routes/api.ts` under: `apiPrefix` in `bootstrap/app.ts`'s
 * `withRouting({ … })`, read as text (never run), else the framework's default `/api`.
 *
 * @example
 * apiPrefixOf('/srv/shop') // '/api/v1' when bootstrap/app.ts says apiPrefix: '/api/v1'
 */
export function apiPrefixOf(root: string): string {
  const file = join(root, 'bootstrap', 'app.ts')
  if (!existsSync(file)) return DEFAULT_API_PREFIX
  const found = /\bapiPrefix\s*:\s*(['"`])(\/[A-Za-z0-9/_-]*)\1/.exec(readFileSync(file, 'utf8'))
  return found?.[2] ?? DEFAULT_API_PREFIX
}

/** Put the checksum line in front of the generated text. */
function withChecksum(body: string): string {
  return `${CHECKSUM_PREFIX}${sha256(body)}\n${body}`
}

/** `true` when the file is exactly what migrate wrote (its checksum still matches its text). */
function generatedUnchanged(text: string): boolean {
  const normalised = text.replaceAll('\r\n', '\n')
  const newline = normalised.indexOf('\n')
  if (newline === -1 || !normalised.startsWith(CHECKSUM_PREFIX)) return false
  return normalised.slice(CHECKSUM_PREFIX.length, newline) === sha256(normalised.slice(newline + 1))
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * The tables `.strutvane/resources.json` lists before `migrate` rewrites it, so the warning for a
 * table without a model ({@link withoutModelNotice}) is given once, when the table first appears,
 * not on every migrate (a table only the app's own code reads needs no model and should not nag).
 * `undefined` when there is no readable file yet: then every table is new.
 *
 * Reads only the table names, never the rest; the full reader lives with the manifest
 * (`readAppMetadata`), which the CLI does not load.
 *
 * @example
 * const known = knownResourceTables(root) // Set { 'customers', 'tags' }
 */
export function knownResourceTables(root: string): ReadonlySet<string> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(root, '.strutvane', 'resources.json'), 'utf8'))
  } catch {
    return undefined
  }
  const resources: unknown =
    typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'resources') : undefined
  if (!Array.isArray(resources)) return undefined
  const tables = new Set<string>()
  for (const resource of resources as unknown[]) {
    const table: unknown =
      typeof resource === 'object' && resource !== null ? Reflect.get(resource, 'table') : undefined
    if (typeof table === 'string') tables.add(table)
  }
  return tables
}

/** Columns that say nothing about what a link means: keys, the tenant column, timestamps. */
const LINK_BOOKKEEPING: ReadonlySet<string> = new Set([
  'id',
  'created_at',
  'updated_at',
  'deleted_at',
])

/** What {@link generateResourceRoutes} reports for a servable table that no model maps to. */
function tableWithoutModel(table: TableState): TableWithoutModel {
  const keys = table.columns.filter(
    (column) => column.references !== undefined && column.tenant !== true,
  )
  const [first, second] = keys
  const base = { table: table.name, model: modelNameForTable(table.name) }
  const file = modelFileForTable(table.name)
  if (keys.length !== 2 || first?.references === undefined || second?.references === undefined)
    return { ...base, file }
  const columns = table.columns
    .filter(
      (column) =>
        column.references === undefined &&
        column.tenant !== true &&
        !LINK_BOOKKEEPING.has(column.name),
    )
    .map((column) => column.name)
  return {
    ...base,
    file,
    links: { tables: [first.references.table, second.references.table], columns },
  }
}

/**
 * The `migrate` warning for a new table without a model (acceptance #129): why it has no API,
 * screen or link editing, and the model file to create. `modelSource` is the model `migrate`
 * would have filled for it (`generatedModel(...).content`), printed indented so it can be copied.
 *
 * A pivot that carries columns of its own (`note`, `weight`) is a resource of its own, not a
 * hidden pivot (RFC-0011 "Decided defaults" 1): once it has a model, its links and their columns
 * are managed through its own API and screen. A pure pivot without a model can't be edited either,
 * because its links are written through the pivot's API (RFC-0011 §2).
 *
 * @example
 * withoutModelNotice(productTag, source)
 * // 'product_tag has no model, so it gets no API, screen or menu entry. It links products and tags …'
 */
export function withoutModelNotice(table: TableWithoutModel, modelSource: string): string {
  const why =
    table.links === undefined
      ? ''
      : table.links.columns.length > 0
        ? ` It links ${table.links.tables[0]} and ${table.links.tables[1]} and has columns of its own (${table.links.columns.join(', ')}), so it is a resource of its own rather than a hidden pivot: once it has a model, its links and those columns are added, changed and removed through its own API and screen (a belongsToMany through it still works for ?include=, but the admin offers no link editor for it).`
        : ` It is the pivot between ${table.links.tables[0]} and ${table.links.tables[1]}: links are added and removed through its API, so without a model they can't be edited in the API or the admin (a belongsToMany through it still works for ?include=).`
  const source = modelSource
    .trimEnd()
    .split('\n')
    .map((line) => (line === '' ? '' : `    ${line}`))
    .join('\n')
  return `${table.table} has no model, so it gets no API, screen or menu entry.${why} Create ${table.file} with:\n${source}\n  then run node strut migrate. (A table only your own code reads needs no model.)`
}

const MANUAL_LINES: readonly string[] = [
  "import resources from './resources.gen.ts'",
  'export default defineRoutes([...resources, /* your routes */])',
]

/**
 * `resourceExtras: true` in `config/api.ts` (read as text, comments ignored): every generated
 * resource gets the RFC-0046 extras. Absent or anything else: none (the 0.7.x default).
 *
 * @example
 * resourceExtrasEnabled('/srv/shop') // true when config/api.ts says resourceExtras: true
 */
export function resourceExtrasEnabled(root: string): boolean {
  const file = join(root, 'config', 'api.ts')
  if (!existsSync(file)) return false
  return /\bresourceExtras\s*:\s*true\b/.test(withoutComments(readFileSync(file, 'utf8')))
}

/** A model's `static api = …` as text: absent, a boolean, an object literal's body, or unreadable. */
type ApiValue =
  | { readonly kind: 'absent' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'object'; readonly body: string }
  | { readonly kind: 'unreadable'; readonly value: string }

/**
 * Read `static [override] [readonly] api[: Type] = …` from a model file, comments ignored (RFC-0046
 * §4, §6.1). The value up to the end of its line, or, for an object literal, up to its closing
 * brace however many lines it spans (`{⏎ extras: false ⏎}` must be read, not fall back to a
 * default). One reader for every key of `api`, so the extras and the related routes agree.
 *
 * @example
 * readApiValue("static override readonly api: ApiOptions = { extras: false }") // { kind: 'object', body: ' extras: false ' }
 */
export function readApiValue(source: string): ApiValue {
  const api =
    /static\s+(?:override\s+)?(?:readonly\s+)?api\s*(?::\s*[A-Za-z_$][\w$.<>, ]*)?=\s*(\{[^{}]*\}|[^\n;]*)/.exec(
      withoutComments(source),
    )
  if (api === null) return { kind: 'absent' }
  const value = api[1]?.trim() ?? ''
  if (value === 'false' || value === 'true') return { kind: 'boolean' }
  const object = /^\{([^{}]*)\}$/.exec(value)
  return object === null ? { kind: 'unreadable', value } : { kind: 'object', body: object[1] ?? '' }
}

/**
 * What a model file says about its extras: a list, `false` (none), or `undefined` (nothing said:
 * the app's default). An `api` value that can't be read as text (a variable, a spread) is a
 * warning and means "nothing said", so a typo never opens more than the default.
 */
function modelExtras(
  source: string,
  file: string,
  warnings: string[],
): readonly ResourceExtra[] | false | undefined {
  const api = readApiValue(source)
  // `api = false` turns the whole API off; that is decided elsewhere and has no extras to read.
  if (api.kind === 'absent' || api.kind === 'boolean') return undefined
  if (api.kind === 'unreadable') {
    // Fail closed: a value migrate can't read opens no extra, whatever config/api.ts says.
    warnings.push(
      `${file}: \`static api = ${api.value}\` can't be read without running the file, so no extra routes are written for it. Write a literal such as \`{ extras: ['options', 'count'] }\`.`,
    )
    return []
  }
  const extras = /\bextras\s*:\s*(false|\[([^\]]*)\])/.exec(api.body)
  if (extras === null) return undefined
  if (extras[1] === 'false') return false
  const names = [...(extras[2] ?? '').matchAll(/['"]([A-Za-z]+)['"]/g)].map(
    (match) => match[1] ?? '',
  )
  const known = names.filter((name): name is ResourceExtra =>
    (RESOURCE_EXTRAS as readonly string[]).includes(name),
  )
  for (const name of names)
    if (!known.includes(name as ResourceExtra))
      warnings.push(
        `${file}: "${name}" is not an extra route, so it was left out. Use any of ${RESOURCE_EXTRAS.join(', ')}.`,
      )
  return known
}

/** The extras one resource gets: its model's own list, else the app's switch (factory only). */
function extrasFor(
  fromModel: readonly ResourceExtra[] | false | undefined,
  appDefault: boolean,
  ownController: boolean,
  softDeletes: boolean,
): readonly ResourceExtra[] {
  const chosen =
    fromModel === false ? [] : (fromModel ?? (appDefault && !ownController ? RESOURCE_EXTRAS : []))
  // The trash only exists on a soft-deleting table.
  return RESOURCE_EXTRAS.filter(
    (name) => chosen.includes(name) && (name !== 'trash' || softDeletes),
  )
}

/** A table that may get an auto API: has a model-style key and isn't internal. */
function servable(table: TableState): boolean {
  if (table.internal === true || isInternalTable(table.name)) return false
  return table.columns.some((column) => column.name === 'id')
}

/** How the model file exports the class: `'named'`, `'default'`, or `undefined` (not exported). */
function exportOf(source: string, name: string): 'named' | 'default' | undefined {
  if (new RegExp(`export\\s+default\\s+class\\s+${name}\\b`).test(source)) return 'default'
  if (new RegExp(`export\\s+(?:abstract\\s+)?class\\s+${name}\\b`).test(source)) return 'named'
  if (new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`).test(source)) return 'named'
  return undefined
}

/** `app/models/customer.ts` → `'../app/models/customer.ts'` (relative to `routes/`). */
function importPath(file: string): string {
  return `../${file.replace(/^\.?\//, '')}`
}

/** The import line of the app's own `<Model>Controller`, when it has one. */
function ownController(root: string, model: string): string | undefined {
  const relativeFile = `app/http/controllers/${kebabCase(model)}.controller.ts`
  const file = join(root, ...relativeFile.split('/'))
  if (!existsSync(file)) return undefined
  const name = `${model}Controller`
  const exported = exportOf(readFileSync(file, 'utf8'), name)
  if (exported === undefined) return undefined
  return exported === 'default'
    ? `import ${name} from '../${relativeFile}'`
    : `import { ${name} } from '../${relativeFile}'`
}

function renderRoutesFile(
  resources: readonly (GeneratedResource & {
    readonly importLine: string
    readonly binding: string
  })[],
  state: SchemaState,
): string {
  const softDeletes = (table: string): boolean =>
    state.tables
      .find((candidate) => candidate.name === table)
      ?.columns.some((column) => column.name === 'deleted_at') === true
  const needsFactory = resources.some((resource) => !resource.ownController)
  const lines: string[] = [
    '// Generated by `node strut migrate` from your models: do not edit, it is rewritten on every',
    '// migrate. Each model gets the CRUD API of a ResourceController. Who may do what: admins',
    "// only (or the roles of config/auth.ts with generatedResources: 'role-map' there), until",
    '// app/policies/<model>.policy.ts takes over (node strut make:policy <Model>). Deny by default.',
    '//',
    '// - Your own controller: create app/http/controllers/<model>.controller.ts exporting',
    '//   <Model>Controller (node strut make:controller CustomerController --resource).',
    '// - No API for a model: add `static readonly api = false` to its class.',
    '// - A list route per to-many relation (GET /<path>/{id}/<relation>): add',
    "//   `static readonly api = { relations: ['<relation>'] }` to the model, or set",
    '//   `relatedRoutes: true` in config/api.ts for every model the generated controller serves.',
    // No resources yet: no import at all, because an unused `Route` fails `tsc` under the app's
    // `noUnusedLocals` (N-05). The file must typecheck in every state: none, one or many.
    ...(resources.length === 0
      ? []
      : [
          `import { ${needsFactory ? 'resourceController, ' : ''}Route } from '@strutvane/framework'`,
        ]),
    ...resources.map((resource) => resource.importLine),
    '',
  ]
  for (const resource of resources)
    if (!resource.ownController)
      lines.push(`const ${resource.model}Controller = resourceController(${resource.model})`)
  if (needsFactory) lines.push('')
  lines.push('export default [')
  for (const resource of resources) {
    const controller = `${resource.model}Controller`
    const parameter = resource.binding
    // The default parameter is the singular of the path; spell it out when the path has a dash.
    const settings = [
      ...(singular(resource.route) === parameter ? [] : [`parameter: '${parameter}'`]),
      ...(resource.extras === undefined
        ? []
        : [`extras: [${resource.extras.map((name) => `'${name}'`).join(', ')}]`]),
      ...(resource.relations === undefined
        ? []
        : [`relations: [${resource.relations.map((name) => `'${name}'`).join(', ')}]`]),
    ]
    const options = settings.length === 0 ? '' : `, { ${settings.join(', ')} }`
    lines.push(`  ${RESOURCE_MARKER} ${resource.table}`)
    lines.push(
      `  Route.apiResource('${resource.route}', ${controller}${options}).middleware('auth'),`,
    )
    if (softDeletes(resource.table))
      lines.push(
        `  Route.post('/${resource.route}/{${parameter}}/restore', [${controller}, 'restore'])`,
        `    .withTrashed()`,
        `    .middleware('auth')`,
        `    .name('${resource.route}.restore'),`,
      )
  }
  lines.push('] as const', '')
  return lines.join('\n')
}

/**
 * Add the generated routes to `routes/api.ts`: an import, and `...resources` as the first entry of
 * its `defineRoutes([` array. Only that exact, unambiguous shape is changed.
 */
function linkApiRoutes(root: string): 'linked' | 'already' | 'manual' {
  const source = readApiRoutes(root)
  if (source === undefined) return 'manual'
  if (importsGeneratedRoutes(source)) return 'already'
  const file = join(root, ...API_ROUTES_FILE.split('/'))
  // Positions come from the comment-free copy (same offsets), so a commented-out
  // `export default defineRoutes([` or `import …` line is never edited.
  const code = withoutComments(source)
  const opening = 'export default defineRoutes(['
  const at = code.indexOf(opening)
  if (at === -1 || code.indexOf(opening, at + 1) !== -1) return 'manual'
  let insertAt = -1
  let offset = 0
  for (const line of code.split('\n')) {
    if (/^import\s/.test(line) || /^}\s*from\s/.test(line)) insertAt = offset + line.length + 1
    offset += line.length + 1
  }
  if (insertAt === -1 || insertAt > at) return 'manual'
  const afterOpening = at + opening.length
  const linked = [
    source.slice(0, insertAt),
    "import resources from './resources.gen.ts'\n",
    source.slice(insertAt, afterOpening),
    '\n  // The CRUD API of your models (routes/resources.gen.ts, rewritten by node strut migrate).\n  ...resources,\n  ',
    source.slice(afterOpening),
  ].join('')
  writeFileSync(file, linked)
  return 'linked'
}

/** The text of `routes/api.ts`, or `undefined` when the app has none. */
function readApiRoutes(root: string): string | undefined {
  const file = join(root, ...API_ROUTES_FILE.split('/'))
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

/**
 * `true` when `routes/api.ts` really uses the generated routes: an `import <name> from
 * './resources.gen…'` statement in code (not in a comment), and `<name>` used again after it.
 * Searching the text for `resources.gen` was fooled by a comment that mentions the file
 * (acceptance F-01), so comments are blanked first.
 *
 * @example
 * importsGeneratedRoutes("// see routes/resources.gen.ts\nexport default defineRoutes([])") // false
 */
export function importsGeneratedRoutes(source: string | undefined): boolean {
  if (source === undefined) return false
  const code = withoutComments(source)
  const found =
    /(^|[;\n])\s*import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])\.\/resources\.gen(?:\.ts|\.js|\.mjs)?\3/.exec(
      code,
    )
  if (found === null) return false
  const name = found[2] ?? ''
  const rest = code.slice(0, found.index) + code.slice(found.index + found[0].length)
  // The default import must be used (`...resources`), not only imported.
  // `...resources` counts; `other.resources` (a property of something else) does not.
  return new RegExp(`(^|\\.\\.\\.|[^\\w$.])${name.replaceAll('$', '\\$')}(?![\\w$])`).test(rest)
}

/**
 * What `migrate` says about a writable foreign key, or `undefined` when the boot check will
 * accept it. The same rule as the ORM's `referenceOf` (#136): a method named like the column
 * (`customer_id` → `customer()`), else exactly one `belongsTo` whose key is the column, whatever
 * its name. The relations come from the model file's syntax tree (`options.relations`, RFC-0009
 * §1a), so a comment or a string that mentions `customer(` doesn't count, and neither does a
 * `hasMany` or a `belongsTo` on another key.
 */
function foreignKeyWarning(
  options: ModelOptions,
  source: string,
  column: string,
  referenced: string,
): string | undefined {
  const named = camelCase(column.replace(/_id$/, ''))
  const relations = options.relations ?? []
  // A method named like the column: the boot check tries it first. Methods the tree left out of
  // the allow-list (a chained relation, say) still count here, as they always did.
  const skipped = (options.skippedRelations ?? []).map((entry) => entry.name)
  if (relations.some((relation) => relation.name === named) || skipped.includes(named))
    return undefined
  if (options.relations === undefined && new RegExp(`\\b${named}\\s*\\(`).test(source))
    return undefined
  const onKey = relations.filter(
    (relation) => relation.kind === 'belongsTo' && relation.foreignKey === column,
  )
  if (onKey.length === 1) return undefined
  if (onKey.length > 1)
    return `${options.file}: ${options.model} lets clients write ${column}, but ${onKey.map((relation) => `${relation.name}()`).join(' and ')} both belong to ${column}, so the API will not boot. Keep one, or add ${named}() { return this.belongsTo(<Model of ${referenced}>, '${column}') } for the one to check.`
  return `${options.file}: ${options.model} lets clients write ${column}, a foreign key to "${referenced}", but no belongsTo relation uses it. Add ${named}() { return this.belongsTo(<Model of ${referenced}>, '${column}') } (any method name works), or the API will not boot.`
}
