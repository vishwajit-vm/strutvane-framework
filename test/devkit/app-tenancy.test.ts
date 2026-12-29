/**
 * `readAppTenancy()` (RFC-0029 §2.2–§2.3): the one install-time reader of an app's tenancy. It
 * reads `config/tenancy.ts` and `config/index.ts` as text, never runs them, and never guesses
 * "off": anything it can't read for certain throws `tenancy_unreadable`. The cases are the ones
 * §2.6 lists, plus the shapes the five add-on installers' own parsers used to accept.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import {
  type ReadableAppFs,
  readAppTenancy,
  tenancyFromSources,
} from '../../src/devkit/app-tenancy.ts'
import { DevkitError } from '../../src/devkit/errors.ts'
import { createStagedFs } from '../../src/devkit/staged-fs.ts'
import { tempProject, writeFiles } from './helpers.ts'

/** The skeleton's two files, as `create-strutvane` renders them (teams off). */
const SKELETON_TENANCY = `// Teams: each customer company sees only its own data. \`node strut migrate\` and \`db:seed\` read
// this file directly (a plain object, not a defineConfig file), so keep it plain data.
//
// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
export default {
  enabled: false,
  /** The column that holds each row's team. */
  column: 'tenant_id',
}
`
const SKELETON_INDEX = `// config/tenancy.ts, config/auth.ts and config/ui.ts are plain data
import { type ConfigFiles, defineConfig } from '@strutvane/framework'
import app from './app.ts'
import authSettings from './auth.ts'
import cache from './cache.ts'
import database from './database.ts'
import tenancySettings from './tenancy.ts'

export default {
  app,
  auth: defineConfig(() => authSettings),
  cache,
  database,
  tenancy: defineConfig(() => tenancySettings),
} satisfies ConfigFiles
`

/** An in-memory `ReadableAppFs`. */
function memoryFs(files: Readonly<Record<string, string>>): ReadableAppFs {
  return {
    exists: async (path) => Object.hasOwn(files, path),
    read: async (path) => {
      const text = files[path]
      if (text === undefined) throw new Error(`no ${path}`)
      return text
    },
  }
}

const read = (files: Readonly<Record<string, string>>) => readAppTenancy(memoryFs(files))
const unreadable = expect.objectContaining({ code: 'tenancy_unreadable' })

