/**
 * `node strut models`, `node strut permissions` and the `doctor` app check for an application
 * (`bootstrap/app.ts`). The v1 versions compile a registry from `strutvane.config.ts` projects'
 * `defineModel` files; an application has none, so they failed with `unknown_model` or
 * `unexpected_default_export` (acceptance FW-11). Here the sources are the application's own:
 *
 * - **models:** `.strutvane/resources.json` (written by `node strut migrate` from the migrations;
 *   read, never imported), with the model and policy files found next to it. No database, no
 *   `.env` and no boot needed, so it works on a fresh clone.
 * - **permissions:** the booted app: abilities defined with `defineAbility()`, every model's
 *   policy (registered or discovered in `app/policies`) and its abilities, and the routes that use
 *   `can:<ability>`. A model without a policy is still deny by default, but not "every action is
 *   denied": the controller's fallback policy applies (for the generated controller admins only,
 *   or the role map of `config/auth.ts` with `generatedResources: 'role-map'`, acceptance B-02;
 *   admins only for the `make:controller --resource` stub), and both commands now say so
 *   (acceptance G-08). `permissions` also lists what that opt-in would open, per role.
 *
 * @module
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { hasAdminRole } from '../../../auth/gate.ts'
import { PolicyRegistryToken, policyFile } from '../../../auth/policies.ts'
import type { Actor } from '../../../contracts/actor.ts'
import { singularize } from '../../../core/inflection.ts'
import { PermissionProviderToken } from '../../../core/tokens.ts'
import type { Application } from '../../../foundation/application.ts'
import { isBootError } from '../../../foundation/boot-error.ts'
import { ConfigRepositoryToken } from '../../../foundation/config.ts'
import type { AuthUser } from '../../../foundation/registry.ts'
import {
  type GeneratedResourcesAccess,
  GeneratedResourcesToken,
  readAuthConfig,
} from '../../../http/app/generated-resources.ts'
import { readAppMetadata } from '../../../http/app/manifest.ts'
import { describeTable, resourceTypeOf } from '../../../http/app/resource-catalog.ts'
import type { AppMetadata } from '../../../schema/generate/metadata.ts'
import { readAppModels } from '../../../schema/generate/model-options.ts'
import { isHttpsAppUrl } from '../../../security/app-url.ts'
import { configuredAppUrl, insecureAppUrl } from '../../../security/boot-guards.ts'
import { kebabCase } from '../../../support/str.ts'
import type { CommandContext } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import { type AppCommandDeps, commandError, releaseApp } from './support.ts'

/** One model, as `node strut models` reports it. */
export interface AppModelRow {
  readonly name: string
  readonly table: string
  /** The model's file (`app/models/<name>.ts`), or `null` when no model maps to the table. */
  readonly file: string | null
  /**
   * `false` when no model maps to the table, so no API, screen or link editing serves it
   * (`node strut migrate` names the model to create; acceptance #129).
   */
  readonly served: boolean
  /** `app/policies/<name>.policy.ts` when it exists, else `null`. */
  readonly policy: string | null
  /**
   * Who may use the model's API without a policy file: `admins` (the generated controller's
   * fallback, `ADMIN_ONLY`) or `controller` (its own controller's `fallbackPolicy()`). `null`
   * when a policy file exists, or when nothing serves the table ({@link served} `false`).
   */
  readonly fallback: 'admins' | 'controller' | null
  readonly fields: readonly {
    readonly name: string
    readonly type: string
    readonly target: string | null
  }[]
  readonly softDeletes: boolean
  readonly tenant: boolean
}

/**
 * The app's models from `.strutvane/resources.json`. Throws a CLI failure with the fix when the
 * file is missing (no migration has run yet).
 *
 * @example
 * appModels('/srv/northwind').map((m) => m.name) // ['Customer', 'Order']
 */
