/**
 * The resource manifest: a machine-readable description of every resource an app exposes.
 *
 * The framework builds it from the app's models and serves it at {@link MANIFEST_PATH},
 * filtered to what the current actor may see. `@strutvane/ui` reads it to build tables, forms
 * and menus automatically. SDK generators and docs read it too.
 *
 * @module
 */
import type { Permission } from './actor.ts'
import type { FilterOperator } from './query-filter.ts'

/** Where the manifest is served. */
export const MANIFEST_PATH: '/.well-known/strutvane.json' = '/.well-known/strutvane.json'

/** The manifest format version described by this module. Bumped on breaking changes only. */
export const MANIFEST_VERSION: 1 = 1

/** A JSON Schema document (draft 2020-12), kept opaque here. */
export type JsonSchema = Readonly<Record<string, unknown>>

/**
 * Built-in field types. Custom field types (registered by plugins) use their own names, which
 * is why any string is accepted while the built-ins still autocomplete.
 */
export type FieldTypeName =
  | 'id'
  | 'uuid'
  | 'ulid'
  | 'string'
  | 'text'
  | 'email'
  | 'url'
  | 'phone'
  | 'slug'
  | 'password'
  | 'richText'
  | 'markdown'
  | 'color'
  | 'integer'
  | 'bigInteger'
  | 'decimal'
  | 'float'
  | 'money'
  | 'percent'
  | 'boolean'
  | 'enum'
  | 'set'
  | 'date'
  | 'time'
  | 'datetime'
  | 'timestamp'
  | 'duration'
  | 'json'
  | 'array'
  | 'address'
  | 'geoPoint'
  | 'belongsTo'
  | 'hasOne'
  | 'hasMany'
  | 'manyToMany'
  | 'file'
  | 'image'
  | 'files'
  | 'computed'
  | (string & {})

/** How a field relates to another resource. */
export interface RelationDescriptor {
  readonly kind: 'belongsTo' | 'hasOne' | 'hasMany' | 'manyToMany'
  /** Target resource name, e.g. `"Customer"`. */
  readonly target: string
  /** Foreign-key field on this resource (`belongsTo`) or on the target (`hasOne`/`hasMany`). */
  readonly foreignKey?: string
}

/** Everything a client needs to know about one field. */
export interface FieldDescriptor {
  /** Field name as used in the API, e.g. `"dueDate"`. */
  readonly name: string
  readonly type: FieldTypeName
  /** Human label, e.g. `"Due date"`. */
  readonly label: string
  /** Help text shown under form inputs. */
  readonly help?: string
  readonly required: boolean
  readonly nullable: boolean
  readonly unique: boolean
  /** Can be read but never written through the API. */
  readonly readOnly: boolean
  /** Can be set on create but never changed afterwards. */
  readonly writeOnce: boolean
  /** Operators this field may be filtered with (empty = not filterable). */
  readonly filterOperators: readonly FilterOperator[]
  readonly sortable: boolean
  readonly searchable: boolean
  /** Allowed values for `enum` / `set` fields. */
  readonly enumValues?: readonly string[]
  readonly relation?: RelationDescriptor
  /** Suggested UI widget, e.g. `"textarea"`, `"money"`, `"relation-picker"`. */
  readonly widget?: string
  /** Validation rules as JSON Schema (for client-side validation). */
  readonly schema?: JsonSchema
  /** API version that introduced the field, e.g. `"v2"`. */
  readonly since?: string
  /** Present when the field is deprecated; the message explains what to use instead. */
  readonly deprecated?: string
}

/** A custom action, e.g. "Approve invoice". */
export interface ActionDescriptor {
  readonly name: string
  readonly label: string
  readonly permission: Permission
  /** `record` actions act on one record (`POST /:id/<name>`); `collection` actions on many. */
  readonly scope: 'record' | 'collection'
  /** JSON Schema of the action's input, when it takes any. */
  readonly input?: JsonSchema
  /** Whether the UI should ask for confirmation first. */
  readonly confirm: boolean
  readonly variant?: 'default' | 'primary' | 'danger'
}

