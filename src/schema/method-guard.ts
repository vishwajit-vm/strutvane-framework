/**
 * Precise errors for methods the migration builders don't have.
 *
 * Without this, a migration written from Laravel or Knex memory (`t.increments('id')`,
 * `t.string('x').notNullable()`, `t.email('email')`) failed with JavaScript's own words, "t.name is
 * not a function", and no file, line or fix (acceptance D-19, 2026-12-15). TypeScript already
 * refuses these calls in a `.ts` migration, but migrations are replayed without a type check (and
 * editors don't always show the error), so the runtime has to explain them too.
 *
 * {@link guardMethods} wraps the runtime builder (`schema`, the table's `t`, each column) in a
 * Proxy. Known members behave exactly as before; an unknown one is a function that throws a
 * {@link SchemaError} (`unknown_method`) naming the call, a translation for well-known Laravel and
 * Knex names, a "did you mean" for typos, and the list of real column types. The public types are
 * untouched: the Proxy has the target's own type, so unknown methods still fail to compile.
 *
 * @module
 */
import { closestMatch } from '../support/str.ts'
import { SchemaError } from './errors.ts'

/**
 * Which builder a call was made on: `schema` (the migration's `schema`), `table` (the `t` in
 * `schema.create('posts', (t) => …)`) or `column` (what `t.string('title')` returns).
 *
 * @example
 * const surface: BuilderSurface = 'column'
 */
export type BuilderSurface = 'schema' | 'table' | 'column'

/**
 * Every column type the table builder has, as shown in error messages. Kept in step with
 * `Blueprint` by a test, so a new column type can't be forgotten here.
 *
 * @example
 * COLUMN_TYPE_METHODS.includes('string') // true
 */
export const COLUMN_TYPE_METHODS: readonly string[] = Object.freeze([
  'id',
  'integer',
  'bigInteger',
  'string',
  'text',
  'mediumText',
  'longText',
  'slug',
  'uuid',
  'tenant',
  'decimal',
  'double',
  'boolean',
  'enum',
  'date',
  'timestamp',
  'json',
  'foreignId',
  'foreignUuid',
  'timestamps',
  'softDeletes',
])

/**
 * Members a guarded builder answers with `undefined` instead of a throwing function, because
 * JavaScript itself, test runners and inspectors probe for them on any object (`await x` reads
 * `then`; `JSON.stringify` reads `toJSON`). Turning those into functions would make a builder
 * look like a promise or change how it prints.
 */
const PROBED: ReadonlySet<string> = new Set([
  'then',
  'toJSON',
  'inspect',
  'asymmetricMatch',
  '$$typeof',
  'nodeType',
  '@@__IMMUTABLE_ITERABLE__@@',
  '@@__IMMUTABLE_RECORD__@@',
])

/** What a well-known foreign name means here: a fixed sentence, or one built from the call. */
type Translation = string | ((call: CallInfo) => string)

/** The unknown call being explained. */
interface CallInfo {
  /** The method name, for example `notNullable`. */
  readonly method: string
  /** The call's first argument, when it is a string (`t.email('email')` → `email`). */
  readonly firstString: string | undefined
  /** The arguments, printed (`'email', 100`). */
  readonly args: string
  /** The column the call was made on (column surface only), for example `title`. */
  readonly column: string | undefined
}

/** A column-type method used as `t.<name>()` where `name` is really the column's name. */
const asStringColumn = (call: CallInfo): string =>
  `There is no t.${call.method}() column type: a column's name is the first argument of its type. Use t.string('${call.firstString ?? call.method}')${call.method === 'password' ? ' (columns named password are secret automatically)' : ''}.`

const integerType = (call: CallInfo): string =>
  `There is no t.${call.method}(). Use t.integer('${call.firstString ?? 'name'}') (32-bit) or t.bigInteger('${call.firstString ?? 'name'}') (64-bit); integers are signed on every database.`

const asTimestamp = (call: CallInfo): string =>
  `There is no t.${call.method}(). Use t.timestamp('${call.firstString ?? 'name'}'), a point in time (stored with its time zone on PostgreSQL).`