export function appModels(root: string): AppModelRow[] {
  const metadata = requireMetadata(root)
  // `policyFile` returns the resolved (real) path, so compare against the real root: on macOS the
  // temp folder `/var/…` is really `/private/var/…`, and cutting `root.length` characters off the
  // real path left a garbled prefix.
  const realRoot = realpathSync(root)
  const fromRoot = (path: string | undefined): string | null =>
    path === undefined ? null : relative(realRoot, path).replace(/\\/g, '/')
  // The same reader migrate generates routes from, so "no model" here means "no API" there.
  const models = readAppModels(root)
  return metadata.resources.map((resource) => {
    const file = models.tables.get(resource.table)?.file ?? null
    const policy = fromRoot(policyFile(root, resource.model))
    return {
      name: resource.model,
      table: resource.table,
      file,
      served: file !== null,
      policy,
      fallback: policy === null && file !== null ? fallbackOf(root, resource.model) : null,
      fields: resource.fields
        .filter((field) => !field.hidden)
        .map((field) => ({
          name: field.name,
          type: field.kind,
          target: field.references ?? null,
        })),
      softDeletes: resource.softDeletes,
      tenant: resource.tenant !== undefined,
    }
  })
}

/** `node strut models` for an application. */
export function runAppModels(
  ctx: Pick<CommandContext, 'out'>,
  root: string,
  only: string | undefined,
): { readonly data: { readonly models: readonly AppModelRow[] } } {
  const models = appModels(root).filter((model) => only === undefined || model.name === only)
  const { out } = ctx
  models.forEach((model, index) => {
    if (index > 0) out.line()
    const flags = [model.tenant ? 'tenant' : '', model.softDeletes ? 'soft deletes' : '']
      .filter((flag) => flag !== '')
      .join(', ')
    out.line(
      `${out.style.bold(model.name)} ${out.style.dim(model.file ?? `(table ${model.table}, no model file)`)}${flags === '' ? '' : ` (${flags})`}`,
    )
    out.line(
      `  policy: ${
        model.policy ??
        out.style.yellow(
          model.served ? noPolicyText(model.name, model.fallback) : unservedText(model.table),
        )
      }`,
    )
    out.table(
      ['  Field', 'Type', 'Related'],
      model.fields.map((field) => [`  ${field.name}`, field.type, field.target ?? '']),
    )
  })
  if (models.length === 0) out.line(out.style.dim('No models yet: run node strut make:migration.'))
  return { data: { models } }
}

/**
 * Who gets in when a model has no policy file. `routes/resources.gen.ts` serves a model with the
 * generated controller (fallback `ADMIN_ONLY`, or the role map with the `generatedResources:
 * 'role-map'` opt-in of `config/auth.ts`) unless `app/http/controllers/<model>.controller.ts`
 * exists; that controller then decides with its own `fallbackPolicy()` (the `make:controller
 * --resource` stub answers `ADMIN_ONLY` too; a controller without one fails the boot with
 * `missing_policy`, so it never serves unguarded).
 */
/**
 * The tables some model maps to: the only ones `routes/resources.gen.ts` can serve. A table in
 * `resources.json` without one gets no API (acceptance #129), so no role reaches it.
 */
function servedTables(root: string): ReadonlySet<string> {
  return new Set(readAppModels(root).tables.keys())
}

function fallbackOf(root: string, model: string): 'admins' | 'controller' {
  const own = join(root, 'app', 'http', 'controllers', `${kebabCase(model)}.controller.ts`)
  return existsSync(own) ? 'controller' : 'admins'
}

/** The policy line of a table no model maps to: there is nothing to guard yet. */
function unservedText(table: string): string {
  return `no API serves ${table}: it has no model. node strut migrate printed the model to create when the table appeared (${modelFileHint(table)})`
}

/** The model file `make:migration create_<table>_table` would have written. */
function modelFileHint(table: string): string {
  return `app/models/${singularize(table).replace(/_/g, '-')}.ts`
}

function noPolicyText(model: string, fallback: 'admins' | 'controller' | null): string {
  const write = `node strut make:policy ${model}`
  return fallback === 'controller'
    ? `none: its controller's fallbackPolicy() decides (admins only in the generated stub); ${write} to open it up`
    : `none: admins only (the generated controller's fallback), or the role map of config/auth.ts with generatedResources: 'role-map' there; ${write} for rules of your own`
}

