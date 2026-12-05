/**
 * `node strut migrate` / `sync`: a **new** table's factory gets a definition from the migration,
 * the way its model gets `fillable` (`model-generation.ts`), so the seeder `make:migration
 * --seeder` wrote works on the first migrate (acceptance G-11: `PostSeeder failed … NOT NULL
 * constraint failed: posts.title`, because the factory was an empty stub).
 *
 * **Which factories:** only one still exactly as `make:migration` / `make:factory` wrote it
 * (`database/factories/<singular>.factory.ts`, line endings aside), including the 0.3.0–0.3.1
 * stub, whose unused `({ faker, sequence })` failed an app's strict typecheck (acceptance F-23).
 * The moment a developer changes a character, the file is theirs and is never rewritten.
 *
 * **What it fills:** each column a row needs: NOT NULL without a default, plus nullable text
 * (`string`, `text`) so fake rows look real. Never a key, the tenant column, a managed timestamp
 * or a secret (`password`, `*_token`: the comment says to set it in code). Values are chosen by
 * kind and name (`email` → `user1@example.test`, `name` → a fake name, enum → one of its values),
 * with the row's `sequence` in every unique column. A required foreign key uses the parent's
 * factory (`post_id: PostFactory`, which creates a parent per row unless the seeder recycles
 * some) when `database/factories/<parent>.factory.ts` exists; otherwise a comment says what to do.
 *
 * Factory files are read as text and written from templates, never run.
 *
 * @module
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { modelNameForTable, singularize } from '../core/inflection.ts'
import {
  type ColumnDef,
  isHiddenColumn,
  isManagedColumn,
  type SchemaState,
  type TableState,
} from '../schema/columns.ts'
import { isInternalTable } from '../schema/internal-tables.ts'

/** `posts` → `post`, `order_items` → `order-item`: the file name part of a table's files. */
function fileStem(table: string): string {
  return singularize(table).replace(/_/g, '-')
}

/**
 * The factory file `make:migration create_<table>_table --seeder` writes.
 *
 * @example
 * factoryFileForTable('order_items') // 'database/factories/order-item.factory.ts'
 */
export function factoryFileForTable(table: string): string {
  return `database/factories/${fileStem(table)}.factory.ts`
}

/**
 * The untouched factory stub, byte for byte what `make:migration` writes (`factoryStub` in
 * `console/make/migration-first.ts`; a test pins the two together, since the console layer and
 * the runtime may not import each other).
 *
 * @example
 * pristineFactoryStub('posts').endsWith('defineFactory(Post, () => ({}))\n') // true
 */
export function pristineFactoryStub(table: string): string {
  const model = modelNameForTable(table)
  return `import { defineFactory } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${fileStem(table)}.ts'

/**
 * Fake \`${table}\` rows for seeders and tests. \`node strut migrate\` fills this in from the
 * migration's columns while the file is unchanged; after that it is yours. Values come from
 * \`({ faker, sequence }) => ({ title: faker.sentence() })\`.
 */
export default defineFactory(${model}, () => ({}))
`
}

/** The stub 0.3.0 and 0.3.1 wrote: filled the same way, so those apps get a working factory. */
function legacyFactoryStub(table: string): string {
  const model = modelNameForTable(table)
  return `import { defineFactory } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${fileStem(table)}.ts'

/** Fake \`${table}\` rows for seeders and tests. Fill in the columns your migration adds. */
export default defineFactory(${model}, ({ faker, sequence }) => ({
  // title: \`\${faker.sentence()} #\${sequence}\`,
}))
`
}

/** One line of a generated definition: a property, or a comment about a column left out. */
type DefinitionLine =
  | { readonly kind: 'value'; readonly column: string; readonly expression: string }
  | { readonly kind: 'note'; readonly text: string }

/** What the factory generator decided for one table. */
export interface GeneratedFactory {
  readonly table: string
  readonly file: string
  /** Columns that got a value, in column order. */
  readonly columns: readonly string[]
  readonly content: string
}

/**
 * The factory source for a new table (see the module docs for the rules). `factoryExists` says
 * whether a parent table has a factory file, for required foreign keys.
 *
 * @example
 * generatedFactory(postsTable, (table) => existsSync(…)).columns // ['title', 'body', 'status']
 */
export function generatedFactory(
  table: TableState,
  factoryExists: (table: string) => boolean,
): GeneratedFactory {
  const lines: DefinitionLine[] = []
  const imports: string[] = []
  const unique = new Set(
    table.indexes
      .filter((index) => index.unique && index.columns.length === 1)
      .map((index) => index.columns[0]),
  )
  for (const column of table.columns) {
    const line = definitionLine(table, column, unique.has(column.name), factoryExists)
    if (line === undefined) continue
    lines.push(line)
    if (line.kind === 'value' && column.references !== undefined) {
      const parent = modelNameForTable(column.references.table)
      const statement = `import ${parent}Factory from './${fileStem(column.references.table)}.factory.ts'`
      if (!imports.includes(statement)) imports.push(statement)
    }
  }
  const values = lines.filter(
    (line): line is Extract<DefinitionLine, { kind: 'value' }> => line.kind === 'value',
  )
  const body = lines
    .map((line) =>
      line.kind === 'value' ? `  ${line.column}: ${line.expression},` : `  // ${line.text}`,
    )
    .join('\n')
  // Only what the definition uses is destructured: an app's tsconfig refuses unused parameters.
  const used = ['faker', 'sequence'].filter((name) =>
    values.some((line) => new RegExp(`\\b${name}\\b`).test(line.expression)),
  )
  const parameters = used.length === 0 ? '()' : `({ ${used.join(', ')} })`
  const model = modelNameForTable(table.name)
  const content = `import { defineFactory } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${fileStem(table.name)}.ts'
${imports.map((statement) => `${statement}\n`).join('')}
/**
 * Fake \`${table.name}\` rows for seeders and tests, filled in from the migration while this
 * factory was new. It is your file now: migrate never rewrites it.
 */
export default defineFactory(${model}, ${parameters} => ({${body === '' ? '' : `\n${body}\n`}}))
`
  return {
    table: table.name,
    file: factoryFileForTable(table.name),
    columns: values.map((line) => line.column),
    content,
  }
}