/** The standard CRUD capabilities, as allowed for the actor who requested the manifest. */
export interface ResourceCapabilities {
  readonly list: boolean
  readonly view: boolean
  readonly create: boolean
  readonly update: boolean
  readonly delete: boolean
  readonly restore: boolean
  /** The export route (RFC-0046 §4.3) exists and `viewAny` and `export` allow it. */
  readonly export: boolean
  // RFC-0046 §8: optional and additive. Older servers don't send them; treat a missing key as
  // `false`. Each mirrors the API's own check, which still decides every request.
  /** `GET /<path>/options` (picker lists) exists and `viewAny` allows it. */
  readonly options?: boolean
  /** `GET /<path>/count` exists and `viewAny` allows it. */
  readonly count?: boolean
  /** `POST /<path>/bulk` exists and `create` allows it. */
  readonly bulkCreate?: boolean
  /** `PATCH /<path>/bulk` exists and the policy may allow `update` on some listed row. */
  readonly bulkUpdate?: boolean
  /** `POST /<path>/bulk/delete` exists and the policy may allow `delete` on some listed row. */
  readonly bulkDelete?: boolean
  /** `GET /<path>/trashed` exists, the table soft-deletes, and `restore` or `forceDelete` may be allowed. */
  readonly trash?: boolean
  /** `POST /<path>/bulk/restore` exists, the table soft-deletes, and `restore` may be allowed. */
  readonly bulkRestore?: boolean
  /** `DELETE /<path>/{id}/force` exists, the table soft-deletes, and `forceDelete` may be allowed. */
  readonly forceDelete?: boolean
}

/**
 * The server's caps a client should respect so it never sends a request it knows will be refused
 * (RFC-0046 §8): the largest batch, export and picker page.
 *
 * @example
 * const limits: ResourceLimits = { maxBatch: 100, maxExportRows: 10_000, maxOptionsPerPage: 50 }
 */
export interface ResourceLimits {
  readonly maxBatch: number
  readonly maxExportRows: number
  readonly maxOptionsPerPage: number
}

/**
 * What the actor may do with the links of a many-to-many relation (RFC-0011). Like
 * {@link ResourceCapabilities}, a per-resource hint that mirrors the API's own checks; the API
 * still decides every request.
 *
 * @example
 * // A member who may see a product's tags but not change them:
 * const member: PivotCapabilities = { list: true, attach: false, detach: false }
 */
export interface PivotCapabilities {
  /** List the links: `GET /api/<pivot>?filter[<foreignKey>][eq]=<id>`. */
  readonly list: boolean
  /** Add a link: `POST /api/<pivot>` with both keys. Needs `update` on both linked records too. */
  readonly attach: boolean
  /** Remove a link: `DELETE /api/<pivot>/<pivot row id>`. Needs `update` on both linked records. */
  readonly detach: boolean
}

/**
 * The pure pivot resource that stores the links of a many-to-many relation (RFC-0011). The pivot
 * has no screen of its own (RFC-0009), so this is how a client finds its API. Every value comes
 * from the server's routes and `resources.json`, never from a request.
 *
 * A client sends each key in the JSON type of the linked resource's own primary-key field, which
 * the manifest already describes (`type: 'id'` → a number, `uuid`/`ulid` → text).
 *
 * @example
 * const productTag: PivotDescriptor = {
 *   path: 'product-tag', foreignKey: 'product_id', relatedKey: 'tag_id', maxPerPage: 100,
 *   capabilities: { list: true, attach: true, detach: true },
 * }
 * // attach: POST /api/product-tag { "product_id": 12, "tag_id": 3 }
 */
