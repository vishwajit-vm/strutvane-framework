/**
 * What the app's models say about mass assignment, read from `app/models/*.ts` **without running
 * them**: `Model('users', { fillable, hidden, allowSensitive })`.
 *
 * **Why:** the model is the only place that says which columns a request may set (Laravel's
 * `$fillable`). Resource metadata derived from the migration alone made every writable column
 * fillable, so `users.email_verified_at` came out fillable although `User` allows only `name` and
 * `email`: a generated CRUD API trusting it would let a user verify their own email (found by the
 * skeleton, 2026-11-18). The metadata generator now takes these lists from the model.
 *
 * **Why parse instead of import:** `node strut migrate` and `sync` regenerate metadata on every run,
 * and importing app code there would execute it (and need the database). The model options are
 * plain literals by convention, so the parser reads them exactly.
 *
 * **Fail closed:** a list that isn't an array of string literals (a variable, a spread, a call) is
 * reported as a problem, and that model's table gets *no* fillable fields rather than a guess.
 *
 * @module
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type * as Oxc from 'oxc-parser'
import {
  type DeclaredRelation,
  defaultBelongsToKey,
  defaultHasManyKey,
  defaultPivot,
  SKIPPED_REASONS,
  type SkippedRelation,
} from '../../database/orm/relation-methods.ts'
import { lazyRequire } from '../../support/lazy.ts'
import {
  type AstNode,
  classifyMember,
  identifierName,
  isAstNode,
  modelCallOfSuperClass,
  type RelationMethod,
  stringLiteral,
  unwrapAst,
} from './relation-ast.ts'

/** `oxc-parser`, loaded on first use: most CLI runs never need it (issue #35). */
const oxc = lazyRequire<typeof Oxc>('oxc-parser')

/**
 * One model's mass-assignment settings. `fillable: undefined` means the model declares none, so
 * `create()`/`fill()` refuse every column (the ORM's rule).
 *
 * @example
 * const user: ModelOptions = { model: 'User', file: 'app/models/user.ts', fillable: ['name', 'email'], hidden: ['password'], allowSensitive: [] }
 */
export interface ModelOptions {
  readonly model: string
  /** The file, relative to the project root, with forward slashes. */
  readonly file: string
  readonly fillable: readonly string[] | undefined
  readonly hidden: readonly string[]
  readonly allowSensitive: readonly string[]
  /**
   * The model's declared relations, keys resolved (RFC-0009): its one-line relation methods.
   * `undefined` when unknown (no model): the metadata then derives names from foreign keys.
   */
  readonly relations?: readonly DeclaredRelation[]
  /**
   * Relation-like methods left out of the allow-list, with the reason (RFC-0009 §3): written to
   * `resources.json` as `skippedRelations`, logged once when the app boots.
   */
  readonly skippedRelations?: readonly SkippedRelation[]
}

/** The models found, by table, and every problem that made one fail closed. */
export interface AppModels {
  readonly tables: ReadonlyMap<string, ModelOptions>
  readonly problems: readonly string[]
}

const MAX_FILES = 2_000
const MAX_DEPTH = 8
const KEYS = ['fillable', 'hidden', 'allowSensitive'] as const

type Node = AstNode
const isNode = isAstNode
const unwrap = unwrapAst

/**
 * Read every model under `<root>/app/models` (recursively; symlinks are not followed). Two models
 * for one table merge to the stricter settings: only columns both allow are fillable, and columns
 * either hides are hidden.
 *
 * @example
 * readAppModels('/srv/blog').tables.get('users')?.fillable // ['name', 'email']
 */
export function readAppModels(root: string): AppModels {
  const dir = join(root, 'app', 'models')
  const problems: string[] = []
  const tables = new Map<string, ModelOptions>()
  if (!existsSync(dir)) return { tables, problems }
  const found: FoundModel[] = []
  for (const file of modelFiles(dir, problems)) {
    const label = relative(root, file).replaceAll('\\', '/')
    found.push(...modelsIn(label, readFileSync(file, 'utf8'), problems))
  }
  const tableOfClass = classTables(found, problems)
  for (const model of found) {
    const { relations, skipped } = resolveRelations(model, tableOfClass, problems)
    const options: ModelOptions = {
      ...model.options,
      relations,
      ...(skipped.length === 0 ? {} : { skippedRelations: skipped }),
    }
    const existing = tables.get(model.table)
    tables.set(model.table, existing === undefined ? options : stricter(existing, options))
  }
  return { tables, problems }
}

