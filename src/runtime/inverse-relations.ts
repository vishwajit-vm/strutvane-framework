/**
 * `node strut migrate`: the **parent side** of each relation a new model gets (acceptance H-01,
 * 2026-12-06; RFC-0009 "decided defaults" 2).
 *
 * When migrate fills a new table's model stub, every constrained foreign key gets a `belongsTo`
 * (`model-generation.ts`). Until 0.4.1 the parent model got nothing, so `?include=orderItems` on
 * orders answered 422 until someone wrote the method by hand. Now, for each `belongsTo` written
 * into a new model, the referenced model also gets its one-line inverse, in the shape RFC-0009 §1
 * allow-lists (a method without parameters whose body is one `return this.<kind>(…)`):
 *
 * - **a foreign key** (`order_items.order_id → orders.id`): `Order.orderItems()` returning
 *   `this.hasMany(OrderItem, 'order_id')`;
 * - **a pure pivot** (`product_tag`: two foreign keys and nothing else, `isPurePivot`): instead
 *   of two `hasMany`, `Product.tags()` returning `this.belongsToMany(Tag, 'product_tag',
 *   'product_id', 'tag_id')` and `Tag.products()` the other way round.
 *
 * **Names** come from the helpers the resource metadata already uses, so they are deterministic:
 * `hasMany` is the child table in camelCase (`order_items` → `orderItems`; two keys to the same
 * parent → `postsAsAuthor`, `postsAsEditor`), `belongsToMany` the other table in camelCase
 * (`tags`, `products`). Rename the method freely afterwards: the file is yours, and the next
 * `migrate` lists whatever name it has.
 *
 * **Never overwrite, never duplicate (fail safe).** The method is only *added*, at the end of the
 * class body; nothing already in the file changes except one new `import` line. It is skipped,
 * and the skip reported with the method to add by hand, when:
 * - the model already declares the same relation under any name (reported as already there);
 * - the class already has a member with that name, a column has it, or the ORM's model base does;
 * - the related class name is already bound in the file to something else (another import, a
 *   type-only import, a local declaration);
 * - the file can't be parsed, or doesn't hold exactly one `class … extends Model('<table>', …)` (a mixin around
 *   the call, `extends Searchable(Model('<table>', …))`, counts);
 * - the table has two models, a pivot links a table to itself, or a key doesn't point at `id`
 *   (`belongsToMany` always pairs the pivot with the parents' `id`);
 * - the parent is one of the framework's own tables (`users`, anything flagged `internal`): it
 *   has no API resource, so the method could never make `?include=` work;
 * - a pure pivot got only one `belongsTo` (the other parent has no single model yet);
 * - the model file can't be read or written (read-only, or held open by another program on
 *   Windows: EACCES, EPERM, EBUSY). The database migration is already committed by then, so a
 *   failed write must not crash `migrate`: it is a skip like any other, and the "add by hand"
 *   warning names the error code.
 *
 * **Once only:** the trigger is a model stub being filled, which happens once per new table. A
 * method you delete later is never written back.
 *
 * The file is read as a syntax tree (`oxc-parser`, as everywhere migrate reads models) and edited
 * as text at the offsets the tree gives. App code is never run.
 *
 * @module
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import type * as Oxc from 'oxc-parser'
import { modelNameForTable } from '../core/inflection.ts'
import { ModelBase } from '../database/orm/model.ts'
import { type DeclaredRelation, sameRelation } from '../database/orm/relation-methods.ts'
import type { SchemaState, TableState } from '../schema/columns.ts'
import {
  belongsToManyRelationName,
  hasManyRelationName,
  isPurePivot,
} from '../schema/generate/metadata.ts'
import { type AppModels, readAppModels } from '../schema/generate/model-options.ts'
import {
  type AstNode,
  identifierName,
  isAstNode,
  modelCallOfSuperClass,
  stringLiteral,
} from '../schema/generate/relation-ast.ts'
import { isInternalTable } from '../schema/internal-tables.ts'
import { writeFailureReason, writeFileAtomic } from '../support/atomic-write.ts'
import { lazyRequire } from '../support/lazy.ts'
import type { GeneratedModel, GeneratedRelation } from './model-generation.ts'

/** `oxc-parser`, loaded on first use: most CLI runs never need it (issue #35). */
const oxc = lazyRequire<typeof Oxc>('oxc-parser')