export interface PivotDescriptor {
  /** API path segment of the pivot resource, e.g. `"product-tag"` (`/api/product-tag`). */
  readonly path: string
  /** Pivot field holding THIS record's id, e.g. `"product_id"`. */
  readonly foreignKey: string
  /** Pivot field holding the RELATED record's id, e.g. `"tag_id"`. */
  readonly relatedKey: string
  /**
   * The largest `page[size]` the app's list APIs accept, e.g. `100`: for paging the links and
   * the target picker without a 422 `invalid_page_size`. The same cap applies to every resource.
   */
  readonly maxPerPage: number
  /** What this actor may do with the links (a hint; the API decides every request). */
  readonly capabilities: PivotCapabilities
}

/**
 * A relation of a resource that is not one of its fields (RFC-0011): many-to-many today. `kind`
 * leaves room for more kinds; a client ignores an entry whose `kind` it doesn't know.
 *
 * A model's `belongsToMany` (`tags() { return this.belongsToMany(Tag, 'product_tag') }`) is
 * described here, never as a field: the framework sends no `manyToMany` field in `fields` (the
 * name stays in {@link FieldTypeName} and {@link RelationDescriptor} for other servers), because a
 * client renders every field as a column and a form input, and the API refuses it on save. Each
 * side of a pivot is described on its own (`Product.tags`, `Tag.products`).
 *
 * @example
 * const tags: ResourceRelationDescriptor = {
 *   name: 'tags', kind: 'manyToMany', label: 'Tags', target: 'Tag', titleField: 'name',
 *   pivot: { path: 'product-tag', foreignKey: 'product_id', relatedKey: 'tag_id', maxPerPage: 100,
 *            capabilities: { list: true, attach: true, detach: true } },
 * }
 */
export interface ResourceRelationDescriptor {
  /** The relation's name: the model method (`"tags"`), also its `?include=` name. */
  readonly name: string
  /** The relation's kind. Only `"manyToMany"` today; a client skips kinds it doesn't know. */
  readonly kind: 'manyToMany'
  /** Human label: the related resource's plural label, e.g. `"Tags"`. */
  readonly label: string
  /** The related resource's name, e.g. `"Tag"`. Always a resource in the same manifest. */
  readonly target: string
  /** The related resource's title field, e.g. `"name"`. Always one of its described fields. */
  readonly titleField: string
  /** The pure pivot resource whose API lists, adds and removes the links. */
  readonly pivot: PivotDescriptor
}

/** One resource (model) as exposed by the API. */
export interface ResourceDescriptor {
  /** Model name, e.g. `"Invoice"`. */
  readonly name: string
  /** API path segment, e.g. `"invoices"` (full path: `/api/v1/invoices`). */
  readonly path: string
  readonly label: string
  readonly pluralLabel: string
  /** Field used as the record's display title, e.g. `"number"`. */
  readonly titleField: string
  readonly fields: readonly FieldDescriptor[]
  readonly actions: readonly ActionDescriptor[]
  readonly capabilities: ResourceCapabilities
  readonly softDeletes: boolean
  readonly tenantScoped: boolean
  readonly audited: boolean
  /**
   * Many-to-many relations whose links this actor may work with (RFC-0011). Optional and
   * additive: older servers don't send it, so treat a missing value as `[]`.
   */
  readonly relations?: readonly ResourceRelationDescriptor[]
  /**
   * RFC-0046 §8: the relations with a related list route (`GET /customers/{id}/orders`) whose
   * related resource this actor may list, so a detail screen can show a tab per relation.
   * Optional and additive: treat a missing value as `[]`.
   */
  readonly relationRoutes?: readonly string[]
  /**
   * The caps of the resource's extra routes (RFC-0046 §8). Optional and additive: sent only when
   * the resource has a bulk, export or options route.
   */
  readonly limits?: ResourceLimits
  /** Optional UI hints (icon name, sidebar group, default columns). */
  readonly ui?: {
    readonly icon?: string
    readonly group?: string
    readonly listColumns?: readonly string[]
  }
}

