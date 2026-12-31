/**
 * The relation **shape** check the running ORM applies to a compiled method, the ORM's default key
 * names, and the types both sides of RFC-0009 share.
 *
 * **Two sides, two jobs (RFC-0009 §1, as accepted 2026-12-06):**
 * - `node strut migrate` decides *which* methods are relations from the model file's syntax tree
 *   (`schema/generate/relation-ast.ts`) and writes that allow-list into
 *   `.strutvane/resources.json`. It knows the class names, because it reads the source as written.
 * - The running ORM never reads names out of source text. A build or minify step renames
 *   identifiers (`Tag` → `Tag$1` → `e`), so a name read from `Function.prototype.toString()` could
 *   work in development and silently fail in production. Here it only checks that an allow-listed
 *   method still has the **shape** `name() { return this.belongsTo|hasMany|belongsToMany(…) }`
 *   whose arguments are plain names (any name), member names (`models.Tag`, `(0, m.Tag)`) and
 *   string literals in any quote style. Once the shape holds, calling the method can only build a
 *   relation object, so the ORM calls it and learns the table and keys from `relation.describe()`.
 *
 * **Why a tokenizer and not a regular expression:** strings, comments and template literals can
 * hold any character, so the check walks real tokens and refuses anything it does not know.
 *
 * @module
 */

/** The relation kinds the ORM declares. */
export type RelationKind = 'belongsTo' | 'hasMany' | 'belongsToMany'

/** The relation kinds, as a set (what `this.<kind>(…)` may name). */
export const RELATION_KINDS: ReadonlySet<string> = new Set<RelationKind>([
  'belongsTo',
  'hasMany',
  'belongsToMany',
])

/**
 * Why `node strut migrate` left a relation-like method out of the allow-list (RFC-0009 §3):
 * - `chained`: a call is chained after the relation (`this.hasMany(Comment).orderBy(…)`);
 * - `shape`: anything else around the relation (more statements, parameters, `async`, a getter);
 * - `arguments`: an argument is not a model class from `app/models` followed by string literals;
 * - `schema`: the schema does not back it (a key column is missing, or a table is internal).
 */
export type SkippedReason = 'chained' | 'shape' | 'arguments' | 'schema'

/**
 * Why each kind of skipped relation is not includable, in words: used by the `migrate` report and
 * by the boot log, so both say the same thing.
 *
 * @example
 * SKIPPED_REASONS.chained // 'a call is chained after the relation …'
 */
export const SKIPPED_REASONS: Readonly<Record<SkippedReason, string>> = {
  chained:
    'a call is chained after the relation (for example .orderBy()), and chained relations are not includable; declare the plain relation to include it',
  shape:
    'its body is not exactly one `return this.belongsTo/hasMany/belongsToMany(…)` (no parameters, no other statements, not async, not a getter)',
  arguments:
    'the first argument must be a model class in app/models and the others string literals',
  schema: 'the schema does not back it (a key column is missing, or a table is internal)',
}

/**
 * A relation-like method that is not includable, and why (`skippedRelations` in
 * `resources.json`; the app logs each one once at boot).
 *
 * @example
 * const skipped: SkippedRelation = { name: 'latestComments', reason: 'chained' }
 */
export interface SkippedRelation {
  readonly name: string
  readonly reason: SkippedReason
}

/** Longer methods are refused: a one-line relation is far shorter, and this bounds the work. */
const MAX_SOURCE = 2_000

/**
 * Words that change what follows them. A plain name must not be one of them: `new X`, `typeof x`
 * or `await x` evaluate something, and `this` / `super` read the blank instance (a getter could
 * run). `void` is allowed only as `void 0` (what minifiers write for `undefined`).
 */
const RESERVED: ReadonlySet<string> = new Set([
  'this',
  'super',
  'new',
  'typeof',
  'void',
  'await',
  'yield',
  'delete',
  'import',
  'function',
  'class',
  'in',
  'instanceof',
  'return',
  'async',
])