/** One inverse relation migrate wants to add to a parent model. */
export interface PlannedInverse {
  /** The table whose model gets the method. */
  readonly table: string
  readonly name: string
  readonly kind: 'hasMany' | 'belongsToMany'
  /** The related model's class (imported into the parent's file unless it is the same class). */
  readonly related: string
  /** The related model's file, relative to the project root. */
  readonly relatedFile: string
  /** The relation as the ORM resolves it, to spot one the model already declares. */
  readonly relation: Omit<DeclaredRelation, 'name'>
  /** The call the method returns: `this.hasMany(OrderItem, 'order_id')`. */
  readonly call: string
  /** One line saying what the method returns, written above it. */
  readonly doc: string
}

/** A method that was added. */
export interface AddedInverse {
  readonly file: string
  readonly model: string
  readonly name: string
  readonly kind: 'hasMany' | 'belongsToMany'
  readonly call: string
}

/** A method that was not added, and why. `already` means the model declares it already. */
export interface SkippedInverse {
  readonly table: string
  readonly file: string | undefined
  readonly name: string
  readonly call: string
  readonly reason: string
  readonly already: boolean
  /**
   * The method to add by hand (`orderItems() { return this.hasMany(…) }`), or `undefined` when
   * migrate can't name a free one. When the planned name is the very thing that is taken (a member,
   * a column, the model base), the example uses `<name>Rows` instead: suggesting the taken name
   * would tell the developer to write the clash migrate just refused.
   */
  readonly example: string | undefined
  /**
   * `false` when no method could make `?include=` work (the parent is a framework table with no
   * API resource): the warning then gives the reason alone, without "to include it".
   */
  readonly includable: boolean
}

/** What {@link addInverseRelations} did. */
export interface InverseOutcome {
  readonly added: readonly AddedInverse[]
  readonly skipped: readonly SkippedInverse[]
}

/**
 * How {@link addInverseRelations} writes a model file. The default writes atomically (a temporary
 * file in the same folder, renamed over the model, with Windows' transient sharing errors retried:
 * `writeFileAtomic`), so a crash or a full disk never leaves half a model behind, and keeps the
 * file's permission bits. Tests replace it to simulate a file another program holds open.
 *
 * @example
 * addInverseRelations(root, state, filled, { write: (path, content) => writeFileAtomic(path, content) })
 */
export interface ModelFileIo {
  readonly write: (path: string, content: string) => void
}

const DEFAULT_IO: ModelFileIo = {
  write: (path, content) => writeFileAtomic(path, content, { mode: statSync(path).mode & 0o777 }),
}

/**
 * Plans that could not even be planned (a self pivot, a non-`id` key, a pivot with one parent
 * model, an internal parent table), with the reason. `includable: false` means no hand-written
 * method would make `?include=` work either (the parent has no API resource), so the warning must
 * not say it would.
 */
interface Unplannable {
  readonly table: string
  readonly name: string
  readonly call: string
  readonly reason: string
  readonly includable?: false
}

/**
 * The inverse relations the newly filled models call for (pure: no files are read or written).
 *
 * @example
 * planInverseRelations(state, [orderItemModel]).map((plan) => `${plan.table}.${plan.name}`) // ['orders.orderItems', 'products.orderItems']
 */
