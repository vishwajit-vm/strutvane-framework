/**
 * The `screens` and `navigation` members of the manifest (RFC-0016 §3.3, §3.4; §8 answers 4, 7),
 * built per request and per actor. **Deny by default:** a screen is served only when all of these
 * hold:
 * 1. its `audience` matches the actor (a `platform` screen never reaches an actor in a tenant);
 * 2. its `permission`, if any, is allowed by the bound `PermissionProvider`. With no provider
 *    bound, a permission check denies in every environment;
 * 3. its `visible` check, if any, returns exactly `true` within 250 ms. A throw, another value or a
 *    timeout hides that screen only (logged at most once a minute per screen), never the whole
 *    manifest, because the manifest powers the whole admin.
 * Permission decisions are memoised per request. Labels are catalog keys resolved in the
 * request's locale, then cleaned: control and bidi characters removed, length capped. They stay
 * plain strings: the framework never renders HTML, and ui draws them as text.
 *
 * The final pass drops every link whose target screen is not in THIS actor's list (so an
 * uninstalled or hidden screen's id never leaks) and every link filter its target doesn't declare.
 * Output is sorted by sidebar group (ungrouped first), order (none last), then id, so the order
 * providers registered in never shows.
 *
 * The permission or check guarding a screen is never served. Every endpoint checks access itself:
 * the manifest only decides what the UI shows.
 *
 * @module
 */
import type { Actor, Permission } from '../../contracts/actor.ts'
import type { Logger } from '../../contracts/logger.ts'
import type {
  NavigationLink,
  ResourceManifest,
  ScreenDescriptor,
  ScreenFilter,
  ScreenLink,
  TableTimelineScreen,
  WidgetGridScreen,
} from '../../contracts/manifest.ts'
import { SCREENS_VERSION } from '../../contracts/manifest.ts'
import type { PermissionProvider } from '../../contracts/permission.ts'
import type { ScreenText, ScreenVisibilityContext } from '../../contracts/screens.ts'
import type { Messages } from '../../core/messages/catalog.ts'
import type { NavigationItem } from '../../foundation/navigation.ts'
import {
  type CheckedRegistration,
  isIconName,
  isSameOriginPath,
  SCREEN_TEXT_CAPS,
} from '../../foundation/screen-validation.ts'
import { compareText } from '../../foundation/screens.ts'

/** How long one `visible` check (or one permission check) may take, in milliseconds. */
export const SCREEN_CHECK_BUDGET_MS = 250

/** A navigation entry name the manifest serves. */
const NAVIGATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/** How often the same screen's failure is logged, at most. */
const LOG_EVERY_MS = 60_000

/**
 * Control characters (`Cc`) and invisible format characters (`Cf`: bidi overrides and isolates,
 * zero-width characters, tag characters…), which can spoof text (RFC-0016 §6.1).
 */
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu

/**
 * Logs a hidden screen's failing check at most once a minute per screen and reason, so a broken
 * add-on can't flood the log through the manifest.
 *
 * @example
 * const failures = new ScreenFailureLog(logger, () => clock.now())
 * failures.report('inspector', 'visible() threw')
 */
export class ScreenFailureLog {
  readonly #logger: Logger
  readonly #now: () => number
  readonly #last = new Map<string, number>()

  constructor(logger: Logger, now: () => number) {
    this.#logger = logger
    this.#now = now
  }

  /**
   * Record that a check failed; logs a warning unless this one was logged in the last minute.
   *
   * @example
   * failures.report('dashboards.sales', 'the permission check took longer than 250 ms')
   */
  report(subject: string, reason: string): void {
    const key = `${subject}\u0000${reason}`
    const now = this.#now()
    const last = this.#last.get(key)
    if (last !== undefined && now - last < LOG_EVERY_MS) return
    this.#last.set(key, now)
    this.#logger.warn(`${subject} was left out of the manifest: ${reason}.`, {
      screen: subject,
      reason,
    })
  }
}

