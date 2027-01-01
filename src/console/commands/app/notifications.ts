/**
 * The notification commands:
 *
 * | Command | Does |
 * |---|---|
 * | `notifications:table [--force]` | write the migration for the `notifications` table (with `t.tenant()` when tenancy is on) |
 * | `notifications:prune [--days=90] [--read]` | delete old notifications (only read ones with `--read`) |
 *
 * Both boot the app: the table name comes from `config/notifications.ts` and the tenancy switch
 * from `config/tenancy.ts`, so the migration matches what the app's store will query.
 *
 * @module
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClockToken } from '../../../core/tokens.ts'
import { tenantColumn } from '../../../database/orm/tenant-scope.ts'
import { NotificationsConfigToken } from '../../../notifications/config.ts'
import { NotificationManagerToken } from '../../../notifications/manager.ts'
import { notificationsTableMigration } from '../../../notifications/tables.ts'
import type { AnyCommand } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import { migrationFileName } from '../../make/migration-stubs.ts'
import {
  type AppCommandDeps,
  appRoot,
  BOOT_FLAGS,
  commandError,
  defineAppCommand,
  plural,
  withBootedApp,
} from './support.ts'

const DAY_MS = 86_400_000

/**
 * The notification commands.
 *
 * @example
 * notificationCommands(DEFAULT_APP_DEPS)
 */
export function notificationCommands(deps: AppCommandDeps): readonly AnyCommand[] {
  return [
    defineAppCommand({
      name: 'notifications:table',
      description: 'Create the migration for the notifications table',
      details:
        'Writes database/migrations/<timestamp>_create_notifications_table.ts (tenant-scoped when config/tenancy.ts enables tenancy); run migrate next.',
      requiresProject: false,
      flags: {
        ...BOOT_FLAGS,
        force: { type: 'boolean', description: 'Write it even if one exists' },
      },
      examples: ['node strut notifications:table && node strut migrate'],
      async run(ctx) {
        const root = appRoot(ctx)
        const folder = join(root, 'database', 'migrations')
        const existing = existsSync(folder)
          ? readdirSync(folder).find((file) => file.endsWith('_create_notifications_table.ts'))
          : undefined
        if (existing !== undefined && ctx.flags.force !== true)
          throw commandError(
            'migration_exists',
            `database/migrations/${existing} already creates the notifications table.`,
            'Run node strut migrate, or pass --force to write another one.',
            EXIT.CONFLICT,
          )
        const settings = await withBootedApp(ctx, deps, (app) => ({
          table: app.make(NotificationsConfigToken).table,
          tenantColumn: tenantColumn(),
        }))
        mkdirSync(folder, { recursive: true })
        // --force within the same second: the next free timestamp (a migration is never replaced).
        let at = Date.now()
        let name = migrationFileName('create_notifications_table', new Date(at))
        while (existsSync(join(folder, name))) {
          at += 1000
          name = migrationFileName('create_notifications_table', new Date(at))
        }
        writeFileSync(join(folder, name), notificationsTableMigration(settings), { flag: 'wx' })
        ctx.out.success(`Created database/migrations/${name}.`)
        if (settings.tenantColumn !== undefined)
          ctx.out.info(
            `Tenancy is on: every notification belongs to a tenant (${settings.tenantColumn}), with row-level security on PostgreSQL.`,
          )
        ctx.out.info('Run node strut migrate to create the table.')
        return {
          data: {
            file: `database/migrations/${name}`,
            table: settings.table,
            tenant: settings.tenantColumn ?? null,
          },
        }
      },
    }),
    defineAppCommand({
      name: 'notifications:prune',
      description: 'Delete old notifications',
      details:
        'Deletes notifications created more than --days ago (config/notifications.ts prune.days, default 90); --read keeps unread ones. With tenancy on it prunes every tenant (an audited bypass). On PostgreSQL, row-level security binds the app role (the tables FORCE it, so the owner too), and the command is refused with tenant_bypass_blocked_by_rls instead of deleting nothing; there, call store.prune() inside runWithTenant once per tenant.',
      requiresProject: false,
      flags: {
        ...BOOT_FLAGS,
        days: { type: 'string', valueName: '<n>', description: 'Age in days (default 90)' },
        read: { type: 'boolean', description: 'Only delete notifications that were read' },
      },
      examples: [
        'node strut notifications:prune',
        'node strut notifications:prune --days=30 --read',
      ],
      async run(ctx) {
        const days = ctx.flags.days
        if (days !== undefined && (!/^\d{1,5}$/.test(days) || Number(days) < 1))
          throw commandError(
            'invalid_flag',
            `--days must be a whole number of at least 1; got "${days}".`,
            'Pass --days=30.',
            EXIT.USAGE,
          )
        const result = await withBootedApp(ctx, deps, async (app) => {
          const age =
            days === undefined ? app.make(NotificationsConfigToken).pruneDays : Number(days)
          const before = app.make(ClockToken).now() - age * DAY_MS
          const deleted = await app
            .make(NotificationManagerToken)
            .store.prune({ before, readOnly: ctx.flags.read === true })
          return { deleted, days: age }
        })
        ctx.out.success(
          `Deleted ${plural(result.deleted, 'notification')} older than ${plural(result.days, 'day')}${ctx.flags.read === true ? ' (read ones only)' : ''}.`,
        )
        return {
          data: { deleted: result.deleted, days: result.days, readOnly: ctx.flags.read === true },
        }
      },
    }),
  ]
}
