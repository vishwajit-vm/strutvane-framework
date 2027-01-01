/**
 * `make:migration` for migration-first apps (blueprint §2.3, CONSISTENCY #34, #35, #59, #104):
 *
 * - `create_posts_table` → `database/migrations/<timestamp>_create_posts_table.ts` (Schema builder)
 *   **and** the model `app/models/post.ts` (`Model('posts', { fillable: [] })`), unless it exists;
 * - `add_subtitle_to_posts_table` → an alter migration; anything else → a blank one;
 * - `--seeder` adds `database/seeders/post.seeder.ts` **and** its factory
 *   `database/factories/post.factory.ts`, and registers the seeder in `database.seeder.ts`
 *   between the `// strut:seeders:start` and `// strut:seeders:end` markers (#104);
 * - `--factory` adds only the factory.
 *
 * Existing model, seeder and factory files are never overwritten. In `database.seeder.ts` only
 * the marked `call([...])` list and the matching import are touched; everything outside the
 * markers belongs to the developer. A file without the markers is left alone and the exact lines
 * to add are returned.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { modelNameForTable, pascalCase, singularize } from '../../core/inflection.ts'
import { defineGenerator, type GeneratedFile, type Generator } from '../../devkit/index.ts'
import { withoutComments } from '../../support/source-text.ts'
import {
  inferMigrationIntent,
  migrationFileName,
  migrationStub,
  modelStub,
} from './migration-stubs.ts'

/** The seeder `node strut db:seed` runs. */
export const DATABASE_SEEDER_FILE = 'database/seeders/database.seeder.ts'
/** Marks the start of the CLI-maintained `call([...])` list. */
export const SEEDERS_START = '// strut:seeders:start'
/** Marks its end. */
export const SEEDERS_END = '// strut:seeders:end'

const V2_MIGRATION = /^\d{4}_\d{2}_\d{2}_\d{6}_[a-z0-9_]+\.ts$/

/**
 * Is this project migration-first? (The same rule as the framework's `isMigrationFirst`: a
 * Laravel-named `.ts` migration, a generated `.strutvane/schema.json`, or no v1
 * `strutvane.config.ts`.)
 *
 * @example
 * isMigrationFirstProject('/srv/app') // true
 */
export function isMigrationFirstProject(root: string): boolean {
  const dir = join(root, 'database', 'migrations')
  if (existsSync(dir) && readdirSync(dir).some((file) => V2_MIGRATION.test(file))) return true
  if (existsSync(join(root, '.strutvane', 'schema.json'))) return true
  return !existsSync(join(root, 'strutvane.config.ts'))
}

/** The empty database seeder, with the markers. */
export function databaseSeederStub(): string {
  return `import { defineSeeder } from '@strutvane/framework/database'

/**
 * Seeds the database (\`node strut db:seed\`). \`node strut make:migration … --seeder\` adds each
 * new seeder to the list between the markers, after the seeders of the tables it depends on.
 * Everything outside the markers is yours.
 */
export default defineSeeder({
  async run({ call }) {
    ${SEEDERS_START}
    await call([])
    ${SEEDERS_END}
  },
})
`
}

/**
 * A model's seeder (it uses the model's factory, #35). With `options.tenant` (a team table in a
 * teams app) it seeds only inside a team, and skips with the command to run otherwise
 * (acceptance B-04: the generated seeder of a team table failed on every migrate, because
 * migrate seeds with no team active and tenancy refuses team rows without one).
 *
 * @example
 * seederStub('projects', 10, { tenant: true }) // "…if (tenantId === undefined) return skip(…)…"
 */
