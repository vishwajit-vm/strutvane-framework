/**
 * `Model(table, { … })` refuses option keys it doesn't have (acceptance D-19 class). They used to
 * be ignored silently, so `fillabel: ['title']` or Eloquent's `guarded: []` left a model with no
 * fillable columns and nothing said why. TypeScript can't catch them: the options are an inferred
 * generic, and excess properties are allowed there.
 */
import { describe, expect, test } from 'vitest'
import { Model } from '../../../src/database/index.ts'
import { OrmUsageError } from '../../../src/database/orm/errors.ts'

/** Call Model() the way plain JavaScript (or an unchecked file) would. */
const untypedModel = Model as unknown as (table: string, options?: unknown) => unknown

function refusal(options: unknown): OrmUsageError {
  try {
    untypedModel('posts', options)
  } catch (error) {
    expect(error).toBeInstanceOf(OrmUsageError)
    return error as OrmUsageError
  }
  throw new Error('expected Model() to refuse the options')
}

describe('Model() options', () => {
  test('a typo gets a did-you-mean and the list of options', () => {
    const error = refusal({ fillabel: ['title'] })
    expect(error.code).toBe('invalid_model_options')
    expect(error.message).toContain("Model('posts', { fillabel: … }) is not a model option.")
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
  ])('Eloquent’s %s says where that setting lives', (key, hint) => {
    expect(refusal({ [key]: [] }).message).toContain(hint)
  })

  test('options that are not an object are refused (null means none, like undefined)', () => {
    expect(refusal('fillable').code).toBe('invalid_model_options')
  })

  test('every real option is still accepted', () => {
    expect(() =>
      untypedModel('posts', {
        fillable: ['title'],
        allowSensitive: [],
        hidden: [],
        casts: {},
        perPage: 20,
        connection: 'reports',
      }),
    ).not.toThrow()
    expect(() => untypedModel('posts')).not.toThrow()
    expect(() => untypedModel('posts', null)).not.toThrow()
  })
})
