/**
 * The public-API check (`scripts/public-api.mjs`, RFC-0027 §6 and §10 Q6): its diff and its
 * snapshot format, as pure functions. The check itself runs on the built package in
 * `npm run ci` (after `tsdown`), and fails on any added, removed or re-kinded export until the
 * committed `public-api.json` is updated in the same PR.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

type Kind = 'value' | 'type' | 'value+type'
interface PublicApi {
  readonly version: 1
  readonly exports: Record<string, Record<string, Kind>>
}
interface PublicApiScript {
  diffPublicApi(
    before: PublicApi,
    after: PublicApi,
  ): { added: string[]; removed: string[]; changed: string[] }
  formatPublicApi(api: PublicApi): string
}

// A plain .mjs script (no declarations), loaded by URL so the type checker doesn't resolve it.
const scriptUrl: string = new URL('../../scripts/public-api.mjs', import.meta.url).href
const script = (await import(scriptUrl)) as PublicApiScript

const api = (exports: PublicApi['exports']): PublicApi => ({ version: 1, exports })

describe('diffPublicApi', () => {
  test('the same exports: no difference', () => {
    const same = api({ '.': { Model: 'value+type', Actor: 'type' } })
    expect(script.diffPublicApi(same, same)).toEqual({ added: [], removed: [], changed: [] })
  })

  test('added, removed and re-kinded names, per subpath, sorted', () => {
    const before = api({
      '.': { Model: 'value+type', old: 'value' },
      './core': { Token: 'type' },
    })
    const after = api({
      '.': { Model: 'value+type', currentTeam: 'value', aNew: 'type' },
      './core': { Token: 'value+type' },
      './log': { Log: 'value' },
    })
    expect(script.diffPublicApi(before, after)).toEqual({
      added: ['. aNew', '. currentTeam', './log Log'],
      removed: ['. old'],
      changed: ['./core Token (type → value+type)'],
    })
  })

  test('a whole subpath removed lists every name it had', () => {
    const before = api({ './devkit': { a: 'value', b: 'type' } })
    expect(script.diffPublicApi(before, api({})).removed).toEqual(['./devkit a', './devkit b'])
  })

  test('names that look like Object.prototype members are compared as data', () => {
    const before = api({ '.': {} })
    const names: Record<string, Kind> = Object.fromEntries([
      ['constructor', 'value'],
      ['toString', 'type'],
    ])
    const after = api({ '.': names })
    expect(script.diffPublicApi(before, after).added).toEqual(['. constructor', '. toString'])
  })
})

describe('formatPublicApi', () => {
  test('sorted keys at every level, two-space indent, LF and a final newline', () => {
    const text = script.formatPublicApi(
      api({ './z': { b: 'type', a: 'value' }, '.': { M: 'value' } }),
    )
    expect(text).toBe(
      '{\n  "version": 1,\n  "exports": {\n    ".": {\n      "M": "value"\n    },\n    "./z": {\n      "a": "value",\n      "b": "type"\n    }\n  }\n}\n',
    )
  })

  test('the committed snapshot is in that exact format (so --write never reformats it)', () => {
    const committed = readFileSync(new URL('../../public-api.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(committed) as PublicApi
    expect(script.formatPublicApi(parsed)).toBe(committed.replace(/\r\n/g, '\n'))
  })
})
