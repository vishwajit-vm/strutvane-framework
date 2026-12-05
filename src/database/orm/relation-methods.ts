/**
 * Which methods of a model are relations, decided from their **source text, without running
 * them**, plus the default key names the ORM gives a relation (RFC-0009, acceptance F-11).
 *
 * **Why source text:** `?include=` names come from requests. Resolving a name means running the
 * model method of that name (`Model.relation()`), so the API may only run methods it already
 * knows are relations. A method counts as a relation when its whole body is one
 * `return this.belongsTo(…)`, `return this.hasMany(…)` or `return this.belongsToMany(…)`: the
 * shape `node strut migrate` writes into generated models, and the one the docs show. Anything else
 * (an extra statement, a chained call, `async`, parameters) is not a relation here: fail closed,
 * the include is refused.
 *
 * **One rule on both sides:** `node strut migrate` reads model files as text (it never runs app
 * code) and the running ORM reads `Function.prototype.toString()` of the same methods; both call
 * {@link parseRelationMethod}, so `.strutvane/resources.json` and the API agree on every name.
 *
 * **Defaults:** {@link relationSingular} and the `default*` helpers are the ORM's own defaults
 * (`belongsTo(User)` → `user_id`), shared so that metadata read from a file finds the same
 * columns the ORM would use.
 *
 * @module
 */

/** The relation kinds the ORM declares. */
export type RelationKind = 'belongsTo' | 'hasMany' | 'belongsToMany'

/** One argument of the relation call: a name (the related model) or a string literal (a key). */
export type RelationArgument =
  | { readonly identifier: string }
  | { readonly literal: string }
  | { readonly unreadable: true }

/**
 * A relation method, read from its source.
 *
 * @example
 * parseRelationMethod("items() { return this.hasMany(OrderItem, 'order_id') }")
 * // { name: 'items', kind: 'hasMany', args: [{ identifier: 'OrderItem' }, { literal: 'order_id' }] }
 */
export interface RelationMethodSource {
  readonly name: string
  readonly kind: RelationKind
  readonly args: readonly RelationArgument[]
}

/**
 * `name(): Type { return this.kind<Generic>(args) }`, with optional TypeScript modifiers and
 * return type (or the spaces Node's type stripping leaves in their place) and an optional `;`.
 * The arguments may not contain parentheses: a call there (`foreignKey()`) is not a plain key.
 */
const RELATION_METHOD =
  /^\s*(?:(?:public|protected|private|override)\s+)*([A-Za-z_$][\w$]*)\s*\(\s*\)\s*(?::[^{}()]*(?:\([^{}()]*\)[^{}()]*)*)?\{\s*return\s+this\s*\.\s*(belongsTo|hasMany|belongsToMany)\s*(?:<[^()]*>)?\s*\(([^()]*)\)\s*;?\s*\}\s*$/

/**
 * How bundlers and module runners rewrite an imported name inside a function: `(0, mod.Tag)`
 * (Vite's SSR runner, Rollup) or `mod.Tag` (esbuild's CommonJS output). Both read `Tag` and run
 * nothing, so they are unwrapped to the plain name before the shape is checked.
 */
