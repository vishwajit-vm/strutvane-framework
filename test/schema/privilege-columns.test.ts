/**
 * Which column names count as privilege-like (security review F-10): a request may set them only
 * when the model also lists them in `allowSensitive`. framework#198 narrowed the `*_at` part to
 * the framework's own timestamps and state-change stamps, so business dates reach forms again,
 * while every stamp a client must not set by itself stays protected, in any letter case.
 */
import { describe, expect, test } from 'vitest'
import { isPrivilegeColumn } from '../../src/schema/columns.ts'

/** Stamps of a state change a client must not make alone, with a prefix or without. */
const STAMPS = [
  'verified',
  'approved',
  'rejected',
  'confirmed',
  'activated',
  'deactivated',
  'suspended',
  'banned',
  'blocked',
  'locked',
  'unlocked',
  'revoked',
  'disabled',
  'enabled',
  'paid',
  'refunded',
  'captured',
  'settled',
  'charged',
  'signed',
  'reviewed',
  'accepted',
  'expires',
  'expired',
  'subscription_ends',
  'plan_expires',
  'membership_ends',
  'license_expires',
  'licence_ends',
  'access_expires',
  'last_login',
  'last_seen',
  'password_changed',
  'trial_ends',
  'email_changed',
]

describe('privilege-like column names', () => {
  test('every state-change stamp, alone or with a prefix, in any case', () => {
    for (const stamp of STAMPS)
      for (const name of [`${stamp}_at`, `email_${stamp}_at`, `manager_${stamp}_at`])
        for (const spelled of [name, name.toUpperCase()])
          expect(isPrivilegeColumn(spelled), spelled).toBe(true)
  })

  test('the framework timestamps, flags, *_by and the named columns stay privilege-like', () => {
    for (const name of [
      'created_at',
      'updated_at',
      'deleted_at',
      'is_admin',
      'IS_PUBLIC',
      'approved_by',
      'created_by',
      'banned_until',
      'locked_until',
      'account_suspended_until',
      'role',
      'roles',
      'plan',
      'permissions',
      'owner_id',
      'user_id',
    ])
      expect(isPrivilegeColumn(name), name).toBe(true)
  })

  test('framework#198: business dates and look-alikes are ordinary columns', () => {
    for (const name of [
      'placed_at',
      'due_at',
      'scheduled_at',
      'starts_at',
      'ends_at',
      'published_at',
      'valid_until',
      'delivered_at',
      'follow_up_at',
      'unpaid_reason',
      'paid_amount',
      'approval_note',
      'lockers_at_site',
      'title',
    ])
      expect(isPrivilegeColumn(name), name).toBe(false)
  })
})