/** A `Model('<table>', …)` call found in a file, with its class's relation methods as written. */
interface FoundModel {
  readonly table: string
  readonly options: Omit<ModelOptions, 'relations' | 'skippedRelations'>
  readonly methods: readonly RelationMethod[]
  /** Relation-like methods the syntax tree already refused (chained, other shapes). */
  readonly skipped: readonly SkippedRelation[]
  /** The file's imports: local name → imported name (`import { Tag as T }`: T → Tag). */
  readonly imports: ReadonlyMap<string, string>
}

/**
 * Class name → table, for resolving `this.hasMany(OrderItem)`. A class name used for two
 * different tables is ambiguous, so relations to it are left out.
 */
function classTables(
  found: readonly FoundModel[],
  problems: string[],
): ReadonlyMap<string, string> {
  const tables = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const { table, options } of found) {
    const existing = tables.get(options.model)
    if (existing !== undefined && existing !== table) ambiguous.add(options.model)
    tables.set(options.model, table)
  }
  for (const name of ambiguous) {
    tables.delete(name)
    problems.push(
      `app/models has two classes named ${name} for different tables, so relations to ${name} are not in .strutvane/resources.json. Give each class its own name.`,
    )
  }
  return tables
}

/**
 * The relation methods of one model, keys resolved exactly as the ORM resolves them (its own
 * defaults), plus the relation-like methods left out. One that can't be resolved from the tree
 * (an unknown class, a key that isn't a string literal, too many arguments) is reported and left
 * out: fail closed.
 */
function resolveRelations(
  model: FoundModel,
  tableOfClass: ReadonlyMap<string, string>,
  problems: string[],
): { readonly relations: DeclaredRelation[]; readonly skipped: SkippedRelation[] } {
  const relations: DeclaredRelation[] = []
  const skipped: SkippedRelation[] = [...model.skipped]
  for (const entry of model.skipped)
    problems.push(
      `${model.options.file}: ${model.options.model}.${entry.name}() is not in .strutvane/resources.json and can't be included: ${SKIPPED_REASONS[entry.reason]}.`,
    )
  for (const method of model.methods) {
    const [target, ...rest] = method.args
    const className =
      target !== undefined && 'identifier' in target
        ? (model.imports.get(target.identifier) ?? target.identifier)
        : undefined
    const table = className === undefined ? undefined : tableOfClass.get(className)
    const keys: string[] = []
    for (const arg of rest) if ('literal' in arg) keys.push(arg.literal)
    const max = method.kind === 'belongsToMany' ? 3 : 2
    if (table === undefined || keys.length !== rest.length || keys.length > max) {
      problems.push(
        `${model.options.file}: ${model.options.model}.${method.name}() could not be read (the first argument must be a model class in app/models, the others string literals), so it is not in .strutvane/resources.json and can't be included.`,
      )
      skipped.push({ name: method.name, reason: 'arguments' })
      continue
    }
    relations.push(relationWithKeys(method, model.table, table, keys))
  }
  return { relations, skipped }
}

/** The relation with the given keys, else the ORM's defaults (`belongsTo(User)` → `user_id`). */
function relationWithKeys(
  method: RelationMethod,
  ownTable: string,
  table: string,
  keys: readonly string[],
): DeclaredRelation {
  const [first, second, third] = keys
  const { name, kind } = method
  if (kind === 'belongsTo')
    return {
      name,
      kind,
      table,
      foreignKey: first ?? defaultBelongsToKey(table),
      ownerKey: second ?? 'id',
    }
  if (kind === 'hasMany')
    return {
      name,
      kind,
      table,
      foreignKey: first ?? defaultHasManyKey(ownTable),
      ownerKey: second ?? 'id',
    }
  const pivot = defaultPivot(ownTable, table)
  return {
    name,
    kind,
    table,
    foreignKey: second ?? pivot.foreignPivotKey,
    ownerKey: 'id',
    pivot: { table: first ?? pivot.table, relatedKey: third ?? pivot.relatedPivotKey },
  }
}