/** Laravel / Knex / SQL names on the table builder (`t`), and what to write instead. */
const TABLE_TRANSLATIONS: Readonly<Record<string, Translation>> = {
  name: asStringColumn,
  email: asStringColumn,
  title: asStringColumn,
  password: asStringColumn,
  phone: asStringColumn,
  url: asStringColumn,
  slugFrom: "Use t.slug('slug').from('title').",
  increments: "Use t.id(): the auto-incrementing primary key (Laravel's $table->id()).",
  bigIncrements: 'Use t.id(): the auto-incrementing primary key is already a bigint.',
  smallIncrements: 'Use t.id() for the auto-incrementing primary key.',
  mediumIncrements: 'Use t.id() for the auto-incrementing primary key.',
  tinyIncrements: 'Use t.id() for the auto-incrementing primary key.',
  serial: 'Use t.id() for the auto-incrementing primary key.',
  bigserial: 'Use t.id() for the auto-incrementing primary key.',
  autoIncrement: 'Use t.id() for the auto-incrementing primary key.',
  primary:
    "Mark the key on its column instead: t.uuid('id').primary() or t.string('key').primary(). Composite primary keys aren't supported; use t.id() plus t.unique(['a', 'b']).",
  int: integerType,
  tinyInteger: integerType,
  smallInteger: integerType,
  mediumInteger: integerType,
  unsignedInteger: integerType,
  unsignedTinyInteger: integerType,
  unsignedSmallInteger: integerType,
  unsignedMediumInteger: integerType,
  bigint: (call) => `Use t.bigInteger('${call.firstString ?? 'name'}').`,
  unsignedBigInteger: (call) =>
    `Use t.foreignId('${call.firstString ?? 'name'}').constrained() for a reference to another table, or t.bigInteger('${call.firstString ?? 'name'}'); integers are signed on every database.`,
  float: (call) => `Use t.double('${call.firstString ?? 'name'}'), or t.decimal(…) for money.`,
  real: (call) => `Use t.double('${call.firstString ?? 'name'}').`,
  unsignedDecimal: (call) => `Use t.decimal('${call.firstString ?? 'name'}', 8, 2).`,
  bool: (call) => `Use t.boolean('${call.firstString ?? 'name'}').`,
  varchar: (call) => `Use t.string('${call.firstString ?? 'name'}', length).`,
  char: (call) => `Use t.string('${call.firstString ?? 'name'}', length).`,
  tinyText: (call) => `Use t.string('${call.firstString ?? 'name'}') or t.text(…).`,
  jsonb: (call) => `Use t.json('${call.firstString ?? 'name'}'): it is jsonb on PostgreSQL.`,
  dateTime: asTimestamp,
  dateTimeTz: asTimestamp,
  datetime: asTimestamp,
  timestampTz: asTimestamp,
  time: "There is no time-only column. Use t.timestamp(…) for a moment, or t.string('starts_at', 8) for a wall-clock time such as '09:30:00'.",
  timeTz: 'There is no time-only column. Use t.timestamp(…).',
  year: (call) => `Use t.integer('${call.firstString ?? 'year'}').`,
  nullableTimestamps: 'Use t.timestamps(): created_at and updated_at are already nullable.',
  timestampsTz: 'Use t.timestamps(): they are stored with their time zone on PostgreSQL.',
  softDeletesTz: 'Use t.softDeletes().',
  rememberToken: "Use t.string('remember_token', 100).nullable() (it is secret automatically).",
  ipAddress: (call) => `Use t.string('${call.firstString ?? 'ip_address'}', 45).`,
  macAddress: (call) => `Use t.string('${call.firstString ?? 'mac_address'}', 17).`,
  ulid: (call) =>
    `There is no ULID column. Use t.uuid('${call.firstString ?? 'id'}') (a UUIDv7 is time-ordered too) or t.string('${call.firstString ?? 'id'}', 26).`,
  set: (call) =>
    `There is no SET column. Use t.enum('${call.firstString ?? 'name'}', [...]) for one value, or t.json(…) for several.`,
  binary:
    'There is no binary column. Store files on a disk (Storage) and keep their path in t.string(…).',
  blob: 'There is no binary column. Store files on a disk (Storage) and keep their path in t.string(…).',
  morphs:
    "Polymorphic columns aren't supported yet. Add the two columns yourself: t.string('x_type') and t.bigInteger('x_id').",
  nullableMorphs:
    "Polymorphic columns aren't supported yet. Add t.string('x_type').nullable() and t.bigInteger('x_id').nullable().",
  uuidMorphs:
    "Polymorphic columns aren't supported yet. Add t.string('x_type') and t.uuid('x_id').",
  foreign: (call) =>
    `Declare the key on the column: t.foreignId('${call.firstString ?? 'user_id'}').constrained('users') (the table is guessed from the name when left out).`,
  foreignIdFor: "Use t.foreignId('user_id').constrained('users').",
  specificType:
    "Database-specific column types aren't supported: every column type works on SQLite, PostgreSQL, MySQL and MariaDB alike.",
  dropForeign: (call) =>
    `Use t.dropConstrainedForeignId('${call.firstString ?? 'user_id'}'): it drops the column with its key.`,
  dropPrimary: "Dropping a primary key isn't supported. Create a new table instead.",
  dropColumns: (call) => `Use t.dropColumn(${call.args}): it takes several names.`,
  renameIndex:
    'Indexes are renamed by dropping and adding them: t.dropIndex(old) then t.index(columns, new).',
  engine: "Table options aren't supported: every table uses the database's default engine.",
  charset: "Table options aren't supported: tables use utf8mb4 on MySQL and MariaDB.",
  collation: "Table options aren't supported.",
  temporary: "Temporary tables aren't supported in migrations.",
  comment: "Table comments aren't supported; comment a column instead: t.string('x').comment('…').",
  change:
    "Changing a column in place isn't supported. Add a new column, copy the data in a seeder, then drop the old one (or t.renameColumn(…)).",
  nullable: "nullable() belongs on a column: t.string('subtitle').nullable().",
}

