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
 * or a secret (`password`, `*_token`: the comment says to set it in code), nor a slug made
 * `.from()` another column (the ORM fills that one, unique). Values are chosen by kind and name
 * (`email` → `user1@example.test`, `name` → a person's name on `users`-like tables and two words
 * elsewhere, enum → one of its values), with the row's `sequence` in every unique column. A
 * required foreign key uses the parent's factory (`post_id: PostFactory`, which creates a parent
 * per row unless the seeder recycles some). When the parent has no factory yet, one is created
 * for it from its own migration (acceptance J-01: `PostSeeder failed … NOT NULL constraint
 * failed: posts.category_id`), if the parent's model exists and the new factory can make a valid
 * row; otherwise (a table that points to itself, an internal table, a column without a fake
 * value) a comment says what to do.
 *
 * **Refilled while untouched:** a factory still exactly as migrate generated it (this version's
 * text or 0.4's, for the same columns) is generated again when that changes anything, e.g. once
 * the parent factory its comment asked for exists. Any edit makes it the developer's.
 *
 * Factory files are read as text and written from templates, never run.
 *
 * @module
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { modelNameForTable, singularize } from '../core/inflection.ts'
import {
  type ColumnDef,
  isHiddenColumn,
  isManagedColumn,
  type SchemaState,
  type TableState,
} from '../schema/columns.ts'
import { isInternalTable } from '../schema/internal-tables.ts'
import { writeFileAtomic } from '../support/atomic-write.ts'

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
  | {
      readonly kind: 'note'
      readonly text: string
      /** The column is NOT NULL without a default: a row can't be made without a value. */
      readonly required: boolean
    }

/** What the factory generator decided for one table. */
export interface GeneratedFactory {
  readonly table: string
  readonly file: string
  /** Columns that got a value, in column order. */
  readonly columns: readonly string[]
  /** `true` when a column a row needs got only a comment, so `create()` can't make a valid row. */
  readonly incomplete: boolean
  readonly content: string
}

/**
 * The header of a generated factory: this version's, and 0.4's (still recognised as untouched,
 * with 0.4's comment for a foreign key without a factory).
 */
const GENERATED_HEADERS = {
  current: (table: string): string => `/**
 * Fake \`${table}\` rows for seeders and tests, filled in from the migration. \`node strut
 * migrate\` fills it in again while it is exactly as generated (for example once a parent
 * factory it needs exists); as soon as you change it, it is yours and migrate never rewrites it.
 */`,
  v04: (table: string): string => `/**
 * Fake \`${table}\` rows for seeders and tests, filled in from the migration while this
 * factory was new. It is your file now: migrate never rewrites it.
 */`,
} as const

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
  header: keyof typeof GENERATED_HEADERS = 'current',
): GeneratedFactory {
  const lines: DefinitionLine[] = []
  const imports: string[] = []
  const unique = new Set(
    table.indexes
      .filter((index) => index.unique && index.columns.length === 1)
      .map((index) => index.columns[0]),
  )
  for (const column of table.columns) {
    const line = definitionLine(table, column, unique.has(column.name), factoryExists, header)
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
${GENERATED_HEADERS[header](table.name)}
export default defineFactory(${model}, ${parameters} => ({${body === '' ? '' : `\n${body}\n`}}))
`
  return {
    table: table.name,
    file: factoryFileForTable(table.name),
    columns: values.map((line) => line.column),
    incomplete: lines.some((line) => line.kind === 'note' && line.required),
    content,
  }
}

/** One factory file {@link fillNewFactories} wrote. */
export interface FactoryWrite {
  /** Relative, forward slashes: `database/factories/post.factory.ts`. */
  readonly file: string
  /** The table the factory makes rows for. */
  readonly table: string
  /**
   * `filled`: a stub, or a factory still exactly as migrate generated it, filled from its
   * migration. `created`: a new factory for a parent table that a filled factory needs.
   */
  readonly kind: 'filled' | 'created'
  /** For `created`: the table whose factory needs it. */
  readonly for?: string
}

/** The import of a parent factory, as a generated factory writes it. */
function stemImport(table: string): string {
  return `import ${modelNameForTable(table)}Factory from './${fileStem(table)}.factory.ts'`
}

/** Planned new parent factories, by table. */
type PlannedFactories = Map<string, { readonly content: string; readonly for: string }>

/**
 * Whether `normalized` (LF line endings) is a factory migrate generated for `table` and nobody
 * changed since: it equals the generated text (this version's or 0.4's header) for the same
 * columns, with the parent factories its imports show as existing at the time.
 */
function isUntouchedGenerated(table: TableState, normalized: string): boolean {
  if (!normalized.includes('filled in from the migration')) return false
  const imported = new Set(
    [...normalized.matchAll(/^import \w+Factory from '\.\/([a-z0-9-]+)\.factory\.ts'$/gm)].map(
      (match) => match[1],
    ),
  )
  const existed = (parent: string): boolean => imported.has(fileStem(parent))
  return (['current', 'v04'] as const).some(
    (header) => generatedFactory(table, existed, header).content === normalized,
  )
}

/**
 * Fill every untouched factory stub from the schema, and refill a generated factory nobody has
 * changed when that changes it. A required foreign key whose parent has no factory gets one
 * created from the parent's migration (see the module docs). Returns the files written.
 * Idempotent: a second run with the same schema and files writes nothing.
 *
 * @example
 * for (const write of fillNewFactories(root, replay.state)) out.info(`${write.kind} ${write.file}`)
 */
export function fillNewFactories(root: string, state: SchemaState): FactoryWrite[] {
  const written: FactoryWrite[] = []
  const tables = new Map(state.tables.map((table) => [table.name, table]))
  const onDisk = (table: string): boolean => {
    const path = join(root, ...factoryFileForTable(table).split('/'))
    return existsSync(path) && statSync(path).isFile()
  }
  const created: PlannedFactories = new Map()

  /**
   * Plan a factory for `parent` (needed by `child`) into `planned`, with the factories it needs in
   * turn. Nothing is planned unless the whole chain can make valid rows; a cycle (`visiting`), an
   * internal table, a table without a model file or a column without a fake value stops it.
   */
  const plan = (
    parent: string,
    child: string,
    visiting: ReadonlySet<string>,
    planned: PlannedFactories,
  ): boolean => {
    const table = tables.get(parent)
    if (table === undefined || table.internal === true || isInternalTable(parent)) return false
    if (visiting.has(parent)) return false
    if (!existsSync(join(root, 'app', 'models', `${fileStem(parent)}.ts`))) return false
    const scratch: PlannedFactories = new Map(planned)
    const inner = new Set([...visiting, parent])
    const generated = generatedFactory(table, (grand) => usable(grand, parent, inner, scratch))
    if (generated.incomplete) return false
    scratch.set(parent, { content: generated.content, for: child })
    for (const [name, entry] of scratch) planned.set(name, entry)
    return true
  }
  const usable = (
    parent: string,
    child: string,
    visiting: ReadonlySet<string>,
    planned: PlannedFactories,
  ): boolean =>
    // A table being filled or planned further up the chain would make the factories create each
    // other forever (alphas → betas → alphas): never use it.
    !visiting.has(parent) &&
    (onDisk(parent) || planned.has(parent) || plan(parent, child, visiting, planned))

  const fills: {
    readonly table: string
    readonly relative: string
    readonly current: string
    readonly content: string
  }[] = []
  for (const table of state.tables) {
    if (table.internal === true || isInternalTable(table.name)) continue
    const relative = factoryFileForTable(table.name)
    const path = join(root, ...relative.split('/'))
    if (!onDisk(table.name)) continue
    const current = readFileSync(path, 'utf8')
    const normalized = current.replace(/\r\n/g, '\n')
    const legacy = normalized === legacyFactoryStub(table.name)
    const stub = legacy || normalized === pristineFactoryStub(table.name)
    if (!stub && !isUntouchedGenerated(table, normalized)) continue
    const generated = generatedFactory(table, (parent) =>
      usable(parent, table.name, new Set([table.name]), created),
    )
    // Nothing to fill yet (only id and timestamps so far): keep the stub for a later migrate, but
    // replace the 0.3.1 one, which fails an app's typecheck as it is.
    const content = !stub
      ? generated.content
      : generated.columns.length > 0
        ? generated.content
        : legacy
          ? pristineFactoryStub(table.name)
          : undefined
    if (content === undefined || content === normalized) continue
    const eol = current.includes('\r\n') ? '\r\n' : '\n'
    fills.push({ table: table.name, relative, current, content: content.replace(/\n/g, eol) })
  }
  // Parents first, so a filled factory never imports a file that isn't there yet.
  const missing = new Set<string>()
  for (const [table, entry] of created) {
    const relative = factoryFileForTable(table)
    const path = join(root, ...relative.split('/'))
    // Never over a file that appeared meanwhile: that one is the developer's. Something else
    // there (a folder) can't be written over either.
    if (existsSync(path)) {
      if (!statSync(path).isFile()) missing.add(stemImport(table))
      continue
    }
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, entry.content, { flag: 'wx' })
    } catch {
      // The migration has committed: never fail the command over a helper file. The factories
      // that need it are left as they are, and the next migrate tries again.
      missing.add(stemImport(table))
      continue
    }
    written.push({ file: relative, table, kind: 'created', for: entry.for })
  }
  for (const fill of fills) {
    if ([...missing].some((statement) => fill.content.includes(statement))) continue
    const path = join(root, ...fill.relative.split('/'))
    try {
      // Read again just before replacing it: an edit made meanwhile makes the file the
      // developer's. Written atomically (temporary file + rename), like the models.
      if (readFileSync(path, 'utf8') !== fill.current) continue
      writeFileAtomic(path, fill.content, { mode: statSync(path).mode & 0o777 })
    } catch {
      continue
    }
    written.push({ file: fill.relative, table: fill.table, kind: 'filled' })
  }
  return written
}

function definitionLine(
  table: TableState,
  column: ColumnDef,
  unique: boolean,
  factoryExists: (table: string) => boolean,
  version: keyof typeof GENERATED_HEADERS,
): DefinitionLine | undefined {
  // The framework fills keys, the tenant column and timestamps; the database fills defaults.
  if (isManagedColumn(column) || column.name === 'deleted_at' || 'default' in column)
    return undefined
  // `t.slug('slug').from('name')`: the ORM makes it from that column, unique (`smart-home-2`).
  // A value from the factory would only collide (#135).
  if (column.kind === 'slug' && column.slugFrom !== undefined) return undefined
  if (isHiddenColumn(column))
    return column.nullable
      ? undefined
      : {
          kind: 'note',
          text: `${column.name}: a secret; set it in your code or a state()`,
          required: true,
        }
  const references = column.references
  if (references !== undefined) {
    if (column.nullable) return undefined
    const parent = modelNameForTable(references.table)
    // 0.4 wrote one comment for both cases; it is still recognised (isUntouchedGenerated).
    if (version === 'v04' && (references.table === table.name || !factoryExists(references.table)))
      return {
        kind: 'note',
        text: `${column.name}: needs a ${references.table} row; pass one with .for(${camel(parent)}), or add database/factories/${fileStem(references.table)}.factory.ts`,
        required: true,
      }
    if (references.table === table.name)
      return {
        kind: 'note',
        text: `${column.name}: needs an existing ${references.table} row (the table points to itself); pass one with .for(${camel(parent)}, '${column.name}')`,
        required: true,
      }
    if (!factoryExists(references.table))
      return {
        kind: 'note',
        text: `${column.name}: needs a ${references.table} row; pass one with .for(${camel(parent)}), or add database/factories/${fileStem(references.table)}.factory.ts (node strut make:factory ${parent}) and run node strut migrate, which fills this in while the file is unchanged`,
        required: true,
      }
    return { kind: 'value', column: column.name, expression: `${parent}Factory` }
  }
  if (column.nullable && column.kind !== 'string' && column.kind !== 'text') return undefined
  const expression = valueFor(table, column, unique)
  return expression === undefined
    ? {
        kind: 'note',
        text: `${column.name}: no fake value for a ${column.kind} column; add one`,
        required: !column.nullable,
      }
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

/**
 * Tables whose `name` is a person's name. Elsewhere (categories, products, teams) a person's name
 * reads oddly in seeded data, so `name` gets two words instead (#135).
 */
const PERSON_TABLES: ReadonlySet<string> = new Set([
  'users',
  'people',
  'persons',
  'customers',
  'members',
  'contacts',
  'employees',
  'authors',
  'students',
  'teachers',
  'clients',
  'guests',
  'patients',
  'admins',
])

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
  else if (name === 'name')
    base = PERSON_TABLES.has(table.name)
      ? 'faker.name()'
      : length >= 40
        ? 'faker.words(2)'
        : 'faker.word()'
  else if (name.endsWith('_name')) base = 'faker.name()'
  // A sentence is at most ten words (well under 100 characters); shorter columns get one word.
  else base = length >= 100 ? 'faker.sentence()' : 'faker.word()'
  return unique ? `\`\${${base}} \${sequence}\`` : base
}