function modelFiles(dir: string, problems: string[]): string[] {
  const files: string[] = []
  const walk = (current: string, depth: number): void => {
    if (depth > MAX_DEPTH) return
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) walk(path, depth + 1)
      else if (
        /\.(c|m)?ts$/.test(entry) &&
        !entry.endsWith('.d.ts') &&
        !/\.test(-d)?\.ts$/.test(entry)
      ) {
        if (files.length >= MAX_FILES) {
          problems.push(`app/models has more than ${MAX_FILES} files; the rest were not read.`)
          return
        }
        files.push(path)
      }
    }
  }
  walk(dir, 0)
  return files
}

/** Every `Model('<table>', { … })` call in one file, with the class that extends it when named. */
function modelsIn(label: string, source: string, problems: string[]): FoundModel[] {
  const parsed = oxc().parseSync(label, source, { sourceType: 'module', lang: 'ts' })
  if (parsed.errors.length > 0) {
    problems.push(`${label} could not be parsed, so its model settings were not read.`)
    return []
  }
  const program = parsed.program as unknown as Node
  const imports = importsOf(program)
  // `class Order extends Model('orders', …) { items() { … } }`: the call node → the class's methods.
  // Also through a mixin: `class Product extends Searchable(Model('products', …), { … }) { … }`.
  const methodsOfCall = new Map<Node, ClassRelations>()
  const found: FoundModel[] = []
  const visit = (node: Node, owner: string | undefined): void => {
    const isClass = node.type === 'ClassDeclaration' || node.type === 'ClassExpression'
    // `class User extends Model('users', …)`: remember the class name for messages.
    const className = isClass ? identifierName(node['id']) : undefined
    if (isClass && isNode(node['superClass'])) {
      const call = modelCallOfSuperClass(node['superClass'])
      if (call !== undefined) methodsOfCall.set(call, relationMethods(node))
    }
    if (node.type === 'CallExpression' && identifierName(node['callee']) === 'Model') {
      const model = modelCall(label, node, owner ?? 'model', problems)
      if (model !== undefined) {
        const declared = methodsOfCall.get(node)
        found.push({
          ...model,
          methods: declared?.methods ?? [],
          skipped: declared?.skipped ?? [],
          imports,
        })
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) visit(item, className ?? owner)
      } else if (isNode(value)) visit(value, className ?? owner)
    }
  }
  visit(program, undefined)
  return found
}

/** A class's relation methods and its relation-like methods that are not includable. */
interface ClassRelations {
  readonly methods: readonly RelationMethod[]
  readonly skipped: readonly SkippedRelation[]
}

/**
 * The class's relation methods, decided from the syntax tree (`classifyMember`, RFC-0009 §1a),
 * and the relation-like methods it refused, with the reason.
 */
function relationMethods(classNode: Node): ClassRelations {
  const classBody = classNode['body']
  const members = isNode(classBody) ? classBody['body'] : undefined
  const methods: RelationMethod[] = []
  const skipped: SkippedRelation[] = []
  for (const member of Array.isArray(members) ? members : []) {
    const found = classifyMember(member)
    if (found === undefined) continue
    if ('relation' in found) methods.push(found.relation)
    else skipped.push(found.skipped)
  }
  return { methods, skipped }
}

/** `import { Tag as T } from …`: T → Tag. Default and namespace imports are not mapped. */
function importsOf(program: Node): ReadonlyMap<string, string> {
  const imports = new Map<string, string>()
  const statements = program['body']
  for (const statement of Array.isArray(statements) ? statements : []) {
    if (!isNode(statement) || statement.type !== 'ImportDeclaration') continue
    const specifiers = statement['specifiers']
    for (const specifier of Array.isArray(specifiers) ? specifiers : []) {
      if (!isNode(specifier) || specifier.type !== 'ImportSpecifier') continue
      const local = identifierName(specifier['local'])
      const imported = identifierName(specifier['imported'])
      if (local !== undefined && imported !== undefined) imports.set(local, imported)
    }
  }
  return imports
}