type Token =
  | { readonly type: 'name'; readonly value: string }
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'number'; readonly value: string }
  | { readonly type: 'punct'; readonly value: string }

const PUNCTUATION = new Set(['(', ')', '{', '}', '.', ',', ';'])
const NAME_START = /[A-Za-z_$]/
const NAME_PART = /[\w$]/

/**
 * Split compiled source into tokens, skipping whitespace and comments. `undefined` for anything
 * outside the tiny language a relation method uses (operators, regular expressions, `${…}`,
 * unterminated strings): fail closed.
 */
function tokenize(source: string): Token[] | undefined {
  const tokens: Token[] = []
  let at = 0
  while (at < source.length) {
    const char = source.charAt(at)
    if (/\s/.test(char)) {
      at += 1
    } else if (source.startsWith('//', at)) {
      const end = source.indexOf('\n', at)
      at = end === -1 ? source.length : end + 1
    } else if (source.startsWith('/*', at)) {
      const end = source.indexOf('*/', at + 2)
      if (end === -1) return undefined
      at = end + 2
    } else if (char === "'" || char === '"' || char === '`') {
      const read = readString(source, at, char)
      if (read === undefined) return undefined
      tokens.push({ type: 'string', value: read.value })
      at = read.end
    } else if (NAME_START.test(char)) {
      let end = at + 1
      while (end < source.length && NAME_PART.test(source.charAt(end))) end += 1
      tokens.push({ type: 'name', value: source.slice(at, end) })
      at = end
    } else if (/\d/.test(char)) {
      let end = at + 1
      while (end < source.length && /\d/.test(source.charAt(end))) end += 1
      tokens.push({ type: 'number', value: source.slice(at, end) })
      at = end
    } else if (PUNCTUATION.has(char)) {
      tokens.push({ type: 'punct', value: char })
      at += 1
    } else {
      return undefined
    }
  }
  return tokens
}

/** A string literal from `start` (its opening quote). A template with `${` is refused. */
function readString(
  source: string,
  start: number,
  quote: string,
): { readonly value: string; readonly end: number } | undefined {
  let value = ''
  let at = start + 1
  while (at < source.length) {
    const char = source.charAt(at)
    if (char === quote) return { value, end: at + 1 }
    if (char === '\\') {
      // Escapes are kept as written: the value is never used as a name here, only as a token.
      value += source.slice(at, at + 2)
      at += 2
      continue
    }
    if (quote === '`' && source.startsWith('${', at)) return undefined
    if (char === '\n' && quote !== '`') return undefined
    value += char
    at += 1
  }
  return undefined
}

/** A cursor over the tokens, with the few reads the shape grammar needs. */
class Cursor {
  #at = 0
  readonly #tokens: readonly Token[]

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens
  }

  get done(): boolean {
    return this.#at >= this.#tokens.length
  }

  peek(offset = 0): Token | undefined {
    return this.#tokens[this.#at + offset]
  }

  /** Take the next token when it is the punctuation `value`. */
  punct(value: string): boolean {
    const token = this.peek()
    if (token?.type !== 'punct' || token.value !== value) return false
    this.#at += 1
    return true
  }

  /** Take the next token when it is the name `value` (any name when `value` is omitted). */
  name(value?: string): string | undefined {
    const token = this.peek()
    if (token?.type !== 'name' || (value !== undefined && token.value !== value)) return undefined
    this.#at += 1
    return token.value
  }

  take(): Token | undefined {
    const token = this.peek()
    if (token !== undefined) this.#at += 1
    return token
  }
}

/** `a` or `a.b.c`, whose root is a plain (non-reserved) name. Reads a name; runs nothing. */
function namePath(cursor: Cursor): boolean {
  const root = cursor.name()
  if (root === undefined || RESERVED.has(root)) return false
  while (cursor.punct('.')) if (cursor.name() === undefined) return false
  return true
}

/**
 * One argument: a name path, a string, `void 0`, or `(0, a.b)` (how Rollup, Vite's SSR runner and
 * esbuild call an imported binding without a `this`). Nothing else: calls, operators and object
 * literals evaluate code.
 */
