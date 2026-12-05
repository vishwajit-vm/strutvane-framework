/**
 * `node strut route:list`: every route of the app with its method, URI, name, action and
 * middleware, Laravel's `php artisan route:list`. Booting first means a broken route (unknown
 * middleware, a missing binding, a resource without a policy) fails here, before any request.
 *
 * `--security` swaps the middleware column for the protections that really apply (after groups,
 * the route, the controller and handler wrappers), lists every opt-out with where it was written
 * (`route`, `group`, `controller`, `app: webhooks/*`), and warns about unsafe routes without a
 * CSRF check and `/_…` developer routes without auth: the security surface in one table.
 *
 * **`route:list` and `routes`:** `route:list` lists the routes of an app (`bootstrap/app.ts`).
 * In an app, `node strut routes` is the same listing (it printed an empty table, acceptance
 * G-09); in an older `strutvane.config.ts` project it lists the CRUD routes generated from its
 * models, without booting anything.
 *
 * **Paths a package answers from a request hook** (`@strutvane/auth`'s `/api/auth/*`, the log
 * viewer) are not routes: the package answers them in `http.onRequest`, before routing, so the
 * router can't list them. `route:list` names those hook handlers under the table, so the listing
 * no longer looks complete when it isn't. Listing their paths needs the hook contract to carry
 * them (an RFC amendment, planned for 0.4).
 *
 * @module
 */
import { HTTP_HOOKS } from '../../../contracts/http-hooks.ts'
import { HooksToken } from '../../../core/tokens.ts'
import { referenceFor } from '../../../http/app/middleware.ts'
import type { CompiledRoute } from '../../../routing/router.ts'
import { actionLabel } from '../../../routing/router.ts'
import type { AnyCommand, CommandContext } from '../../framework/command.ts'
import {
  type AppCommandDeps,
  BOOT_FLAGS,
  defineAppCommand,
  plural,
  withBootedApp,
} from './support.ts'

/**
 * One row of `route:list`.
 *
 * @example
 * const row: RouteListRow = { method: 'GET|HEAD', uri: '/posts', name: 'posts.index', action: 'PostController@index', middleware: ['csrf'] }
 */
export interface RouteListRow {
  readonly method: string
  readonly uri: string
  readonly name: string | null
  readonly action: string
  readonly middleware: readonly string[]
  readonly fallback: boolean
}

/**
 * One row of `route:list --security`.
 *
 * @example
 * const row: RouteSecurityRow = { method: 'POST', uri: '/hook', name: null, protections: [], optOuts: ['csrf (route)'], warnings: [] }
 */
export interface RouteSecurityRow {
  readonly method: string
  readonly uri: string
  readonly name: string | null
  readonly protections: readonly string[]
  readonly optOuts: readonly string[]
  readonly warnings: readonly string[]
}

/**
 * The `route:list` command.
 *
 * @example
 * routeListCommand(DEFAULT_APP_DEPS)
 */