function modelCall(
  label: string,
  call: Node,
  model: string,
  problems: string[],
): { table: string; options: Omit<ModelOptions, 'relations' | 'skippedRelations'> } | undefined {
  const args = Array.isArray(call['arguments']) ? call['arguments'].filter(isNode) : []
  const [tableArg, optionsArg] = args
  const table = tableArg !== undefined ? stringLiteral(tableArg) : undefined
  if (table === undefined) {
    problems.push(`${label}: ${model} names its table with something other than a string literal.`)
    return undefined
  }
  const lists: Record<(typeof KEYS)[number], readonly string[] | undefined> = {
    fillable: undefined,
    hidden: undefined,
    allowSensitive: undefined,
  }
  let unreadable = false
  const options = optionsArg === undefined ? undefined : unwrap(optionsArg)
  if (options !== undefined && options.type !== 'ObjectExpression') unreadable = true
  for (const property of Array.isArray(options?.['properties']) ? options['properties'] : []) {
    if (!isNode(property)) continue
    if (property.type !== 'Property') {
      unreadable = true // a spread: the lists could come from anywhere
      continue
    }
    const key = propertyKey(property)
    if (key === undefined || !(KEYS as readonly string[]).includes(key)) continue
    const value = isNode(property['value']) ? stringArray(unwrap(property['value'])) : undefined
    if (value === undefined) unreadable = true
    else lists[key as (typeof KEYS)[number]] = value
  }
  if (unreadable)
    problems.push(
      `${label}: ${model}'s options are not plain literals (write fillable, hidden and allowSensitive as arrays of strings), so no field of "${table}" is fillable in .strutvane/resources.json.`,
    )
  return {
    table,
    options: {
      model,
      file: label,
      // Unreadable: fail closed, as if nothing were fillable.
      fillable: unreadable ? [] : lists.fillable,
      hidden: lists.hidden ?? [],
      allowSensitive: unreadable ? [] : (lists.allowSensitive ?? []),
    },
  }
}

function stricter(a: ModelOptions, b: ModelOptions): ModelOptions {
  const fillable =
    a.fillable === undefined || b.fillable === undefined
      ? undefined
      : a.fillable.filter((column) => b.fillable?.includes(column))
  // Relations: only those both models declare, the same way.
  const key = (relation: DeclaredRelation): string => JSON.stringify(relation)
  const declaredByB = new Set((b.relations ?? []).map(key))
  return {
    model: `${a.model} and ${b.model}`,
    file: `${a.file}, ${b.file}`,
    fillable,
    hidden: [...new Set([...a.hidden, ...b.hidden])],
    allowSensitive: a.allowSensitive.filter((column) => b.allowSensitive.includes(column)),
    relations: (a.relations ?? []).filter((relation) => declaredByB.has(key(relation))),
    ...mergedSkipped(a, b),
  }
}

/** Skipped relations of two models for one table, each name once (first reason wins). */
function mergedSkipped(
  a: ModelOptions,
  b: ModelOptions,
): { readonly skippedRelations?: readonly SkippedRelation[] } {
  const byName = new Map<string, SkippedRelation>()
  for (const entry of [...(a.skippedRelations ?? []), ...(b.skippedRelations ?? [])])
    if (!byName.has(entry.name)) byName.set(entry.name, entry)
  return byName.size === 0 ? {} : { skippedRelations: [...byName.values()] }
}

function stringArray(node: Node): string[] | undefined {
  if (node.type !== 'ArrayExpression' || !Array.isArray(node['elements'])) return undefined
  const values: string[] = []
  for (const element of node['elements']) {
    const value = isNode(element) ? stringLiteral(element) : undefined
    if (value === undefined) return undefined
    values.push(value)
  }
  return values
}

function propertyKey(property: Node): string | undefined {
  const key = property['key']
  if (!isNode(key)) return undefined
  if (property['computed'] === true) return stringLiteral(key)
  return identifierName(key) ?? stringLiteral(key)
}
