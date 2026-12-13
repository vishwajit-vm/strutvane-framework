/**
 * Boot-time validation of screen registrations (RFC-0016 §3.2, §3.3).
 *
 * Everything an add-on registers is checked once, when it calls `add()`, so a mistake stops the
 * boot with a message that names the package, the screen and the member, plus how to fix it,
 * instead of reaching a browser. The checks are the security boundary of the manifest:
 * - every endpoint is a **same-origin path** (one leading `/`, plain segments, no `.`/`..`, no
 *   `?`, `#`, `\` or `%`), so a manifest can never send the session to another host;
 * - ids, params, data keys, icons and tab ids match strict patterns, and data keys can't name
 *   `__proto__`, `constructor` or `prototype`;
 * - every label is a catalog key (RFC-0016 §8 answer 7), resolved per request;
 * - the two known types (`table-timeline`, `widget-grid` at type version 1) are checked member by
 *   member, with unknown members refused (a typo fails here, not in the UI). A type this framework
 *   doesn't know is accepted when its common shape is valid and its other members are plain JSON:
 *   the type contract belongs to ui and the add-on. Its address members (`endpoint`, `href`,
 *   `url`, `src`, `link`, `action`, `…Url`, `…Href`) must be same-origin paths, and every other
 *   string must be inert ({@link isInertString}).
 *
 * The registration is copied (`structuredClone`) **before** it is checked and the checked copy is
 * frozen, so a getter or a later mutation by the add-on can't change what was validated.
 *
 * @module
 */
import type { Permission } from '../contracts/actor.ts'
import type { ScreenDescriptor } from '../contracts/manifest.ts'
import type { ScreenAudience, ScreenText, ScreenVisibilityContext } from '../contracts/screens.ts'
import { BootError } from './boot-error.ts'

/** A screen id: `inspector`, `dashboards.sales`. */
const ID = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/
/** A query parameter name (RFC-0016 §3.2). */
const PARAM = /^[a-z][a-z0-9_]{0,39}$/
/** An icon name (decision #57). */
const ICON = /^[a-z0-9-]{1,40}$/
/** A screen type name. */
const TYPE = /^[a-z][a-z0-9-]{0,39}$/
/** A tab id. */
const TAB_ID = /^[a-z][a-z0-9_-]{0,39}$/
/** One segment of a data key. */
const KEY_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/
/** A message catalog key. */
const MESSAGE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
/** One plain path segment. */
const SEGMENT = /^[A-Za-z0-9._~-]+$/
/** A period such as `24h`, `30d` (RFC-0016 §3.6). */
const PERIOD = /^[1-9][0-9]{0,3}[hdwmy]$/
/** A permission: `"<resource>.<action>"`, a resource wildcard, or `*`. */
const PERMISSION = /^(?:\*|[A-Za-z0-9_:-]+(?:\.(?:[A-Za-z0-9_:-]+|\*))+)$/
/** Keys that could reach an object's prototype. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
/** `{key}` placeholders inside a link filter value. */
const PLACEHOLDER = /\{([^{}]*)\}/g

/** Length caps of resolved labels (RFC-0016 §3.1), in characters. */
export const SCREEN_TEXT_CAPS: {
  readonly title: number
  readonly description: number
  readonly group: number
  readonly label: number
} = Object.freeze({ title: 80, description: 200, group: 40, label: 80 })

/** The value formats a column or field may use. */
const FORMATS: ReadonlySet<string> = new Set([
  'text',
  'code',
  'number',
  'duration-ms',
  'datetime',
  'badge',
  'id',
  'json',
])

/** The longest endpoint or path, in characters. */
const MAX_PATH = 200
/** The longest literal filter value (tabs, `showIf`, link filters). */
const MAX_VALUE = 200

/**
 * A registration after validation: a frozen copy plus what the manifest build needs.
 *
 * @example
 * checked.screen.id // 'inspector'
 */
export interface CheckedRegistration {
  readonly packageName: string
  /** The validated, deep-frozen copy of the entry. */
  readonly screen: ScreenDescriptor<ScreenText>
  readonly permission: Permission | undefined
  readonly visible: ((context: ScreenVisibilityContext) => boolean | Promise<boolean>) | undefined
  readonly audience: ScreenAudience
  /** Whether guests (no actor) are decided at all (`visible` alone); `false` hides it from them. */
  readonly guests: boolean
  /** Every label of the entry, for the boot-time catalog check. */
  readonly texts: readonly { readonly member: string; readonly text: ScreenText }[]
  /** The filter params a link to this screen may set (only `table-timeline` declares any). */
  readonly filterParams: ReadonlySet<string>
}