/**
 * What {@link buildManifestScreens} needs.
 *
 * @example
 * const options: ManifestScreensOptions = { screens: registry.entries(), navigation: app.navigation.items, context, permissions, messages, locale: 'en', failures }
 */
export interface ManifestScreensOptions {
  readonly screens: readonly CheckedRegistration[]
  readonly navigation: readonly NavigationItem[]
  /** The request as the hooks resolved it (each check gets its own frozen copy with a signal). */
  readonly context: Omit<ScreenVisibilityContext, 'signal'>
  /** The bound `PermissionProvider`, or `undefined` (then every permission check denies). */
  readonly permissions: PermissionProvider | undefined
  readonly messages: Messages
  /** The request's negotiated locale. */
  readonly locale: string | undefined
  readonly failures: ScreenFailureLog
  /** Override of {@link SCREEN_CHECK_BUDGET_MS} (tests). */
  readonly budgetMs?: number
}

/** The manifest members this module adds; empty when the actor may see nothing. */
export type ManifestScreens = Pick<ResourceManifest, 'screensVersion' | 'screens' | 'navigation'>

/** The outcome of a bounded check. */
type Outcome = { readonly ok: boolean; readonly failure?: string }

/**
 * Build `screensVersion`, `screens` and `navigation` for one request (rules in the module
 * comment). Returns `{}` when the actor may see neither screens nor links, so older clients and
 * apps without add-ons see the manifest unchanged.
 *
 * @example
 * const members = await buildManifestScreens(options)
 * return ctx.json({ ...manifest, ...members })
 */
export async function buildManifestScreens(
  options: ManifestScreensOptions,
): Promise<ManifestScreens> {
  const budget = options.budgetMs ?? SCREEN_CHECK_BUDGET_MS
  // Captured once: no check can change who the rest of the request is decided for.
  const request = Object.freeze({ ...options.context })
  const permissionMemo = new Map<string, Promise<Outcome>>()
  const allowedBy = (permission: Permission): Promise<Outcome> => {
    let decision = permissionMemo.get(permission)
    if (decision === undefined) {
      decision = decidePermission(options.permissions, request.actor, permission, budget)
      permissionMemo.set(permission, decision)
    }
    return decision
  }
  const resolve = textResolver(options.messages, options.locale)
  // Concurrently: one slow check must not add up across screens. The output is sorted after.
  const decided = await Promise.all(
    options.screens.map(async (entry) => {
      const outcome = await decideScreen(entry, request, allowedBy, budget)
      if (outcome.failure !== undefined)
        options.failures.report(
          `The screen "${entry.screen.id}" (${entry.packageName})`,
          outcome.failure,
        )
      return outcome.ok ? entry : undefined
    }),
  )
  const visible = decided.filter((entry) => entry !== undefined)
  const targets = new Map(visible.map((entry) => [entry.screen.id, entry.filterParams]))
  const screens = visible
    .map((entry) => serveScreen(entry.screen, resolve, targets))
    .sort(bySidebarPosition)
  const navigation = await serveNavigation(options, request.actor, allowedBy)
  if (screens.length === 0 && navigation.length === 0) return {}
  return {
    screensVersion: SCREENS_VERSION,
    ...(screens.length === 0 ? {} : { screens }),
    ...(navigation.length === 0 ? {} : { navigation }),
  }
}

/** Audience, then permission, then `visible` (each only when the previous one passed). */
async function decideScreen(
  entry: CheckedRegistration,
  request: Omit<ScreenVisibilityContext, 'signal'>,
  allowedBy: (permission: Permission) => Promise<Outcome>,
  budget: number,
): Promise<Outcome> {
  // Guests see nothing unless the registration opted in (then only its visible check decides).
  if (request.actor === null && !entry.guests) return { ok: false }
  if (!audienceAdmits(entry.audience, request)) return { ok: false }
  if (entry.permission !== undefined) {
    const decision = await allowedBy(entry.permission)
    if (!decision.ok) return decision
  }
  const visible = entry.visible
  if (visible === undefined) return { ok: true }
  // Each check gets its own frozen context, so one add-on can't change what another one sees.
  return bounded(
    (signal) => visible(Object.freeze({ ...request, signal })),
    budget,
    'its visible() check',
  )
}

