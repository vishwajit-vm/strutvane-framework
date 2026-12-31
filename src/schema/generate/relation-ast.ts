/**
 * Which methods of a model class are relations, decided by `node strut migrate` from the model
 * file's **syntax tree** (RFC-0009 §1a, as accepted 2026-12-06). The tree comes from `oxc-parser`,
 * the parser that already reads `fillable` from the same files (`model-options.ts`).
 *
 * **Why the tree:** strings, comments, type annotations and generics are where text matching goes
 * wrong. In the tree they are just nodes, so `items(): HasMany<OrderItem> { /* lines *\/ return
 * this.hasMany(OrderItem, 'order_id') }` reads the same as the one-line form.
 *
 * **The rule (fail closed):** a plain method (not static, not a getter or setter, not `async`, not
 * a generator, no computed name), without parameters, whose body is exactly one `return` of
 * `this.belongsTo(…)`, `this.hasMany(…)` or `this.belongsToMany(…)` with nothing chained after it.
 * Arguments: a class name (or `models.Tag`), then string literals. A method that calls one of those
 * but breaks the rule is reported as skipped, with the reason (`chained`, `shape`, `arguments`), so
 * `migrate` can say why it is not includable and the app can log it at boot.
 *
 * @module
 */
import {
  RELATION_KINDS,
  type RelationKind,
  type SkippedReason,
} from '../../database/orm/relation-methods.ts'

/** An oxc (ESTree-compatible) node, read defensively: only `type` is guaranteed. */
export type AstNode = { readonly type: string } & Readonly<Record<string, unknown>>

/** Is `value` an AST node? */
export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
  )
}

/** One argument of a relation call, as the source wrote it. */
export type RelationArgument =
  | { readonly identifier: string }
  | { readonly literal: string }
  | { readonly unreadable: true }

/** A method in the relation shape, with its arguments as written. */
export interface RelationMethod {
  readonly name: string
  readonly kind: RelationKind
  readonly args: readonly RelationArgument[]
}

/** What one class member is, for relations. */
export type MemberRelation =
  | { readonly relation: RelationMethod }
  | { readonly skipped: { readonly name: string; readonly reason: SkippedReason } }
  | undefined

/** Strip `( … )`, `as …`, `satisfies …` and `!`: they don't change the value at runtime. */
export function unwrapAst(node: AstNode): AstNode {
  let current = node
  while (
    current.type === 'ParenthesizedExpression' ||
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression'
  ) {
    const inner = current['expression']
    if (!isAstNode(inner)) break
    current = inner
  }
  return current
}

/** The name of an `Identifier` node. */
export function identifierName(value: unknown): string | undefined {
  if (!isAstNode(value) || value.type !== 'Identifier') return undefined
  const name = value['name']
  return typeof name === 'string' ? name : undefined
}

/** How many wrapper calls deep {@link modelCallOfSuperClass} looks for the `Model(…)` call. */
const MAX_WRAPPERS = 8

/**
 * The `Model('<table>', …)` call a class's `extends` clause is built on, or `undefined`.
 *
 * Directly: `class Order extends Model('orders', …)`. Through wrapper calls (mixins), too:
 * `class Product extends Searchable(Model('products', …), { … })`, `withTags(Model(…))`,
 * `Auditable(Searchable(Model(…)))` and the curried `withX(options)(Model(…))`. The wrapper's
 * own options (an object literal) are never searched, so a `Model(…)` call can only be found
 * where it is the base class being wrapped.
 *
 * **Why:** add-ons ship model mixins (`@strutvane/search`'s `Searchable`), and a class written
 * that way still declares its relations as its own methods. Reading only the direct form lost
 * them all, so every `?include=` on such a model was refused (strutvane-search#14).
 *
 * **Static and fail closed:** nothing is run; only call expressions (and their callees, for the
 * curried form) are followed, at most {@link MAX_WRAPPERS} deep. When the clause holds no
 * `Model(…)` call, or more than one, the answer is `undefined`, so no class's methods are ever
 * attached to the wrong table.
 *
 * @example
 * // for `class Product extends Searchable(Model('products', {}), { searchable: ['name'] })`
 * modelCallOfSuperClass(classNode.superClass) // the Model('products', {}) call node
 */
export function modelCallOfSuperClass(superClass: AstNode): AstNode | undefined {
  const found: AstNode[] = []
  const visit = (node: AstNode, depth: number): void => {
    const expression = unwrapAst(node)
    if (expression.type !== 'CallExpression') return
    if (identifierName(expression['callee']) === 'Model') {
      found.push(expression)
      return
    }
    if (depth >= MAX_WRAPPERS) return
    const callee = expression['callee']
    if (isAstNode(callee)) visit(callee, depth + 1)
    const args = expression['arguments']
    for (const arg of Array.isArray(args) ? args : []) if (isAstNode(arg)) visit(arg, depth + 1)
  }
  visit(superClass, 0)
  return found.length === 1 ? found[0] : undefined
}