/**
 * Whether `value` is an in-app path or a same-origin endpoint (RFC-0016 §3.2): one leading `/`, at
 * least one segment of `[A-Za-z0-9._~-]+` (no `.` or `..`), at most 200 characters. With
 * `placeholders`, a whole segment may also be `{key}` for one of those keys.
 *
 * @example
 * isSameOriginPath('/api/_dashboards/sales') // true
 * isSameOriginPath('//evil.example/x')        // false
 * isSameOriginPath('/api/entries/{id}', new Set(['id'])) // true
 */
export function isSameOriginPath(
  value: unknown,
  placeholders?: Pick<ReadonlySet<string>, 'has'>,
): boolean {
  if (typeof value !== 'string' || value.length < 2 || value.length > MAX_PATH) return false
  if (!value.startsWith('/')) return false
  for (const segment of value.slice(1).split('/')) {
    if (segment === '.' || segment === '..') return false
    if (SEGMENT.test(segment)) continue
    const inner = /^\{(.+)\}$/.exec(segment)?.[1]
    if (inner === undefined || placeholders === undefined || !placeholders.has(inner)) return false
  }
  return true
}

/**
 * Whether `value` is a data key: at most 4 dotted segments of `[A-Za-z_][A-Za-z0-9_]*`, none of
 * them `__proto__`, `constructor` or `prototype`.
 *
 * @example
 * isDataKey('content.sql') // true
 * isDataKey('__proto__.x') // false
 */
export function isDataKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200) return false
  const segments = value.split('.')
  return (
    segments.length <= 4 &&
    segments.every((segment) => KEY_SEGMENT.test(segment) && !FORBIDDEN_KEYS.has(segment))
  )
}

/**
 * Whether `value` is an icon name (`^[a-z0-9-]{1,40}$`).
 *
 * @example
 * isIconName('layout-dashboard') // true
 */
export function isIconName(value: unknown): value is string {
  return typeof value === 'string' && ICON.test(value)
}

/**
 * The id prefix a package owns: the last segment of its npm name (`@strutvane/inspector` →
 * `inspector`, `app` → `app`), or a `BootError` when the name can't be one.
 *
 * @example
 * screenPrefixOf('@strutvane/log-viewer') // 'log-viewer'
 */
export function screenPrefixOf(packageName: unknown): string {
  const name = typeof packageName === 'string' ? packageName : ''
  const valid =
    name.length > 0 &&
    name.length <= 214 &&
    /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)
  const prefix = name.slice(name.lastIndexOf('/') + 1)
  if (!valid || !/^[a-z][a-z0-9_-]{0,63}$/.test(prefix))
    throw new BootError(
      'invalid_screen_package',
      `ScreenRegistry.for() needs a package name whose last segment is a screen id prefix; got ${JSON.stringify(String(packageName)).slice(0, 80)}.`,
      "Pass your npm package name (registry.for('@acme/billing') owns ids billing and billing.*), or 'app' for the app's own screens.",
    )
  return prefix
}

/** A plain object (own data only): `{}` or `Object.create(null)`, never an array or a class. */
function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Freeze a JSON-like value and everything inside it. */
function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

/**
 * Validate one registration for a package and return its frozen copy. Throws `BootError`
 * (`invalid_screen`, `screen_without_access_rule`, `screen_id_not_owned`).
 *
 * @example
 * const checked = checkRegistration('@strutvane/inspector', 'inspector', registration)
 */