export function planInverseRelations(
  state: SchemaState,
  filled: readonly GeneratedModel[],
): { readonly planned: PlannedInverse[]; readonly unplannable: Unplannable[] } {
  const planned: PlannedInverse[] = []
  const unplannable: Unplannable[] = []
  for (const child of filled) {
    const table = state.tables.find((candidate) => candidate.name === child.table)
    if (table === undefined) continue
    if (isPurePivot(state, table)) {
      pivotPlans(child, table, planned, unplannable)
      continue
    }
    for (const relation of child.relations) {
      const keys = table.columns.filter(
        (column) => column.references?.table === relation.parentTable,
      )
      const name = hasManyRelationName(child.table, relation.column, keys.length > 1)
      const localKey = relation.parentColumn === 'id' ? '' : `, '${relation.parentColumn}'`
      const call = `this.hasMany(${child.model}, '${relation.column}'${localKey})`
      if (isInternalParent(state, relation.parentTable)) {
        // `users`, `teams`…: the framework's tables have no API resource, so `?include=` can't
        // reach them whatever the model says. Writing the method would make the "so ?include=
        // works" line untrue; the developer adds it by hand if their own code wants it.
        unplannable.push({
          table: relation.parentTable,
          name,
          call,
          reason: `${relation.parentTable} is a framework table with no API resource, so ?include= can't reach it; add ${name}() { return ${call} } by hand if your code needs it`,
          includable: false,
        })
        continue
      }
      planned.push({
        table: relation.parentTable,
        name,
        kind: 'hasMany',
        related: child.model,
        relatedFile: child.file,
        relation: {
          kind: 'hasMany',
          table: child.table,
          foreignKey: relation.column,
          ownerKey: relation.parentColumn,
        },
        call,
        doc: `The ${child.table} rows that point at this one (${child.table}.${relation.column} → ${relation.parentTable}.${relation.parentColumn}).`,
      })
    }
  }
  return { planned, unplannable }
}

/**
 * Is `name` one of the framework's own tables (flagged `internal`, or a known name like `users`)?
 * The same test `isPurePivot` and the resource metadata use, so "has no API resource" here means
 * exactly what it means there.
 */
function isInternalParent(state: SchemaState, name: string): boolean {
  const parent = state.tables.find((table) => table.name === name)
  return parent?.internal === true || isInternalTable(name)
}

/** `Product.tags()` and `Tag.products()` for the pure pivot `product_tag`. */
function pivotPlans(
  pivot: GeneratedModel,
  table: TableState,
  planned: PlannedInverse[],
  unplannable: Unplannable[],
): void {
  const [first, second] = pivot.relations
  if (first === undefined || second === undefined || pivot.relations.length !== 2) {
    // Only one parent has a model (the other belongsTo was not written): there is no class to
    // point the belongsToMany at. Say so for the side that has a model, instead of staying silent.
    if (first !== undefined) halfPivot(pivot, table, first, unplannable)
    return
  }
  const sides = [
    [first, second],
    [second, first],
  ] as const
  for (const [own, other] of sides) {
    const name = belongsToManyRelationName(other.parentTable)
    const call = `this.belongsToMany(${other.model}, '${pivot.table}', '${own.column}', '${other.column}')`
    if (own.parentTable === other.parentTable) {
      unplannable.push({
        table: own.parentTable,
        name,
        call,
        reason: `${pivot.table} links ${own.parentTable} to itself, so which side is which is yours to name`,
      })
      continue
    }
    if (own.parentColumn !== 'id' || other.parentColumn !== 'id') {
      unplannable.push({
        table: own.parentTable,
        name,
        call,
        reason: `a key of ${pivot.table} points at a column other than id, and belongsToMany pairs the pivot with id`,
      })
      continue
    }
    const relatedFile = otherModelFile(pivot, other.importFrom)
    if (relatedFile === undefined) continue
    planned.push({
      table: own.parentTable,
      name,
      kind: 'belongsToMany',
      related: other.model,
      relatedFile,
      relation: {
        kind: 'belongsToMany',
        table: other.parentTable,
        foreignKey: own.column,
        ownerKey: 'id',
        pivot: { table: pivot.table, relatedKey: other.column },
      },
      call,
      doc: `The ${other.parentTable} rows linked to this one through ${pivot.table}.`,
    })
  }
}

/**
 * The report for a pure pivot whose model got only one `belongsTo` (`own`): the other key's
 * parent has no single model yet. The call names the class `make:migration` would create for that
 * table, so the line is ready to paste once the model exists.
 */
