/**
 * The application cache commands (`CacheToken`; not the bootstrap caches, which `optimize:clear`
 * removes):
 *
 * | Command | What it does |
 * |---|---|
 * | `cache:clear [--store=] [--tags=a,b] [--tenant=<id>]` | flush a store, a tenant's entries, or some tags |
 * | `cache:forget <key> [--store=] [--tenant=<id>]` | remove one key |
 * | `cache:table [--force]` | write the migration for the database store's tables |
 * | `cache:prune-stale [--store=]` | delete expired entries and locks (file and database stores) |
 *
 * `cache:clear` empties a whole store (or a tenant's part), which resets rate-limit counters and
 * cached values, so outside local and testing environments it needs `--force --i-understand` (the
 * CLI's production guard). A `memory` store lives inside each running process: the command says
 * so instead of pretending to clear it. Commands run outside any tenant, so they address global
 * entries unless `--tenant` names one.
 *
 * @module
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPrunableStore } from '../../../cache/contract.ts'
import { CacheError } from '../../../cache/errors.ts'
import type { CacheRepository } from '../../../cache/repository.ts'
import { type CacheService, CacheToken } from '../../../cache/service.ts'
import { cacheTablesMigration } from '../../../cache/tables.ts'
import type { Application } from '../../../foundation/application.ts'
import type { AnyCommand } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import { migrationFileName } from '../../make/migration-stubs.ts'
import {
  type AppCommandDeps,
  appRoot,
  BOOT_FLAGS,
  commandError,
  defineAppCommand,
  withBootedApp,
} from './support.ts'

const STORE_FLAG = {
  store: {
    type: 'string',
    valueName: '<name>',
    description: 'The store (default: config/cache.ts default)',
  },
} as const

const TENANT_FLAG = {
  tenant: {
    type: 'string',
    valueName: '<id>',
    description: "Only this tenant's entries",
  },
} as const

const TAGS_FLAG = {
  tags: {
    type: 'string',
    valueName: '<a,b>',
    description: 'Only items stored under these tags',
  },
} as const

function cachesOf(app: Application): CacheService {
  return app.make(CacheToken)
}

/** The store the flags name, addressing global entries or one tenant's. */
function target(
  caches: CacheService,
  store: string | undefined,
  tenant: string | undefined,
): { readonly name: string; readonly repository: CacheRepository } {
  const name = store ?? caches.defaultStore
  const repository = caches.store(name)
  return {
    name,
    repository: tenant === undefined ? repository.global() : repository.forTenant(tenant),
  }
}

/** A cache usage error (a bad tenant id, an unsupported flush) as a CLI failure with its hint. */
async function friendly<TResult>(work: () => Promise<TResult>): Promise<TResult> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof CacheError)
      throw commandError(
        error.code,
        error.message.replace(` ${error.hint}`, ''),
        error.hint,
        EXIT.USAGE,
      )
    throw error
  }
}

function memoryNote(name: string): string {
  return `The "${name}" store lives inside each running process; restart the app to empty it there.`
}

function tagList(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined
  const tags = raw
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
  if (tags.length === 0)
    throw commandError(
      'cache_tag_invalid',
      '--tags needs at least one tag.',
      'For example --tags=posts,users',
      EXIT.USAGE,
    )
  return tags
}

/**
 * The cache commands.
 *
 * @example
 * cacheStoreCommands(DEFAULT_APP_DEPS)
 */
