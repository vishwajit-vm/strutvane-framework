/**
 * The bell's page cursor: an opaque `base64url` of `[createdAt, id]`, the keyset position of the
 * last notification on a page (newest first). It is parsed strictly; anything else is "invalid".
 *
 * **Why not signed?** A cursor only positions a query that is already pinned to the signed-in
 * notifiable and tenant, so a forged cursor can only move inside the caller's own notifications.
 *
 * @module
 */

/** A notification id: a lowercase UUID. */
export const NOTIFICATION_ID: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * A keyset position.
 *
 * @example
 * const position: CursorPosition = { createdAt: 1764403200000, id: '0b6c…' }
 */
export interface CursorPosition {
  readonly createdAt: number
  readonly id: string
}

/**
 * Encode a position.
 *
 * @example
 * encodeCursor({ createdAt: 1, id }) // 'WzEsIjBiNmMu…'
 */
export function encodeCursor(position: CursorPosition): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.id]), 'utf8').toString(
    'base64url',
  )
}

/**
 * Decode a cursor, or `undefined` when it is not one this module wrote.
 *
 * @example
 * decodeCursor(encodeCursor(position)) // position
 */
export function decodeCursor(cursor: string): CursorPosition | undefined {
  if (cursor.length === 0 || cursor.length > 200 || !/^[A-Za-z0-9_-]+$/.test(cursor))
    return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
  const [createdAt, id]: readonly unknown[] = parsed
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0)
    return undefined
  if (typeof id !== 'string' || !NOTIFICATION_ID.test(id)) return undefined
  return { createdAt, id }
}
