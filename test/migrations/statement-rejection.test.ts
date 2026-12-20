/**
 * `isDefiniteRejection` decides whether a failed MySQL/MariaDB statement was refused because an
 * object already existed or didn't (so it took no effect), which makes a later resume refuse to
 * adopt its change. It is an allowlist: every other error says `false`, including a lost
 * connection, a timeout, a killed query, a client-side error, or an error with no number.
 */
import { describe, expect, test } from 'vitest'
import {
  compareRunChecksum,
  runChecksum,
  statementsChecksum,
} from '../../src/migrations/resume-marks.ts'
import { isDefiniteRejection } from '../../src/migrations/statement-rejection.ts'

const driverError = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields)

describe('isDefiniteRejection', () => {
  test.each([
    [1050, 'ER_TABLE_EXISTS_ERROR'],
    [1060, 'ER_DUP_FIELDNAME'],
    [1061, 'ER_DUP_KEYNAME'],
    [1826, 'ER_FK_DUP_NAME'],
    [1091, 'ER_CANT_DROP_FIELD_OR_KEY'],
    [1054, 'ER_BAD_FIELD_ERROR'],
    [1022, 'ER_DUP_KEY'],
    [1068, 'ER_MULTIPLE_PRI_KEY'],
    [1051, 'ER_BAD_TABLE_ERROR'],
    [1146, 'ER_NO_SUCH_TABLE'],
  ])('"already exists / doesn\'t exist" %i (%s) is a refusal', (errno, code) => {
    expect(isDefiniteRejection(driverError('refused', { errno, code, sqlState: '42S01' }))).toBe(
      true,
    )
  })

  test.each([
    ['a lost connection', { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }],
    ['a reset socket', { code: 'ECONNRESET', errno: -4077 }],
    ['a timed-out socket', { code: 'ETIMEDOUT' }],
    ['a server shutdown', { errno: 1053, code: 'ER_SERVER_SHUTDOWN' }],
    ['a killed query', { errno: 1317, code: 'ER_QUERY_INTERRUPTED' }],
    ['a killed connection (MariaDB)', { errno: 1927, code: 'ER_CONNECTION_KILLED' }],
    ['a statement timeout (MySQL)', { errno: 3024, code: 'ER_QUERY_TIMEOUT' }],
    ['a statement timeout (MariaDB)', { errno: 1969, code: 'ER_STATEMENT_TIMEOUT' }],
    ['a lock wait timeout', { errno: 1205, code: 'ER_LOCK_WAIT_TIMEOUT' }],
    ['a client-side error', { errno: 2013, code: 'CR_SERVER_LOST' }],
    // Outside the allowlist: the statement may have failed for any reason, so the shape check decides.
    ['a duplicate row (data, not an object)', { errno: 1062, code: 'ER_DUP_ENTRY' }],
    [
      'a generic create failure',
      {
        errno: 1005,
        code: 'ER_CANT_CREATE_TABLE',
        message:
          'Can\'t create table `d`.`a` (errno: 150 "Foreign key constraint is incorrectly formed")',
      },
    ],
    ['incompatible foreign key columns', { errno: 3780, code: 'ER_FK_INCOMPATIBLE_COLUMNS' }],
    ['a syntax error', { errno: 1064, code: 'ER_PARSE_ERROR' }],
    ['a permission error', { errno: 1142, code: 'ER_TABLEACCESS_DENIED_ERROR' }],
    ['a fatal error with a server number', { errno: 1060, fatal: true }],
    ['an error without a number', {}],
  ])('%s is not', (_what, fields) => {
    expect(isDefiniteRejection(driverError('failed', fields))).toBe(false)
  })

  test("MariaDB's duplicate foreign key name (1005 with InnoDB errno 121) is a refusal", () => {
    const duplicate = driverError(
      'Can\'t create table `d`.`projects` (errno: 121 "Duplicate key on write or update")',
      { errno: 1005, code: 'ER_CANT_CREATE_TABLE' },
    )
    expect(isDefiniteRejection(duplicate)).toBe(true)
  })

  test('the number is found through a cause chain, and transient causes win', () => {
    const refused = driverError("Duplicate column name 'code'", { errno: 1060 })
    expect(isDefiniteRejection(new Error('wrapped', { cause: refused }))).toBe(true)
    const lost = driverError('Connection lost', { code: 'PROTOCOL_CONNECTION_LOST' })
    expect(isDefiniteRejection(new Error('wrapped', { cause: lost }))).toBe(false)
  })

  test('values that are not errors are not refusals', () => {
    for (const value of [undefined, null, 'ER_DUP_FIELDNAME', 1060, { errno: '1060' }])
      expect(isDefiniteRejection(value)).toBe(false)
  })
})

describe('statementsChecksum', () => {
  test('depends on every statement, their order and their boundaries', () => {
    const base = statementsChecksum(['A', 'B'])
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(statementsChecksum(['A', 'B'])).toBe(base)
    expect(statementsChecksum(['B', 'A'])).not.toBe(base)
    expect(statementsChecksum(['AB'])).not.toBe(base)
    expect(statementsChecksum(['A', 'B', 'C'])).not.toBe(base)
  })
})

describe('compareRunChecksum', () => {
  const list = ['ALTER TABLE `a` ADD COLUMN `b` INT NULL']
  test('a checksum of the same direction is compared', () => {
    expect(compareRunChecksum(runChecksum('up', list), 'up', list)).toBe('match')
    expect(compareRunChecksum(runChecksum('up', ['other']), 'up', list)).toBe('mismatch')
  })

  test('none, or one of the other direction, is absent', () => {
    expect(compareRunChecksum(null, 'down', list)).toBe('absent')
    expect(compareRunChecksum(runChecksum('up', ['other']), 'down', list)).toBe('absent')
  })

  test('an unprefixed value is compared as it is', () => {
    expect(compareRunChecksum(statementsChecksum(list), 'down', list)).toBe('match')
    expect(compareRunChecksum('0'.repeat(64), 'up', list)).toBe('mismatch')
  })
})