/** One line of `node strut permissions`. */
export interface AppPermissionRow {
  /** `manage-customers` (an ability) or `Customer.update` (a policy ability). */
  readonly permission: string
  /**
   * `fallback`: no policy file, so the controller's fallback applies (admins only for generated
   * controllers, or the role map with the opt-in); `denied`: kept for apps whose resources.json lists a model no controller serves.
   */
  readonly kind: 'ability' | 'policy' | 'fallback' | 'denied'
  /** Where it is defined, or why it is denied. */
  readonly source: string
  /** Routes that require it through `can:<ability>`. */
  readonly routes: readonly string[]
}

/** The abilities a policy object answers (its own and inherited methods, minus `before`). */
function policyAbilities(policy: object): string[] {
  const names = new Set<string>()
  for (let proto: object | null = policy; proto !== null && proto !== Object.prototype; ) {
    for (const name of Object.getOwnPropertyNames(proto))
      if (
        name !== 'constructor' &&
        name !== 'before' &&
        typeof (policy as Record<string, unknown>)[name] === 'function'
      )
        names.add(name)
    proto = Object.getPrototypeOf(proto) as object | null
  }
  return [...names].sort()
}

/**
 * Every permission a booted app uses: its abilities (with the routes that require them) and each
 * model's policy abilities. Models come from `.strutvane/resources.json` when present.
 *
 * @example
 * (await appPermissions(app)).map((row) => row.permission) // ['manage-customers', 'Customer.viewAny', …]
 */
export async function appPermissions(app: Application): Promise<AppPermissionRow[]> {
  const rows: AppPermissionRow[] = []
  const usedBy = new Map<string, string[]>()
  for (const route of app.routes)
    for (const reference of app.routeMiddleware(route).references)
      if (reference.alias === 'can' && reference.params[0] !== undefined)
        usedBy.set(reference.params[0], [
          ...(usedBy.get(reference.params[0]) ?? []),
          `${route.methods.join('|')} ${route.uri}`,
        ])
  for (const ability of [...app.middleware.abilityNames].sort())
    rows.push({
      permission: ability,
      kind: 'ability',
      source: 'defineAbility (bootstrap/app.ts)',
      routes: usedBy.get(ability) ?? [],
    })
  const registry = app.make(PolicyRegistryToken)
  const access = app.container.has(GeneratedResourcesToken)
    ? app.make(GeneratedResourcesToken)
    : 'admin-only'
  const served = servedTables(app.basePath)
  for (const resource of readAppMetadata(app.basePath)?.resources ?? []) {
    if (!served.has(resource.table)) {
      // No model, so no controller serves it: nothing reaches it, whoever asks (acceptance #129).
      rows.push({
        permission: `${resource.model}.*`,
        kind: 'denied',
        source: `no API: ${resource.table} has no model (create ${modelFileHint(resource.table)}; node strut migrate printed its content when the table appeared)`,
        routes: [],
      })
      continue
    }
    const target = { name: resource.model }
    const policy = await registry.discover(target)
    if (policy === undefined) {
      const fallback = fallbackOf(app.basePath, resource.model)
      rows.push({
        permission: `${resource.model}.*`,
        kind: 'fallback',
        source:
          fallback === 'admins'
            ? access === 'role-map'
              ? `role map of config/auth.ts + admins (generated controller, generatedResources: 'role-map'); app/policies/${kebabCase(resource.model)}.policy.ts replaces it`
              : `admins only (generated controller); others denied until app/policies/${kebabCase(resource.model)}.policy.ts, or generatedResources: 'role-map' in config/auth.ts`
            : `its controller's fallbackPolicy(); others denied until app/policies/${kebabCase(resource.model)}.policy.ts`,
        routes: [],
      })
      continue
    }
    const file = policyFile(app.basePath, resource.model)
    const source =
      file === undefined
        ? 'registered in a provider'
        : `app/policies/${kebabCase(resource.model)}.policy.ts`
    for (const ability of policyAbilities(policy))
      rows.push({ permission: `${resource.model}.${ability}`, kind: 'policy', source, routes: [] })
  }
  return rows
}

