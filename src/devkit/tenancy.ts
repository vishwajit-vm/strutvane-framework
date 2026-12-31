/**
 * Does the app have teams (tenancy), and which column holds each row's tenant? One reader of
 * `config/tenancy.ts` for the framework's generators and every add-on installer.
 *
 * **Why one shared reader (framework#151):** an add-on installer that writes a table needs this
 * answer, because in a teams app a table without the tenant column is refused by the ORM's tenant
 * guard at runtime. Before 0.6 each add-on parsed the file with its own regular expression, and
 * eight of them only knew `enabled: true`: the installer writes the file as JSON-style data
 * (`"enabled": true`), so they built non-tenant tables in teams apps and the add-ons failed at
 * runtime (`tenant_scope_missing`). Reading the file in one place keeps every installer in step
 * with the app, and with `node strut make:migration`.
 *
 * The file is read as **text**, never run: installers must not execute app code, and the file is
 * plain data on purpose (`node strut migrate` and `db:seed` read it too). So:
 *
 * - `enabled: true` turns teams on, with the key quoted or not (`"enabled": true`, `'enabled'`).
 *   Anything else, a missing file included, means off. A value computed in code
 *   (`enabled: env(...)`) can't be read as text and counts as off; `node strut migrate` still
 *   refuses a teams app's table without the tenant column, so a wrong guess is loud, never a leak.
 * - `column` names the tenant column, `tenant_id` when it names none (as `t.tenant()` does). A
 *   value that is not a plain lowercase identifier is ignored, so it can never reach generated
 *   code.
 * - Comments never count: the skeleton's own comment mentions `enabled: true` in prose.
 *
 * @module
 */

/** The tenant column `t.tenant()` uses when `config/tenancy.ts` names none. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

/** Where the app's tenancy switch lives, relative to the project root. */
export const TENANCY_CONFIG_FILE = 'config/tenancy.ts'

/**
 * The app's tenancy, as generators and installers need it: present only when teams are on.
 *
 * @example
 * const tenancy: AppTenancy = { column: 'tenant_id' }
 */
export interface AppTenancy {
  /** The tenant column every team table carries (`config/tenancy.ts` `column`). */
  readonly column: string
}

/**
 * The two file operations {@link readAppTenancy} needs. An installer's `ctx.fs` (`StagedFs`) has
 * them, so files the installer staged earlier in the same run are seen too.
 *
 * @example
 * const fs: TenancyReadFs = ctx.fs
 */
export interface TenancyReadFs {
  /** Whether the project-relative `path` exists. */
  exists(path: string): Promise<boolean>
  /** The text of the project-relative `path`. */
  read(path: string): Promise<string>
}

// The key may be quoted (JSON-style) or bare; `(?<![\w$])` keeps `isEnabled: true` from matching.
const ENABLED = /(?<![\w$])["'`]?enabled["'`]?\s*:\s*(true|false)\b/
const COLUMN = /(?<![\w$])["'`]?column["'`]?\s*:\s*(["'`])([a-z_][a-z0-9_]{0,62})\1/

/**
 * TypeScript source without its comments: block comments, and line comments that start a line or
 * follow whitespace (so a `//` inside a quoted URL is kept). Text readers use it so a comment that
 * mentions `enabled: true` or `{ global: true }` never counts as code.
 *
 * @example
 * withoutComments('a // note\nb') // 'a \nb'
 */
export function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

/**
 * The tenancy that the text of a `config/tenancy.ts` declares, or `undefined` when teams are off
 * (or the text can't say). Pure: use it when you already hold the file's text.
 *
 * @example
 * tenancyFromSource('export default { "enabled": true, "column": "team_id" }') // { column: 'team_id' }
 * tenancyFromSource('export default { enabled: false }') // undefined
 */
export function tenancyFromSource(source: string): AppTenancy | undefined {
  const code = withoutComments(source)
  if (ENABLED.exec(code)?.[1] !== 'true') return undefined
  return { column: COLUMN.exec(code)?.[2] ?? DEFAULT_TENANT_COLUMN }
}

/**
 * The app's tenancy, read from its `config/tenancy.ts`, or `undefined` when teams are off or the
 * file is missing.
 *
 * @example
 * const tenancy = await readAppTenancy(ctx.fs)
 * if (tenancy !== undefined) columns.push(`t.tenant('${tenancy.column}')`)
 */
export async function readAppTenancy(fs: TenancyReadFs): Promise<AppTenancy | undefined> {
  if (!(await fs.exists(TENANCY_CONFIG_FILE))) return undefined
  return tenancyFromSource(await fs.read(TENANCY_CONFIG_FILE))
}

/**
 * The tenancy an add-on installer should build for: an explicit answer wins (`--tenancy` /
 * `--no-tenancy`, the `tenancy` answer as a boolean), otherwise the app's `config/tenancy.ts`
 * ({@link readAppTenancy}). With `--tenancy` the column still comes from the file when it names
 * one, else `tenant_id`.
 *
 * Every add-on that writes a table should ask this rather than read the file itself, so all
 * installers agree with the app (framework#151).
 *
 * @example
 * const tenancy = await installTenancy(ctx)
 * await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy !== undefined, tenancy?.column))
 */
export async function installTenancy(context: {
  readonly fs: TenancyReadFs
  readonly answers: Readonly<Record<string, unknown>>
}): Promise<AppTenancy | undefined> {
  const answer = context.answers['tenancy']
  if (answer === false) return undefined
  const fromFile = await readAppTenancy(context.fs)
  if (answer === true) return fromFile ?? { column: await declaredColumn(context.fs) }
  return fromFile
}

/** The column `config/tenancy.ts` names even when teams are off, else `tenant_id`. */
async function declaredColumn(fs: TenancyReadFs): Promise<string> {
  if (!(await fs.exists(TENANCY_CONFIG_FILE))) return DEFAULT_TENANT_COLUMN
  const code = withoutComments(await fs.read(TENANCY_CONFIG_FILE))
  return COLUMN.exec(code)?.[2] ?? DEFAULT_TENANT_COLUMN
}