function halfPivot(
  pivot: GeneratedModel,
  table: TableState,
  own: GeneratedRelation,
  unplannable: Unplannable[],
): void {
  const key = table.columns.find(
    (column) => column.references !== undefined && column.name !== own.column,
  )
  const otherTable = key?.references?.table
  if (key === undefined || otherTable === undefined) return
  unplannable.push({
    table: own.parentTable,
    name: belongsToManyRelationName(otherTable),
    call: `this.belongsToMany(${modelNameForTable(otherTable)}, '${pivot.table}', '${own.column}', '${key.name}')`,
    reason: `${otherTable} has no single model yet, so ${pivot.table} can't link ${own.parentTable} to it (create its model, then add the method)`,
  })
}

/** The other parent's file, from the pivot model's import of it (`./tag.ts` → `app/models/tag.ts`). */
function otherModelFile(pivot: GeneratedModel, importFrom: string | undefined): string | undefined {
  if (importFrom === undefined) return undefined
  return posix.normalize(posix.join(posix.dirname(pivot.file), importFrom))
}

/**
 * Add the inverse relations of the models `migrate` just filled to their parent models, and say
 * what was added and what was skipped (see the module docs for every rule). Idempotent per run:
 * a relation the model already declares is never added twice.
 *
 * @example
 * const outcome = addInverseRelations(root, replay.state, fillModelStubs(root, replay.state, models))
 * for (const added of outcome.added) out.info(`Added ${added.model}.${added.name}()`)
 */
export function addInverseRelations(
  root: string,
  state: SchemaState,
  filled: readonly GeneratedModel[],
  io: ModelFileIo = DEFAULT_IO,
): InverseOutcome {
  const { planned, unplannable } = planInverseRelations(state, filled)
  const added: AddedInverse[] = []
  const skipped: SkippedInverse[] = unplannable.map((entry) => ({
    ...entry,
    file: undefined,
    already: false,
    example: exampleMethod(entry.name, entry.call),
    includable: entry.includable !== false,
  }))
  if (planned.length === 0) return { added, skipped }
  // Read after the stubs were filled: a parent filled in this same run is seen as written.
  let models: AppModels = readAppModels(root)
  for (const plan of planned) {
    const options = models.tables.get(plan.table)
    const skip = (reason: string, { already = false, nameTaken = false }: SkipFlags = {}): void => {
      skipped.push({
        table: plan.table,
        file: options?.file,
        name: plan.name,
        call: plan.call,
        reason,
        already,
        example: exampleMethod(nameTaken ? `${plan.name}Rows` : plan.name, plan.call),
        includable: true,
      })
    }
    if (options === undefined) {
      skip(`${plan.table} has no model`)
      continue
    }
    if (options.file.includes(',')) {
      skip(
        `${plan.table} has two models (${options.file}), so there is no single class to add it to`,
      )
      continue
    }
    const existing = (options.relations ?? []).find((relation) =>
      sameRelation(relation, plan.relation),
    )
    if (existing !== undefined) {
      skip(`${options.model}.${existing.name}() already declares it`, { already: true })
      continue
    }
    const columns = state.tables.find((table) => table.name === plan.table)?.columns ?? []
    if (columns.some((column) => column.name === plan.name)) {
      skip(`${plan.table} has a column named ${plan.name}`, { nameTaken: true })
      continue
    }
    if (plan.name in ModelBase.prototype || !/^[a-z][A-Za-z0-9]*$/.test(plan.name)) {
      skip(`${plan.name} is not free to use as a relation name on a model`, { nameTaken: true })
      continue
    }
    const path = join(root, ...options.file.split('/'))
    if (!existsSync(path)) {
      skip(`${options.file} is missing`)
      continue
    }
    let source: string
    try {
      // A read-only model is the developer saying "don't touch": the atomic rename below would
      // replace it anyway on Linux and macOS, so ask first and treat it like a failed write.
      accessSync(path, constants.R_OK | constants.W_OK)
      source = readFileSync(path, 'utf8')
    } catch (error) {
      skip(writeFailureReason(options.file, error))
      continue
    }
    const edited = insertRelationMethod(source, options.file, plan)
    if ('reason' in edited) {
      skip(edited.reason, { nameTaken: edited.nameTaken === true })
      continue
    }
    try {
      io.write(path, edited.content)
    } catch (error) {
      // The migration is committed already: report it (the caller prints the method to add by
      // hand) instead of throwing, and leave the file as it was (the write is atomic).
      skip(writeFailureReason(options.file, error))
      continue
    }
    added.push({
      file: options.file,
      model: options.model,
      name: plan.name,
      kind: plan.kind,
      call: plan.call,
    })
    // The next plan may target the same file: read the models again.
    models = readAppModels(root)
  }
  return { added, skipped }
}

