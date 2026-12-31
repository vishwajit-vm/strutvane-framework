/**
 * `Model(table, { … })` refuses option keys it doesn't have (acceptance D-19 class; RFC-0027
 * §10 Q3). They used to be ignored silently, so `fillabel: ['title']` or Eloquent's `guarded: []`
 * left a model with no fillable columns and nothing said why. TypeScript can't catch them: the
 * options are an inferred generic, and excess properties are allowed there.
 *
 * 0.5.x emitted a Node warning; from 0.6 an unknown key is `invalid_model_options`, thrown when the
 * model file is imported, so it stops the boot. Non-object options were already an error.
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { Model } from '../../../src/database/index.ts'
import { OrmUsageError } from '../../../src/database/orm/errors.ts'

/** Call Model() the way plain JavaScript (or an unchecked file) would. */
const untypedModel = Model as unknown as (table: string, options?: unknown) => unknown

let tables = 0
const table = (): string => `posts_${++tables}`

function refusal(options: unknown): OrmUsageError {
  try {
    untypedModel(table(), options)
  } catch (error) {
    if (error instanceof OrmUsageError) return error
    throw error
  }
  throw new Error('Model() accepted an unknown option')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Model() options', () => {
  test('a typo is refused with a did-you-mean and the list of options', () => {
    const error = refusal({ fillabel: ['title'] })
    expect(error.code).toBe('invalid_model_options')
    expect(error.message).toMatch(
      /^Model\('posts_\d+', \{ fillabel: … \}\) is not a model option\./,
    )
    expect(error.message).toContain('Did you mean fillable?')
    expect(error.message).toContain(
      'The options are fillable, allowSensitive, hidden, casts, perPage, connection.',
    )
  })

  test.each([
    ['guarded', 'deny by default'],
    ['timestamps', 't.timestamps()'],
    ['primaryKey', "t.uuid('id').primary()"],
    ['table', "Model('posts', { … })"],
  ])('Eloquent’s %s is refused and says where that setting lives', (key, hint) => {
    const error = refusal({ [key]: [] })
    expect(error.code).toBe('invalid_model_options')
    expect(error.message).toContain(hint)
  })

  test('an unknown key next to real ones is still refused (no partial model)', () => {
    expect(refusal({ fillable: ['title'], hiden: ['secret'] }).message).toContain(
      'Did you mean hidden?',
    )
  })

  test('every refusal throws again: nothing is remembered between calls', () => {
    const name = table()
    expect(() => untypedModel(name, { guarded: [] })).toThrow(OrmUsageError)
    expect(() => untypedModel(name, { guarded: [] })).toThrow(OrmUsageError)
  })

  test('no Node warning is emitted any more', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    expect(() => untypedModel(table(), { guarded: [] })).toThrow(OrmUsageError)
    expect(emit).not.toHaveBeenCalled()
  })

  test('options that are not an object are refused (null means none, like undefined)', () => {
    expect(() => untypedModel(table(), 'fillable')).toThrow(OrmUsageError)
    expect(() => untypedModel(table(), 'fillable')).toThrow(/must be an object/)
  })

  test('every real option is still accepted', () => {
    expect(() =>
      untypedModel(table(), {
        fillable: ['title'],
        allowSensitive: [],
        hidden: [],
        casts: {},
        perPage: 20,
        connection: 'reports',
      }),
    ).not.toThrow()
    expect(() => untypedModel(table())).not.toThrow()
    expect(() => untypedModel(table(), null)).not.toThrow()
  })
})
