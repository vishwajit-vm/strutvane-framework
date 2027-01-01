/**
 * The `database` channel's store: the `notifications` table (Laravel's `DatabaseNotification`),
 * read and written by the channel, the bell API and `notifications:prune`.
 *
 * **Every statement is pinned to its owner.** Reads and writes take the owner's key
 * (`{ type, id }`) and always add `notifiable_type = ? AND notifiable_id = ?`; there is no method
 * that reads "a notification by id" without an owner, so no caller can forget it.
 *
 * **Tenancy (ADR-0007).** This module is one of the framework's scoped compile paths: with tenancy
 * on, every statement it writes also pins `tenant_id = <the active tenant>` (inserts stamp it), is
 * marked as checked for the ORM's statement guard, and runs with the tenant so PostgreSQL's
 * row-level security (the migration's `t.tenant()`) is the second layer. No active tenant: the
 * ORM's `TenantRequiredError` (fail closed). Pruning across tenants is the one audited bypass.
 *
 * **Exact matching on MySQL and MariaDB.** Their default collations fold case, so `ABC` would match
 * `abc`: the key columns are compared again as bytes there.
 *
 * Times are epoch milliseconds (`BIGINT`, the app clock), so every engine sorts and compares them
 * alike; the bell's keyset pagination orders by `(created_at, id)`.
 *
 * @module
 */
import type { Clock } from '../core/clock.ts'
import type { Connection } from '../database/db/connection.ts'
import { TenantRequiredError } from '../database/orm/errors.ts'
import { currentTenant } from '../database/orm/tenancy.ts'
import { markScoped, unsafeRaw } from '../database/orm/tenant-scope.ts'
import { type SqlFragment, sql } from '../database/sql/fragment.ts'
import { isMysqlFamily } from '../database/sql/grammar.ts'
import { type CursorPosition, decodeCursor, encodeCursor, NOTIFICATION_ID } from './cursor.ts'
import { type NotificationData, parseNotificationData } from './data.ts'
import type { NotifiableKey } from './notifiable.ts'

/**
 * One stored notification.
 *
 * @example
 * stored.readAt === null // unread
 */
export interface StoredNotification {
  readonly id: string
  readonly type: string
  readonly notifiable: NotifiableKey
  readonly data: NotificationData
  /** Epoch ms, or `null` while unread. */
  readonly readAt: number | null
  /** Epoch ms. */
  readonly createdAt: number
}

/**
 * Which notifications a list returns.
 *
 * @example
 * const status: ReadStatus = 'unread'
 */
export type ReadStatus = 'all' | 'unread' | 'read'

/**
 * One page of a list, newest first.
 *
 * @example
 * const next = page.nextCursor // undefined on the last page
 */
export interface NotificationPage {
  readonly items: readonly StoredNotification[]
  readonly nextCursor: string | undefined
}

/**
 * A new row (the channel writes it).
 *
 * @example
 * await store.insert({ id, type: 'invoice-paid', notifiable: { type: 'users', id: '42' }, json: '{}' })
 */
export interface NewNotification {
  readonly id: string
  readonly type: string
  readonly notifiable: NotifiableKey
  /** The checked JSON text of the data. */
  readonly json: string
}

/**
 * The notifications store (`NotificationManager.store`).
 *
 * @example
 * const page = await store.list(owner, { status: 'unread', limit: 20 })
 */