function argument(cursor: Cursor): boolean {
  const token = cursor.peek()
  if (token?.type === 'string') {
    cursor.take()
    return true
  }
  if (token?.type === 'name' && token.value === 'void') {
    cursor.take()
    const zero = cursor.take()
    return zero?.type === 'number' && zero.value === '0'
  }
  if (cursor.punct('(')) {
    const zero = cursor.take()
    return (
      zero?.type === 'number' &&
      zero.value === '0' &&
      cursor.punct(',') &&
      namePath(cursor) &&
      cursor.punct(')')
    )
  }
  return namePath(cursor)
}

/**
 * The relation kind a compiled method has the shape of, or `undefined` when it does not have the
 * shape (RFC-0009 §1b). **Identifier-agnostic:** any names may stand for the related class (`Tag`,
 * `Tag$1`, `e`, `models.Tag`); only the method's own name, `this` and the kind are checked. The
 * method name may be written as a name or a string key (`"tags"() { … }`).
 *
 * @example
 * relationShapeOf('tags(){return this.belongsToMany(e,"product_tag")}', 'tags') // 'belongsToMany'
 * relationShapeOf('items() { return this.hasMany(Item).orderBy("id") }', 'items') // undefined (chained)
 * relationShapeOf('async items() { return this.hasMany(Item) }', 'items') // undefined
 */
export function relationShapeOf(source: string, name: string): RelationKind | undefined {
  if (source.length > MAX_SOURCE) return undefined
  const tokens = tokenize(source)
  if (tokens === undefined) return undefined
  const cursor = new Cursor(tokens)
  const head = cursor.take()
  if (head === undefined || (head.type !== 'name' && head.type !== 'string') || head.value !== name)
    return undefined
  if (!(cursor.punct('(') && cursor.punct(')') && cursor.punct('{'))) return undefined
  if (cursor.name('return') === undefined || cursor.name('this') === undefined) return undefined
  if (!cursor.punct('.')) return undefined
  const kind = cursor.name()
  if (kind === undefined || !RELATION_KINDS.has(kind) || !cursor.punct('(')) return undefined
  if (!cursor.punct(')')) {
    for (;;) {
      if (!argument(cursor)) return undefined
      if (cursor.punct(')')) break
      if (!cursor.punct(',')) return undefined
      // A trailing comma: `this.hasMany(Item,)`.
      if (cursor.punct(')')) break
    }
  }
  cursor.punct(';')
  if (!cursor.punct('}') || !cursor.done) return undefined
  return kind as RelationKind
}

/**
 * The ORM's singular of a table name for default key names (`posts` → `post`, `categories` →
 * `category`, `addresses` → `address`).
 *
 * Public (`@strutvane/framework/database`, RFC-0042 X1) so an add-on that names relations or
 * foreign keys for an app's tables (tags, translations) uses the exact rule the ORM uses for
 * `belongsTo()` / `hasMany()` defaults, instead of a copy that drifts. It is a naming rule, not an
 * English inflector: `people` stays `people`, `status` becomes `statu`, as in the ORM.
 *
 * @example
 * relationSingular('order_items') // 'order_item'
 * relationSingular('categories')  // 'category'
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
 * A declared relation with every key resolved: what `migrate` writes into the allow-list, and
 * what the running ORM compares `relation.describe()` with.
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

/**
 * Do two relations say the same thing (kind, related table, keys, pivot)? The name is not
 * compared: the caller matched it already.
 *
 * @example
 * sameRelation(listed, { name: 'items', ...Order.relation('items').describe() }) // true when nothing drifted
 */
export function sameRelation(
  a: Omit<DeclaredRelation, 'name'>,
  b: Omit<DeclaredRelation, 'name'>,
): boolean {
  return (
    a.kind === b.kind &&
    a.table === b.table &&
    a.foreignKey === b.foreignKey &&
    a.ownerKey === b.ownerKey &&
    a.pivot?.table === b.pivot?.table &&
    a.pivot?.relatedKey === b.pivot?.relatedKey
  )
}