/** How a skip is reported: already declared (no warning), or the planned name is taken. */
interface SkipFlags {
  readonly already?: boolean
  readonly nameTaken?: boolean
}

/**
 * `orderItemsRows() { return this.hasMany(OrderItem, 'order_id') }`: the one-line method the
 * warning shows, or `undefined` when `name` can't be a method name (then the warning gives no
 * example rather than one that would not be allow-listed).
 */
function exampleMethod(name: string, call: string): string | undefined {
  if (!/^[a-z][A-Za-z0-9]*$/.test(name) || name in ModelBase.prototype) return undefined
  return `${name}() { return ${call} }`
}

/**
 * The model file with the relation method added at the end of the model's class body (and the
 * related class imported when needed), or why it can't be added safely. Line endings follow the
 * file.
 *
 * @example
 * insertRelationMethod(source, 'app/models/order.ts', plan) // { content: '…  orderItems() {…}\n}\n' }
 */
export function insertRelationMethod(
  source: string,
  file: string,
  plan: Pick<PlannedInverse, 'table' | 'name' | 'related' | 'relatedFile' | 'call' | 'doc'>,
): { readonly content: string } | { readonly reason: string; readonly nameTaken?: true } {
  const parsed = oxc().parseSync(file, source, { sourceType: 'module', lang: 'ts' })
  if (parsed.errors.length > 0) return { reason: `${file} could not be parsed` }
  const program = parsed.program as unknown as AstNode
  const classes = modelClasses(program, plan.table)
  const [target] = classes
  if (target === undefined || classes.length !== 1)
    return {
      reason: `${file} does not hold exactly one class extending Model('${plan.table}', …)`,
    }
  const body = target.body
  const members = Array.isArray(body['body']) ? body['body'].filter(isAstNode) : []
  if (members.some((member) => memberName(member) === plan.name))
    return { reason: `${target.name} already has a member named ${plan.name}`, nameTaken: true }
  const specifier = importSpecifier(file, plan.relatedFile)
  const binding = target.name === plan.related ? 'self' : bindingOf(program, plan.related)
  if (binding !== 'self' && binding !== undefined && !sameModule(binding, specifier))
    return { reason: `${plan.related} already means something else in ${file}` }
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const method = [
    `  /** ${plan.doc} */`,
    `  ${plan.name}() {`,
    `    return ${plan.call}`,
    '  }',
  ].join('\n')
  const start = numberAt(body, 'start')
  const end = numberAt(body, 'end')
  const last = members.at(-1)
  const edits: Edit[] = []
  if (last === undefined) {
    const inner = source.slice(start + 1, end - 1)
    if (inner.trim() === '') edits.push({ from: start, to: end, text: `{\n${method}\n}` })
    else
      edits.push({
        from: end - 1,
        to: end - 1,
        text: `${/\r?\n$/.test(inner) ? '' : '\n'}${method}\n`,
      })
  } else {
    const at = numberAt(last, 'end')
    edits.push({ from: at, to: at, text: `\n\n${method}` })
  }
  if (binding === undefined) edits.push(importEdit(program, plan.related, specifier))
  // Apply from the end of the file backwards, so every offset the tree gave stays valid. Only the
  // inserted text gets the file's line endings; nothing already there changes.
  let content = source
  for (const edit of [...edits].sort((a, b) => b.from - a.from))
    content = `${content.slice(0, edit.from)}${edit.text.replace(/\n/g, eol)}${content.slice(edit.to)}`
  return { content }
}

/** Replace `from`..`to` with `text` (an insertion when they are equal). */
interface Edit {
  readonly from: number
  readonly to: number
  readonly text: string
}

