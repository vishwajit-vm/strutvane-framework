/**
 * The database cache store's tables, as the migration `node strut cache:table` writes (Laravel's
 * `make:cache-table`):
 *
 * - `cache`: `key` (the SHA-256 of scope and key, see `database-store.ts`), `scope` (empty for
 *   global entries, the SHA-256 of the tenant id otherwise; indexed for a tenant's flush), `value`
 *   (JSON, `MEDIUMTEXT` on MySQL/MariaDB so values up to 16 MiB fit; plain `TEXT` stops at 64 KiB
 *   there), `expiration` (epoch milliseconds, `NULL` = forever; indexed for pruning);
 * - `cache_locks`: `key`, `scope`, `owner_token` (compared byte for byte on MySQL/MariaDB: the
 *   schema builder gives `*_token` columns a binary collation) and `expiration`.
 *
 * Both are created `{ internal: true, global: true }`: internal, so they never get an automatic API
 * or screen; global, because one table serves every tenant and the cache partitions it itself (the
 * `scope` column and tenant-salted key digests). Without `global`, a multi-tenant app's ORM guard
 * would refuse the cache's SQL inside every tenant request (the table has no tenant column).
 *
 * @module
 */
import { DEFAULT_CACHE_TABLES } from './database-store.ts'

/**
 * The table names the migration creates.
 *
 * @example
 * const tables: CacheTables = { entries: 'cache', locks: 'cache_locks' }
 */
export interface CacheTables {
  readonly entries: string
  readonly locks: string
}

/**
 * The source of the cache tables migration.
 *
 * @example
 * writeFileSync('database/migrations/2026_11_29_000000_create_cache_tables.ts', cacheTablesMigration())
 */
export function cacheTablesMigration(tables: CacheTables = DEFAULT_CACHE_TABLES): string {
  return `import { migration } from '@strutvane/framework/schema'

/**
 * The database cache store's tables (node strut cache:table). Keys are SHA-256 digests, values are
 * JSON, times are epoch milliseconds. Internal (no automatic API or screen) and global (one table
 * for every tenant: the cache keeps tenants apart itself, by scope and key digest).
 */
export default migration({
  up(schema) {
    schema.create('${tables.entries}', (t) => {
      t.string('key', 64).primary()
      t.string('scope', 64).default('')
      t.mediumText('value')
      t.bigInteger('expiration').nullable()
      t.index(['scope'])
      t.index(['expiration'])
    }, { internal: true, global: true })
    schema.create('${tables.locks}', (t) => {
      t.string('key', 64).primary()
      t.string('scope', 64).default('')
      t.string('owner_token', 64)
      t.bigInteger('expiration')
      t.index(['scope'])
      t.index(['expiration'])
    }, { internal: true, global: true })
  },
  down(schema) {
    schema.dropIfExists('${tables.locks}')
    schema.dropIfExists('${tables.entries}')
  },
})
`
}
