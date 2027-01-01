/**
 * `node strut migrate` / `sync`: a **new** table's model gets its mass-assignment list and its
 * `belongsTo` relations from the migration, so the generated CRUD API works out of the box
 * (issue #13: every create was 422 `unknown_field` while the UI showed the fields).
 *
 * **Which models:** only one still exactly as `make:migration create_<table>_table` wrote it (the
 * stub with `fillable: []`, line endings aside). The moment a developer changes a single
 * character, the file is theirs and is never rewritten: a model is owned code (blueprint §2.4).
 * `make:migration` writes the stub before the columns exist, so filling it waits for the first
 * migrate that sees the table.
 *
 * **What goes into `fillable`** (fail closed, security review F-10): a column a request may set
 * on its own: never a key, the tenant column, a managed timestamp, a secret or `.hidden()` column
 * (`password`, `*_token`, …), nor a privilege-like name (`is_*`, `approved_at`, `*_by`, `role`, `plan`,
 * `owner_id`, `user_id`: the ORM refuses those in `fillable` without `allowSensitive`). Those are
 * listed in a comment instead, so the developer sees what was left out and why. A required
 * `user_id`/`owner_id` → `users` is the owner: the generated API sets it from the signed-in user
 * (`http/app/actor-owner.ts`, N-01). Any other required column left out is warned about by
 * `migrate` ({@link unsettableRequiredColumns}), because every create would fail without it.
 *
 * **Relations:** every `foreignId('x_id').constrained()` column gets `x()` returning
 * `this.belongsTo(<Model of the parent table>, 'x_id')`, named like the column: exactly what the
 * resource controller needs to check that a written id names a row the caller may view
 * (`unresolved_reference` otherwise). When the parent table has no model (or the name would
 * clash), no relation is written and the column stays out of `fillable`, so the app still boots.
 * The parent side (`hasMany`, or `belongsToMany` for a pure pivot) is added to the parent model
 * by `inverse-relations.ts` (H-01).
 *
 * Model files are read as text and written from templates, never run.
 *
 * @module
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { camelCase, modelNameForTable, singularize } from '../core/inflection.ts'
import { ModelBase } from '../database/orm/model.ts'
import { actorOwnedColumns } from '../http/app/actor-owner.ts'
import {
  type ColumnDef,
  isHiddenColumn,
  isPrivilegeColumn,
  type SchemaState,
  type TableState,
} from '../schema/columns.ts'
import type { AppModels, ModelOptions } from '../schema/generate/model-options.ts'
import { isFillable, isRequiredOnCreate } from '../schema/generate/semantics.ts'
import { isInternalTable } from '../schema/internal-tables.ts'
import { writeFailureReason, writeFileAtomic } from '../support/atomic-write.ts'

/**
 * The model file `make:migration create_<table>_table` writes: `app/models/<singular-kebab>.ts`.
 *
 * @example
 * modelFileForTable('order_items') // 'app/models/order-item.ts'
 */
export function modelFileForTable(table: string): string {
  return `app/models/${singularize(table).replace(/_/g, '-')}.ts`
}

/**
 * The untouched model stub, byte for byte what `make:migration` writes (`modelStub` in
 * `console/make/migration-stubs.ts`; a test pins the two together, since the console layer and
 * the runtime may not import each other).
 *
 * @example
 * pristineModelStub('posts').includes('fillable: []') // true
 */
export function pristineModelStub(table: string): string {
  const model = modelNameForTable(table)
  return `import { Model } from '@strutvane/framework/database'

/**
 * The \`${table}\` table. Its columns come from the migrations (\`node strut migrate\` regenerates
 * the types), so they are never repeated here. Add relations, scopes and accessors in the class.
 */
export class ${model} extends Model('${table}', {
  // The columns a request may set with ${model}.create(…) / fill(…). Nothing until you list them.
  fillable: [],
}) {}
`
}

/** One `belongsTo` the generated model declares. */
export interface GeneratedRelation {
  /** The method name, `customer` for `customer_id`. */
  readonly name: string
  readonly column: string
  /** The parent model's class name. */
  readonly model: string
  /** The import specifier from the model's file (`./customer.ts`); `undefined` for a self-reference. */
  readonly importFrom: string | undefined
  readonly parentTable: string
  readonly parentColumn: string
}

/** What the model generator decided for one table. */
export interface GeneratedModel {
  readonly table: string
  readonly model: string
  readonly file: string
  readonly fillable: readonly string[]
  readonly relations: readonly GeneratedRelation[]
  /** Writable columns kept out of `fillable` on purpose, with the reason. */
  readonly leftOut: readonly { readonly column: string; readonly reason: string }[]
  readonly content: string
}

/**
 * The model source for a new table: `fillable` from the migration's own columns and a
 * `belongsTo` per constrained foreign key (see the module docs for the rules).
 *
 * @example
 * generatedModel(root, ordersTable, readAppModels(root)).fillable // ['customer_id', 'total', …]
 */
