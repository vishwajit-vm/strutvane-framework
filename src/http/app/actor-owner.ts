/**
 * The owner key of a generated CRUD API (acceptance N-01, 2026-12-13): a table with a required
 * `user_id` (or `owner_id`) foreign key to `users` could not be created through its generated API.
 * The column is privilege-like (security review F-10), so it is never fillable and the client may
 * not send it (422 `unknown_field`); without it the insert broke NOT NULL (a 500).
 *
 * **The rule (Laravel's `$request->user()->projects()->create(...)`):** the generated controller
 * (`resourceController(Model)`) sets such a column from the signed-in user on create. A client
 * still can't choose the owner, so the F-10 rule stands; the server fills in the one value it
 * knows. It applies only when all of these hold, so nothing that already worked changes:
 *
 * - the column is `user_id` or `owner_id` and references the `users` table;
 * - it is required on create (NOT NULL, no default), so a create without it always failed;
 * - it is not in the model's `fillable` (a model that lists it, with `allowSensitive`, has chosen
 *   to take it from the request, and keeps doing so);
 * - the caller is a signed-in `user` (a service or system actor is not a row of `users`: the
 *   create then fails as before, closed).
 *
 * A hand-written `ResourceController` is never changed: its `prepareForStore` decides.
 *
 * @module
 */
import type { ColumnDef } from '../../schema/columns.ts'
import { isRequiredOnCreate } from '../../schema/generate/semantics.ts'

/** Column names a generated API fills from the signed-in user. */
const OWNER_COLUMNS: ReadonlySet<string> = new Set(['user_id', 'owner_id'])

/** The table the signed-in user's id names a row of. */
const USERS_TABLE = 'users'

/**
 * The columns of a table that the generated API sets from the signed-in user on create (see the
 * module docs for the rule).
 *
 * @example
 * actorOwnedColumns(tableState('projects').columns, ['name']) // ['user_id']
 */
export function actorOwnedColumns(
  columns: readonly ColumnDef[],
  fillable: readonly string[] | undefined,
): string[] {
  return columns
    .filter(
      (column) =>
        OWNER_COLUMNS.has(column.name) &&
        column.references?.table === USERS_TABLE &&
        isRequiredOnCreate(column) &&
        fillable?.includes(column.name) !== true,
    )
    .map((column) => column.name)
}

/**
 * The column that names a row's owner, for permission rules (`{ own: true }` in a role map):
 * `owner_id`, else `user_id`, when it references `users`. Unlike {@link actorOwnedColumns} it does
 * not care whether the API fills it: it says whose row it is, not who writes it.
 *
 * @example
 * ownerColumnOf(tableState('projects').columns) // 'owner_id'
 */
export function ownerColumnOf(columns: readonly ColumnDef[]): string | undefined {
  for (const name of ['owner_id', 'user_id'])
    if (columns.some((column) => column.name === name && column.references?.table === USERS_TABLE))
      return name
  return undefined
}

/**
 * The value to store for the signed-in user's id: a number for a safe integer id (the `users.id`
 * of `t.id()`), the id text otherwise (a UUID, or a bigint past 2^53, which every driver accepts
 * as text). `undefined` when the caller is not a `user` with an id, so nothing is stamped.
 *
 * @example
 * ownerValue({ id: '7', type: 'user', roles: [] }) // 7
 */
export function ownerValue(user: unknown): number | string | undefined {
  if (typeof user !== 'object' || user === null) return undefined
  const type: unknown = Reflect.get(user, 'type')
  const id: unknown = Reflect.get(user, 'id')
  if (type !== 'user') return undefined
  if (typeof id === 'number') return Number.isSafeInteger(id) ? id : undefined
  if (typeof id !== 'string' || id === '') return undefined
  if (/^[1-9]\d*$/.test(id)) {
    const numeric = Number(id)
    return Number.isSafeInteger(numeric) ? numeric : id
  }
  return id
}