export function cacheStoreCommands(deps: AppCommandDeps): readonly AnyCommand[] {
  return [
    defineAppCommand({
      name: 'cache:clear',
      description: 'Flush the application cache',
      details:
        'Unless APP_ENV is local, test, testing or development this needs --force --i-understand: it resets rate limits too. --tags flushes only items stored under those tags; --tenant only that tenant.',
      requiresProject: false,
      flags: { ...BOOT_FLAGS, ...STORE_FLAG, ...TENANT_FLAG, ...TAGS_FLAG },
      examples: [
        'node strut cache:clear',
        'node strut cache:clear --store=file',
        'node strut cache:clear --tags=posts,users',
        'node strut cache:clear --tenant=0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b',
      ],
      async run(ctx) {
        const tags = tagList(ctx.flags.tags)
        const tenant = ctx.flags.tenant
        ctx.guardDestructive()
        const name = await withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const chosen = target(cachesOf(app), ctx.flags.store, tenant)
            if (tags === undefined) await chosen.repository.flush()
            else await chosen.repository.tags(tags).flush()
            return chosen.name
          }),
        )
        const what =
          tags === undefined ? 'Application cache cleared' : `Tags ${tags.join(', ')} flushed`
        const whose = tenant === undefined ? '' : ` for tenant ${tenant}`
        ctx.out.success(`${what} (the "${name}" store${whose}).`)
        if (name === 'memory') ctx.out.info(memoryNote(name))
        if (tags !== undefined && tenant === undefined)
          ctx.out.info(
            "Tags are per tenant: this flushed the app-wide tags. Add --tenant=<id> for a tenant's.",
          )
        return {
          data: {
            store: name,
            cleared: true,
            ...(tags === undefined ? {} : { tags }),
            ...(tenant === undefined ? {} : { tenant }),
          },
        }
      },
    }),
    defineAppCommand({
      name: 'cache:forget',
      description: 'Remove one key from the application cache',
      requiresProject: false,
      args: { key: { required: true, description: 'The cache key' } },
      flags: { ...BOOT_FLAGS, ...STORE_FLAG, ...TENANT_FLAG },
      examples: [
        'node strut cache:forget stats',
        'node strut cache:forget stats --store=file',
        'node strut cache:forget dashboard --tenant=acme',
      ],
      async run(ctx) {
        const { key } = ctx.args
        const result = await withBootedApp(ctx, deps, (app) =>
          friendly(async () => {
            const chosen = target(cachesOf(app), ctx.flags.store, ctx.flags.tenant)
            return { name: chosen.name, removed: await chosen.repository.forget(key) }
          }),
        )
        if (result.removed) ctx.out.success(`Removed "${key}" from the "${result.name}" store.`)
        else ctx.out.line(`  "${key}" was not in the "${result.name}" store.`)
        return { data: { store: result.name, key, removed: result.removed } }
      },
    }),
    defineAppCommand({
      name: 'cache:table',
      description: 'Create the migration for the database cache tables',
      details:
        'Writes database/migrations/<timestamp>_create_cache_tables.ts (the cache and cache_locks tables); run migrate next, then use a store with driver "database".',
      requiresProject: false,
      flags: { force: { type: 'boolean', description: 'Write it even if one exists' } },
      examples: ['node strut cache:table && node strut migrate'],
      run(ctx) {
        const folder = join(appRoot(ctx), 'database', 'migrations')
        const existing = existsSync(folder)
          ? readdirSync(folder).find((file) => file.endsWith('_create_cache_tables.ts'))
          : undefined
        if (existing !== undefined && ctx.flags.force !== true)
          throw commandError(
            'migration_exists',
            `database/migrations/${existing} already creates the cache tables.`,
            'Run node strut migrate, or pass --force to write another one.',
            EXIT.CONFLICT,
          )
        mkdirSync(folder, { recursive: true })
        const name = migrationFileName('create_cache_tables', new Date())
        writeFileSync(join(folder, name), cacheTablesMigration(), { flag: 'wx' })
        ctx.out.success(`Created database/migrations/${name}.`)
        ctx.out.info('Run node strut migrate, then use a store with driver "database".')
        return { data: { file: `database/migrations/${name}` } }
      },
    }),
    defineAppCommand({
      name: 'cache:prune-stale',
      description: 'Delete expired cache entries and locks',
      details:
        'The file and database stores keep expired entries until they are read or pruned; schedule this daily. Memory stores are pruned in place; Redis expires keys itself.',
      requiresProject: false,
      flags: { ...BOOT_FLAGS, ...STORE_FLAG },
      examples: ['node strut cache:prune-stale', 'node strut cache:prune-stale --store=database'],
      async run(ctx) {
        const result = await withBootedApp(ctx, deps, async (app) => {
          const caches = cachesOf(app)
          const name = ctx.flags.store ?? caches.defaultStore
          const store = caches.store(name).unscopedStore
          if (!isPrunableStore(store)) return { name, removed: undefined }
          return { name, removed: await store.pruneStale() }
        })
        if (result.removed === undefined) {
          ctx.out.info(`The "${result.name}" store expires entries by itself; nothing to prune.`)
          return { data: { store: result.name, pruned: 0, supported: false } }
        }
        ctx.out.success(`Pruned ${result.removed} expired entries from the "${result.name}" store.`)
        return { data: { store: result.name, pruned: result.removed, supported: true } }
      },
    }),
  ]
}