/** A `class X extends Model('<table>', …)` in the file (directly or through a mixin call). */
interface ModelClass {
  readonly name: string
  readonly body: AstNode
}

function modelClasses(program: AstNode, table: string): ModelClass[] {
  const found: ModelClass[] = []
  const visit = (node: AstNode): void => {
    if (
      (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') &&
      isAstNode(node['superClass']) &&
      isAstNode(node['body'])
    ) {
      // Directly or through a mixin: `extends Searchable(Model('products', …), { … })`.
      const call = modelCallOfSuperClass(node['superClass'])
      const args = Array.isArray(call?.['arguments']) ? call['arguments'] : []
      const first = args[0]
      const name = identifierName(node['id'])
      if (
        call !== undefined &&
        isAstNode(first) &&
        stringLiteral(first) === table &&
        name !== undefined
      )
        found.push({ name, body: node['body'] })
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isAstNode(item)) visit(item)
      } else if (isAstNode(value)) visit(value)
    }
  }
  visit(program)
  return found
}

function memberName(member: AstNode): string | undefined {
  const key = member['key']
  if (!isAstNode(key)) return undefined
  return identifierName(key) ?? stringLiteral(key)
}

function numberAt(node: AstNode, key: 'start' | 'end'): number {
  const value = node[key]
  return typeof value === 'number' ? value : 0
}

/** How a top-level name is bound: an import (with its source), something else, or nothing. */
type Binding = { readonly from: string } | 'other'

function bindingOf(program: AstNode, name: string): Binding | undefined {
  const statements = Array.isArray(program['body']) ? program['body'].filter(isAstNode) : []
  for (const statement of statements) {
    if (statement.type === 'ImportDeclaration') {
      const source = isAstNode(statement['source']) ? stringLiteral(statement['source']) : undefined
      const specifiers = Array.isArray(statement['specifiers']) ? statement['specifiers'] : []
      for (const specifier of specifiers) {
        if (!isAstNode(specifier) || identifierName(specifier['local']) !== name) continue
        // A type-only import has no value at runtime; a default or namespace import is not ours.
        const typeOnly = statement['importKind'] === 'type' || specifier['importKind'] === 'type'
        if (typeOnly || specifier.type !== 'ImportSpecifier' || source === undefined) return 'other'
        if (identifierName(specifier['imported']) !== name) return 'other'
        return { from: source }
      }
      continue
    }
    if (declares(statement, name)) return 'other'
  }
  return undefined
}

/** Does a top-level statement declare `name` (class, function, variable, enum…)? */
function declares(statement: AstNode, name: string): boolean {
  const declaration =
    (statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration') &&
    isAstNode(statement['declaration'])
      ? statement['declaration']
      : statement
  if (identifierName(declaration['id']) === name) return true
  const declarations = Array.isArray(declaration['declarations']) ? declaration['declarations'] : []
  return declarations.some((entry) => isAstNode(entry) && identifierName(entry['id']) === name)
}

/** Does an existing import's source name the module we would import (any of `.ts`/`.js`/none)? */
function sameModule(binding: Binding, specifier: string): boolean {
  if (binding === 'other') return false
  const strip = (path: string): string => path.replace(/\.(?:[cm]?[jt]s)$/, '')
  return strip(posix.normalize(binding.from)) === strip(posix.normalize(specifier))
}

/** `./order-item.ts`, relative from one model file to another (the generated models' style). */
function importSpecifier(fromFile: string, toFile: string): string {
  const specifier = posix.relative(posix.dirname(fromFile), toFile)
  return specifier.startsWith('.') ? specifier : `./${specifier}`
}

/** `import { X } from '…'` after the last import (or at the very top when there is none). */
function importEdit(program: AstNode, name: string, specifier: string): Edit {
  const line = `import { ${name} } from '${specifier}'`
  const statements = Array.isArray(program['body']) ? program['body'].filter(isAstNode) : []
  const last = statements.filter((statement) => statement.type === 'ImportDeclaration').at(-1)
  if (last === undefined) return { from: 0, to: 0, text: `${line}\n` }
  const at = numberAt(last, 'end')
  return { from: at, to: at, text: `\n${line}` }
}