/** Laravel / Knex names on a column (`t.string('x').…`), and what to write instead. */
const COLUMN_TRANSLATIONS: Readonly<Record<string, Translation>> = {
  notNullable:
    'Columns are required (NOT NULL) by default, so remove .notNullable(). Use .nullable() for optional ones.',
  notNull:
    'Columns are required (NOT NULL) by default, so remove .notNull(). Use .nullable() for optional ones.',
  required: 'Columns are required (NOT NULL) by default, so remove .required().',
  optional: 'Use .nullable() for an optional column.',
  defaultTo: (call) => `Use .default(${call.args}).`,
  unsigned:
    "There is no .unsigned(): integers are signed on every database. Remove it (a reference to another table is t.foreignId('x').constrained()).",
  references: (call) =>
    `Use t.foreignId('${call.column ?? 'user_id'}').constrained(${call.firstString !== undefined && call.firstString !== 'id' ? `'${call.firstString}'` : "'users'"}): .constrained(table, column = 'id') replaces .references(…).on(…).`,
  on: (call) => `Use .constrained('${call.firstString ?? 'users'}') on a t.foreignId(…) column.`,
  inTable: (call) =>
    `Use .constrained('${call.firstString ?? 'users'}') on a t.foreignId(…) column.`,
  onDelete: (call) => {
    const rule = (call.firstString ?? '').toLowerCase()
    if (rule === 'set null') return 'Use .nullOnDelete() (the column must be .nullable()).'
    if (rule === 'restrict' || rule === 'no action') return 'Use .restrictOnDelete().'
    return 'Use .cascadeOnDelete(), .nullOnDelete() or .restrictOnDelete() after .constrained().'
  },
  onUpdate:
    "ON UPDATE rules aren't supported: primary keys never change, so there is nothing to cascade.",
  cascadeOnUpdate:
    "ON UPDATE rules aren't supported: primary keys never change, so there is nothing to cascade.",
  useCurrent:
    'There are no database-side clock defaults. Use t.timestamps(): the framework fills created_at and updated_at on every write.',
  useCurrentOnUpdate:
    'There are no database-side clock defaults. Use t.timestamps(): the framework fills updated_at on every write.',
  defaultNow:
    'There are no database-side clock defaults. Use t.timestamps(): the framework fills created_at and updated_at on every write.',
  after: "Column order can't be chosen: new columns go at the end of the table.",
  first: "Column order can't be chosen: new columns go at the end of the table.",
  change:
    "Changing a column in place isn't supported. Add a new column, copy the data in a seeder, then drop the old one (or t.renameColumn(…)).",
  autoIncrement: 'Use t.id() for the auto-incrementing primary key.',
  increments: 'Use t.id() for the auto-incrementing primary key.',
  charset: "Column character sets aren't supported: text is utf8mb4 on MySQL and MariaDB.",
  collation: "Column collations aren't supported.",
  collate: "Column collations aren't supported.",
  primaryKey: 'Use .primary() (on t.uuid(…) or t.string(…)), or t.id() for an auto-increment key.',
  check: "CHECK constraints aren't supported. Validate the value in the model or the request.",
  checkIn: (call) => `Use t.enum('${call.column ?? 'name'}', [...]) for a fixed list of values.`,
  constrainedTo: "Use .constrained('table').",
}

