/**
 * Running migration-first seeders (`node strut db:seed`, `migrate --seed`).
 *
 * - The whole run is **one transaction**: a seeder that fails leaves nothing half-seeded.
 * - With a tenant (`--tenant`), it runs inside `runWithTenant`, so the ORM's tenant scope fills
 *   and checks the tenant column and PostgreSQL row-level security applies (ADR-0007).
 * - Each seeder runs at most once per run, however often `call()` names it.
 * - Seeders without a name are named after their file (`post.seeder.ts` → `PostSeeder`).
 *
 * @module
 */
import type { Seeder } from '../../runtime/seeders.ts'
import type { Connection } from '../db/connection.ts'
import { useConnection } from '../db/manager.ts'
import { runWithTenant } from '../orm/tenancy.ts'
import { runWithoutTenant } from '../orm/tenant-scope.ts'
import { SeederError, seederFailure } from './errors.ts'
import { createFaker } from './faker.ts'
import type { SeedContext, SeederLike } from './seeder.ts'

/** Options for {@link runSeeders}. */
export interface RunSeedersOptions {
  readonly connection: Connection
  /** `APP_ENV`, passed to seeders as `env`. */
  readonly env: string | undefined
  /** Seed inside this tenant (`--tenant`). */
  readonly tenantId?: string
  /** Names for anonymous seeders, by identity (from their file names). */
  readonly names?: ReadonlyMap<SeederLike, string>
  /** Make fake data reproducible. */
  readonly seed?: number
  /** Seeders `call()` passes over (by name): the ones that already ran, for `migrate`. */
  readonly skip?: (name: string) => boolean
  /** Remember the seeders that ran, inside the run's transaction (the `seeders` table). */
  readonly record?: (names: readonly string[]) => Promise<void>
  /**
   * Told about each seeder that called `skip()`. Skipped seeders are left out of the names the
   * run resolves to and of `record`.
   */
  readonly onSkip?: (name: string, reason: string | undefined) => void
}

/** `post.seeder.ts` → `PostSeeder`, `invoice-line.seeder.ts` → `InvoiceLineSeeder`. */
export function seederNameForFile(file: string): string {
  const base = file.replace(/\.seeder\.ts$/, '')
  return `${base
    .split(/[-_.]/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')}Seeder`
}

/**
 * Run `root` (usually `DatabaseSeeder`) and every seeder it calls. Resolves to the names that
 * ran, in order.
 *
 * @example
 * const ran = await runSeeders(databaseSeeder, { connection, env: 'local' })
 */
export async function runSeeders(root: Seeder, options: RunSeedersOptions): Promise<string[]> {
  const ran: string[] = []
  const skipped = new Set<string>()
  const done = new Set<SeederLike>()
  /** The seeders running now, innermost last: `skip()` marks the innermost one. */
  const running: string[] = []
  const faker = createFaker(options.seed)
  const nameOf = (seeder: SeederLike): string =>
    (seeder as Seeder).anonymous === true
      ? (options.names?.get(seeder) ?? seeder.name)
      : seeder.name
  const context: SeedContext = {
    db: options.connection,
    env: options.env,
    tenantId: options.tenantId,
    faker,
    async call(seeders) {
      const list: readonly SeederLike[] = Array.isArray(seeders) ? seeders : [seeders as SeederLike]
      for (const seeder of list) {
        if (typeof seeder?.run !== 'function')
          throw new TypeError(
            'call() takes seeders (the default exports of database/seeders/*.seeder.ts).',
          )
        if (done.has(seeder)) continue
        done.add(seeder)
        if (seeder !== root && options.skip?.(nameOf(seeder)) === true) continue
        const name = nameOf(seeder)
        ran.push(name)
        running.push(name)
        try {
          await (seeder.run as (context: SeedContext) => Promise<void> | void)(context)
        } catch (error) {
          // An ORM error names the table, not the seeder: name it, with the way out (SKEL-1).
          throw seederFailure(name, error)
        } finally {
          running.pop()
        }
      }
    },
    skip(reason) {
      const name = running.at(-1)
      if (name === undefined || skipped.has(name)) return
      skipped.add(name)
      options.onSkip?.(name, reason)
    },
  }
  const seeded = (): string[] => ran.filter((name) => !skipped.has(name))
  useConnection(options.connection)
  const work = (): Promise<void> =>
    options.connection.transaction(async () => {
      await context.call(root)
      await options.record?.(seeded())
    })
  // Seeders without --tenant run with no tenant on purpose (they create the tenants, global data
  // and the first rows of every tenant), so their hand-written SQL may name tenant tables.
  if (options.tenantId === undefined) await runWithoutTenant('seeders', work)
  else await runWithTenant(options.tenantId, work)
  return seeded()
}

/** Thrown inside the dry run's transaction to roll it back. */
class DryRunDone extends Error {}

/**
 * The seeders `root` calls, in order, without running them: `root.run()` itself is executed,
 * with a `call()` that only writes the list down, inside a transaction that is always rolled
 * back, so its own database writes never land. Side effects outside the database (files, HTTP)
 * would still happen: keep `DatabaseSeeder` to `call([...])`, as the generated one is. This is how `migrate` learns the order the app keeps in
 * `database.seeder.ts` (parents before children) without parsing it.
 *
 * @example
 * await seedersCalledBy(databaseSeeder, { connection, env: 'local' }) // [UserSeeder, PostSeeder]
 */