export function seederStub(
  table: string,
  count = 10,
  options: { readonly tenant?: boolean } = {},
): string {
  const model = modelNameForTable(table)
  const file = singularize(table).replace(/_/g, '-')
  const seeder = `${pascalCase(singularize(table))}Seeder`
  const imports = `import { defineSeeder } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${file}.ts'
import ${model}Factory from '../factories/${file}.factory.ts'
`
  if (options.tenant === true)
    return `${imports}
/**
 * Seeds the \`${table}\` table of one team. Its rows belong to a team (t.tenant()), and
 * \`node strut migrate\` seeds with no team active, so there it only says how to run it (as a
 * skipped seeder, never as an error). Seed a team on purpose with
 * \`node strut db:seed --class ${seeder} --tenant <team id>\`: the rows get that team's id. A team
 * that already has rows is left as it is.
 */
export default defineSeeder({
  async run({ tenantId, skip }) {
    if (tenantId === undefined)
      return skip(
        '${table} rows belong to a team: run node strut db:seed --class ${seeder} --tenant <team id>',
      )
    if (await ${model}.query().exists()) return skip('${table} already has rows in this team')
    await ${model}Factory.count(${count}).create()
  },
})
`
  return `${imports}
/**
 * Seeds the \`${table}\` table. In development \`node strut migrate\` runs it once (the
 * \`seeders\` table remembers it); \`node strut db:seed\` runs it again on purpose. A table that
 * already has rows is left as it is (reported as skipped), so a second run never trips a unique
 * column.
 */
export default defineSeeder({
  async run({ skip }) {
    if (await ${model}.query().exists()) return skip('${table} already has rows')
    await ${model}Factory.count(${count}).create()
  },
})
`
}

/** A seeder not tied to a model (`make:seeder DemoData`). */
export function blankSeederStub(name: string): string {
  return `import { defineSeeder } from '@strutvane/framework/database'

/** ${name}: run it with \`node strut db:seed --class ${name}Seeder\`, or call it from database.seeder.ts. */
export default defineSeeder({
  async run() {
    // Create rows here, for example with a factory: await PostFactory.count(10).create()
  },
})
`
}

/**
 * The starting rules a v2 class policy can have (`make:policy --template`). `tenant-admin` has
 * no class-policy form yet: in migration-first apps the tenant scope lives in the ORM. `team` is
 * what `default` means in a teams app (acceptance B-03): the rules use the team roles, because
 * the platform admin never reaches team rows.
 */
export type ClassPolicyTemplate = 'default' | 'owner' | 'readonly' | 'team'

/**
 * The model a policy is for, when the caller knows it better than the table name does: the class
 * and file come from the model's name (`ProductTag`, `product-tag`), and `tableDerived` says the
 * table could not be read from the model file, so the policy's comment flags it as a guess.
 *
 * @example
 * const names: PolicyModelNames = { model: 'ProductTag', file: 'product-tag' }
 */
export interface PolicyModelNames {
  readonly model: string
  readonly file: string
  readonly tableDerived?: boolean
}

/**
 * A model's policy (`app/policies/post.policy.ts`, found by name), as a class with Laravel's
 * methods. Deny by default: a missing method refuses.
 *
 * - `default`: admins may do everything (as the admin-only fallback it replaces); other signed-in
 *   users may list and view, nothing else until you add it.
 * - `readonly`: signed-in users, admins included, may list and view; nobody writes through the API.
 * - `owner`: admins may do everything; everyone else sees and changes only rows whose integer
 *   `owner_id` is their own id.
 *
 * Every template pairs `view` with `viewScope`, the same rule as list conditions: the CRUD API
 * ANDs `viewScope` into its list queries and refuses to boot when a `view` that reads the record
 * has none, so the comment in the generated file is what the API really does.
 *
 * @example
 * policyStub('invoices', 'owner') // export default class InvoicePolicy { … }
 */