export function generatedModel(root: string, table: TableState, models: AppModels): GeneratedModel {
  const model = modelNameForTable(table.name)
  const file = modelFileForTable(table.name)
  const columnNames = new Set(table.columns.map((column) => column.name))
  const fillable: string[] = []
  const relations: GeneratedRelation[] = []
  const leftOut: { column: string; reason: string }[] = []
  for (const column of table.columns) {
    const relation =
      column.references === undefined
        ? undefined
        : relationFor(root, table, column, model, file, models, columnNames, relations)
    if (relation !== undefined && typeof relation === 'object') relations.push(relation)
    if (!isFillable(column)) {
      // Keys, tenant column, managed timestamps: the framework fills them. Secrets are named
      // below so nobody wonders where `password` went; nothing else needs a word.
      if (isHiddenColumn(column) && !isManaged(column))
        leftOut.push({ column: column.name, reason: 'a secret: hash or generate it in your code' })
      continue
    }
    const reason = fillableRefusal(column, relation)
    if (reason === undefined) fillable.push(column.name)
    else leftOut.push({ column: column.name, reason })
  }
  return {
    table: table.name,
    model,
    file,
    fillable,
    relations,
    leftOut,
    content: render(table.name, model, fillable, relations, leftOut),
  }
}

/**
 * Fill every untouched model stub from the schema. Returns the files written (relative, forward
 * slashes). Idempotent: a filled model is no longer the stub, so it is never written again.
 *
 * @example
 * for (const file of fillNewModels(root, replay.state, readAppModels(root))) out.info(`Filled ${file}`)
 */
export function fillNewModels(root: string, state: SchemaState, models: AppModels): string[] {
  return fillModelStubs(root, state, models).map((generated) => generated.file)
}

/** How {@link fillModelStubs} writes a stub, and where it reports one it could not write. */
export interface StubWriteOptions {
  /**
   * Writes one stub. Default: atomic (temporary file + rename), keeping the file's mode, so a
   * crash or a full disk never leaves half a model. Tests inject a failing writer.
   */
  readonly write?: (path: string, content: string) => void
  /**
   * Called for a stub that could not be written (held by another program, read-only, disk
   * full), with the reason. `migrate` warns; without it the stub is skipped silently.
   */
  readonly onSkip?: (file: string, reason: string) => void
}

const DEFAULT_STUB_WRITE = (path: string, content: string): void =>
  writeFileAtomic(path, content, { mode: statSync(path).mode & 0o777 })

/**
 * {@link fillNewModels}, returning what was generated for each model written: `migrate` hands
 * these to `addInverseRelations` (H-01), so each new `belongsTo` also gets its parent side.
 *
 * A stub that can't be written is skipped, never thrown (issue #37): `migrate` calls this after
 * the migration has committed, so a crash would leave the database migrated with a stack trace.
 * The stub stays unchanged, so the next `migrate` fills it.
 *
 * @example
 * const filled = fillModelStubs(root, replay.state, readAppModels(root), {
 *   onSkip: (file, reason) => out.warn(`Did not fill ${file}: ${reason}`),
 * })
 * addInverseRelations(root, replay.state, filled)
 */
export function fillModelStubs(
  root: string,
  state: SchemaState,
  models: AppModels,
  options: StubWriteOptions = {},
): GeneratedModel[] {
  const write = options.write ?? DEFAULT_STUB_WRITE
  const written: GeneratedModel[] = []
  for (const table of state.tables) {
    if (table.internal === true || isInternalTable(table.name)) continue
    const relative = modelFileForTable(table.name)
    const path = join(root, ...relative.split('/'))
    if (!existsSync(path)) continue
    const current = readFileSync(path, 'utf8')
    if (current.replace(/\r\n/g, '\n') !== pristineModelStub(table.name)) continue
    const generated = generatedModel(root, table, models)
    // Nothing to add yet (only id and timestamps so far): leave the stub for a later migrate.
    if (generated.fillable.length === 0 && generated.relations.length === 0) continue
    const eol = current.includes('\r\n') ? '\r\n' : '\n'
    try {
      // A read-only stub is the developer saying "don't touch": the atomic rename would replace
      // it anyway on Linux and macOS, so ask first and treat it like a failed write.
      accessSync(path, constants.W_OK)
      write(path, generated.content.replace(/\n/g, eol))
    } catch (error) {
      options.onSkip?.(relative, writeFailureReason(relative, error))
      continue
    }
    written.push(generated)
  }
  return written
}

/** Why a writable column stays out of `fillable`, or `undefined` when it goes in. */
function fillableRefusal(
  column: ColumnDef,
  relation: GeneratedRelation | string | undefined,
): string | undefined {
  if (isHiddenColumn(column)) return 'hidden: set it in your code'
  if (column.name === 'tenant_id') return 'the tenant column: the framework sets it'
  if (actorOwnedColumns([column], undefined).length > 0)
    return 'the owner: the generated API sets it to the signed-in user on create (never from the request)'
  if (isPrivilegeColumn(column.name))
    return 'privilege-like: set it in code, or list it here and in allowSensitive'
  if (typeof relation === 'string') return relation
  return undefined
}