/** A string literal, or a template literal without `${…}`. */
export function stringLiteral(node: AstNode): string | undefined {
  const inner = unwrapAst(node)
  if (inner.type === 'Literal' && typeof inner['value'] === 'string') return inner['value']
  if (inner.type === 'TemplateLiteral') {
    const expressions = inner['expressions']
    const quasis = inner['quasis']
    if (Array.isArray(expressions) && expressions.length === 0 && Array.isArray(quasis)) {
      const first = quasis[0]
      const cooked = isAstNode(first) ? Reflect.get(Object(first['value']), 'cooked') : undefined
      if (typeof cooked === 'string') return cooked
    }
  }
  return undefined
}

/** `this.<kind>(…)`: the relation kind it calls, when the node is exactly that call. */
function relationCallKind(node: AstNode): RelationKind | undefined {
  const call = unwrapAst(node)
  if (call.type !== 'CallExpression' || call['optional'] === true) return undefined
  const callee = isAstNode(call['callee']) ? unwrapAst(call['callee']) : undefined
  if (callee?.type !== 'MemberExpression' || callee['computed'] === true) return undefined
  if (callee['optional'] === true) return undefined
  const object = isAstNode(callee['object']) ? unwrapAst(callee['object']) : undefined
  const property = identifierName(callee['property'])
  if (object?.type !== 'ThisExpression' || property === undefined) return undefined
  return RELATION_KINDS.has(property) ? (property as RelationKind) : undefined
}

/** Does any node under `root` call `this.belongsTo/hasMany/belongsToMany(…)`? */
function callsRelation(root: unknown): boolean {
  if (!isAstNode(root)) return false
  if (relationCallKind(root) !== undefined) return true
  for (const value of Object.values(root)) {
    if (Array.isArray(value)) {
      for (const item of value) if (callsRelation(item)) return true
    } else if (callsRelation(value)) return true
  }
  return false
}

/** `this.hasMany(X).orderBy(…)`: a call or member access whose innermost object is the relation. */
function isChained(node: AstNode): boolean {
  let current = unwrapAst(node)
  let wrapped = false
  for (;;) {
    if (current.type === 'CallExpression' && isAstNode(current['callee'])) {
      if (wrapped && relationCallKind(current) !== undefined) return true
      current = unwrapAst(current['callee'])
    } else if (current.type === 'MemberExpression' && isAstNode(current['object'])) {
      current = unwrapAst(current['object'])
    } else {
      return wrapped && relationCallKind(current) !== undefined
    }
    wrapped = true
  }
}

/** One argument: a class name (`Tag`, or the last part of `models.Tag`) or a string literal. */
function argumentOf(node: unknown): RelationArgument {
  if (!isAstNode(node)) return { unreadable: true }
  const inner = unwrapAst(node)
  const name = identifierName(inner)
  if (name !== undefined) return { identifier: name }
  if (inner.type === 'MemberExpression' && inner['computed'] !== true) {
    // `models.Tag` names the class `Tag`; a chain rooted at `this` reads the instance: refused.
    let root: AstNode = inner
    while (root.type === 'MemberExpression' && isAstNode(root['object']))
      root = unwrapAst(root['object'])
    const last = identifierName(inner['property'])
    if (root.type === 'Identifier' && last !== undefined) return { identifier: last }
    return { unreadable: true }
  }
  const literal = stringLiteral(inner)
  return literal === undefined ? { unreadable: true } : { literal }
}

/**
 * What a class member is, for relations: a relation method, a relation-like method that is skipped
 * (with the reason), or neither (`undefined`: a method that never calls a relation).
 *
 * @example
 * classifyMember(itemsMethodNode) // { relation: { name: 'items', kind: 'hasMany', args: [{ identifier: 'OrderItem' }, { literal: 'order_id' }] } }
 */
export function classifyMember(member: unknown): MemberRelation {
  if (!isAstNode(member)) return undefined
  if (member.type !== 'MethodDefinition' && member.type !== 'TSAbstractMethodDefinition')
    return undefined
  const name =
    identifierName(member['key']) ??
    (isAstNode(member['key']) ? stringLiteral(member['key']) : undefined)
  const fn = member['value']
  // A static method has no instance to build a relation on: not a relation candidate at all.
  if (name === undefined || member['computed'] === true || member['static'] === true)
    return undefined
  if (!callsRelation(fn)) return undefined
  const skipped = (reason: SkippedReason): MemberRelation => ({ skipped: { name, reason } })
  if (!isAstNode(fn) || member.type !== 'MethodDefinition') return skipped('shape')
  if (member['kind'] !== 'method') return skipped('shape')
  if (fn['async'] === true || fn['generator'] === true) return skipped('shape')
  if (!Array.isArray(fn['params']) || fn['params'].length > 0) return skipped('shape')
  const body = fn['body']
  const statements = isAstNode(body) ? body['body'] : undefined
  if (!Array.isArray(statements) || statements.length !== 1) return skipped('shape')
  const [statement] = statements
  if (!isAstNode(statement) || statement.type !== 'ReturnStatement') return skipped('shape')
  const returned = statement['argument']
  if (!isAstNode(returned)) return skipped('shape')
  const kind = relationCallKind(returned)
  if (kind === undefined) return skipped(isChained(returned) ? 'chained' : 'shape')
  const call = unwrapAst(returned)
  const rawArgs = Array.isArray(call['arguments']) ? call['arguments'] : []
  const args = rawArgs.map(argumentOf)
  if (args.some((arg) => 'unreadable' in arg)) return skipped('arguments')
  return { relation: { name, kind, args } }
}