export function policyStub(
  table: string,
  template: ClassPolicyTemplate = 'default',
  names?: PolicyModelNames,
  options: { readonly tenantColumn?: string } = {},
): string {
  const model = names?.model ?? modelNameForTable(table)
  const file = names?.file ?? singularize(table).replace(/_/g, '-')
  const variable = model.charAt(0).toLowerCase() + model.slice(1)
  // Acceptance H-05: `make:policy ProductTag` said `product_tags` for the table `product_tag`.
  // The caller reads the real table from the model; when it can't, say where the name came from.
  const tableName = names?.tableDerived
    ? `${table}\` (a guess from the model name: check it against the table in app/models/${file}.ts)`
    : `${table}\``
  if (template === 'team') {
    const column = options.tenantColumn ?? 'tenant_id'
    return `import { type AuthUser, currentTeam, hasTeamRole } from '@strutvane/framework'
import type { ${model} } from '../models/${file}.ts'

/**
 * Who may do what with \`${tableName} in a teams app. While this file exists it decides alone:
 * without it, ${model} serves admins only (or follows the role map of config/auth.ts with
 * generatedResources: 'role-map' there).
 *
 * Rows are already limited to the current team by the tenant scope (t.tenant() in the migration).
 * These rules check the row's ${column} against the current team as well, so they stay safe if
 * the table ever loses its tenant column or the scope is bypassed (a row without one is refused):
 * - every member of the current team may list, view and create;
 * - only the team's owners may update and delete. To let members change the rows they created,
 *   add an integer owner_id column and allow update/delete when ${variable}.owner_id === Number(user.id).
 * The platform admin (outside every team) never reaches team rows, so there is no admin rule.
 *
 * Deny by default: a missing method refuses. view() and viewScope() say the same thing (the CRUD
 * API lists only rows that pass both), so change them together.
 */
export default class ${model}Policy {
  viewAny(user: AuthUser | null): boolean {
    return currentTeam(user) !== undefined
  }

  view(user: AuthUser | null, ${variable}: ${model}): boolean {
    return inCurrentTeam(user, ${variable})
  }

  viewScope(user: AuthUser | null): false | { column: string; equals: string }[] {
    const team = currentTeam(user)
    return team === undefined ? false : [{ column: '${column}', equals: team }]
  }

  create(user: AuthUser | null): boolean {
    return currentTeam(user) !== undefined
  }

  update(user: AuthUser | null, ${variable}: ${model}): boolean {
    return inCurrentTeam(user, ${variable}) && hasTeamRole(user, 'owner')
  }

  delete(user: AuthUser | null, ${variable}: ${model}): boolean {
    return inCurrentTeam(user, ${variable}) && hasTeamRole(user, 'owner')
  }
}

/** The row belongs to the team the user acts in (false outside a team, or without ${column}). */
function inCurrentTeam(user: AuthUser | null, row: object): boolean {
  const team = currentTeam(user)
  return team !== undefined && Reflect.get(row, '${column}') === team
}
`
  }
  if (template === 'owner')
    return `import { type AuthUser, hasAdminRole } from '@strutvane/framework'
import type { ${model} } from '../models/${file}.ts'

/**
 * Who may do what with \`${tableName}: admins everything, everyone else only their own rows. A row is
 * someone's when its integer \`owner_id\` column holds their user id. Set it in server code, never
 * from the request: for example in your controller's prepareForStore, return
 * { ...values, owner_id: Number(ctx.requireUser().id) }.
 *
 * What the CRUD API does with this policy (deny by default: a missing method refuses):
 * - lists run viewScope() in the database, and check view() on every row as well, so a list
 *   shows exactly the rows view() allows. Change the two together;
 * - after a create or an update the row is read again in the same transaction and must still
 *   pass view() (and update(), after an update). Handing a row to someone else is refused (403)
 *   and rolled back.
 */
export default class ${model}Policy {
  before(user: AuthUser | null): boolean | undefined {
    return hasAdminRole(user) ? true : undefined
  }

  viewAny(user: AuthUser | null): boolean {
    return user !== null
  }

  view(user: AuthUser | null, ${variable}: ${model}): boolean {
    return user !== null && ${variable}.owner_id === Number(user.id)
  }

  viewScope(user: AuthUser | null): false | { column: string; equals: number }[] {
    return user !== null && [{ column: 'owner_id', equals: Number(user.id) }]
  }

  create(user: AuthUser | null): boolean {
    return user !== null
  }

  update(user: AuthUser | null, ${variable}: ${model}): boolean {
    return this.view(user, ${variable})
  }

  delete(user: AuthUser | null, ${variable}: ${model}): boolean {
    return this.view(user, ${variable})
  }
}
`
  // `default` keeps what the admin-only fallback gave admins (acceptance F-09: admins lost create,
  // update and delete the moment the file appeared); `readonly` is read-only for everyone.
  const readonly = template === 'readonly'
  const imports = readonly
    ? "import type { AuthUser } from '@strutvane/framework'"
    : "import { type AuthUser, hasAdminRole } from '@strutvane/framework'"
  const who = readonly
    ? ` * Read-only for everyone, admins included: signed-in users may list and view, and nobody may
 * create, update or delete through the API (rows come from seeders or your own server code).`
    : ` * Admins may do everything; other signed-in users may list and view. Strutvane denies by
 * default: a method that is missing (create, update, delete) refuses everyone else. Add them as
 * your rules become clear. While this file exists it decides alone: without it, ${model} serves
 * admins only (or follows the role map of config/auth.ts with generatedResources: 'role-map'
 * there, admins always).`
  const before = readonly
    ? ''
    : `  before(user: AuthUser | null): boolean | undefined {
    return hasAdminRole(user) ? true : undefined
  }

`
  return `${imports}
import type { ${model} } from '../models/${file}.ts'

/**
 * Who may do what with \`${tableName}.
${who}
 *
 * view() decides for one row and viewScope() says the same as list conditions the database runs
 * (true: every row, false: none, or [{ column, equals }]): the CRUD API lists only rows that pass
 * both, so change them together. Only their own rows, for example (an integer owner_id column):
 *   view: ${variable}.owner_id === Number(user.id)
 *   viewScope: [{ column: 'owner_id', equals: Number(user.id) }]
 */
export default class ${model}Policy {
${before}  viewAny(user: AuthUser | null): boolean {
    return user !== null
  }

  view(user: AuthUser | null, _${variable}: ${model}): boolean {
    return user !== null
  }

  viewScope(user: AuthUser | null): boolean {
    return user !== null
  }
}
`
}