/** One line of the opt-in report: what a role reaches on a policy-less generated resource. */
export interface RoleMapExposureRow {
  /** The role name, from `config/auth.ts` `roles`. */
  readonly role: string
  /** `platform` (outside every team) or `team` (inside one). */
  readonly where: 'platform' | 'team'
  /** The model, e.g. `Ticket`. */
  readonly model: string
  /** What the role map grants there: `viewAny`, `create`, `view (some rows)`, … */
  readonly abilities: readonly string[]
}

/** A stand-in team id: the provider decides by whether there is one, never by its value. */
const SOME_TEAM = '00000000-0000-4000-8000-000000000000'

/**
 * What `generatedResources: 'role-map'` gives (or, when it is on, gives) each role of
 * `config/auth.ts` on the generated resources that have no policy file: the provider is asked
 * for every role, outside a team and inside one, about `viewAny` and `create`, and for the rows
 * `view`, `update` and `delete` reach. Empty without a permission provider (then only admins get
 * in either way). Admin roles are left out: they get everything regardless.
 *
 * @example
 * await roleMapExposure(app) // [{ role: 'member', where: 'platform', model: 'Ticket', abilities: ['viewAny', 'view (all rows)'] }]
 */
export async function roleMapExposure(app: Application): Promise<RoleMapExposureRow[]> {
  if (!app.container.has(PermissionProviderToken)) return []
  const provider = app.make(PermissionProviderToken)
  const roles = await roleNames(app)
  const registry = app.make(PolicyRegistryToken)
  const rows: RoleMapExposureRow[] = []
  const served = servedTables(app.basePath)
  for (const resource of readAppMetadata(app.basePath)?.resources ?? []) {
    if (!served.has(resource.table)) continue
    if (fallbackOf(app.basePath, resource.model) !== 'admins') continue
    if ((await registry.discover({ name: resource.model })) !== undefined) continue
    const type = resourceTypeOf(resource.table)
    for (const role of roles)
      for (const where of ['platform', 'team'] as const) {
        const actor: Actor = Object.freeze({
          id: '0',
          type: 'user',
          roles: [role],
          ...(where === 'team' ? { tenantId: SOME_TEAM } : {}),
          attrs: {},
        })
        const abilities: string[] = []
        for (const ability of ['viewAny', 'create'])
          if ((await provider.can(actor, `${type}.${ability}`)).allowed) abilities.push(ability)
        for (const ability of ['view', 'update', 'delete']) {
          const filter = await provider.filterFor(actor, `${type}.${ability}`, type)
          if (filter.op === 'false') continue
          abilities.push(`${ability} (${filter.op === 'true' ? 'all rows' : 'some rows'})`)
        }
        if (abilities.length > 0) rows.push({ role, where, model: resource.model, abilities })
      }
  }
  return rows
}

/** The tenant and owner columns the role map works with on one policy-less generated resource. */
export interface ResourceColumnsRow {
  readonly model: string
  readonly table: string
  /**
   * `false` when the resource catalog can't describe the table (not in `.strutvane/schema.json`,
   * internal, or a resource name two tables share): the role map never applies to it (admins only).
   */
  readonly described: boolean
  /** The ORM's tenant column when tenancy is on and the table has it, else `null`. */
  readonly tenantColumn: string | null
  /**
   * The inferred owner column: `owner_id`, else `user_id`, when it references `users` (the same
   * rule the generated API stamps the signed-in user with), else `null`. Inferred, so check it.
   */
  readonly ownerColumn: string | null
}

/**
 * Per policy-less generated resource, the tenant column and the inferred owner column the
 * `ResourceCatalog` hands a `PermissionProvider` (team wildcards and `{ own: true }` grants are
 * decided on them). Printed by `node strut permissions` so a developer can check the inference
 * before turning `generatedResources: 'role-map'` on: a wrong owner column means "own rows"
 * means someone else's rows.
 *
 * @example
 * await resourceColumns(app) // [{ model: 'Ticket', table: 'tickets', described: true, tenantColumn: 'tenant_id', ownerColumn: 'owner_id' }]
 */