// ---------------------------------------------------------------------------------------------
// Screens (RFC-0016): admin pages of add-ons, drawn by `@strutvane/ui` from generic screen types.
//
// Every label-like member is typed `TText`. The manifest serves plain text (`TText = string`, the
// default), already resolved in the request's locale. A registration carries catalog keys instead
// (`ScreenText` in `./screens.ts`), which the framework resolves per request (RFC-0016 §8
// answer 7). One definition serves both sides, so they can't drift apart.

/**
 * Version of the common screen-entry shape ({@link ScreenBase}). Independent of
 * {@link MANIFEST_VERSION}: adding an optional member keeps it; removing one or changing a meaning
 * bumps it.
 */
export const SCREENS_VERSION: 1 = 1

/**
 * The generic screen types `@strutvane/ui` draws. Other strings are allowed so a newer server can
 * send new types; a client ignores an entry whose type (or `typeVersion`) it doesn't know.
 *
 * @example
 * const type: ScreenType = 'table-timeline'
 */
export type ScreenType = 'table-timeline' | 'widget-grid' | (string & {})

/**
 * Where a screen sits in the sidebar. Absent = no sidebar entry (reachable by link only).
 *
 * @example
 * const nav: ScreenNav = { group: 'Developer', icon: 'activity', order: 10 }
 */
export interface ScreenNav<TText = string> {
  /** Sidebar group heading, e.g. "Developer". At most 40 characters once resolved. */
  readonly group?: TText
  /** Icon name, `^[a-z0-9-]{1,40}$` (Tabler names, decision #57). The design draws it, or nothing. */
  readonly icon?: string
  /** Position inside its group; lower first (decision #50). Entries without one come last. */
  readonly order?: number
}

/**
 * Fields every screen entry has, whatever its type.
 *
 * @example
 * const base: ScreenBase = { id: 'dashboards.sales', type: 'widget-grid', typeVersion: 1, path: '/dashboards/sales', title: 'Sales' }
 */
export interface ScreenBase<TText = string> {
  /**
   * Stable id, namespaced by the package: `inspector`, `dashboards.sales`.
   * `^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$`, at most 64 characters.
   */
  readonly id: string
  readonly type: ScreenType
  /** Version of this type's config and data contract (RFC-0016 §3.5, §3.6). */
  readonly typeVersion: number
  /** In-app path of the page, e.g. `/dashboards/sales`. Plain segments, no `:params`. */
  readonly path: string
  /** Page title: plain text, at most 80 characters, in the request's locale. */
  readonly title: TText
  /** One-line description: plain text, at most 200 characters. */
  readonly description?: TText
  readonly nav?: ScreenNav<TText>
}

/**
 * A value format the UI knows how to draw. Every format is drawn as text (never HTML).
 *
 * @example
 * const format: ScreenValueFormat = 'duration-ms'
 */
export type ScreenValueFormat =
  | 'text'
  | 'code'
  | 'number'
  | 'duration-ms'
  | 'datetime'
  | 'badge'
  | 'id'
  | 'json'

/**
 * A dotted path into a row: `summary`, `content.sql`. At most 4 segments of
 * `[A-Za-z_][A-Za-z0-9_]*`; `__proto__`, `constructor` and `prototype` are refused.
 *
 * @example
 * const key: ScreenDataKey = 'content.sql'
 */
export type ScreenDataKey = string

/**
 * One table column.
 *
 * @example
 * const column: ScreenColumn = { key: 'durationMs', label: 'Duration', format: 'duration-ms' }
 */
export interface ScreenColumn<TText = string> {
  readonly key: ScreenDataKey
  readonly label: TText
  readonly format: ScreenValueFormat
}

/**
 * One field of a detail panel.
 *
 * @example
 * const sql: ScreenField = { key: 'content.sql', label: 'SQL', format: 'code', showIf: { key: 'type', equals: 'query' } }
 */
