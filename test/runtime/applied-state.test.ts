/**
 * `appliedState`: the schema the database should have, given which migrations ran (acceptance
 * F-13: after `migrate:rollback` the full replay was compared with the database, so the
 * rolled-back columns were reported as drift).
 */
import { describe, expect, test } from 'vitest'
import { appliedState } from '../../src/runtime/schema-commands.ts'
import { EMPTY_SCHEMA, type SchemaState } from '../../src/schema/columns.ts'
import type { ReplayedStep } from '../../src/schema/operations.ts'
import type { Replay } from '../../src/schema/replay.ts'

/** Distinct, recognisable states: identity is what the assertions compare. */
const states: SchemaState[] = [0, 1, 2].map(() => ({ tables: [] }))
const step = (name: string, index: number): ReplayedStep => ({
  name,
  up: [],
  down: [],
  before: index === 0 ? EMPTY_SCHEMA : (states[index - 1] ?? EMPTY_SCHEMA),
  after: states[index] ?? EMPTY_SCHEMA,
})
const replay: Replay = {
  migrations: ['a', 'b', 'c'].map(step),
  state: states[2] ?? EMPTY_SCHEMA,
}

describe('appliedState (F-13)', () => {
  test('nothing ran: the empty schema', () => {
    expect(appliedState(replay, new Set())).toBe(EMPTY_SCHEMA)
  })

  test('a prefix ran: the schema after the last one that ran', () => {
    expect(appliedState(replay, new Set(['a']))).toBe(states[0])
    expect(appliedState(replay, new Set(['a', 'b']))).toBe(states[1])
    expect(appliedState(replay, new Set(['a', 'b', 'c']))).toBe(replay.state)
  })

  test('a pending migration between ran ones: the full replay, as before', () => {
    expect(appliedState(replay, new Set(['a', 'c']))).toBe(replay.state)
  })

  test('names that are not migration files are ignored', () => {
    expect(appliedState(replay, new Set(['a', 'gone']))).toBe(states[0])
  })
})