export function checkRegistration(
  packageName: string,
  prefix: string,
  input: unknown,
): CheckedRegistration {
  const where = (member: string): string => `${packageName} registered a screen whose ${member}`
  if (!isPlainObject(input))
    throw new BootError(
      'invalid_screen',
      `${packageName} passed something that is not a screen registration to add().`,
      'Pass { screen, audience, permission?, visible? } (RFC-0016 §3.3).',
    )
  for (const key of Object.keys(input))
    if (!['screen', 'permission', 'visible', 'audience', 'guests'].includes(key))
      throw new BootError(
        'invalid_screen',
        `${where(`registration member "${key.slice(0, 40)}"`)} is unknown.`,
        'A registration has screen, audience, permission, visible and guests only. Check the spelling.',
      )
  const audience = input['audience']
  if (audience !== 'platform' && audience !== 'tenant' && audience !== 'any')
    throw new BootError(
      'invalid_screen',
      `${where('audience')} is not platform, tenant or any.`,
      "Set audience: 'platform' (operators only), 'tenant' (tenant members) or 'any'.",
    )
  const permission = input['permission']
  if (
    permission !== undefined &&
    (typeof permission !== 'string' || permission.length > 200 || !PERMISSION.test(permission))
  )
    throw new BootError(
      'invalid_screen',
      `${where('permission')} is not a permission name.`,
      "Use '<resource>.<action>', such as 'dashboards.sales' or 'inspector.view'.",
    )
  const visible = input['visible']
  if (visible !== undefined && typeof visible !== 'function')
    throw new BootError(
      'invalid_screen',
      `${where('visible')} is not a function.`,
      'Pass visible: (context) => boolean, or leave it out and name a permission.',
    )
  let copy: unknown
  try {
    copy = structuredClone(input['screen'])
  } catch {
    throw new BootError(
      'invalid_screen',
      `${where('entry')} can't be copied: it holds a function or another value that isn't data.`,
      'A screen entry is plain JSON data: strings, numbers, booleans, arrays and plain objects.',
    )
  }
  const checker = new ScreenChecker(packageName, prefix)
  const screen = checker.screen(copy)
  if (permission === undefined && visible === undefined)
    throw new BootError(
      'screen_without_access_rule',
      `${packageName} registered the screen "${screen.id}" without a permission or a visible check.`,
      "Screens are denied by default: name a permission (permission: 'inspector.view') or pass a visible check.",
    )
  if (permission === undefined && audience !== 'platform')
    throw new BootError(
      'screen_without_access_rule',
      `${packageName} registered the screen "${screen.id}" for audience "${audience}" with only a visible check.`,
      "Tenant-facing screens need a permission (RFC-0016 §8 answer 5); a visible-only screen must use audience: 'platform'.",
    )
  const guests = input['guests']
  if (guests !== undefined && typeof guests !== 'boolean')
    throw new BootError(
      'invalid_screen',
      `${packageName} registered the screen "${screen.id}" whose guests is not true or false.`,
      'Leave guests out (guests never see the screen), or set guests: true.',
    )
  if (guests === true && (audience !== 'platform' || visible === undefined))
    throw new BootError(
      'screen_without_access_rule',
      `${packageName} registered the screen "${screen.id}" with guests: true, but guests can only be admitted by a visible check on a platform screen.`,
      "Use audience: 'platform' with a visible check that decides for guests (for example a local-mode gate), or leave guests out.",
    )
  return Object.freeze({
    packageName,
    screen: deepFreeze(screen),
    permission: permission as Permission | undefined,
    visible: visible as CheckedRegistration['visible'],
    audience,
    guests: guests === true,
    texts: Object.freeze(checker.texts),
    filterParams: checker.filterParams,
  })
}

/** Checks one entry and remembers its labels; every failure names the package, id and member. */
class ScreenChecker {
  readonly texts: { readonly member: string; readonly text: ScreenText }[] = []
  filterParams: ReadonlySet<string> = new Set()
  readonly #packageName: string
  readonly #prefix: string
  #id = '(no id)'

  constructor(packageName: string, prefix: string) {
    this.#packageName = packageName
    this.#prefix = prefix
  }

  /** Throw `invalid_screen` for `member`. */
  fail(member: string, problem: string, fix: string): never {
    throw new BootError(
      'invalid_screen',
      `${this.#packageName} registered the screen "${this.#id}" with an invalid ${member}: ${problem}.`,
      fix,
    )
  }

  /** A plain object whose keys are all in `allowed`. */
  object(
    value: unknown,
    member: string,
    allowed: readonly string[],
  ): Readonly<Record<string, unknown>> {
    if (!isPlainObject(value))
      this.fail(member, 'it is not a plain object', `Pass ${member} as { … }.`)
    for (const key of Object.keys(value))
      if (!allowed.includes(key))
        this.fail(
          member,
          `it has an unknown member "${key.slice(0, 40)}"`,
          `${member} may have ${allowed.join(', ')}. Check the spelling.`,
        )
    return value
  }