/**
 * Whether the actor is in the screen's audience. "In a tenant" means the actor carries a
 * `tenantId` or the request resolved a tenant; either one keeps a platform screen away (fail
 * closed).
 */
function audienceAdmits(
  audience: CheckedRegistration['audience'],
  context: Omit<ScreenVisibilityContext, 'signal'>,
): boolean {
  if (audience === 'any') return true
  const tenantId: unknown = (context.actor as { readonly tenantId?: unknown } | null)?.tenantId
  // Any tenantId at all (even '' or a number from a custom identity hook) counts as "in a tenant".
  const inTenant = (tenantId !== undefined && tenantId !== null) || context.tenant !== undefined
  return audience === 'tenant' ? inTenant : !inTenant
}

/** A permission check through the provider; none bound → deny (RFC-0016 §3.3 rule 2). */
function decidePermission(
  provider: PermissionProvider | undefined,
  actor: Actor | null,
  permission: Permission,
  budget: number,
): Promise<Outcome> {
  // No provider, or a guest: nothing to ask (a guest-admitting screen decides by visible alone).
  if (provider === undefined || actor === null) return Promise.resolve({ ok: false })
  return bounded(
    async () => (await provider.can(actor, permission)).allowed === true,
    budget,
    `the permission check for ${permission}`,
  )
}

