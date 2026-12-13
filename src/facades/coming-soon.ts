/**
 * The facades whose subsystems are not built yet: `Hash` (`Queue` and `Bus` arrived with
 * RFC-0006; `Mail` and `Notification` have arrived: `./mail.ts`, `./notification.ts`). They exist
 * now so the names are reserved and typed, and every member throws one
 * clear `BootError('facade_not_available')` instead of `undefined is not a function`.
 *
 * Each member returns `never`: code that calls one compiles, and the error says what to use
 * instead until the subsystem arrives.
 *
 * @module
 */
import { notAvailable } from './facade.ts'

/**
 * A facade that arrives later: every member is typed and throws `facade_not_available`.
 *
 * @example
 * const hash: ComingSoon<'make'> = Hash
 */
export type ComingSoon<TMembers extends string> = Readonly<
  Record<TMembers, (...args: readonly unknown[]) => never>
>

function member(
  facade: string,
  name: string,
  hint: string,
): (...args: readonly unknown[]) => never {
  return () => {
    throw notAvailable(facade, name, hint)
  }
}

function placeholder<TMembers extends string>(
  facade: string,
  members: readonly TMembers[],
  hint: string,
): ComingSoon<TMembers> {
  const out: Partial<Record<TMembers, (...args: readonly unknown[]) => never>> = {}
  for (const name of members) out[name] = member(facade, name, hint)
  return Object.freeze(out as Record<TMembers, (...args: readonly unknown[]) => never>)
}

/**
 * The `Hash` facade (not available yet; planned to come from `@strutvane/auth`). Every member throws
 * `facade_not_available`.
 *
 * @example
 * Hash.make(password) // throws: Hash.make() is not available yet …
 */
export const Hash: ComingSoon<'make' | 'check' | 'needsRehash'> = placeholder(
  'Hash',
  ['make', 'check', 'needsRehash'],
  "Password hashing belongs to @strutvane/auth (its Hash facade is not available yet); until then let the auth package's identity adapter hash passwords, never a fast hash such as SHA-256.",
)