const IMPORTED_NAME = /\(\s*0\s*,\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\)/g
const NAME = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/
const THIS_CHAIN = /^this\b/
const STRING = /^(['"`])((?:(?!\1)[^\\\n])*)\1$/

/**
 * The relation a method's source declares, or `undefined` when the method is not a one-line
 * relation (see the module comment). Comments inside the method make it unreadable on purpose:
 * the rule stays one simple, documented shape.
 *
 * @example
 * parseRelationMethod('tags() { return this.belongsToMany(Tag, "product_tag") }')?.kind // 'belongsToMany'
 * parseRelationMethod('async items() { return this.hasMany(Item) }') // undefined
 */
export function parseRelationMethod(source: string): RelationMethodSource | undefined {
  if (source.length > 2_000) return undefined
  const match = RELATION_METHOD.exec(source.replace(IMPORTED_NAME, '$1'))
  if (match === null) return undefined
  const [, name, kind, rawArgs] = match
  if (name === undefined || kind === undefined || rawArgs === undefined) return undefined
  const parts = rawArgs.split(',').map((part) => part.trim())
  // `this.hasMany(Item,)`: a trailing comma leaves one empty part at the end.
  if (parts.length > 1 && parts.at(-1) === '') parts.pop()
  const args: RelationArgument[] = parts.map((part) => {
    // `models.Tag` (a namespace import, or a bundler's rewrite) names the class `Tag`. A chain
    // on `this` reads the blank instance (a getter could run code): not a plain name.
    if (NAME.test(part) && !THIS_CHAIN.test(part)) {
      return { identifier: part.split('.').at(-1)?.trim() ?? part }
    }
    const literal = STRING.exec(part)
    // A template with `${…}` evaluates an expression: not a plain key.
    if (literal?.[2] === undefined || (literal[1] === '`' && literal[2].includes('${'))) {
      return { unreadable: true }
    }
    return { literal: literal[2] }
  })
  return { name, kind: kind as RelationKind, args }
}

/**
 * Is every argument a plain name or a string literal? Only then may the method run: the running
 * ORM lists a relation only when this holds, and `node strut migrate` reports the rest.
 *
 * @example
 * isFullyReadable(parseRelationMethod("items() { return this.hasMany(Item, 'a' + 'b') }")) // false
 */
export function isFullyReadable(declared: RelationMethodSource): boolean {
  return declared.args.every((arg) => !('unreadable' in arg))
}

/**
 * The ORM's singular of a table name for default key names (`posts` → `post`, `categories` →
 * `category`, `addresses` → `address`).
 *
 * @example
 * relationSingular('order_items') // 'order_item'
 */
export function relationSingular(table: string): string {
  if (table.endsWith('ies')) return `${table.slice(0, -3)}y`
  if (table.endsWith('ses')) return table.slice(0, -2)
  return table.endsWith('s') ? table.slice(0, -1) : table
}

/**
 * The foreign key `belongsTo(Related)` uses by default, on the declaring table.
 *
 * @example
 * defaultBelongsToKey('customers') // 'customer_id'
 */
export function defaultBelongsToKey(relatedTable: string): string {
  return `${relationSingular(relatedTable)}_id`
}

/**
 * The foreign key `hasMany(Related)` uses by default, on the related table.
 *
 * @example
 * defaultHasManyKey('orders') // 'order_id'
 */
export function defaultHasManyKey(ownTable: string): string {
  return `${relationSingular(ownTable)}_id`
}

/**
 * The pivot table and keys `belongsToMany(Related)` uses by default (Laravel's: the two
 * singulars in alphabetical order).
 *
 * @example
 * defaultPivot('products', 'tags') // { table: 'product_tag', foreignPivotKey: 'product_id', relatedPivotKey: 'tag_id' }
 */
export function defaultPivot(
  ownTable: string,
  relatedTable: string,
): { readonly table: string; readonly foreignPivotKey: string; readonly relatedPivotKey: string } {
  const own = relationSingular(ownTable)
  const other = relationSingular(relatedTable)
  return {
    table: [own, other].sort().join('_'),
    foreignPivotKey: `${own}_id`,
    relatedPivotKey: `${other}_id`,
  }
}

/**
 * A declared relation with every key resolved: what both the metadata generator and the running
 * ORM know about it.
 *
 * @example
 * const tags: DeclaredRelation = { name: 'tags', kind: 'belongsToMany', table: 'tags', foreignKey: 'product_id', ownerKey: 'id', pivot: { table: 'product_tag', relatedKey: 'tag_id' } }
 */
export interface DeclaredRelation {
  readonly name: string
  readonly kind: RelationKind
  /** The related table. */
  readonly table: string
  /**
   * The column holding the id: on the declaring table for `belongsTo`, on the related table for
   * `hasMany`, on the pivot table for `belongsToMany`.
   */
  readonly foreignKey: string
  /** The key the foreign key points at: on the related table for `belongsTo`, else on this one. */
  readonly ownerKey: string
  /** `belongsToMany` only: the pivot table and its column pointing at the related row. */
  readonly pivot?: { readonly table: string; readonly relatedKey: string }
}