/**
 * A model's factory (#89). It type-checks as written (an app's strict tsconfig refuses an unused
 * `({ faker, sequence })`, acceptance F-23), and `node strut migrate` fills it in from the
 * migration while it is still exactly this text, the way it fills the model (acceptance G-11:
 * the seeder of a new table failed on its first run because its factory was empty). A test pins
 * it to `pristineFactoryStub` in the runtime, which the console may not import.
 */
export function factoryStub(table: string): string {
  const model = modelNameForTable(table)
  const file = singularize(table).replace(/_/g, '-')
  return `import { defineFactory } from '@strutvane/framework/database'
import { ${model} } from '../../app/models/${file}.ts'

/**
 * Fake \`${table}\` rows for seeders and tests. \`node strut migrate\` fills this in from the
 * migration's columns while the file is unchanged; after that it is yours. Values come from
 * \`({ faker, sequence }) => ({ title: faker.sentence() })\`.
 */
export default defineFactory(${model}, () => ({}))
`
}

/** The outcome of {@link registerSeederV2}. */
export type SeederRegistrationV2 =
  | { readonly status: 'registered' | 'unchanged'; readonly content: string }
  | { readonly status: 'unrecognised'; readonly manual: readonly string[] }

/**
 * Add `seeder` (imported from `importPath`) to the marked `call([...])` list of a database
 * seeder, appending it (new tables come after the ones they reference). Idempotent; keeps the
 * file's line endings.
 *
 * @example
 * registerSeederV2(databaseSeederStub(), 'PostSeeder', './post.seeder.ts').status // 'registered'
 */
export function registerSeederV2(
  content: string,
  seeder: string,
  importPath: string,
): SeederRegistrationV2 {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const text = content.replace(/\r\n/g, '\n')
  const importLine = `import ${seeder} from '${importPath}'`
  const start = text.indexOf(SEEDERS_START)
  const end = text.indexOf(SEEDERS_END)
  const block =
    start >= 0 && end > start ? text.slice(start + SEEDERS_START.length, end) : undefined
  const call = block === undefined ? null : /await call\(\[([^\]]*)\]\)/.exec(block)
  if (block === undefined || call === null || call[1] === undefined)
    return {
      status: 'unrecognised',
      manual: [
        importLine,
        `await call([… , ${seeder}])  (inside ${SEEDERS_START} … ${SEEDERS_END})`,
      ],
    }
  const names = call[1]
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  const hasImport = new RegExp(`^import ${seeder} from `, 'm').test(text)
  if (names.includes(seeder) && hasImport) return { status: 'unchanged', content }
  const nextBlock = block.replace(
    call[0],
    `await call([${[...new Set([...names, seeder])].join(', ')}])`,
  )
  let next = `${text.slice(0, start + SEEDERS_START.length)}${nextBlock}${text.slice(end)}`
  if (!hasImport) {
    const imports = [...next.matchAll(/^import .+$/gm)]
    const last = imports.at(-1)
    next =
      last === undefined
        ? `${importLine}\n${next}`
        : `${next.slice(0, (last.index ?? 0) + last[0].length)}\n${importLine}${next.slice((last.index ?? 0) + last[0].length)}`
  }
  return { status: 'registered', content: next.replace(/\n/g, eol) }
}

