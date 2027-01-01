/**
 * What the framework tells a `PermissionProvider` about the resources it serves, so a role
 * map can govern resources that have no policy of their own (acceptance B-02, 2026-12-15).
 *
 * Why it exists: `@strutvane/auth`'s role map bounds resource wildcards inside a tenant to
 * resources with a tenant column (an `owner` holding `'*'` must never reach platform-wide data),
 * and `{ own: true }` grants need the column that holds the owner. For a generated CRUD resource
 * without a policy the provider knew neither, so both failed closed and a new resource was usable
 * by nobody in a teams app. The framework knows both from the migrations; this contract hands them
 * over, read-only, through the container (`ResourceCatalogToken` in `/core`).
 *
 * ## Field names (normative)
 * A resource's fields are its column names (`owner_id`, `title`), the names the CRUD API uses.
 * Two aliases are reserved, because policy and role-map rules are written against them:
 * - `tenantId` means {@link ResourceDescription.tenantColumn};
 * - `ownerId` means {@link ResourceDescription.ownerColumn}.
 * The framework puts both aliases on every record it passes to `PermissionProvider.can()` (when
 * the resource has those columns) and maps them back when it turns a `filterFor()` result into a
 * query. A provider may therefore use either spelling; it must not invent other aliases.
 *
 * @module
 */

/**
 * The value type of a column, as permission rules compare it. `other` (dates, decimals, JSON) is
 * never described: rules must not compare what memory and SQL could disagree on.
 *
 * @example
 * const type: ResourceColumnType = 'integer'
 */
export type ResourceColumnType = 'text' | 'uuid' | 'integer' | 'float' | 'boolean'

/** One column of a described resource. */
export interface ResourceColumn {
  readonly name: string
  readonly type: ResourceColumnType
}

/**
 * One resource the framework serves (a table with a model).
 *
 * @example
 * const projects: ResourceDescription = {
 *   type: 'project', table: 'projects', tenantColumn: 'tenant_id',
 *   columns: [{ name: 'id', type: 'integer' }, { name: 'tenant_id', type: 'uuid' }, { name: 'name', type: 'text' }],
 * }
 * const categories: ResourceDescription = {
 *   type: 'category', table: 'categories', global: true,
 *   columns: [{ name: 'id', type: 'integer' }, { name: 'name', type: 'text' }],
 * }
 */
export interface ResourceDescription {
  /** The resource name permissions use: `project` in `project.update` (camelCase, singular). */
  readonly type: string
  /** The table its rows live in. */
  readonly table: string
  /** The columns rules may compare, with their types. */
  readonly columns: readonly ResourceColumn[]
  /**
   * The tenant column, when every row belongs to one tenant (team data). Absent for data that is
   * not split by tenant: a provider must then treat the resource as platform-wide.
   */
  readonly tenantColumn?: string
  /**
   * `true` when the table was created (or marked) `{ global: true }`: shared data that every
   * team may read on purpose (RFC-0027 §A3.2, categories, countries). Set only together with an
   * absent {@link tenantColumn}; absent on every other resource.
   *
   * Why it exists: "no `tenantColumn`" alone can't tell a deliberately shared table from a table
   * that merely lacks a tenant column (legacy data, a table written before teams were on). A
   * provider may let a tenant role *read* a resource marked `global` (auth's role map lets
   * `viewAny` and `view` wildcards reach it), and must keep treating every resource without the
   * mark as platform-wide (fail closed). The mark never widens writes on its own.
   *
   * @example
   * catalog.describe('category')?.global // true for `schema.create('categories', …, { global: true })`
   */
  readonly global?: true
  /** The column holding the id of the user who owns a row (`owner_id`, `user_id`), when there is one. */
  readonly ownerColumn?: string
}

/**
 * Describes the resources the framework serves. Bound under `ResourceCatalogToken` by the
 * framework's application; read it lazily (the schema is known only after boot).
 *
 * @example
 * const projects = catalog.describe('project') // ResourceDescription | undefined
 */
export interface ResourceCatalog {
  /** The resource named `type`, or `undefined` when the framework serves none by that name. */
  describe(type: string): ResourceDescription | undefined
}