export interface ScreenField<TText = string> extends ScreenColumn<TText> {
  /** Show the field only when another field equals a value (e.g. SQL only for `type = query`). */
  readonly showIf?: { readonly key: ScreenDataKey; readonly equals: string }
}

/**
 * A filter the screen offers. `param` is the query parameter sent to the list endpoint
 * (`^[a-z][a-z0-9_]{0,39}$`).
 *
 * @example
 * const type: ScreenFilter = { kind: 'enum', param: 'type', label: 'Type', options: [{ value: 'query', label: 'Query' }] }
 * const status: ScreenFilter = { kind: 'text', param: 'status', label: 'Status', maxLength: 32 }
 */
export type ScreenFilter<TText = string> =
  | {
      readonly kind: 'enum'
      readonly param: string
      readonly label: TText
      readonly options: readonly { readonly value: string; readonly label: TText }[]
    }
  | {
      readonly kind: 'text'
      readonly param: string
      readonly label: TText
      readonly maxLength: number
    }

/**
 * A preset of filters shown as a tab ("Queries" = `type=query`). Its keys are declared filter
 * params of the same screen.
 *
 * @example
 * const queries: ScreenTab = { id: 'queries', label: 'Queries', filters: { type: 'query' } }
 */
export interface ScreenTab<TText = string> {
  readonly id: string
  readonly label: TText
  readonly filters: Readonly<Record<string, string>>
}

/**
 * A drill-down link: open another screen (or this one) with filters taken from a row.
 * Values are literals or `{key}` placeholders read from the row. Never a URL.
 *
 * @example
 * const sameRequest: ScreenLink = { label: 'Same request', from: 'row', screen: 'inspector', filters: { request_id: '{requestId}' }, when: 'requestId' }
 */
export interface ScreenLink<TText = string> {
  readonly label: TText
  readonly from: 'row' | 'detail'
  /** Target screen id. Always a screen in this actor's manifest (RFC-0016 §3.4, final pass). */
  readonly screen: string
  /** Filters for the target: only params it declares are kept. */
  readonly filters: Readonly<Record<string, string>>
  /** Show the link only when this key is not null or empty. */
  readonly when?: ScreenDataKey
}

/**
 * A `table-timeline` screen (type version 1): a newest-first table with cursor paging, tabs,
 * declared filters, a detail panel and drill-down links. Its list endpoint answers the
 * framework's `ListResult` (RFC-0016 §3.5).
 *
 * @example
 * const entries: TableTimelineScreen = {
 *   id: 'inspector', type: 'table-timeline', typeVersion: 1, path: '/inspector', title: 'Inspector',
 *   list: { endpoint: '/_strutvane/inspector/api/entries', cursorParam: 'cursor', limitParam: 'limit',
 *           pageSize: { default: 50, max: 100 }, order: 'newest-first' },
 *   rowKey: 'id', timeField: 'createdAt',
 *   columns: [{ key: 'summary', label: 'Summary', format: 'text' }], filters: [],
 * }
 */
export interface TableTimelineScreen<TText = string> extends ScreenBase<TText> {
  readonly type: 'table-timeline'
  readonly typeVersion: 1
  readonly list: {
    /** Same-origin path (RFC-0016 §3.2), e.g. `/_strutvane/inspector/api/entries`. */
    readonly endpoint: string
    readonly cursorParam: string
    readonly limitParam: string
    /** `1 ≤ default ≤ max ≤ 100`. */
    readonly pageSize: { readonly default: number; readonly max: number }
    readonly order: 'newest-first' | 'oldest-first'
  }
  /** The row member that identifies a row (and fills `{…}` in `detail.endpoint`). */
  readonly rowKey: ScreenDataKey
  /** The row member holding the time (epoch milliseconds or ISO 8601). */
  readonly timeField: ScreenDataKey
  readonly columns: readonly ScreenColumn<TText>[]
  readonly filters: readonly ScreenFilter<TText>[]
  readonly tabs?: readonly ScreenTab<TText>[]
  /** Optional time window parameters, when the endpoint supports them. Presets: `<n><h|d|w|m|y>`. */
  readonly timeRange?: {
    readonly fromParam: string
    readonly toParam: string
    readonly presets: readonly string[]
  }
  /** The detail panel. `endpoint` may hold one `{rowKey}` placeholder segment. */
  readonly detail?: { readonly endpoint: string; readonly fields: readonly ScreenField<TText>[] }
  readonly links?: readonly ScreenLink<TText>[]
  /** Poll the first page every N seconds (≥ 10) while the page is visible. Absent = no polling. */
  readonly refresh?: { readonly seconds: number }
}