/** `schema.create('t')`, `schema.drop('t')`, `schema.dropIfExists('t')`, `schema.rename('a', 'b')`. */
const SCHEMA_STEP =
  /schema\s*\.\s*(create|drop|dropIfExists|rename)\s*\(\s*(['"`])([a-z0-9_]+)\2(?:\s*,\s*(['"`])([a-z0-9_]+)\4)?/g

/**
 * The `up()` part of a migration's source, without comments: from `up(` to `down(` (or the end
 * when `down` comes first or is missing). Rough, but it is only a guard for generators: the real
 * check is the replay `migrate` runs.
 */
function upSection(source: string): string {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const up = text.search(/\bup\s*\(/)
  if (up === -1) return text
  const down = text.slice(up).search(/\bdown\s*\(/)
  return down === -1 ? text.slice(up) : text.slice(up, up + down)
}

/**
 * The migration file (`database/migrations/<name>.ts`) whose `up()` creates `table` as the
 * migrations stand now: the files are read in order and their `schema.create`, `drop`,
 * `dropIfExists` and `rename` steps followed, so a table that a later migration dropped or renamed
 * away doesn't count (recreating it is fine). A file named `…_create_<table>_table.ts` whose
 * `up()` names no table counts as creating it. A second create migration for an existing table
 * makes every later `migrate` and `migrate:status` fail ("The table … already exists",
 * acceptance J-02), so generators never write one.
 *
 * @example
 * existingCreateMigration('/srv/app', 'posts') // 'database/migrations/2026_12_12_101500_create_posts_table.ts'
 */
export function existingCreateMigration(root: string, table: string): string | undefined {
  const dir = join(root, 'database', 'migrations')
  if (!existsSync(dir)) return undefined
  const creator = new Map<string, string>()
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue
    const path = join(dir, file)
    if (!statSync(path).isFile()) continue
    const relative = `database/migrations/${file}`
    const steps = [...upSection(readFileSync(path, 'utf8')).matchAll(SCHEMA_STEP)]
    const named = /_create_([a-z0-9_]+?)_table\.ts$/.exec(file)?.[1]
    if (steps.length === 0 && named !== undefined) creator.set(named, relative)
    for (const [, step, , name, , to] of steps) {
      if (name === undefined) continue
      if (step === 'create') creator.set(name, relative)
      else if (step === 'rename') {
        const from = creator.get(name)
        creator.delete(name)
        if (to !== undefined && from !== undefined) creator.set(to, from)
      } else creator.delete(name)
    }
  }
  return creator.get(table)
}

/**
 * Does the migration that creates `table` give it a tenant column (`t.tenant(…)`) without marking
 * it `{ global: true }`? Read as text, like {@link existingCreateMigration}: it only picks a
 * generated seeder's or policy's starting form, and `node strut migrate` checks the real schema.
 *
 * @example
 * isTeamTable('/srv/crm', 'projects') // true when create_projects_table says t.tenant()
 */
export function isTeamTable(root: string, table: string): boolean {
  const migration = existingCreateMigration(root, table)
  if (migration === undefined) return false
  // Comments don't count: the generated team migration's comment mentions { global: true }.
  const source = withoutComments(
    upSection(readFileSync(join(root, ...migration.split('/')), 'utf8')),
  )
  return /\bt\s*\.\s*tenant\s*\(/.test(source) && !/\bglobal\s*:\s*true\b/.test(source)
}

/** What {@link migrationFirstFiles} produces. */
export interface MigrationFirstPlan {
  /**
   * For `create_<table>_table`: the migration that already creates the table. The new migration
   * is then left out of {@link files} (callers refuse or say so); the model, factory and seeder
   * are planned as usual.
   */
  readonly existingMigration?: string
  readonly files: readonly GeneratedFile[]
  /** Files that already existed and were kept as they are. */
  readonly kept: readonly string[]
  /** Lines to add by hand when `database.seeder.ts` has no markers. */
  readonly manual: readonly string[]
  readonly table: string | undefined
}

/** `YYYY_MM_DD_HHMMSS_` at the start of a migration file name. */
const MIGRATION_TIME_PREFIX = /^(\d{4}_\d{2}_\d{2}_\d{6})_/

/** At most this many seconds are tried past the clock (far more than any burst of commands). */
const MAX_MIGRATION_TIME_BUMPS = 3_600

/**
 * The time to name a new migration with: `at`, or the first following second that no existing
 * migration uses (framework#200). Two `make:migration` calls in the same second used to get the
 * same prefix, so their order then came from the names alone: `create_orders_table` before
 * `create_customers_table` ran the table with the foreign key before its target.
 *
 * @example
 * freeMigrationTime('/srv/app', new Date('2027-01-01T11:03:14Z')) // 11:03:15 when 110314 is taken
 */
export function freeMigrationTime(root: string, at: Date): Date {
  const dir = join(root, 'database', 'migrations')
  if (!existsSync(dir)) return at
  const taken = new Set<string>()
  for (const file of readdirSync(dir)) {
    const prefix = MIGRATION_TIME_PREFIX.exec(file)?.[1]
    if (prefix !== undefined) taken.add(prefix)
  }
  let candidate = at
  for (let bump = 0; bump < MAX_MIGRATION_TIME_BUMPS; bump += 1) {
    const prefix = MIGRATION_TIME_PREFIX.exec(migrationFileName('x', candidate))?.[1]
    if (prefix === undefined || !taken.has(prefix)) return candidate
    candidate = new Date(candidate.getTime() + 1_000)
  }
  return candidate
}

/**
 * The files `make:migration <name>` writes in a migration-first project.
 *
 * @example
 * migrationFirstFiles('/srv/app', 'create_posts_table', new Date(), { seeder: true, factory: false, read })
 */
export function migrationFirstFiles(
  root: string,
  name: string,
  at: Date,
  options: {
    readonly seeder: boolean
    readonly factory: boolean
    readonly read: (path: string) => string | undefined
    /** The app's tenant column when teams are on (`appTenancy(root)?.column`). */
    readonly tenantColumn?: string
    /** `--global`: a create migration for data every team shares. */
    readonly global?: boolean
  },
): MigrationFirstPlan {
  const intent = inferMigrationIntent(name)
  const table = intent.kind === 'blank' ? undefined : intent.table
  const existingMigration =
    intent.kind === 'create' ? existingCreateMigration(root, intent.table) : undefined
  const stubOptions = {
    ...(options.tenantColumn === undefined ? {} : { tenantColumn: options.tenantColumn }),
    ...(options.global === true ? { global: true } : {}),
  }
  const files: GeneratedFile[] =
    existingMigration === undefined
      ? [
          {
            path: `database/migrations/${migrationFileName(name, freeMigrationTime(root, at))}`,
            content: migrationStub(name, stubOptions),
          },
        ]
      : []
  // The seeder of a team table seeds inside a team (B-04): a new table is one unless --global;
  // an existing one is one when its create migration says t.tenant().
  const teamTable =
    options.tenantColumn !== undefined &&
    table !== undefined &&
    (intent.kind === 'create' && existingMigration === undefined
      ? options.global !== true
      : isTeamTable(root, table))
  const kept: string[] = []
  const manual: string[] = []
  const addIfMissing = (path: string, content: string): void => {
    if (existsSync(join(root, path))) kept.push(path)
    else files.push({ path, content })
  }
  if (table !== undefined) {
    const file = singularize(table).replace(/_/g, '-')
    if (intent.kind === 'create') addIfMissing(`app/models/${file}.ts`, modelStub(table))
    if (options.seeder || options.factory)
      addIfMissing(`database/factories/${file}.factory.ts`, factoryStub(table))
    if (options.seeder) {
      addIfMissing(
        `database/seeders/${file}.seeder.ts`,
        seederStub(table, 10, { tenant: teamTable }),
      )
      const seeder = `${pascalCase(singularize(table))}Seeder`
      const current = options.read(DATABASE_SEEDER_FILE) ?? databaseSeederStub()
      const result = registerSeederV2(current, seeder, `./${file}.seeder.ts`)
      if (result.status === 'registered')
        files.push({ path: DATABASE_SEEDER_FILE, content: result.content, overwrite: true })
      if (result.status === 'unrecognised') manual.push(...result.manual)
    }
  }
  return {
    files,
    kept,
    manual,
    table,
    ...(existingMigration === undefined ? {} : { existingMigration }),
  }
}

/** Input of {@link migrationFirstGenerator}: the planned new files. */
export interface MigrationFirstInput {
  readonly files: readonly { readonly path: string; readonly content: string }[]
}

/** Writes the files {@link migrationFirstFiles} planned (never overwriting an existing one). */
export const migrationFirstGenerator: Generator<MigrationFirstInput> = defineGenerator({
  name: 'migration-first',
  inputs: z.object({
    files: z.array(
      z.object({
        path: z.string().regex(/^(?:database|app|tests\/feature)\/[a-z0-9_./-]+\.ts$/),
        content: z.string(),
      }),
    ),
  }) as z.ZodType<MigrationFirstInput>,
  files: (input) => input.files,
})