export async function resourceColumns(app: Application): Promise<ResourceColumnsRow[]> {
  const registry = app.make(PolicyRegistryToken)
  const rows: ResourceColumnsRow[] = []
  const served = servedTables(app.basePath)
  for (const resource of readAppMetadata(app.basePath)?.resources ?? []) {
    if (!served.has(resource.table)) continue
    if (fallbackOf(app.basePath, resource.model) !== 'admins') continue
    if ((await registry.discover({ name: resource.model })) !== undefined) continue
    const description = describeTable(resource.table)
    rows.push({
      model: resource.model,
      table: resource.table,
      described: description !== undefined,
      tenantColumn: description?.tenantColumn ?? null,
      ownerColumn: description?.ownerColumn ?? null,
    })
  }
  return rows
}

/** The role names of `config/auth.ts` (plain data), admin roles left out. */
async function roleNames(app: Application): Promise<string[]> {
  // The same source the opt-in itself is read from: the config tree first, else config/auth.ts.
  const auth = await readAuthConfig(app.basePath, app.make(ConfigRepositoryToken))
  const roles: unknown =
    typeof auth === 'object' && auth !== null ? Reflect.get(auth, 'roles') : undefined
  if (typeof roles !== 'object' || roles === null) return []
  return Object.keys(roles)
    .filter(
      (role) => !hasAdminRole({ id: '0', type: 'user', roles: [role], attrs: {} } as AuthUser),
    )
    .sort()
}

/** `node strut permissions` for a booted application. */
export async function runAppPermissions(
  ctx: Pick<CommandContext, 'out'>,
  app: Application,
  only: string | undefined,
): Promise<{
  readonly data: {
    readonly permissions: readonly string[]
    readonly rows: readonly AppPermissionRow[]
    readonly exposure: readonly RoleMapExposureRow[]
    /** Tenant and inferred owner column per policy-less generated resource (0.5.7). */
    readonly columns: readonly ResourceColumnsRow[]
    readonly access: GeneratedResourcesAccess
    /** Roles other than admin were found in the auth config (else the exposure report is empty for that reason). */
    readonly rolesFound: boolean
  }
}> {
  const rows = (await appPermissions(app)).filter(
    (row) => only === undefined || row.permission.startsWith(`${only}.`),
  )
  const { out } = ctx
  out.table(
    ['Permission', 'Kind', 'Source', 'Routes'],
    rows.map((row) => [
      row.permission,
      row.kind === 'denied' || row.kind === 'fallback' ? out.style.yellow(row.kind) : row.kind,
      row.source,
      row.routes.join(', '),
    ]),
  )
  // What the generatedResources opt-in gives each role, before anyone turns it on.
  const exposure = (await roleMapExposure(app)).filter(
    (row) => only === undefined || row.model === only,
  )
  const access = app.container.has(GeneratedResourcesToken)
    ? app.make(GeneratedResourcesToken)
    : 'admin-only'
  const rolesFound = (await roleNames(app)).length > 0
  if (app.container.has(PermissionProviderToken) && !rolesFound) {
    // An empty report would read as "the opt-in opens nothing"; say why it is empty instead.
    out.line()
    out.line(
      "What generatedResources: 'role-map' would open: roles not found (no roles other than admin in the auth config or config/auth.ts), so nothing could be checked.",
    )
  }
  if (exposure.length > 0) {
    out.line()
    out.line(
      access === 'role-map'
        ? "generatedResources: 'role-map' (config/auth.ts): these roles reach resources that have no policy file:"
        : "With generatedResources: 'role-map' in config/auth.ts, these roles would reach resources that have no policy file (today: admins only):",
    )
    out.table(
      ['Role', 'Where', 'Model', 'Abilities'],
      exposure.map((row) => [row.role, row.where, row.model, row.abilities.join(', ')]),
    )
  }
  // The columns the role map decides "this team" and "own rows" on: the owner one is inferred.
  const columns = (await resourceColumns(app)).filter(
    (row) => only === undefined || row.model === only,
  )
  if (columns.length > 0) {
    out.line()
    out.line(
      "Columns the role map uses on resources without a policy file. The owner column is inferred (owner_id, else user_id referencing users): check it before turning generatedResources: 'role-map' on.",
    )
    out.table(
      ['Model', 'Table', 'Tenant column', 'Owner column (inferred)'],
      columns.map((row) =>
        row.described
          ? [row.model, row.table, row.tenantColumn ?? '-', row.ownerColumn ?? '-']
          : [row.model, row.table, out.style.yellow('not described: admins only'), '-'],
      ),
    )
  }
  return {
    data: {
      permissions: rows.map((row) => row.permission),
      rows,
      exposure,
      columns,
      access,
      rolesFound,
    },
  }
}