export interface NotificationStore {
  /** Insert a row; an existing id (a retried delivery) is left as it is: `false`. */
  insert(record: NewNotification): Promise<boolean>
  /** A page of the owner's notifications. An unreadable cursor is `invalid_cursor` (`CursorError`). */
  list(
    owner: NotifiableKey,
    options: { readonly status: ReadStatus; readonly limit: number; readonly cursor?: string },
  ): Promise<NotificationPage>
  /** One of the owner's notifications (`undefined` for anyone else's, or a malformed id). */
  find(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined>
  /** The owner's unread count, counted up to `cap` (`capped: true` when there are more). */
  countUnread(
    owner: NotifiableKey,
    cap: number,
  ): Promise<{ readonly count: number; readonly capped: boolean }>
  /** Mark one read (kept as it was if already read); the row, or `undefined` if not the owner's. */
  markRead(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined>
  /** Mark one unread again. */
  markUnread(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined>
  /** Mark every unread one read; returns how many changed. */
  markAllRead(owner: NotifiableKey): Promise<number>
  /** Delete one; `true` if it was the owner's and existed. */
  delete(owner: NotifiableKey, id: string): Promise<boolean>
  /** Delete notifications created before `before` (epoch ms), only read ones with `readOnly`. */
  prune(options: { readonly before: number; readonly readOnly?: boolean }): Promise<number>
}

/**
 * A cursor that is not one the store wrote.
 *
 * @example
 * if (error instanceof NotificationCursorError) // 422 invalid_cursor
 */
export class NotificationCursorError extends Error {
  constructor() {
    super('The page cursor is invalid.')
    this.name = 'NotificationCursorError'
  }
}

/**
 * What {@link DatabaseNotificationStore} needs.
 *
 * @example
 * new DatabaseNotificationStore({ connection: () => db, clock, table: 'notifications', tenantColumn: undefined })
 */
export interface DatabaseNotificationStoreOptions {
  /** The app's connection (resolved lazily, on the first statement). */
  readonly connection: () => Connection
  readonly clock: Clock
  readonly table: string
  /** The tenant column when tenancy is on (`tenant_id`), else `undefined`. */
  readonly tenantColumn: string | undefined
}

const COLUMNS = ['id', 'type', 'notifiable_type', 'notifiable_id', 'data', 'read_at', 'created_at']

/**
 * The SQL store, on every engine the framework supports.
 *
 * @example
 * const store = new DatabaseNotificationStore({ connection: () => db, clock, table: 'notifications', tenantColumn: 'tenant_id' })
 */
export class DatabaseNotificationStore implements NotificationStore {
  readonly #options: DatabaseNotificationStoreOptions

  constructor(options: DatabaseNotificationStoreOptions) {
    this.#options = options
  }

  async insert(record: NewNotification): Promise<boolean> {
    const { tenant, column } = this.#tenant()
    const names = [
      'id',
      ...(column === undefined ? [] : [column]),
      'type',
      'notifiable_type',
      'notifiable_id',
      'data',
      'read_at',
      'created_at',
    ]
    const values: unknown[] = [
      record.id,
      ...(column === undefined ? [] : [tenant]),
      record.type,
      record.notifiable.type,
      record.notifiable.id,
      record.json,
      null,
      this.#options.clock.now(),
    ]
    const insert = sql`INSERT INTO ${this.#table()} (${sql.join(
      names.map((name) => sql.id(name)),
      ', ',
    )}) VALUES (${sql.join(
      values.map((value) => sql`${value}`),
      ', ',
    )})`
    // A retried queued delivery writes the same id again: keep the first row, never fail.
    if (isMysqlFamily(this.#connection().grammar.dialect)) {
      // MySQL's "ON DUPLICATE KEY UPDATE id = id" reports one affected row either way (the
      // driver counts found rows), so the duplicate is recognised by its error instead. A failed
      // statement doesn't end a MySQL transaction.
      try {
        await this.#run(insert, tenant)
        return true
      } catch (error) {
        if (isDuplicateKey(error)) return false
        throw error
      }
    }
    const result = await this.#run(sql`${insert} ON CONFLICT (${sql.id('id')}) DO NOTHING`, tenant)
    return result.rowsAffected > 0
  }

  async list(
    owner: NotifiableKey,
    options: { readonly status: ReadStatus; readonly limit: number; readonly cursor?: string },
  ): Promise<NotificationPage> {
    let position: CursorPosition | undefined
    if (options.cursor !== undefined) {
      position = decodeCursor(options.cursor)
      if (position === undefined) throw new NotificationCursorError()
    }
    const { tenant } = this.#tenant()
    const conditions = [...this.#ownerConditions(owner, tenant)]
    if (options.status === 'unread') conditions.push(sql`${sql.id('read_at')} IS NULL`)
    if (options.status === 'read') conditions.push(sql`${sql.id('read_at')} IS NOT NULL`)
    if (position !== undefined)
      conditions.push(
        sql`(${sql.id('created_at')} < ${position.createdAt} OR (${sql.id('created_at')} = ${position.createdAt} AND ${sql.id('id')} < ${position.id}))`,
      )
    const { rows } = await this.#run(
      sql`SELECT ${this.#columns()} FROM ${this.#table()} WHERE ${sql.join(conditions, ' AND ')} ORDER BY ${sql.id('created_at')} DESC, ${sql.id('id')} DESC LIMIT ${options.limit + 1}`,
      tenant,
    )
    const items = rows.slice(0, options.limit).map((row) => toStored(row))
    const last = items.at(-1)
    return {
      items,
      nextCursor:
        rows.length > options.limit && last !== undefined
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : undefined,
    }
  }

  async find(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined> {
    // A malformed id never reaches SQL: PostgreSQL would fail the uuid cast (a 500, an oracle).
    if (!NOTIFICATION_ID.test(id)) return undefined
    const { tenant } = this.#tenant()
    const { rows } = await this.#run(
      sql`SELECT ${this.#columns()} FROM ${this.#table()} WHERE ${sql.id('id')} = ${id} AND ${sql.join(this.#ownerConditions(owner, tenant), ' AND ')}`,
      tenant,
    )
    const [row] = rows
    return row === undefined ? undefined : toStored(row)
  }

  async countUnread(
    owner: NotifiableKey,
    cap: number,
  ): Promise<{ readonly count: number; readonly capped: boolean }> {
    const { tenant } = this.#tenant()
    const conditions = [...this.#ownerConditions(owner, tenant), sql`${sql.id('read_at')} IS NULL`]
    // Counted through a LIMIT: an unread count never scans an unbounded inbox.
    const { rows } = await this.#run(
      sql`SELECT COUNT(*) AS ${sql.id('n')} FROM (SELECT ${sql.id('id')} FROM ${this.#table()} WHERE ${sql.join(conditions, ' AND ')} LIMIT ${cap + 1}) ${sql.id('capped_unread')}`,
      tenant,
    )
    const counted = Number(rows[0]?.['n'] ?? 0)
    return { count: Math.min(counted, cap), capped: counted > cap }
  }

  async markRead(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined> {
    return this.#setRead(owner, id, this.#options.clock.now())
  }

  async markUnread(owner: NotifiableKey, id: string): Promise<StoredNotification | undefined> {
    return this.#setRead(owner, id, null)
  }

  async markAllRead(owner: NotifiableKey): Promise<number> {
    const { tenant } = this.#tenant()
    const conditions = [...this.#ownerConditions(owner, tenant), sql`${sql.id('read_at')} IS NULL`]
    const result = await this.#run(
      sql`UPDATE ${this.#table()} SET ${sql.id('read_at')} = ${this.#options.clock.now()} WHERE ${sql.join(conditions, ' AND ')}`,
      tenant,
    )
    return result.rowsAffected
  }

  async delete(owner: NotifiableKey, id: string): Promise<boolean> {
    if (!NOTIFICATION_ID.test(id)) return false
    const { tenant } = this.#tenant()
    const result = await this.#run(
      sql`DELETE FROM ${this.#table()} WHERE ${sql.id('id')} = ${id} AND ${sql.join(this.#ownerConditions(owner, tenant), ' AND ')}`,
      tenant,
    )
    return result.rowsAffected > 0
  }

  async prune(options: { readonly before: number; readonly readOnly?: boolean }): Promise<number> {
    const column = this.#options.tenantColumn
    const tenant = column === undefined ? undefined : currentTenant()
    const conditions: SqlFragment[] = [sql`${sql.id('created_at')} < ${options.before}`]
    if (options.readOnly === true) conditions.push(sql`${sql.id('read_at')} IS NOT NULL`)
    if (column !== undefined && tenant !== undefined)
      conditions.push(sql`${sql.id(column)} = ${tenant}`)
    const statement = sql`DELETE FROM ${this.#table()} WHERE ${sql.join(conditions, ' AND ')}`
    // Inside a tenant: that tenant's rows. Outside one, with tenancy on: every tenant's, an
    // audited bypass. On PostgreSQL, RLS binds the runtime role (ADR-0007), so there the bypass is
    // refused with tenant_bypass_blocked_by_rls instead of silently deleting nothing (#188):
    // prune inside runWithTenant, once per tenant.
    const fragment =
      column !== undefined && tenant === undefined
        ? unsafeRaw('notifications:prune (old notifications of every tenant)', statement)
        : markScoped(statement)
    const result = await this.#connection().run(
      fragment,
      tenant === undefined ? {} : { tenantId: tenant },
    )
    return result.rowsAffected
  }

  async #setRead(
    owner: NotifiableKey,
    id: string,
    readAt: number | null,
  ): Promise<StoredNotification | undefined> {
    if (!NOTIFICATION_ID.test(id)) return undefined
    const { tenant } = this.#tenant()
    const conditions = [sql`${sql.id('id')} = ${id}`, ...this.#ownerConditions(owner, tenant)]
    // Reading twice keeps the first read time.
    if (readAt !== null) conditions.push(sql`${sql.id('read_at')} IS NULL`)
    await this.#run(
      sql`UPDATE ${this.#table()} SET ${sql.id('read_at')} = ${readAt} WHERE ${sql.join(conditions, ' AND ')}`,
      tenant,
    )
    return this.find(owner, id)
  }

  /** `notifiable_type = ? AND notifiable_id = ? [AND tenant = ?]`, byte-exact on MySQL. */
  #ownerConditions(owner: NotifiableKey, tenant: string | undefined): SqlFragment[] {
    const conditions = [
      sql`${sql.id('notifiable_type')} = ${owner.type}`,
      sql`${sql.id('notifiable_id')} = ${owner.id}`,
    ]
    if (isMysqlFamily(this.#connection().grammar.dialect))
      conditions.push(
        sql`CAST(${sql.id('notifiable_type')} AS BINARY) = CAST(${owner.type} AS BINARY)`,
        sql`CAST(${sql.id('notifiable_id')} AS BINARY) = CAST(${owner.id} AS BINARY)`,
      )
    const column = this.#options.tenantColumn
    if (column !== undefined) conditions.push(sql`${sql.id(column)} = ${tenant}`)
    return conditions
  }

  /** The active tenant when tenancy is on (required: fail closed), and the column. */
  #tenant(): { readonly tenant: string | undefined; readonly column: string | undefined } {
    const column = this.#options.tenantColumn
    if (column === undefined) return { tenant: undefined, column }
    const tenant = currentTenant()
    if (tenant === undefined) throw new TenantRequiredError(this.#options.table)
    return { tenant, column }
  }

  /** Run a statement this module built (every one pins owner and tenant), with the tenant for RLS. */
  #run(statement: SqlFragment, tenant: string | undefined) {
    return this.#connection().run(
      markScoped(statement),
      tenant === undefined ? {} : { tenantId: tenant },
    )
  }

  #connection(): Connection {
    return this.#options.connection()
  }

  #table(): SqlFragment {
    return sql.id(this.#options.table)
  }

  #columns(): SqlFragment {
    return sql.join(
      COLUMNS.map((name) => sql.id(name)),
      ', ',
    )
  }
}

/** MySQL's and MariaDB's duplicate-key error (ER_DUP_ENTRY, 1062). */
function isDuplicateKey(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, errno } = error as { readonly code?: unknown; readonly errno?: unknown }
  if (code === 'ER_DUP_ENTRY' || errno === 1062) return true
  const cause = (error as { readonly cause?: unknown }).cause
  return cause !== undefined && cause !== error && isDuplicateKey(cause)
}

function toStored(row: Readonly<Record<string, unknown>>): StoredNotification {
  const readAt = row['read_at']
  return {
    id: String(row['id']),
    type: String(row['type']),
    notifiable: { type: String(row['notifiable_type']), id: String(row['notifiable_id']) },
    data: parseNotificationData(String(row['data'] ?? '{}')),
    readAt: readAt === null || readAt === undefined ? null : Number(readAt),
    createdAt: Number(row['created_at']),
  }
}