/**
 * A `widget-grid` screen (type version 1). The widgets come from the layout endpoint
 * (RFC-0016 §3.6), because they are computed per actor.
 *
 * @example
 * const sales: WidgetGridScreen = {
 *   id: 'dashboards.sales', type: 'widget-grid', typeVersion: 1, path: '/dashboards/sales',
 *   title: 'Sales', layout: { endpoint: '/api/_dashboards/sales' }, refresh: { seconds: 60 },
 * }
 */
export interface WidgetGridScreen<TText = string> extends ScreenBase<TText> {
  readonly type: 'widget-grid'
  readonly typeVersion: 1
  readonly layout: { readonly endpoint: string }
  /** Re-fetch every widget every N seconds (≥ 30) while the page is visible. */
  readonly refresh?: { readonly seconds: number }
}

/**
 * What the manifest carries for one screen. A UI ignores entries whose type or version it doesn't
 * know. The permission or check that guards a screen is never served (RFC-0016 §3.1).
 *
 * @example
 * function isTimeline(screen: ScreenDescriptor): screen is TableTimelineScreen {
 *   return screen.type === 'table-timeline' && screen.typeVersion === 1
 * }
 */
export type ScreenDescriptor<TText = string> =
  | TableTimelineScreen<TText>
  | WidgetGridScreen<TText>
  | (ScreenBase<TText> & Readonly<Record<string, unknown>>)

/**
 * A plain sidebar link from the app's `NavigationRegistry` (`app.navigation.add(…)`), served in
 * the manifest per actor (RFC-0016 §8 answer 4). Its permission is never served: the list is
 * already filtered for the actor.
 *
 * @example
 * const billing: NavigationLink = { name: 'billing', label: 'Billing', path: '/billing', icon: 'credit-card', group: 'Account', order: 50 }
 */
export interface NavigationLink {
  /** The entry's unique, stable id. */
  readonly name: string
  readonly label: string
  /** A same-origin path (RFC-0016 §3.2 rules, no placeholders). */
  readonly path: string
  /** Icon name, `^[a-z0-9-]{1,40}$`; absent when the registered one isn't such a name. */
  readonly icon?: string
  readonly group?: string
  readonly order: number
  /** A small count or label next to the entry. */
  readonly badge?: string | number
}

/** The whole manifest document. */
export interface ResourceManifest {
  readonly manifestVersion: typeof MANIFEST_VERSION
  readonly app: { readonly name: string; readonly apiVersion: string }
  /** ISO-8601 timestamp of when the manifest was built. */
  readonly generatedAt: string
  readonly resources: readonly ResourceDescriptor[]
  /**
   * RFC-0016: the version of `screens` and `navigation`. Present exactly when one of them is.
   * A client that doesn't know the version ignores both members.
   */
  readonly screensVersion?: typeof SCREENS_VERSION
  /**
   * RFC-0016: the admin screens THIS actor may see, sorted by `nav.group` (ungrouped first), then
   * `nav.order`, then `id`. Absent from older servers and when the actor may see no screen.
   */
  readonly screens?: readonly ScreenDescriptor[]
  /**
   * RFC-0016 §8 answer 4: plain sidebar links from the app's navigation registry that THIS actor
   * may see. Absent when there are none.
   */
  readonly navigation?: readonly NavigationLink[]
}