export function routeListCommand(deps: AppCommandDeps): AnyCommand {
  return defineAppCommand({
    name: 'route:list',
    description: 'List every route of the app (--security: protections, opt-outs, warnings)',
    details:
      'In an app, node strut routes prints the same list. Paths a package answers from a request hook (such as /api/auth/*) are not routes: the hooks are named under the table.',
    requiresProject: false,
    flags: {
      ...BOOT_FLAGS,
      path: { type: 'string', valueName: '<text>', description: 'Only URIs containing this' },
      name: { type: 'string', valueName: '<text>', description: 'Only names containing this' },
      method: { type: 'string', valueName: '<METHOD>', description: 'Only this HTTP method' },
      security: {
        type: 'boolean',
        description: 'Show the protections, opt-outs and warnings of each route',
      },
    },
    examples: [
      'node strut route:list --path=posts',
      'node strut route:list --security',
      'node strut route:list --security --json',
    ],
    async run(ctx) {
      const { flags, out } = ctx
      const method = flags.method?.toUpperCase()
      const keep = (route: CompiledRoute): boolean =>
        (flags.path === undefined || route.uri.includes(flags.path)) &&
        (flags.name === undefined || (route.name ?? '').includes(flags.name)) &&
        (method === undefined || route.methods.some((candidate) => candidate === method))
      if (flags.security === true) {
        // Loaded here: the security view pulls in the middleware stack, which help doesn't need.
        const { describeOptOut } = await import('../../../http/app/security-profile.ts')
        const rows = await withBootedApp(ctx, deps, (app) =>
          [...app.routes, ...app.fallbacks].filter(keep).map((route): RouteSecurityRow => {
            const profile = app.securityProfile(route)
            return {
              method: route.methods.join('|'),
              uri: route.uri,
              name: route.name ?? null,
              protections: profile.protections,
              optOuts: profile.optOuts.map(describeOptOut),
              warnings: profile.warnings,
            }
          }),
        )
        out.table(
          ['Method', 'URI', 'Name', 'Protections', 'Opt-outs', 'Warnings'],
          rows.map((row) => [
            row.method,
            row.uri,
            row.name ?? '',
            row.protections.join(', ') || out.style.dim('(none)'),
            row.optOuts.map((text) => out.style.yellow(`! ${text}`)).join(', '),
            row.warnings.map((text) => out.style.red(`! ${text}`)).join(', '),
          ]),
        )
        const optOuts = rows.reduce((total, row) => total + row.optOuts.length, 0)
        const warnings = rows.reduce((total, row) => total + row.warnings.length, 0)
        out.line()
        out.line(
          `  ${plural(rows.length, 'route')}, ${plural(optOuts, 'opt-out')}, ${plural(warnings, 'warning')}.`,
        )
        return { data: { routes: rows, optOuts, warnings } }
      }
      return listAppRoutes(ctx, deps, keep)
    },
  })
}

/**
 * The plain `route:list` table (also `node strut routes` in an app), followed by the request-hook
 * handlers that may answer paths of their own before routing.
 *
 * @example
 * await listAppRoutes(ctx, DEFAULT_APP_DEPS, () => true)
 */
export async function listAppRoutes(
  ctx: Pick<CommandContext, 'cwd' | 'project' | 'out'> & {
    readonly flags: { readonly 'force-debug'?: boolean | undefined }
  },
  deps: AppCommandDeps,
  keep: (route: CompiledRoute) => boolean,
): Promise<{
  readonly data: {
    readonly routes: readonly RouteListRow[]
    readonly total: number
    readonly requestHooks: readonly string[]
  }
}> {
  const { out } = ctx
  const { rows, total, requestHooks } = await withBootedApp(ctx, deps, (app) => {
    const all = [...app.routes, ...app.fallbacks]
    return {
      total: all.length,
      requestHooks: app.make(HooksToken).order(HTTP_HOOKS.request),
      rows: all.filter(keep).map(
        (route): RouteListRow => ({
          method: route.methods.join('|'),
          uri: route.uri,
          name: route.name ?? null,
          action: actionLabel(route.action),
          middleware: app
            .routeMiddleware(route)
            // The same spelling routes are written with (throttle:60,1), as --security shows.
            .references.map((reference) => referenceFor(reference.alias, reference.params)),
          fallback: route.fallback === true,
        }),
      ),
    }
  })
  out.table(
    ['Method', 'URI', 'Name', 'Action', 'Middleware'],
    rows.map((row) => [
      row.method,
      row.fallback ? `${row.uri} ${out.style.dim('(fallback)')}` : row.uri,
      row.name ?? '',
      row.action,
      row.middleware.join(', '),
    ]),
  )
  out.line()
  out.line(`  Showing ${rows.length} of ${plural(total, 'route')}.`)
  if (requestHooks.length > 0)
    out.line(
      `  Also answered before routing, by request hooks: ${requestHooks.join(', ')} (for example @strutvane/auth's sign-in endpoints). Their paths are not routes, so they are not listed; see each package's docs.`,
    )
  return { data: { routes: rows, total, requestHooks } }
}
