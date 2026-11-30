/**
 * `config/notifications.ts`: optional. Without it every default below applies, so an app needs no
 * file to send notifications. The config is checked at boot: a typo stops `node strut serve` with
 * a `BootError` naming the key, instead of failing on the first notification.
 *
 * ```ts
 * export default defineConfig(() => ({
 *   table: 'notifications',
 *   after_commit: false,
 *   database: { max_bytes: 16_384 },
 *   prune: { days: 90 },
 *   bell: { user_type: 'users', per_page: 20, max_per_page: 100, count_cap: 1000 },
 * }))
 * ```
 *
 * @module
 */
import { type Token, token } from '../core/container.ts'
import { BootError } from '../foundation/boot-error.ts'

/**
 * The shape of `config/notifications.ts` (every key optional).
 *
 * @example
 * const config: NotificationsConfig = { after_commit: true, prune: { days: 30 } }
 */
export interface NotificationsConfig {
  /** The table of the `database` channel (default `notifications`). */
  readonly table?: string
  /** Send every notification only after the surrounding transaction commits (default `false`). */
  readonly after_commit?: boolean
  readonly database?: {
    /** The largest stored `data` in bytes of JSON (default 16,384; at most 1 MiB). */
    readonly max_bytes?: number
  }
  readonly prune?: {
    /** `notifications:prune` deletes notifications older than this (default 90). */
    readonly days?: number
  }
  readonly bell?: {
    /** The notifiable type of signed-in users that have no `notificationKey()` (default `users`). */
    readonly user_type?: string
    /** The default page size of the bell's list (default 20). */
    readonly per_page?: number
    /** The largest page size a client may ask for (default 100). */
    readonly max_per_page?: number
    /** The unread count stops here and says `capped` (default 1,000). */
    readonly count_cap?: number
  }
}

/**
 * The checked config with every default filled in.
 *
 * @example
 * resolveNotificationsConfig(undefined).bell.perPage // 20
 */
export interface ResolvedNotificationsConfig {
  readonly table: string
  readonly afterCommit: boolean
  readonly maxBytes: number
  readonly pruneDays: number
  readonly bell: {
    readonly userType: string
    readonly perPage: number
    readonly maxPerPage: number
    readonly countCap: number
  }
}

const TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const USER_TYPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/**
 * Check `config/notifications.ts` (or `undefined`: every default).
 *
 * @example
 * const config = resolveNotificationsConfig({ after_commit: true })
 */
export function resolveNotificationsConfig(raw: unknown): ResolvedNotificationsConfig {
  const root = section(raw, 'notifications')
  const database = section(root['database'], 'notifications.database')
  const prune = section(root['prune'], 'notifications.prune')
  const bell = section(root['bell'], 'notifications.bell')
  const table = text(root['table'], 'notifications.table', 'notifications', TABLE)
  const userType = text(bell['user_type'], 'notifications.bell.user_type', 'users', USER_TYPE)
  const afterCommit = root['after_commit'] ?? false
  if (typeof afterCommit !== 'boolean') throw invalid('notifications.after_commit', 'true or false')
  const perPage = whole(bell['per_page'], 'notifications.bell.per_page', 20, 1, 100)
  const maxPerPage = whole(bell['max_per_page'], 'notifications.bell.max_per_page', 100, 1, 500)
  if (perPage > maxPerPage)
    throw invalid('notifications.bell.per_page', `at most bell.max_per_page (${maxPerPage})`)
  return Object.freeze({
    table,
    afterCommit,
    maxBytes: whole(
      database['max_bytes'],
      'notifications.database.max_bytes',
      16_384,
      256,
      1_048_576,
    ),
    pruneDays: whole(prune['days'], 'notifications.prune.days', 90, 1, 36_500),
    bell: Object.freeze({
      userType,
      perPage,
      maxPerPage,
      countCap: whole(bell['count_cap'], 'notifications.bell.count_cap', 1000, 1, 100_000),
    }),
  })
}

function section(value: unknown, key: string): Readonly<Record<string, unknown>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid(key, 'an object')
  return value as Readonly<Record<string, unknown>>
}

function text(value: unknown, key: string, fallback: string, pattern: RegExp): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !pattern.test(value))
    throw invalid(key, `a name matching ${pattern.source}`)
  return value
}

function whole(value: unknown, key: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw invalid(key, `a whole number from ${min} to ${max}`)
  return value
}

function invalid(key: string, expected: string): BootError {
  return new BootError(
    'invalid_notifications_config',
    `config/notifications.ts: ${key} must be ${expected}.`,
    `Fix ${key} in config/notifications.ts, or remove it to use the default.`,
  )
}

/**
 * The container token for the checked notifications config (bound at boot).
 *
 * @example
 * app.make(NotificationsConfigToken).bell.perPage // 20
 */
export const NotificationsConfigToken: Token<ResolvedNotificationsConfig> =
  token<ResolvedNotificationsConfig>('strutvane.notifications.config')
