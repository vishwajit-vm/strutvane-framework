/**
 * The `notifications` table: the migration `node strut notifications:table` writes (Laravel's
 * `make:notifications-table`), with the schema builder, so `migrate`, rollbacks and drift checks
 * treat it like any other table.
 *
 * With tenancy on (`config/tenancy.ts`), the table gets `t.tenant()`: every row belongs to one
 * tenant, and on PostgreSQL the migration also creates the RESTRICTIVE, forced row-level security
 * policy of ADR-0007.
 *
 * @module
 */

/**
 * What the migration is written for.
 *
 * @example
 * notificationsTableMigration({ table: 'notifications', tenantColumn: 'tenant_id' })
 */
export interface NotificationsTableOptions {
  readonly table: string
  /** The tenant column when tenancy is on, else `undefined`. */
  readonly tenantColumn: string | undefined
}

/**
 * The migration source.
 *
 * @example
 * writeFileSync(path, notificationsTableMigration({ table: 'notifications', tenantColumn: undefined }))
 */
export function notificationsTableMigration(options: NotificationsTableOptions): string {
  const { table, tenantColumn } = options
  const tenant =
    tenantColumn === undefined
      ? ''
      : `      t.tenant(${tenantColumn === 'tenant_id' ? '' : `'${tenantColumn}'`})\n`
  return `import { migration } from '@strutvane/framework/schema'

/**
 * The notifications of the database channel and the in-app bell. Ids are random UUIDs (never
 * guessable); data is plain JSON written by toDatabase(); times are epoch milliseconds.
 */
export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
      t.uuid('id').primary()
${tenant}      t.string('type', 128)
      t.string('notifiable_type', 64)
      t.string('notifiable_id', 64)
      t.text('data')
      t.bigInteger('read_at').nullable()
      t.bigInteger('created_at')
      t.index(['notifiable_type', 'notifiable_id', 'created_at'])
      t.index(['created_at'])
    })
  },
  down(schema) {
    schema.dropIfExists('${table}')
  },
})
`
}
