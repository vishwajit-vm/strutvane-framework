/**
 * The `seeders` table: which seeders already ran in this database (blueprint §2.4 step 3).
 *
 * Why: in development `node strut migrate` runs the seeders that haven't run yet, once, so a new
 * table has sample rows without a second command, and a seeder never runs twice by accident (a
 * second run used to stop at the first unique value, acceptance SKEL-1). `db:seed` and
 * `migrate --seed` run seeders on purpose and record them too.
 *
 * The table is the framework's bookkeeping, like `migrations`: never an app table, never in the
 * schema drift report, never served by an API. `migrate:fresh` drops it with everything else, so
 * a fresh database is seeded again.
 *
 * @module
 */
import { SEEDERS_TABLE } from '../../migrations/runner.ts'
import type { Connection } from '../db/connection.ts'
import { sql } from '../sql/fragment.ts'

/**
 * Create the `seeders` table when it is missing (idempotent).
 *
 * @example
 * await ensureSeederLedger(connection)
 */
export async function ensureSeederLedger(connection: Connection): Promise<void> {
  await connection.run(
    sql`CREATE TABLE IF NOT EXISTS ${sql.id(SEEDERS_TABLE)} (${sql.id('seeder')} VARCHAR(191) NOT NULL PRIMARY KEY, ${sql.id('ran_at')} VARCHAR(40) NOT NULL)`,
  )
}

/**
 * The names of the seeders that already ran here (`PostSeeder`, …).
 *
 * @example
 * (await seedersThatRan(connection)).has('PostSeeder')
 */
export async function seedersThatRan(connection: Connection): Promise<ReadonlySet<string>> {
  const { rows } = await connection.run(
    sql`SELECT ${sql.id('seeder')} FROM ${sql.id(SEEDERS_TABLE)}`,
  )
  return new Set(rows.map((row) => String(row['seeder'])))
}

/**
 * Remember that `names` ran (names already recorded are left as they are). Call it inside the
 * seeding transaction, so a seeder that fails is never recorded.
 *
 * @example
 * await recordSeeders(connection, ['PostSeeder'], new Date())
 */
export async function recordSeeders(
  connection: Connection,
  names: readonly string[],
  at: Date,
): Promise<void> {
  const known = await seedersThatRan(connection)
  for (const name of new Set(names)) {
    if (known.has(name)) continue
    await connection.run(
      sql`INSERT INTO ${sql.id(SEEDERS_TABLE)} (${sql.id('seeder')}, ${sql.id('ran_at')}) VALUES (${name}, ${at.toISOString()})`,
    )
  }
}