function requireMetadata(root: string): AppMetadata {
  const metadata = readAppMetadata(root)
  if (metadata !== undefined) return metadata
  throw commandError(
    'no_resources_json',
    `${join(root, '.strutvane', 'resources.json')} is missing or unreadable.`,
    'Run node strut migrate (or node strut sync, which needs no database) to generate it from database/migrations.',
    EXIT.VALIDATION,
  )
}

/** One `node strut doctor` finding (the same shape as doctor's own checks). */
export interface AppDoctorCheck {
  readonly id: string
  readonly status: 'ok' | 'warn' | 'fail'
  readonly message: string
  readonly hint?: string
}

/** Installed add-ons that ship a provider (`./provider` export) an app registers itself. */
function providerPackages(root: string, dependencies: readonly string[]): string[] {
  return dependencies.filter((name) => {
    if (!name.startsWith('@strutvane/') || name === '@strutvane/framework') return false
    const manifest = join(root, 'node_modules', ...name.split('/'), 'package.json')
    if (!existsSync(manifest)) return false
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { exports?: unknown }
      return (
        typeof pkg.exports === 'object' &&
        pkg.exports !== null &&
        './provider' in (pkg.exports as Record<string, unknown>)
      )
    } catch {
      return false
    }
  })
}

/**
 * An `https://` `APP_URL` with no trusted proxy (`TRUST_PROXY=0`, no `trustProxies()`): the usual
 * sign of TLS ending at a proxy the app ignores. Cookies and HSTS follow `APP_URL` either way, but
 * the app then sees every client as the proxy's address (one shared rate-limit bucket) and every
 * request as plain HTTP. A warning, not a failure: an app may terminate TLS itself.
 *
 * @example
 * httpsProxyCheck(app) // { id: 'proxy-https', status: 'warn', … } or undefined
 */
export function httpsProxyCheck(app: Application): AppDoctorCheck | undefined {
  const url = app.configRepository.has('app.url') ? String(app.configRepository.get('app.url')) : ''
  if (!isHttpsAppUrl(url)) return undefined
  const { hops, ranges } = app.security.proxies
  if (hops > 0 || ranges.length > 0) return undefined
  return {
    id: 'proxy-https',
    status: 'warn',
    message: `APP_URL is https (${url}) but no proxy is trusted (TRUST_PROXY=0)`,
    hint: 'If TLS ends at a load balancer or reverse proxy, trust it (TRUST_PROXY=<number of proxies>, or middleware.trustProxies({ at: [...] }) in bootstrap/app.ts) so client addresses and the https scheme are read from it. Leave it if the app serves TLS itself.',
  }
}

/**
 * A production app whose `APP_URL` is not https (acceptance B-11): a failure, with the text
 * `node strut start` refuses with (framework#61) and `security:check` reports (`insecureAppUrl`).
 * It stays a failure with `APP_REQUIRE_HTTPS=false`: the opt-out lets the server start, but the
 * cookies are still not `Secure`.
 *
 * @example
 * appUrlCheck(app) // { id: 'app-url-https', status: 'fail', … } or undefined
 */
export function appUrlCheck(app: Application): AppDoctorCheck | undefined {
  // The value `start` checks: `undefined` when the app configures no URL ("not set").
  const url = configuredAppUrl(app.configRepository)
  const finding = insecureAppUrl(app.environment, url)
  if (finding === undefined) return undefined
  return { id: 'app-url-https', status: 'fail', message: finding.message, hint: finding.hint }
}