/** Run a check with a time budget; only exactly `true` passes. */
async function bounded(
  check: (signal: AbortSignal) => unknown,
  budget: number,
  what: string,
): Promise<Outcome> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      // Tell the check it lost, so it can stop its own work.
      controller.abort(new Error(`${what} took longer than ${budget} ms`))
      resolve({ ok: false, failure: `${what} took longer than ${budget} ms` })
    }, budget)
    timer.unref?.()
  })
  const run = (async (): Promise<Outcome> => {
    try {
      const result = await check(controller.signal)
      if (result === true) return { ok: true }
      if (result === false) return { ok: false }
      return { ok: false, failure: `${what} returned ${typeof result} instead of true or false` }
    } catch {
      // The error itself is not logged: an add-on's message may carry request data.
      return { ok: false, failure: `${what} threw` }
    }
  })()
  try {
    return await Promise.race([run, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Resolves a label in the request's locale, cleaned and capped. */
type TextResolver = (text: ScreenText, cap: number) => string

function textResolver(messages: Messages, locale: string | undefined): TextResolver {
  const lookup = locale === undefined ? {} : { locale }
  return (text, cap) => {
    const raw = messages.has(text.key, lookup)
      ? messages.format(text.key, {}, lookup)
      : (text.fallback ?? text.key)
    const cleaned = cleanText(raw, cap)
    return cleaned === '' ? cleanText(text.key, cap) : cleaned
  }
}

/**
 * Plain, single-line, bounded text: control and format characters (bidi overrides, zero-width
 * characters) removed, whitespace collapsed,
 * at most `cap` characters (with `…` when cut). Never HTML-escaped: it is data, and ui draws it as
 * a text node.
 *
 * @example
 * cleanText('Sales\u202E report', 80) // 'Sales report'
 */
export function cleanText(value: string, cap: number): string {
  const text = value.replace(UNSAFE_CHARACTERS, ' ').replace(/\s+/g, ' ').trim()
  const characters = [...text]
  return characters.length <= cap ? text : `${characters.slice(0, cap - 1).join('')}…`
}

/** The served copy of one entry: labels resolved, links pruned. */
function serveScreen(
  screen: ScreenDescriptor<ScreenText>,
  resolve: TextResolver,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
): ScreenDescriptor {
  const base = {
    id: screen.id,
    type: screen.type,
    typeVersion: screen.typeVersion,
    path: screen.path,
    title: resolve(screen.title, SCREEN_TEXT_CAPS.title),
    ...(screen.description === undefined
      ? {}
      : { description: resolve(screen.description, SCREEN_TEXT_CAPS.description) }),
    ...(screen.nav === undefined
      ? {}
      : {
          nav: {
            ...(screen.nav.group === undefined
              ? {}
              : { group: resolve(screen.nav.group, SCREEN_TEXT_CAPS.group) }),
            ...(screen.nav.icon === undefined ? {} : { icon: screen.nav.icon }),
            ...(screen.nav.order === undefined ? {} : { order: screen.nav.order }),
          },
        }),
  }
  if (screen.type === 'widget-grid' && screen.typeVersion === 1) {
    const grid = screen as WidgetGridScreen<ScreenText>
    return {
      ...base,
      type: 'widget-grid',
      typeVersion: 1,
      layout: { endpoint: grid.layout.endpoint },
      ...(grid.refresh === undefined ? {} : { refresh: { seconds: grid.refresh.seconds } }),
    } satisfies WidgetGridScreen
  }
  if (screen.type === 'table-timeline' && screen.typeVersion === 1)
    return serveTimeline(screen as TableTimelineScreen<ScreenText>, base, resolve, targets)
  // A type this framework doesn't know: its own members were checked to be plain JSON data at
  // registration, and are passed on as they are (the common members are resolved above).
  // Its `links`, if any, are dropped: their shape is unknown here, so they can't be pruned for
  // this actor, and a link must never name a screen the actor can't see.
  const { links: _links, ...own } = screen as Readonly<Record<string, unknown>>
  return { ...own, ...base } as ScreenDescriptor
}

function serveTimeline(
  screen: TableTimelineScreen<ScreenText>,
  base: Omit<
    TableTimelineScreen,
    'type' | 'typeVersion' | 'list' | 'rowKey' | 'timeField' | 'columns' | 'filters'
  > & { readonly type: string; readonly typeVersion: number },
  resolve: TextResolver,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
): TableTimelineScreen {
  const label = (text: ScreenText): string => resolve(text, SCREEN_TEXT_CAPS.label)
  const links: ScreenLink[] = []
  for (const link of screen.links ?? []) {
    const declared = targets.get(link.screen)
    // The target is hidden from this actor, or not installed: drop the link (no id leaks).
    if (declared === undefined) continue
    links.push({
      label: label(link.label),
      from: link.from,
      screen: link.screen,
      filters: Object.fromEntries(
        Object.entries(link.filters).filter(([param]) => declared.has(param)),
      ),
      ...(link.when === undefined ? {} : { when: link.when }),
    })
  }
  return {
    ...base,
    type: 'table-timeline',
    typeVersion: 1,
    list: {
      endpoint: screen.list.endpoint,
      cursorParam: screen.list.cursorParam,
      limitParam: screen.list.limitParam,
      pageSize: { default: screen.list.pageSize.default, max: screen.list.pageSize.max },
      order: screen.list.order,
    },
    rowKey: screen.rowKey,
    timeField: screen.timeField,
    columns: screen.columns.map((column) => ({
      key: column.key,
      label: label(column.label),
      format: column.format,
    })),
    filters: screen.filters.map(
      (filter): ScreenFilter =>
        filter.kind === 'enum'
          ? {
              kind: 'enum',
              param: filter.param,
              label: label(filter.label),
              options: filter.options.map((option) => ({
                value: option.value,
                label: label(option.label),
              })),
            }
          : {
              kind: 'text',
              param: filter.param,
              label: label(filter.label),
              maxLength: filter.maxLength,
            },
    ),
    ...(screen.tabs === undefined
      ? {}
      : {
          tabs: screen.tabs.map((tab) => ({
            id: tab.id,
            label: label(tab.label),
            filters: { ...tab.filters },
          })),
        }),
    ...(screen.timeRange === undefined
      ? {}
      : {
          timeRange: {
            fromParam: screen.timeRange.fromParam,
            toParam: screen.timeRange.toParam,
            presets: [...screen.timeRange.presets],
          },
        }),
    ...(screen.detail === undefined
      ? {}
      : {
          detail: {
            endpoint: screen.detail.endpoint,
            fields: screen.detail.fields.map((field) => ({
              key: field.key,
              label: label(field.label),
              format: field.format,
              ...(field.showIf === undefined
                ? {}
                : { showIf: { key: field.showIf.key, equals: field.showIf.equals } }),
            })),
          },
        }),
    ...(links.length === 0 ? {} : { links }),
    ...(screen.refresh === undefined ? {} : { refresh: { seconds: screen.refresh.seconds } }),
  }
}

/** Group (ungrouped first), then order (none last), then id; code-unit comparisons only. */
function bySidebarPosition(a: ScreenDescriptor, b: ScreenDescriptor): number {
  const groupA = a.nav?.group
  const groupB = b.nav?.group
  if (groupA !== groupB) {
    if (groupA === undefined) return -1
    if (groupB === undefined) return 1
    const byGroup = compareText(groupA, groupB)
    if (byGroup !== 0) return byGroup
  }
  const orderA = a.nav?.order ?? Number.POSITIVE_INFINITY
  const orderB = b.nav?.order ?? Number.POSITIVE_INFINITY
  if (orderA !== orderB) return orderA < orderB ? -1 : 1
  return compareText(a.id, b.id)
}

/**
 * The navigation registry's entries this actor may see (RFC-0016 §8 answer 4). An entry with a
 * permission needs the provider to allow it; one with `permission: null` is for every signed-in
 * actor (a guest sees none: the sidebar is behind sign-in). An entry whose path is not a
 * same-origin path is dropped and logged, never served: a sidebar link must not lead off-site.
 */
async function serveNavigation(
  options: ManifestScreensOptions,
  actor: Actor | null,
  allowedBy: (permission: Permission) => Promise<Outcome>,
): Promise<NavigationLink[]> {
  // A guest gets no sidebar link at all: the sidebar is behind sign-in.
  if (actor === null) return []
  // Concurrently, like screens: N slow permission checks never add up.
  const decided = await Promise.all(
    options.navigation.map(async (item): Promise<NavigationLink | undefined> => {
      const subject = `The navigation entry "${cleanText(String(item.name), 64)}"`
      if (typeof item.name !== 'string' || !NAVIGATION_NAME.test(item.name)) {
        options.failures.report(subject, 'its name is not an id such as billing or posts.index')
        return undefined
      }
      if (!isSameOriginPath(item.path)) {
        options.failures.report(subject, 'its path is not a same-origin path such as /billing')
        return undefined
      }
      if (item.permission !== null) {
        const decision = await allowedBy(item.permission as Permission)
        if (decision.failure !== undefined) options.failures.report(subject, decision.failure)
        if (!decision.ok) return undefined
      }
      const group = cleanText(item.group, SCREEN_TEXT_CAPS.group)
      const badge =
        typeof item.badge === 'number' && Number.isFinite(item.badge)
          ? item.badge
          : typeof item.badge === 'string'
            ? cleanText(item.badge, 20)
            : undefined
      return {
        name: item.name,
        label: cleanText(item.label, SCREEN_TEXT_CAPS.label),
        path: item.path,
        ...(isIconName(item.icon) ? { icon: item.icon } : {}),
        ...(group === '' ? {} : { group }),
        order: item.order,
        ...(badge === undefined || badge === '' ? {} : { badge }),
      }
    }),
  )
  const served = decided.filter((item) => item !== undefined)
  return served.sort(
    (a, b) =>
      compareText(a.group ?? '', b.group ?? '') ||
      a.order - b.order ||
      compareText(a.label, b.label) ||
      compareText(a.name, b.name),
  )
}