export async function seedersCalledBy(
  root: Seeder,
  options: RunSeedersOptions,
): Promise<SeederLike[]> {
  const listed: SeederLike[] = []
  const context: SeedContext = {
    db: options.connection,
    env: options.env,
    tenantId: options.tenantId,
    faker: createFaker(options.seed),
    async call(seeders) {
      const list: readonly SeederLike[] = Array.isArray(seeders) ? seeders : [seeders as SeederLike]
      for (const seeder of list) if (!listed.includes(seeder)) listed.push(seeder)
    },
    // Only the call list is read here; nothing runs, so there is nothing to skip.
    skip() {},
  }
  useConnection(options.connection)
  try {
    await options.connection.transaction(async () => {
      const run: unknown = Reflect.get(root, 'run')
      if (typeof run === 'function') await Reflect.apply(run, root, [context])
      throw new DryRunDone()
    })
  } catch (error) {
    if (!(error instanceof DryRunDone)) throw error
  }
  return listed
}

/**
 * `true` when a seeder's `run()` has no statements, only comments: what `make:seeder` writes
 * before the developer fills it in. `migrate` skips such a seeder (and doesn't record it), so it
 * still runs once it has content. Read from the function's own source text; a seeder whose
 * source can't be read that way counts as not empty.
 *
 * @example
 * isEmptySeeder(blankSeeder) // true while its run() holds only comments
 */
export function isEmptySeeder(seeder: SeederLike): boolean {
  const run = (seeder as { readonly run?: unknown }).run
  if (typeof run !== 'function') return false
  const source = Function.prototype.toString.call(run)
  const open = source.indexOf('(')
  if (open === -1) return false
  let depth = 0
  let close = -1
  for (let index = open; index < source.length; index++) {
    const char = source[index]
    if (char === '(') depth++
    else if (char === ')' && --depth === 0) {
      close = index
      break
    }
  }
  const start = close === -1 ? -1 : source.indexOf('{', close)
  const end = source.lastIndexOf('}')
  // An arrow function with an expression body (`() => x`) has no braces after its parameters.
  if (
    start === -1 ||
    end <= start ||
    source
      .slice(close + 1, start)
      .replace(/=>/, '')
      .trim() !== ''
  )
    return false
  const body = source
    .slice(start + 1, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  return body.trim() === ''
}

/** What {@link seedPending} did. */
export interface PendingSeedResult {
  /** Seeders that ran (and were recorded), in order. */
  readonly ran: readonly string[]
  /** Seeders that failed: their transaction was rolled back and they were not recorded. */
  readonly failed: readonly { readonly name: string; readonly error: unknown }[]
  /** Seeders skipped because their `run()` is still empty. */
  readonly empty: readonly string[]
  /** Seeders that called `skip()` (not recorded, so they are offered again next time). */
  readonly skipped: readonly { readonly name: string; readonly reason: string | undefined }[]
}

/**
 * Run, once, the seeders `root` calls that haven't run in this database yet (`already`) and
 * aren't empty, each in its own transaction, recording each one with `record` inside it. A
 * seeder that fails is rolled back alone, reported, and tried again next time; the others go on.
 *
 * @example
 * await seedPending(databaseSeeder, { connection, env: 'local' }, ran, (names) => recordSeeders(connection, names, now))
 */
export async function seedPending(
  root: Seeder,
  options: RunSeedersOptions,
  already: ReadonlySet<string>,
  record: (names: readonly string[]) => Promise<void>,
): Promise<PendingSeedResult> {
  const nameOf = (seeder: SeederLike): string =>
    (seeder as Seeder).anonymous === true
      ? (options.names?.get(seeder) ?? seeder.name)
      : seeder.name
  const done = new Set(already)
  const ran: string[] = []
  const failed: { name: string; error: unknown }[] = []
  const empty: string[] = []
  const skipped: { name: string; reason: string | undefined }[] = []
  let listed: SeederLike[]
  try {
    listed = await seedersCalledBy(root, options)
  } catch (error) {
    // The root's own run() threw while its call list was read (for example a lookup of rows a
    // child seeder creates): nothing ran, and migrate reports it instead of failing.
    return { ran, failed: [{ name: nameOf(root), error }], empty, skipped }
  }
  for (const seeder of listed) {
    const name = nameOf(seeder)
    if (done.has(name)) continue
    if (isEmptySeeder(seeder)) {
      empty.push(name)
      continue
    }
    try {
      const names = await runSeeders(seeder as Seeder, {
        ...options,
        skip: (nested) => done.has(nested),
        record,
        onSkip: (skippedName, reason) => skipped.push({ name: skippedName, reason }),
      })
      for (const each of names) done.add(each)
      ran.push(...names)
    } catch (error) {
      // migrate's warning names the seeder already; keep the ORM's own message after it.
      failed.push({
        name,
        error: error instanceof SeederError && error.seeder === name ? error.cause : error,
      })
    }
  }
  return { ran, failed, empty, skipped }
}