/** `@strutvane/social-login` → `socialLogin` (the import name the hint suggests). */
/** How many relative imports deep {@link providerSources} follows from `bootstrap/providers.ts`. */
const PROVIDER_IMPORT_DEPTH = 3

/**
 * The text of `bootstrap/providers.ts` and of the app files it imports by relative path (a few
 * levels deep, inside the app only). An add-on's installer may register its provider through a
 * wrapper the app owns (`app/providers/charts.provider.ts` calling `createChartsProvider(…)` from
 * `@strutvane/charts/provider`), so looking only at providers.ts called a registered provider
 * missing (acceptance N-10 / D-18, 2026-12-13). Files are read as text, never run.
 */
function providerSources(root: string): string {
  const appRoot = resolve(root)
  const seen = new Set<string>()
  const texts: string[] = []
  const visit = (file: string, depth: number): void => {
    if (seen.has(file) || !existsSync(file)) return
    seen.add(file)
    const text = readFileSync(file, 'utf8')
    texts.push(text)
    if (depth >= PROVIDER_IMPORT_DEPTH) return
    for (const match of text.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), match[1] ?? '')
      // Only the app's own files: a path that climbs out of the app is not followed.
      if (!isInside(appRoot, target)) continue
      visit(target, depth + 1)
    }
  }
  visit(join(appRoot, 'bootstrap', 'providers.ts'), 0)
  return texts.join('\n')
}

function isInside(root: string, file: string): boolean {
  const path = relative(root, file)
  return path !== '' && !path.startsWith('..') && !isAbsolute(path)
}

function importName(name: string): string {
  return name
    .slice('@strutvane/'.length)
    .split(/[^a-z0-9]+/)
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('')
}

/**
 * The doctor's application checks, in place of the v1 registry and `strutvane.config.ts` checks:
 * the app boots (config, env, providers, every route), `.strutvane/resources.json` exists, and
 * every installed add-on that ships a provider is registered in `bootstrap/providers.ts` (an
 * add-on installed but not registered serves nothing: that is how sign-in went missing in the
 * demo acceptance run, AUTH-2).
 *
 * @example
 * await appDoctorChecks('/srv/northwind', ['@strutvane/auth'], DEFAULT_APP_DEPS)
 */
export async function appDoctorChecks(
  root: string,
  dependencies: readonly string[],
  deps: AppCommandDeps,
): Promise<AppDoctorCheck[]> {
  const checks: AppDoctorCheck[] = []
  let app: Application | undefined
  try {
    app = await deps.load(root)
    await app.boot()
    checks.push({
      id: 'app-boots',
      status: 'ok',
      message: `The app boots (${app.routes.length} routes checked)`,
    })
    const appUrl = appUrlCheck(app)
    if (appUrl !== undefined) checks.push(appUrl)
    const proxy = httpsProxyCheck(app)
    if (proxy !== undefined) checks.push(proxy)
  } catch (error) {
    checks.push(
      isBootError(error)
        ? { id: 'app-boots', status: 'fail', message: error.message, hint: error.hint }
        : {
            id: 'app-boots',
            status: 'fail',
            message: `The app does not boot: ${error instanceof Error ? error.message : String(error)}`,
            hint: 'Run node strut route:list to see the whole error.',
          },
    )
  } finally {
    if (app !== undefined) await releaseApp(app)
  }
  checks.push(
    readAppMetadata(root) === undefined
      ? {
          id: 'resources',
          status: 'warn',
          message: '.strutvane/resources.json is missing',
          hint: 'Run node strut migrate (or node strut sync, without a database) to generate it.',
        }
      : { id: 'resources', status: 'ok', message: '.strutvane/resources.json is present' },
  )
  const providers = providerSources(root)
  for (const name of providerPackages(root, dependencies)) {
    const specifier = `${name}/provider`
    if (providers.includes(`'${specifier}'`) || providers.includes(`"${specifier}"`)) continue
    const local = importName(name)
    checks.push({
      id: 'providers',
      status: 'warn',
      message: `${name} is installed but its provider is not registered, so it serves nothing`,
      hint: `In bootstrap/providers.ts: import ${local} from '${specifier}', then add ${local} to the list.`,
    })
  }
  return checks
}