  /** An array of at most `max` items (at least `min`). */
  list(value: unknown, member: string, min: number, max: number): readonly unknown[] {
    if (!Array.isArray(value) || value.length < min || value.length > max)
      this.fail(member, `it is not a list of ${min}–${max} items`, `Pass ${member} as an array.`)
    return value
  }

  /** A label: a catalog key with an optional fallback, remembered for the boot-time check. */
  text(value: unknown, member: string, cap: number): void {
    if (typeof value === 'string')
      this.fail(
        member,
        'it is plain text, but labels are catalog keys resolved per request',
        `Pass { key: '${this.#prefix}.…' } and add the text with app.addMessages(defineMessages('en', { … })) (RFC-0016 §8 answer 7).`,
      )
    const text = this.object(value, member, ['key', 'fallback'])
    const key = text['key']
    if (typeof key !== 'string' || !MESSAGE_KEY.test(key))
      this.fail(
        member,
        'its key is not a catalog key',
        `Use a key such as '${this.#prefix}.title'.`,
      )
    const fallback = text['fallback']
    if (fallback !== undefined && (typeof fallback !== 'string' || [...fallback].length > cap))
      this.fail(member, `its fallback is not text of at most ${cap} characters`, 'Shorten it.')
    this.texts.push({ member, text: text as unknown as ScreenText })
  }

  /** A data key. */
  dataKey(value: unknown, member: string): string {
    if (!isDataKey(value))
      this.fail(
        member,
        'it is not a data key',
        "Use up to 4 dotted names such as 'summary' or 'content.sql' (not __proto__, constructor or prototype).",
      )
    return value
  }

  /** A query parameter name. */
  param(value: unknown, member: string): string {
    if (typeof value !== 'string' || !PARAM.test(value))
      this.fail(
        member,
        'it is not a parameter name',
        "Use ^[a-z][a-z0-9_]{0,39}$, such as 'request_id'.",
      )
    return value
  }

  /** A same-origin endpoint (RFC-0016 §3.2). */
  endpoint(value: unknown, member: string, placeholders?: ReadonlySet<string>): void {
    if (!isSameOriginPath(value, placeholders))
      this.fail(
        member,
        'it is not a same-origin path',
        placeholders === undefined
          ? "Use an absolute path on this app such as '/api/_dashboards/sales': one leading /, plain segments, no query string, no '..', no %, no host."
          : `Use an absolute path on this app; a whole segment may be {${[...placeholders].join('}, {')}}.`,
      )
  }

  /** An integer between `min` and `max`. */
  integer(value: unknown, member: string, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
      this.fail(
        member,
        `it is not a whole number from ${min} to ${max}`,
        `Pass a number from ${min} to ${max}.`,
      )
    return value
  }

  /** A literal string value (tab filter, `showIf`). */
  literal(value: unknown, member: string): string {
    if (typeof value !== 'string' || value.length > MAX_VALUE)
      this.fail(member, `it is not text of at most ${MAX_VALUE} characters`, 'Pass a short string.')
    return value
  }

