/**
 * A seeder that stopped on an ORM error: named, with the way out.
 *
 * Why: `node strut db:seed` runs every seeder again (as Laravel's does), so a seeder that writes
 * fixed values (a sample e-mail, a sequence of factory e-mails) hits a unique index on its second
 * run. The ORM error alone named the table but not the seeder, and the CLI printed it as an
 * "Unexpected error … report the bug" (acceptance SKEL-1). This error names the seeder, keeps the
 * ORM error as `cause` (its message is kept in this one), and carries a hint the CLI prints. A
 * seeder's own mistakes that are not ORM errors (a `TypeError` in its code) are left as they are:
 * their stack trace is what helps there.
 *
 * @module
 */
import { UniqueViolationError } from '../orm/constraint-errors.ts'
import { OrmError } from '../orm/errors.ts'

/** The factories that were running when an error was thrown, outermost first (#135). */
const factoryChains = new WeakMap<object, readonly string[]>()

/**
 * Record that `factory` (`PostFactory`) was running when `error` was thrown. Each factory around
 * it adds itself in front, so a seeder failure reads `PostSeeder → PostFactory → UserFactory`.
 * Returns `error`, to rethrow.
 *
 * @example
 * try { … } catch (error) { throw noteFactory(error, 'PostFactory') }
 */
export function noteFactory(error: unknown, factory: string): unknown {
  if (typeof error === 'object' && error !== null)
    factoryChains.set(error, [factory, ...(factoryChains.get(error) ?? [])])
  return error
}

/**
 * A seeder stopped on an ORM error (a duplicate unique value, a missing parent row, a field that
 * isn't fillable…). The seeding transaction it ran in is rolled back, so nothing it wrote is kept.
 *
 * @example
 * try { await runSeeders(databaseSeeder, options) } catch (error) { if (error instanceof SeederError) error.seeder } // 'UserSeeder'
 */
export class SeederError extends Error {
  override readonly name = 'SeederError'
  /** Stable code the CLI reports (`--json` `error.code`). */
  readonly code = 'seeder_failed'
  /** The seeder that stopped (`UserSeeder`). */
  readonly seeder: string
  /** How to fix it, in one or two sentences. */
  readonly hint: string
  /** The ORM error the seeder ran into. */
  override readonly cause: OrmError

  constructor(seeder: string, cause: OrmError) {
    const chain = factoryChains.get(cause) ?? []
    super(`${[seeder, ...chain].join(' → ')} stopped: ${cause.message}`)
    this.seeder = seeder
    this.cause = cause
    this.hint =
      cause instanceof UniqueViolationError
        ? `Seeders can run more than once (node strut db:seed runs them all again), and a factory can repeat a value. Make ${seeder} skip rows that are already there (look each one up first, for example with Model.query().where(...).exists()), or give every row its own value. node strut migrate:fresh --seed starts again from an empty database. Nothing this run wrote was kept.`
        : `Fix ${seeder} (often its factory, or a field the model does not allow), then run node strut db:seed again. Nothing this run wrote was kept.`
  }
}

/**
 * What a seeder's failure becomes: an ORM error is wrapped in a {@link SeederError} naming
 * `seeder`; a `SeederError` from a nested seeder (which already names the right one) and every
 * other error pass through unchanged.
 *
 * @example
 * try { await seeder.run(context) } catch (error) { throw seederFailure('UserSeeder', error) }
 */
export function seederFailure(seeder: string, error: unknown): unknown {
  if (error instanceof SeederError || !(error instanceof OrmError)) return error
  return new SeederError(seeder, error)
}