/** `schema.<name>` from Laravel / Knex, and what to write instead. */
const SCHEMA_TRANSLATIONS: Readonly<Record<string, Translation>> = {
  createTable: (call) => `Use schema.create('${call.firstString ?? 'posts'}', (t) => { … }).`,
  createTableIfNotExists: (call) =>
    `Use if (!schema.hasTable('${call.firstString ?? 'posts'}')) schema.create('${call.firstString ?? 'posts'}', (t) => { … }).`,
  alterTable: (call) => `Use schema.table('${call.firstString ?? 'posts'}', (t) => { … }).`,
  alter: (call) => `Use schema.table('${call.firstString ?? 'posts'}', (t) => { … }).`,
  dropTable: (call) => `Use schema.drop('${call.firstString ?? 'posts'}').`,
  dropTableIfExists: (call) => `Use schema.dropIfExists('${call.firstString ?? 'posts'}').`,
  renameTable: (call) => `Use schema.rename(${call.args}).`,
  hasColumns: "Use schema.hasColumn('table', 'column') once per column.",
  raw: 'Migrations describe the schema with the builder only, so every database gets the same result. Raw SQL is not supported; data changes belong in a seeder.',
  statement:
    'Migrations describe the schema with the builder only, so every database gets the same result. Raw SQL is not supported; data changes belong in a seeder.',
  withSchema:
    "Database schemas (namespaces) aren't supported: tables live in the connection's default schema.",
  createSchema: "Database schemas (namespaces) aren't supported.",
  disableForeignKeyConstraints: 'Not needed: the migrator orders foreign keys itself.',
  enableForeignKeyConstraints: 'Not needed: the migrator orders foreign keys itself.',
}

const TRANSLATIONS: Readonly<Record<BuilderSurface, Readonly<Record<string, Translation>>>> = {
  schema: SCHEMA_TRANSLATIONS,
  table: TABLE_TRANSLATIONS,
  column: COLUMN_TRANSLATIONS,
}

/**
 * Options for {@link guardMethods}.
 *
 * @example
 * guardMethods(recorder, { surface: 'schema', label: 'schema', hide: ['seal'] })
 */
export interface GuardOptions {
  readonly surface: BuilderSurface
  /** How the receiver is written in messages: `schema`, `t`, `t.string('title')`. */
  readonly label: string
  /** The column the builder describes (column surface), used in suggestions. */
  readonly column?: string
  /** Members that exist for the framework but must look unknown to migrations. */
  readonly hide?: readonly string[]
}

/**
 * Wrap a builder so an unknown method throws a precise {@link SchemaError} (`unknown_method`)
 * instead of JavaScript's "x is not a function". Known methods run on the real object (so its
 * `#private` fields work) and a method returning the object itself returns the guarded one, so
 * chains stay guarded. The returned value has the target's own type: TypeScript still refuses
 * unknown methods at compile time.
 *
 * @example
 * const t = guardMethods(new Blueprint('posts'), { surface: 'table', label: 't' })
 * t.increments('id') // SchemaError unknown_method: "Use t.id() …"
 */
