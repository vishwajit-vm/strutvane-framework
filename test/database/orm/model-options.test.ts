/**
 * `Model(table, { … })` reports option keys it doesn't have (acceptance D-19 class). They used to
 * be ignored silently, so `fillabel: ['title']` or Eloquent's `guarded: []` left a model with no
 * fillable columns and nothing said why. TypeScript can't catch them: the options are an inferred
 * generic, and excess properties are allowed there.
 *
 * In 0.5.x an unknown key is a Node warning (an app that booted before a patch update must keep
 * booting); it becomes `invalid_model_options` in 0.6. Non-object options are an error now.
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { Model } from '../../../src/database/index.ts'
import { OrmUsageError } from '../../../src/database/orm/errors.ts'

/** Call Model() the way plain JavaScript (or an unchecked file) would. */
const untypedModel = Model as unknown as (table: string, options?: unknown) => unknown

let tables = 0
/** A fresh table name per call: each model and key is warned about once per process. */
const table = (): string => `posts_${++tables}`

function warningFor(options: unknown): { message: string; code: unknown } {
  const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  expect(() => untypedModel(table(), options)).not.toThrow()
  expect(emit).toHaveBeenCalledTimes(1)
  const [message, extra] = emit.mock.calls[0] ?? []
  return {
    message: String(message),
    code: typeof extra === 'object' && extra !== null ? (extra as { code?: unknown }).code : extra,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Model() options', () => {
  test('a typo gets a did-you-mean, the list of options, and the 0.6 notice', () => {
    const warning = warningFor({ fillabel: ['title'] })
    expect(warning.code).toBe('STRUTVANE_UNKNOWN_MODEL_OPTION')
    expect(warning.message).toMatch(
      /^Model\('posts_\d+', \{ fillabel: … \}\) is not a model option and is ignored\./,
    )
    expect(warning.message).toContain('Did you mean fillable?')
    expect(warning.message).toContain(
      'The options are fillable, allowSensitive, hidden, casts, perPage, connection.',
    )
    expect(warning.message).toContain('becomes an error (invalid_model_options) in 0.6')
  })

  test.each([
    ['guarded', 'deny by default'],
    ['timestamps', 't.timestamps()'],
    ['primaryKey', "t.uuid('id').primary()"],
    ['table', "Model('posts', { … })"],
  ])('Eloquent’s %s says where that setting lives', (key, hint) => {
    expect(warningFor({ [key]: [] }).message).toContain(hint)
  })

  test('each model and key is reported once', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const name = table()
    untypedModel(name, { guarded: [] })
    untypedModel(name, { guarded: [] })
    expect(emit).toHaveBeenCalledTimes(1)
  })

  test('options that are not an object are refused (null means none, like undefined)', () => {
    expect(() => untypedModel(table(), 'fillable')).toThrow(OrmUsageError)
    expect(() => untypedModel(table(), 'fillable')).toThrow(/must be an object/)
  })

  test('every real option is still accepted, without a warning', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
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
    expect(emit).not.toHaveBeenCalled()
  })
})