/**
 * Fill every untouched factory stub from the schema. Returns the files written (relative, forward
 * slashes). Idempotent: a filled factory is no longer the stub, so it is never written again.
 *
 * @example
 * for (const file of fillNewFactories(root, replay.state)) out.info(`Filled ${file}`)
 */
export function fillNewFactories(root: string, state: SchemaState): string[] {
  const written: string[] = []
  const factoryExists = (table: string): boolean =>
    existsSync(join(root, ...factoryFileForTable(table).split('/')))
  for (const table of state.tables) {
    if (table.internal === true || isInternalTable(table.name)) continue
    const relative = factoryFileForTable(table.name)
    const path = join(root, ...relative.split('/'))
    if (!existsSync(path)) continue
    const current = readFileSync(path, 'utf8')
    const normalized = current.replace(/\r\n/g, '\n')
    const legacy = normalized === legacyFactoryStub(table.name)
    if (!legacy && normalized !== pristineFactoryStub(table.name)) continue
    const generated = generatedFactory(table, factoryExists)
    // Nothing to fill yet (only id and timestamps so far): keep the stub for a later migrate, but
    // replace the 0.3.1 one, which fails an app's typecheck as it is.
    const content =
      generated.columns.length > 0
        ? generated.content
        : legacy
          ? pristineFactoryStub(table.name)
          : undefined
    if (content === undefined) continue
    const eol = current.includes('\r\n') ? '\r\n' : '\n'
    writeFileSync(path, content.replace(/\n/g, eol))
    written.push(relative)
  }
  return written
}

function definitionLine(
  table: TableState,
  column: ColumnDef,
  unique: boolean,
  factoryExists: (table: string) => boolean,
): DefinitionLine | undefined {
  // The framework fills keys, the tenant column and timestamps; the database fills defaults.
  if (isManagedColumn(column) || column.name === 'deleted_at' || 'default' in column)
    return undefined
  if (isHiddenColumn(column))
    return column.nullable
      ? undefined
      : { kind: 'note', text: `${column.name}: a secret; set it in your code or a state()` }
  const references = column.references
  if (references !== undefined) {
    if (column.nullable) return undefined
    const parent = modelNameForTable(references.table)
    if (references.table === table.name || !factoryExists(references.table))
      return {
        kind: 'note',
        text: `${column.name}: needs a ${references.table} row; pass one with .for(${camel(parent)}), or add database/factories/${fileStem(references.table)}.factory.ts`,
      }
    return { kind: 'value', column: column.name, expression: `${parent}Factory` }
  }
  if (column.nullable && column.kind !== 'string' && column.kind !== 'text') return undefined
  const expression = valueFor(table, column, unique)
  return expression === undefined
    ? { kind: 'note', text: `${column.name}: no fake value for a ${column.kind} column; add one` }
    : { kind: 'value', column: column.name, expression }
}

function camel(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1)
}

/** A quoted TypeScript string literal (single quotes, as the app's formatter writes them). */
function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/** The fake value expression for one column, by kind and name. */
function valueFor(table: TableState, column: ColumnDef, unique: boolean): string | undefined {
  switch (column.kind) {
    case 'string':
    case 'slug':
      return textValue(table, column, unique)
    case 'text':
      return 'faker.paragraph()'
    case 'uuid':
      return 'faker.uuid()'
    case 'integer':
    case 'bigInteger':
    case 'double':
      return unique ? 'sequence' : 'faker.number({ max: 1000 })'
    case 'decimal': {
      const scale = column.scale ?? 2
      const max = Math.min(1000, 10 ** Math.max(0, (column.precision ?? 8) - scale) - 1)
      return `faker.decimal({ max: ${max}, scale: ${scale} })`
    }
    case 'boolean':
      return 'faker.boolean()'
    case 'enum': {
      const values = column.values ?? []
      return values.length === 0
        ? undefined
        : `faker.pick([${values.map(quote).join(', ')}] as const)`
    }
    case 'date':
      return 'faker.date()'
    case 'timestamp':
      return 'faker.pastDate()'
    case 'json':
      return '{}'
    default:
      return undefined
  }
}

function textValue(table: TableState, column: ColumnDef, unique: boolean): string {
  const name = column.name
  const length = column.length ?? 255
  const stem = fileStem(table.name)
  // Every one of these carries the sequence, so it is unique whether or not the column is.
  if (column.kind === 'slug') return `\`${stem}-\${sequence}\``
  if (name === 'email' || name.endsWith('_email'))
    return `\`${name === 'email' ? stem : name.slice(0, -'_email'.length)}\${sequence}@example.test\``
  if (length < 16) return 'String(sequence)'
  let base: string
  if (name === 'first_name') base = 'faker.firstName()'
  else if (name === 'last_name') base = 'faker.lastName()'
  else if (name === 'name' || name.endsWith('_name')) base = 'faker.name()'
  // A sentence is at most ten words (well under 100 characters); shorter columns get one word.
  else base = length >= 100 ? 'faker.sentence()' : 'faker.word()'
  return unique ? `\`\${${base}} \${sequence}\`` : base
}