export function guardMethods<T extends object>(target: T, options: GuardOptions): T {
  const hidden = new Set(options.hide ?? [])
  const wrappers = new Map<string | symbol, unknown>()
  const guarded: T = new Proxy(target, {
    get(object, key): unknown {
      if (typeof key === 'symbol' || (key in object && !hidden.has(key))) {
        const value: unknown = Reflect.get(object, key, object)
        if (typeof value !== 'function') return value
        let wrapper = wrappers.get(key)
        if (wrapper === undefined) {
          const method = value as (...args: unknown[]) => unknown
          wrapper = (...args: unknown[]): unknown => {
            const result = Reflect.apply(method, object, args)
            return result === object ? guarded : result
          }
          wrappers.set(key, wrapper)
        }
        return wrapper
      }
      if (PROBED.has(key)) return undefined
      return (...args: unknown[]): never => {
        throw unknownMethodError(options, key, args, knownMethods(object, hidden))
      }
    },
  })
  return guarded
}

/** The public methods of an object (own and inherited, constructor and hidden ones left out). */
function knownMethods(object: object, hidden: ReadonlySet<string>): string[] {
  const names = new Set<string>()
  for (
    let proto: object | null = Object.getPrototypeOf(object) as object | null;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || hidden.has(name)) continue
      if (typeof Reflect.get(proto, name) === 'function') names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * The error for one unknown call. Exported for tests and for code paths that detect a mistake
 * without a Proxy.
 *
 * @example
 * unknownMethodError({ surface: 'column', label: "t.string('name')" }, 'notNullable', [], ['nullable'])
 */
export function unknownMethodError(
  options: GuardOptions,
  method: string,
  args: readonly unknown[],
  known: readonly string[],
): SchemaError {
  const first = args[0]
  const call: CallInfo = {
    method,
    firstString: typeof first === 'string' ? first : undefined,
    args: args.map(printArgument).join(', '),
    column: options.column,
  }
  const where = `${options.label}.${method}(${call.args})`
  const what =
    options.surface === 'schema'
      ? 'the schema builder'
      : options.surface === 'table'
        ? 'the table builder'
        : 'a column'
  const translation = Object.hasOwn(TRANSLATIONS[options.surface], method)
    ? TRANSLATIONS[options.surface][method]
    : undefined
  const typo = translation === undefined ? closestKnown(method, known) : undefined
  const suggestion =
    translation !== undefined
      ? typeof translation === 'string'
        ? translation
        : translation(call)
      : typo !== undefined
        ? `Did you mean ${options.label}.${typo}(…)?`
        : `${what[0]?.toUpperCase() ?? ''}${what.slice(1)} has no such method.`
  const list =
    options.surface === 'table'
      ? ` Column types: ${COLUMN_TYPE_METHODS.join(', ')}. Other table methods: ${known.filter((name) => !COLUMN_TYPE_METHODS.includes(name)).join(', ')}.`
      : ` Available: ${known.join(', ')}.`
  return new SchemaError(
    'unknown_method',
    `${where} doesn't exist on ${what}.`,
    `${suggestion}${list} Reference: https://github.com/vishwajit-vm/strutvane-framework/blob/main/docs/database.md#column-types-and-modifiers`,
  )
}

/** A known method that is a likely typo of `method` (case or a couple of letters off). */
function closestKnown(method: string, known: readonly string[]): string | undefined {
  const lower = method.toLowerCase()
  return known.find((name) => name.toLowerCase() === lower) ?? closestMatch(method, known)
}

/** One argument as it would be written in a migration (short, never a whole object). */
function printArgument(value: unknown): string {
  if (typeof value === 'string')
    return `'${value.length > 40 ? `${value.slice(0, 40)}…` : value}'`.replaceAll('\n', ' ')
  if (typeof value === 'number' || typeof value === 'boolean' || value === null)
    return String(value)
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return '[…]'
  if (typeof value === 'function') return '() => …'
  return '{…}'
}
