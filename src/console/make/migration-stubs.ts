/**
 * `make:migration` naming and stubs, Laravel-style (blueprint §2.3): `create_posts_table`
 * creates a table (and always writes the model), `add_x_to_posts_table` alters one, anything else
 * gets a blank migration.
 *
 * @module
 */
import { modelNameForTable } from '../../core/inflection.ts'

/**
 * What a migration name tells us, Laravel-style. `make:migration` uses it to pick a stub:
 * `create_*_table` gets `schema.create`, anything mentioning `_to_*_table` / `_from_*_table` /
 * `_in_*_table` gets `schema.table`, and everything else gets an empty migration.
 *
 * @example
 * const intent: MigrationIntent = { kind: 'create', table: 'posts' }
 */
export type MigrationIntent =
  | { readonly kind: 'create'; readonly table: string }
  | { readonly kind: 'alter'; readonly table: string }
  | { readonly kind: 'blank' }

/**
 * Read the intent from a migration name such as `create_posts_table` or
 * `add_subtitle_to_posts_table`. The timestamp prefix and `.ts` suffix are optional.
 *
 * @example
 * inferMigrationIntent('create_posts_table') // { kind: 'create', table: 'posts' }
 * inferMigrationIntent('2026_01_03_000000_add_subtitle_to_posts_table.ts') // { kind: 'alter', table: 'posts' }
 */
export function inferMigrationIntent(name: string): MigrationIntent {
  const bare = name.replace(/\.ts$/, '').replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '')
  const created = /^create_([a-z0-9_]+?)_table$/.exec(bare)
  if (created?.[1] !== undefined) return { kind: 'create', table: created[1] }
  const altered = /_(?:to|from|in|on)_([a-z0-9_]+?)_table$/.exec(bare)
  if (altered?.[1] !== undefined) return { kind: 'alter', table: altered[1] }
  return { kind: 'blank' }
}

/**
 * The file name `make:migration` writes: a sortable timestamp prefix plus the snake-case name.
 * The timestamp is passed in (not read from the clock) so callers and tests stay deterministic.
 *
 * @example
 * migrationFileName('create_posts_table', new Date('2026-01-02T00:00:00Z')) // '2026_01_02_000000_create_posts_table.ts'
 */
export function migrationFileName(name: string, at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = `${at.getUTCFullYear()}_${pad(at.getUTCMonth() + 1)}_${pad(at.getUTCDate())}`
  const time = `${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`
  return `${date}_${time}_${name}.ts`
}

/**
 * What a create migration starts with in an app with teams (`config/tenancy.ts` enabled).
 *
 * @example
 * const options: MigrationStubOptions = { tenantColumn: 'tenant_id' }
 */
export interface MigrationStubOptions {
  /**
   * The app's tenant column, when teams are on: the table gets `t.tenant()` (acceptance B-01: a
   * team app's table without it is refused by tenancy, so its API could never work).
   */
  readonly tenantColumn?: string
  /**
   * Create data every team shares (`{ global: true }`) instead of a team table: no tenant column.
   * Only meaningful with {@link tenantColumn}.
   */
  readonly global?: boolean
}

/**
 * The starting content of a new migration file, chosen from its name. This is the Strutvane
 * version of Laravel's `create.stub` / `update.stub` / `blank.stub`. The file imports
 * `migration` from `@strutvane/framework/schema`, the only package import the replay sandbox
 * allows in a migration.
 *
 * In a teams app (`options.tenantColumn`) a create migration gets `t.tenant()`, with a comment
 * that says why and how to make shared data instead; `options.global` writes that shared form.
 *
 * @example
 * migrationStub('create_posts_table') // "…schema.create('posts', (t) => {\n      t.id()…"
 * migrationStub('create_projects_table', { tenantColumn: 'tenant_id' }) // "…t.id()\n      t.tenant()…"
 */
export function migrationStub(name: string, options: MigrationStubOptions = {}): string {
  const intent = inferMigrationIntent(name)
  const header =
    "import { migration } from '@strutvane/framework/schema'\n\nexport default migration({\n"
  if (intent.kind === 'create') {
    const column = options.tenantColumn
    if (column !== undefined && options.global === true)
      return `${header}  up(schema) {
    // Teams are on (config/tenancy.ts), and every team shares this table: { global: true } says
    // so, and it has no ${column} column. Use it only for data every team may see in full
    // (countries, plans). Rows that belong to one team need t.tenant() instead, without the flag.
    schema.create(
      '${intent.table}',
      (t) => {
        t.id()
        t.timestamps()
      },
      { global: true },
    )
  },
  down(schema) {
    schema.dropIfExists('${intent.table}')
  },
})
`
    const tenant =
      column === undefined ? '' : `      t.tenant(${column === 'tenant_id' ? '' : `'${column}'`})\n`
    const why =
      column === undefined
        ? ''
        : `    // Teams are on (config/tenancy.ts), so every row belongs to one team: t.tenant() adds the
    // ${column} column that the tenant scope (and PostgreSQL row-level security) uses, and
    // node strut migrate refuses a team app's table without it. For data every team shares
    // (countries, plans), remove t.tenant() and pass { global: true } as schema.create's third
    // argument (node strut make:migration create_${intent.table}_table --global writes that).
`
    return `${header}  up(schema) {
${why}    schema.create('${intent.table}', (t) => {
      t.id()
${tenant}      t.timestamps()
    })
  },
  down(schema) {
    schema.dropIfExists('${intent.table}')
  },
})
`
  }
  // The callbacks take no unused parameters, so the untouched file passes an app's strict
  // typecheck (noUnusedParameters); the comments show where they go (acceptance F-23 class).
  if (intent.kind === 'alter') {
    return `${header}  up(schema) {
    schema.table('${intent.table}', () => {
      // Add, rename or drop columns here: (t) => { t.string('subtitle').nullable() }
    })
  },
  down(schema) {
    schema.table('${intent.table}', () => {
      // Undo exactly what up() did, in reverse order: (t) => { t.dropColumn('subtitle') }
    })
  },
})
`
  }
  return `${header}  up() {
    // Change the schema here: up(schema) { schema.create('…', (t) => { … }) }
  },
  down() {
    // Undo exactly what up() did.
  },
})
`
}

/**
 * The model file `make:migration create_posts_table` writes next to the migration
 * (`app/models/post.ts`, decision #59). Columns come from the generated types, so the model only
 * lists what clients may mass-assign; it starts empty, which is the safe default (F-10). The
 * first `migrate` that sees the table fills an untouched stub from the migration's columns and
 * foreign keys (`runtime/model-generation.ts`, which keeps its own copy of this text: a test pins
 * the two together, so change both).
 *
 * @example
 * modelStub('posts') // "…export class Post extends Model('posts', { fillable: [] }) {}…"
 */
export function modelStub(table: string): string {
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