  /** The whole entry. */
  screen(value: unknown): ScreenDescriptor<ScreenText> {
    if (!isPlainObject(value))
      throw new BootError(
        'invalid_screen',
        `${this.#packageName} registered a screen that is not a plain object.`,
        'Pass screen: { id, type, typeVersion, path, title, … } (RFC-0016 §3.1).',
      )
    const id = value['id']
    if (typeof id !== 'string' || id.length > 64 || !ID.test(id))
      throw new BootError(
        'invalid_screen',
        `${this.#packageName} registered a screen whose id ${JSON.stringify(String(id)).slice(0, 80)} is not a screen id.`,
        `Use lowercase dotted names of at most 64 characters, such as '${this.#prefix}' or '${this.#prefix}.queries'.`,
      )
    this.#id = id
    if (id !== this.#prefix && !id.startsWith(`${this.#prefix}.`))
      throw new BootError(
        'screen_id_not_owned',
        `${this.#packageName} registered the screen "${id}", but its ids must be "${this.#prefix}" or start with "${this.#prefix}.".`,
        `Rename it to '${this.#prefix}.${id.replace(/^.*\./, '')}': a package can only register screens under its own name (RFC-0016 §8 answer 1).`,
      )
    const type = value['type']
    if (typeof type !== 'string' || !TYPE.test(type))
      this.fail('type', 'it is not a screen type name', "Use 'table-timeline' or 'widget-grid'.")
    const typeVersion = this.integer(value['typeVersion'], 'typeVersion', 1, 1000)
    if (!isSameOriginPath(value['path']))
      this.fail(
        'path',
        'it is not an in-app path',
        "Use a path such as '/dashboards/sales': one leading /, plain segments, no :params, no query string.",
      )
    this.text(value['title'], 'title', SCREEN_TEXT_CAPS.title)
    if (value['description'] !== undefined)
      this.text(value['description'], 'description', SCREEN_TEXT_CAPS.description)
    if (value['nav'] !== undefined) this.nav(value['nav'])
    const common = ['id', 'type', 'typeVersion', 'path', 'title', 'description', 'nav']
    if (type === 'table-timeline' || type === 'widget-grid') {
      if (typeVersion !== 1)
        this.fail(
          'typeVersion',
          `${type} version ${typeVersion} is newer than this framework knows (1)`,
          'Update @strutvane/framework, or register typeVersion 1.',
        )
      if (type === 'table-timeline') this.tableTimeline(value, common)
      else this.widgetGrid(value, common)
    } else {
      // A type this framework doesn't know: its own members must be plain JSON data, and any
      // endpoint inside them must still be a same-origin path.
      const budget = { nodes: 0, characters: 0 }
      for (const [key, inner] of Object.entries(value))
        if (!common.includes(key)) this.json(inner, key, 0, budget)
    }
    return value as unknown as ScreenDescriptor<ScreenText>
  }

  nav(value: unknown): void {
    const nav = this.object(value, 'nav', ['group', 'icon', 'order'])
    if (nav['group'] !== undefined) this.text(nav['group'], 'nav.group', SCREEN_TEXT_CAPS.group)
    if (nav['icon'] !== undefined && !isIconName(nav['icon']))
      this.fail('nav.icon', 'it is not an icon name', "Use a Tabler icon name such as 'activity'.")
    const order = nav['order']
    if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order)))
      this.fail('nav.order', 'it is not a number', 'Pass order: 10 (lower comes first).')
  }

  widgetGrid(value: Readonly<Record<string, unknown>>, common: readonly string[]): void {
    this.object(value, 'entry', [...common, 'layout', 'refresh'])
    const layout = this.object(value['layout'], 'layout', ['endpoint'])
    this.endpoint(layout['endpoint'], 'layout.endpoint')
    if (value['refresh'] !== undefined) {
      const refresh = this.object(value['refresh'], 'refresh', ['seconds'])
      this.integer(refresh['seconds'], 'refresh.seconds', 30, 86_400)
    }
  }

  tableTimeline(value: Readonly<Record<string, unknown>>, common: readonly string[]): void {
    this.object(value, 'entry', [
      ...common,
      'list',
      'rowKey',
      'timeField',
      'columns',
      'filters',
      'tabs',
      'timeRange',
      'detail',
      'links',
      'refresh',
    ])
    const list = this.object(value['list'], 'list', [
      'endpoint',
      'cursorParam',
      'limitParam',
      'pageSize',
      'order',
    ])
    this.endpoint(list['endpoint'], 'list.endpoint')
    const reserved = new Set([
      this.param(list['cursorParam'], 'list.cursorParam'),
      this.param(list['limitParam'], 'list.limitParam'),
    ])
    if (reserved.size !== 2)
      this.fail('list.limitParam', 'it is the same as cursorParam', 'Use two different names.')
    const pageSize = this.object(list['pageSize'], 'list.pageSize', ['default', 'max'])
    const max = this.integer(pageSize['max'], 'list.pageSize.max', 1, 100)
    this.integer(pageSize['default'], 'list.pageSize.default', 1, max)
    if (list['order'] !== 'newest-first' && list['order'] !== 'oldest-first')
      this.fail('list.order', 'it is not newest-first or oldest-first', "Use 'newest-first'.")
    const rowKey = this.dataKey(value['rowKey'], 'rowKey')
    this.dataKey(value['timeField'], 'timeField')
    this.list(value['columns'], 'columns', 1, 50).forEach((column, index) => {
      this.column(column, `columns[${index}]`, false)
    })
    if (value['timeRange'] !== undefined) {
      const range = this.object(value['timeRange'], 'timeRange', [
        'fromParam',
        'toParam',
        'presets',
      ])
      for (const member of ['fromParam', 'toParam'] as const) {
        const name = this.param(range[member], `timeRange.${member}`)
        if (reserved.has(name))
          this.fail(
            `timeRange.${member}`,
            `"${name}" is already used`,
            'Give every parameter its own name.',
          )
        reserved.add(name)
      }
      const presets = this.list(range['presets'], 'timeRange.presets', 0, 20)
      if (presets.some((preset) => typeof preset !== 'string' || !PERIOD.test(preset)))
        this.fail(
          'timeRange.presets',
          'a preset is not a period',
          "Use periods such as '24h', '7d', '3m'.",
        )
      if (new Set(presets).size !== presets.length)
        this.fail('timeRange.presets', 'a preset is listed twice', 'List each period once.')
    }
    const filters = new Map<string, ReadonlySet<string> | undefined>()
    this.list(value['filters'], 'filters', 0, 20).forEach((filter, index) => {
      const [param, options] = this.filter(filter, `filters[${index}]`)
      if (reserved.has(param) || filters.has(param))
        this.fail(
          `filters[${index}].param`,
          `"${param}" is already used`,
          'Give every parameter its own name.',
        )
      filters.set(param, options)
    })
    this.filterParams = new Set(filters.keys())
    if (value['tabs'] !== undefined) {
      const ids = new Set<string>()
      this.list(value['tabs'], 'tabs', 0, 20).forEach((raw, index) => {
        const member = `tabs[${index}]`
        const tab = this.object(raw, member, ['id', 'label', 'filters'])
        const tabId = tab['id']
        if (typeof tabId !== 'string' || !TAB_ID.test(tabId) || ids.has(tabId))
          this.fail(
            `${member}.id`,
            'it is not a unique tab id',
            "Use a lowercase name such as 'queries'.",
          )
        ids.add(tabId)
        this.text(tab['label'], `${member}.label`, SCREEN_TEXT_CAPS.label)
        const presets = this.record(tab['filters'], `${member}.filters`)
        for (const [param, preset] of Object.entries(presets)) {
          if (!filters.has(param))
            this.fail(
              `${member}.filters`,
              `"${param.slice(0, 40)}" is not a declared filter`,
              'Declare it in filters first.',
            )
          const allowed = filters.get(param)
          const literal = this.literal(preset, `${member}.filters.${param}`)
          if (allowed !== undefined && !allowed.has(literal))
            this.fail(
              `${member}.filters.${param}`,
              `"${literal.slice(0, 40)}" is not one of its options`,
              'Use a declared option value.',
            )
        }
      })
    }
    if (value['detail'] !== undefined) {
      const detail = this.object(value['detail'], 'detail', ['endpoint', 'fields'])
      this.endpoint(detail['endpoint'], 'detail.endpoint', new Set([rowKey]))
      this.list(detail['fields'], 'detail.fields', 1, 50).forEach((field, index) => {
        this.column(field, `detail.fields[${index}]`, true)
      })
    }
    if (value['links'] !== undefined)
      this.list(value['links'], 'links', 0, 20).forEach((raw, index) => {
        const member = `links[${index}]`
        const link = this.object(raw, member, ['label', 'from', 'screen', 'filters', 'when'])
        this.text(link['label'], `${member}.label`, SCREEN_TEXT_CAPS.label)
        if (link['from'] !== 'row' && link['from'] !== 'detail')
          this.fail(`${member}.from`, 'it is not row or detail', "Use 'row' or 'detail'.")
        if (link['from'] === 'detail' && value['detail'] === undefined)
          this.fail(
            `${member}.from`,
            'the screen has no detail panel',
            "Use from: 'row', or add a detail panel.",
          )
        const target = link['screen']
        if (typeof target !== 'string' || target.length > 64 || !ID.test(target))
          this.fail(
            `${member}.screen`,
            'it is not a screen id',
            "Name the target screen's id, such as 'inspector'.",
          )
        for (const [param, template] of Object.entries(
          this.record(link['filters'], `${member}.filters`),
        )) {
          this.param(param, `${member}.filters key`)
          const literal = this.literal(template, `${member}.filters.${param}`)
          for (const match of literal.matchAll(PLACEHOLDER))
            this.dataKey(match[1], `${member}.filters.${param} placeholder`)
        }
        if (link['when'] !== undefined) this.dataKey(link['when'], `${member}.when`)
      })
    if (value['refresh'] !== undefined) {
      const refresh = this.object(value['refresh'], 'refresh', ['seconds'])
      this.integer(refresh['seconds'], 'refresh.seconds', 10, 86_400)
    }
  }

  /** A plain object of string values (filter presets), at most 20 entries. */
  record(value: unknown, member: string): Readonly<Record<string, unknown>> {
    if (!isPlainObject(value) || Object.keys(value).length > 20)
      this.fail(member, 'it is not an object of at most 20 filters', 'Pass { param: value }.')
    for (const key of Object.keys(value))
      if (FORBIDDEN_KEYS.has(key))
        this.fail(member, `it names "${key}"`, 'Use declared filter params only.')
    return value
  }

  /** A column, or a detail field (`showIf` allowed). */
  column(value: unknown, member: string, field: boolean): void {
    const column = this.object(
      value,
      member,
      field ? ['key', 'label', 'format', 'showIf'] : ['key', 'label', 'format'],
    )
    this.dataKey(column['key'], `${member}.key`)
    this.text(column['label'], `${member}.label`, SCREEN_TEXT_CAPS.label)
    if (typeof column['format'] !== 'string' || !FORMATS.has(column['format']))
      this.fail(
        `${member}.format`,
        'it is not a known format',
        `Use one of ${[...FORMATS].join(', ')}.`,
      )
    if (column['showIf'] !== undefined) {
      const showIf = this.object(column['showIf'], `${member}.showIf`, ['key', 'equals'])
      this.dataKey(showIf['key'], `${member}.showIf.key`)
      this.literal(showIf['equals'], `${member}.showIf.equals`)
    }
  }

  /** A filter; returns its param and, for `enum`, its option values. */
  filter(value: unknown, member: string): [string, ReadonlySet<string> | undefined] {
    if (!isPlainObject(value))
      this.fail(member, 'it is not a plain object', 'Pass { kind, param, label, … }.')
    if (value['kind'] === 'text') {
      const filter = this.object(value, member, ['kind', 'param', 'label', 'maxLength'])
      this.text(filter['label'], `${member}.label`, SCREEN_TEXT_CAPS.label)
      this.integer(filter['maxLength'], `${member}.maxLength`, 1, 1000)
      return [this.param(filter['param'], `${member}.param`), undefined]
    }
    if (value['kind'] !== 'enum')
      this.fail(`${member}.kind`, 'it is not enum or text', "Use kind: 'enum' or 'text'.")
    const filter = this.object(value, member, ['kind', 'param', 'label', 'options'])
    this.text(filter['label'], `${member}.label`, SCREEN_TEXT_CAPS.label)
    const values = new Set<string>()
    this.list(filter['options'], `${member}.options`, 1, 100).forEach((raw, index) => {
      const option = this.object(raw, `${member}.options[${index}]`, ['value', 'label'])
      const optionValue = option['value']
      if (
        typeof optionValue !== 'string' ||
        optionValue.length === 0 ||
        optionValue.length > 100 ||
        values.has(optionValue)
      )
        this.fail(
          `${member}.options[${index}].value`,
          'it is not a unique value of 1–100 characters',
          'Give every option its own value.',
        )
      values.add(optionValue)
      this.text(option['label'], `${member}.options[${index}].label`, SCREEN_TEXT_CAPS.label)
    })
    return [this.param(filter['param'], `${member}.param`), values]
  }

  /** Plain JSON data for an unknown type's own members (bounded), with endpoints still checked. */
  json(
    value: unknown,
    member: string,
    depth: number,
    budget: { nodes: number; characters: number },
  ): void {
    budget.nodes += 1
    if (depth > 8 || budget.nodes > 2000 || budget.characters > MAX_UNKNOWN_CHARACTERS)
      this.fail(
        member,
        'it is nested too deeply or too large',
        'Keep screen config small: it is sent on every manifest request.',
      )
    if (value === null || typeof value === 'boolean') return
    if (typeof value === 'string') {
      budget.characters += value.length
      if (budget.characters > MAX_UNKNOWN_CHARACTERS)
        this.fail(
          member,
          'the config is larger than 64 KB',
          'Keep screen config small: it is sent on every manifest request.',
        )
      // Address members are checked as paths (below); every other string must be inert, so a type
      // this framework can't read can't smuggle another origin or a script either.
      if (!isInertString(value))
        this.fail(
          member,
          "a string could be read as an address (a 'scheme:' or '//' start, a backslash or a control character)",
          `Members that hold addresses are named ${ADDRESS_MEMBERS_TEXT} and are same-origin paths ('/api/x'); other strings are plain text without those.`,
        )
      return
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value))
        this.fail(member, 'a number is not finite', 'Pass finite numbers only.')
      return
    }
    if (Array.isArray(value)) {
      value.forEach((inner, index) => {
        this.json(inner, `${member}[${index}]`, depth + 1, budget)
      })
      return
    }
    if (!isPlainObject(value))
      this.fail(member, 'it holds a value that is not JSON data', 'Use plain JSON data.')
    for (const [key, inner] of Object.entries(value)) {
      budget.characters += key.length
      if (FORBIDDEN_KEYS.has(key))
        this.fail(member, `it has a "${key}" member`, 'Rename the member.')
      // Any address member, at any depth, is still a same-origin path (RFC-0016 §3.2).
      if (isAddressMember(key) && !isSameOriginPath(inner, ANY_PLACEHOLDER))
        this.fail(
          `${member}.${key}`,
          'it is not a same-origin path',
          `Members named ${ADDRESS_MEMBERS_TEXT} hold addresses: use an absolute path on this app such as '/api/x'.`,
        )
      this.json(inner, `${member}.${key}`, depth + 1, budget)
    }
  }
}