describe('readAppTenancy: answers only what the files say for certain', () => {
  test("the skeleton's two files: off, and on once the installer writes enabled: true", async () => {
    expect(
      await read({ 'config/tenancy.ts': SKELETON_TENANCY, 'config/index.ts': SKELETON_INDEX }),
    ).toBeUndefined()
    expect(
      await read({
        'config/tenancy.ts': SKELETON_TENANCY.replace('enabled: false', 'enabled: true'),
        'config/index.ts': SKELETON_INDEX,
      }),
    ).toEqual({ column: 'tenant_id' })
  })

  test("column: 'team_id' (quoted keys, double quotes, as const, satisfies)", async () => {
    for (const source of [
      "export default { enabled: true, column: 'team_id' }",
      'export default { "enabled": true, "column": "team_id" } as const',
      'export default { enabled: true, column: `team_id` } satisfies { enabled: boolean }',
      "export default {\n  column: 'team_id',\n  enabled: true,\n}\n",
    ])
      expect(await read({ 'config/tenancy.ts': source }), source).toEqual({ column: 'team_id' })
  })

  test('comments that mention enabled: true never count', async () => {
    for (const source of [
      '// enabled: true\nexport default { enabled: false }',
      '/* enabled: true */ export default { enabled: false }',
      "export default {\n  enabled: false, // set enabled: true for teams\n  column: 'tenant_id',\n}",
    ])
      expect(await read({ 'config/tenancy.ts': source }), source).toBeUndefined()
  })

  test('off, exactly as at runtime: no file, no default export, enabled left out', async () => {
    expect(await read({})).toBeUndefined()
    expect(await read({ 'config/tenancy.ts': '' })).toBeUndefined()
    expect(await read({ 'config/tenancy.ts': 'export const x = 1\n' })).toBeUndefined()
    expect(await read({ 'config/tenancy.ts': 'export default {}' })).toBeUndefined()
    expect(
      await read({ 'config/tenancy.ts': "export default { column: 'team_id' }" }),
    ).toBeUndefined()
  })

  test('a computed enabled or column throws, naming the fix', async () => {
    for (const source of [
      "export default { enabled: env('TEAMS') === 'true' }",
      'export default { enabled: process.env.TEAMS === "on", column: "team_id" }',
      'export default { enabled: !false }',
      'export default { enabled: true, column: prefix + "_id" }',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the app's source text, not ours
      'export default { enabled: true, column: `${prefix}_id` }',
    ]) {
      const error = await read({ 'config/tenancy.ts': source }).catch((caught: unknown) => caught)
      expect(error, source).toBeInstanceOf(DevkitError)
      expect(error, source).toMatchObject({ code: 'tenancy_unreadable' })
      expect(String((error as Error).message)).toContain('--tenancy / --no-tenancy')
    }
  })

  test('shapes it cannot follow throw: a non-literal default export, spreads, duplicates', async () => {
    for (const source of [
      'const settings = { enabled: true }\nexport default settings',
      'export default makeTenancy()',
      'export default { ...base, enabled: false }',
      'export default { enabled: false, enabled: true }',
      'export default { enabled: true, column: "x; DROP" }',
      'export default { enabled: true, column: "Team-Id" }',
    ])
      await expect(read({ 'config/tenancy.ts': source }), source).rejects.toThrow(unreadable)
  })

  test('every other way to produce the default export or a key throws, never "off"', async () => {
    for (const source of [
      // The default comes from an export list, not `export default`.
      'const s = { enabled: true }\nexport { s as default }',
      "export { default } from './teams.ts'",
      // Keys the text can't read: computed, getter, method, escaped.
      "export default { ['enabled']: true }",
      'export default { get enabled() { return true } }',
      'export default { enabled() { return true } }',
      "export default { 'enab\\u006ced': true }",
      'export default { enab\\u006ced: true }',
      // The literal is not the whole exported value.
      'export default { enabled: false } || { enabled: true }',
      'export default { enabled: false }\n  || { enabled: true }',
      'export default { enabled: false }.constructor({ enabled: true })',
      'export default { enabled: false } as Teams || { enabled: true }',
      'export default { enabled: false } satisfies Teams ? a : b',
      // More than one default export.
      'export default { enabled: false }\nexport default { enabled: true }',
      // Imports could bring code that changes the object after it is read.
      "import self from './tenancy.ts'\nself.enabled = true\nexport default { enabled: false }",
      "import './patch.ts'\nexport default { enabled: false }",
      "const x = await import('./patch.ts')\nexport default { enabled: false }",
    ])
      await expect(read({ 'config/tenancy.ts': source }), source).rejects.toThrow(unreadable)
  })

  test('an `export default` inside a string is not the export', async () => {
    // A decoy string before the real export: the real one decides.
    expect(
      await read({
        'config/tenancy.ts':
          "const note = 'export default { enabled: false }'\nexport default { enabled: true }",
      }),
    ).toEqual({ column: 'tenant_id' })
    expect(
      await read({
        'config/tenancy.ts':
          'const note = `export default { enabled: true }`\nexport default { enabled: false }',
      }),
    ).toBeUndefined()
    // Only string text says `export default`: a regex literal could hide real code, so it throws.
    for (const source of [
      "const note = 'export default { enabled: false }'",
      "const re = /'/; const x = 'export default { enabled: false }'",
    ])
      await expect(read({ 'config/tenancy.ts': source }), source).rejects.toThrow(unreadable)
  })

  test('type-only tails after the literal still read: as const, satisfies, generics, unions', async () => {
    for (const source of [
      "import type { TenancyConfig } from '@strutvane/framework'\nexport default { enabled: true } satisfies TenancyConfig",
      'export default { enabled: true } as const;',
      'export default { enabled: true } satisfies Record<string, boolean | string>\nconst x = 1',
      'export default { enabled: true } satisfies { enabled: boolean } as Teams | Other',
      'export default { enabled: true }\n\nexport const other = 1',
    ])
      expect(await read({ 'config/tenancy.ts': source }), source).toEqual({ column: 'tenant_id' })
  })

  test('config/index.ts: export lists and unreadable names throw', async () => {
    const off = 'export default { enabled: false }'
    for (const index of [
      "import tenancySettings from './tenancy.ts'\nconst tree = { tenancy: { enabled: true } }\nexport { tree as default }",
      "export default { ['tenancy']: { enabled: true } }",
      'export default { get tenancy() { return { enabled: true } } }',
      "export default { 'tena\\u006ecy': { enabled: true } }",
      // The imported settings changed elsewhere in the index.
      "import tenancySettings from './tenancy.ts'\ntenancySettings.enabled = true\nexport default { tenancy: defineConfig(() => tenancySettings) }",
      "import t from './tenancy.ts'\nObject.assign(t, { enabled: true })\nexport default { tenancy: t }",
    ])
      await expect(
        read({ 'config/tenancy.ts': off, 'config/index.ts': index }),
        index,
      ).rejects.toThrow(unreadable)
  })

  test('config/index.ts: a default export that is not an object literal throws, even with no `tenancy` text', async () => {
    const off = 'export default { enabled: false }'
    for (const index of [
      // The tree comes from code the reader can't follow: the key could be in there.
      "import { buildTree } from './tree.ts'\nexport default buildTree()",
      "import base from './base.ts'\nexport default base",
      "import * as parts from './parts.ts'\nexport default Object.assign({}, ...Object.values(parts))",
      'const tree = {}\nexport { tree as default }',
      'export default { app: {} }\nexport default { app: {} }',
    ]) {
      await expect(
        read({ 'config/tenancy.ts': off, 'config/index.ts': index }),
        index,
      ).rejects.toThrow(unreadable)
      // The message names the file and the fix.
      await expect(read({ 'config/tenancy.ts': off, 'config/index.ts': index })).rejects.toThrow(
        /config\/index\.ts .*export default \{ … \}.*--tenancy \/ --no-tenancy/s,
      )
    }
  })

  test("config/index.ts: only the skeleton's import of ./tenancy.ts is accepted for the key", async () => {
    const on = "export default { enabled: true, column: 'team_id' }"
    for (const index of [
      SKELETON_INDEX,
      "import tenancy from './tenancy.ts'\nexport default { tenancy }",
      "import t from './tenancy.js'\nexport default { tenancy: t }",
      "import tenancy from './tenancy.ts'\nexport default { tenancy: tenancy }",
      "import app from './app.ts'\nexport default { app }",
      'export default {}',
    ])
      expect(await read({ 'config/tenancy.ts': on, 'config/index.ts': index }), index).toEqual({
        column: 'team_id',
      })
  })

  test('config/index.ts: a foreign tenancy value throws (the runtime would read it instead)', async () => {
    const off = 'export default { enabled: false }'
    for (const index of [
      'export default { tenancy: { enabled: true } }',
      'export default { tenancy: defineConfig(() => ({ enabled: true })) }',
      "import teams from './teams.ts'\nexport default { tenancy: defineConfig(() => teams) }",
      "import tenancySettings from './tenancy.ts'\nexport default { tenancy: defineConfig((env) => ({ ...tenancySettings, enabled: env.boolean('TEAMS') })) }",
      "import base from './base.ts'\nexport default { ...base }",
      "import tenancy from './tenancy.ts'\nexport default { tenancy, tenancy: tenancy }",
      'export default buildConfig()\nconst tenancy = 1',
    ])
      await expect(
        read({ 'config/tenancy.ts': off, 'config/index.ts': index }),
        index,
      ).rejects.toThrow(unreadable)
    // Even without config/tenancy.ts: the key would be what the runtime reads.
    await expect(
      read({ 'config/index.ts': 'export default { tenancy: { enabled: true } }' }),
    ).rejects.toThrow(unreadable)
  })

  test('a staged (dry-run) edit is what it reads, not the disk', async () => {
    const project = await tempProject()
    try {
      await writeFiles(project.root, {
        'config/tenancy.ts': SKELETON_TENANCY,
        'config/index.ts': SKELETON_INDEX,
      })
      const fs = createStagedFs(project.root)
      expect(await readAppTenancy(fs)).toBeUndefined()
      await fs.write('config/tenancy.ts', "export default { enabled: true, column: 'team_id' }\n", {
        overwrite: true,
      })
      expect(await readAppTenancy(fs)).toEqual({ column: 'team_id' })
    } finally {
      await project.cleanup()
    }
  })

  test('tenancyFromSources is the same rule set, synchronously', () => {
    expect(tenancyFromSources({ tenancy: undefined, index: undefined })).toBeUndefined()
    expect(
      tenancyFromSources({ tenancy: 'export default { enabled: true }', index: SKELETON_INDEX }),
    ).toEqual({ column: 'tenant_id' })
    expect(() =>
      tenancyFromSources({ tenancy: 'export default { enabled: maybe }', index: undefined }),
    ).toThrow(unreadable)
  })
})

describe('readAppTenancy never guesses "off" (property)', () => {
  test('for any non-literal enabled expression, it throws rather than answering', () => {
    const expression = fc
      .stringMatching(/^[a-z][a-zA-Z0-9_.()'" =!]{0,30}$/)
      .filter((text) => text.trim() !== 'true' && text.trim() !== 'false' && !/[,{}]/.test(text))
    fc.assert(
      fc.property(expression, (text) => {
        let outcome: unknown
        try {
          outcome = tenancyFromSources({
            tenancy: `export default { enabled: ${text}, column: 'tenant_id' }`,
            index: undefined,
          })
        } catch (error) {
          outcome = error
        }
        return outcome instanceof DevkitError && outcome.code === 'tenancy_unreadable'
      }),
    )
  })

  test('for any literal true/false and identifier column, it answers exactly', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.stringMatching(/^[a-z_][a-z0-9_]{0,20}$/), (enabled, column) => {
        const answer = tenancyFromSources({
          tenancy: `export default {\n  enabled: ${String(enabled)},\n  column: '${column}',\n}\n`,
          index: SKELETON_INDEX,
        })
        return enabled ? answer?.column === column : answer === undefined
      }),
    )
  })
})