/**
 * The columns of a filled model that every create needs (NOT NULL, no default) but that a request
 * may not send and the generated API does not set: with one of these, each `POST` through the
 * generated API fails (acceptance N-01). `migrate` warns about each, naming the fix.
 *
 * @example
 * unsettableRequiredColumns(projectsTable, generated) // [{ column: 'approved_by', reason: 'privilege-like: …' }]
 */
export function unsettableRequiredColumns(
  table: TableState,
  generated: GeneratedModel,
): { readonly column: string; readonly reason: string }[] {
  const owned = new Set(actorOwnedColumns(table.columns, generated.fillable))
  return generated.leftOut.filter((entry) => {
    const column = table.columns.find((candidate) => candidate.name === entry.column)
    return column !== undefined && isRequiredOnCreate(column) && !owned.has(column.name)
  })
}

function isManaged(column: ColumnDef): boolean {
  return column.kind === 'id' || column.primary === true || column.tenant === true
}

/**
 * The `belongsTo` for a constrained foreign key, or why there is none (a string: the column then
 * stays out of `fillable`, because a writable foreign key without its relation stops the boot).
 */
function relationFor(
  root: string,
  table: TableState,
  column: ColumnDef,
  model: string,
  file: string,
  models: AppModels,
  columnNames: ReadonlySet<string>,
  taken: readonly GeneratedRelation[],
): GeneratedRelation | string {
  const references = column.references
  if (references === undefined) return 'not a foreign key'
  if (!column.name.endsWith('_id') || column.name.length <= 3)
    return `doesn't end in _id: add a belongsTo by hand, then list it here`
  const name = camelCase(column.name.slice(0, -3))
  if (
    !/^[a-z][A-Za-z0-9]*$/.test(name) ||
    columnNames.has(name) ||
    name in ModelBase.prototype ||
    taken.some((relation) => relation.name === name)
  )
    return `${name}() would clash with a column or method: add a belongsTo by hand, then list it here`
  if (references.table === table.name)
    return {
      name,
      column: column.name,
      model,
      importFrom: undefined,
      parentTable: references.table,
      parentColumn: references.column,
    }
  const parent = parentModel(root, models.tables.get(references.table), file)
  if (parent === undefined)
    return `"${references.table}" has no model yet: add ${name}() (a belongsTo), then list it here`
  return {
    name,
    column: column.name,
    model: parent.model,
    importFrom: parent.importFrom,
    parentTable: references.table,
    parentColumn: references.column,
  }
}

/** The parent table's model, when there is exactly one, exported from a file we can import. */
function parentModel(
  root: string,
  options: ModelOptions | undefined,
  fromFile: string,
): { readonly model: string; readonly importFrom: string } | undefined {
  // Two models on one table merge into "A and B" (model-options.ts): no single class to import.
  if (options === undefined || !/^[A-Za-z_$][\w$]*$/.test(options.model)) return undefined
  if (options.file.includes(',')) return undefined
  // Imported by name, so it must be a named export (`export class Customer`).
  const path = join(root, ...options.file.split('/'))
  const source = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (!new RegExp(`export\\s+(?:abstract\\s+)?class\\s+${options.model}\\b`).test(source))
    return undefined
  let specifier = posix.relative(posix.dirname(fromFile), options.file)
  if (!specifier.startsWith('.')) specifier = `./${specifier}`
  return { model: options.model, importFrom: specifier }
}

function render(
  table: string,
  model: string,
  fillable: readonly string[],
  relations: readonly GeneratedRelation[],
  leftOut: readonly { readonly column: string; readonly reason: string }[],
): string {
  const imports = ["import { Model } from '@strutvane/framework/database'"]
  const seen = new Set<string>()
  for (const relation of relations) {
    if (relation.importFrom === undefined || seen.has(relation.model)) continue
    seen.add(relation.model)
    imports.push(`import { ${relation.model} } from '${relation.importFrom}'`)
  }
  const notes = leftOut.map((entry) => `  //   ${entry.column}: ${entry.reason}\n`).join('')
  const list = fillable.map((column) => `'${column}'`).join(', ')
  const body =
    relations.length === 0
      ? '{}'
      : `{\n${relations
          .map(
            (relation) =>
              `  /** The ${relation.parentTable} row this one belongs to (${table}.${relation.column} → ${relation.parentTable}.${relation.parentColumn}). */\n` +
              `  ${relation.name}() {\n    return this.belongsTo(${relation.model}, '${relation.column}')\n  }\n`,
          )
          .join('\n')}}`
  return `${imports.join('\n')}

/**
 * The \`${table}\` table. Its columns come from the migrations (\`node strut migrate\` regenerates
 * the types), so they are never repeated here. Add relations, scopes and accessors in the class.
 */
export class ${model} extends Model('${table}', {
  // The columns a request may set with ${model}.create(…) / fill(…), filled in from the migration
  // while this model was new. It is your file now: migrate never rewrites it. It only adds the
  // inverse relation method (hasMany, belongsToMany) when a new table points at this one.
${notes === '' ? '' : `  // Left out on purpose:\n${notes}`}  fillable: [${list}],
}) ${body}
`
}