/** The most characters (strings and keys) an unknown type's own members may hold: 64 KB. */
const MAX_UNKNOWN_CHARACTERS = 65_536

/**
 * A `scheme:` start (a letter, then letters, digits, `+`, `.` or `-`, then `:`; `https:evil.example`
 * is a full URL without any slash) or a protocol-relative `//` start, after any leading whitespace
 * (URL parsers skip it).
 */
const SCHEME_OR_NETWORK_PATH = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/

/**
 * Whether a string in an unknown type's config is inert: no browser can read it as an address on
 * another origin or as a script, whatever the add-on's UI later does with it (RFC-0016 §3.2).
 *
 * An allow-list rule, not a list of bad schemes (which always misses one). Refused:
 * - any backslash: browsers read `\` as `/` in URLs, so `\/evil.example` is `//evil.example`;
 * - any control character (C0, DEL, C1): URL parsers drop tab, CR and LF anywhere, so
 *   `java<TAB>script:x` is `javascript:x` and `/<TAB>/evil.example` is `//evil.example`;
 * - a `scheme:` start (`https:evil.example`, `vbscript:`) or a `//` start.
 *
 * Plain text such as `Drag a card (10 at most)` or `10:30` passes. Text that starts like a
 * scheme (`Note: …`) does not; such a config can use a catalog key or another wording.
 *
 * @example
 * isInertString('Drag a card to move it') // true
 * isInertString('https:evil.example')     // false
 * isInertString('\\/evil.example')         // false
 */
export function isInertString(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x5c) return false
  }
  return !SCHEME_OR_NETWORK_PATH.test(value)
}

/** Members of an unknown type that hold addresses: each must be a same-origin path. */
const ADDRESS_MEMBERS = new Set(['endpoint', 'href', 'url', 'src', 'link', 'action'])

/** {@link ADDRESS_MEMBERS} and the `*Url` / `*Href` suffixes, for error hints. */
const ADDRESS_MEMBERS_TEXT = 'endpoint, href, url, src, link, action or …Url / …Href'

/**
 * Whether an unknown type's member holds an address and so must be a same-origin path, like
 * `endpoint`: `url`, `src`, `link`, `action`, or a name ending in `Url` or `Href` (`imageUrl`,
 * `detailHref`). Compared without case, so `avatarURL` counts too.
 */
function isAddressMember(key: string): boolean {
  const lower = key.toLowerCase()
  return ADDRESS_MEMBERS.has(lower) || lower.endsWith('url') || lower.endsWith('href')
}

/** For unknown types: any `{dataKey}` placeholder segment is allowed (their rowKey is unknown). */
const ANY_PLACEHOLDER: Pick<ReadonlySet<string>, 'has'> = { has: (key) => isDataKey(key) }
