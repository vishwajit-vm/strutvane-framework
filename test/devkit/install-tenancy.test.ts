/**
 * `installTenancy(ctx)` (framework#151): the answer an add-on installer needs before it writes a
 * table. Eight add-on installers once parsed `config/tenancy.ts` themselves, missed the JSON-style
 * form the installer writes (`"enabled": true`) and built non-tenant tables in teams apps. These
 * tests pin the forms a real app has (the installer's output, the skeleton's template, hand
 * edits), the flag precedence, and that the answer is 0.6.0's `readAppTenancy` (one reader).
 */
import fc from 'fast-check'
import { afterEach, describe, expect, test } from 'vitest'
import {
  DEFAULT_TENANT_COLUMN,
  installTenancy,
  type ReadableAppFs,
  readAppTenancy,
  TENANCY_FILE,
} from '../../src/devkit/app-tenancy.ts'
import { defineInstaller, runInstaller } from '../../src/devkit/installer.ts'
import { tempProject, writeFiles } from './helpers.ts'

/** What create-strutvane 0.5.7 writes for `--teams` (its `tenancyConfig`, JSON.stringify'd). */
const INSTALLER_TEAMS = `// Teams: each customer company sees only its own data. Isolation: the ORM tenant scope, plus PostgreSQL row-level security as a second lock.
// \`node strut migrate\` and \`db:seed\` read this file directly, so keep it plain data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": true,
  "column": "tenant_id",
  "resolver": "switcher"
}
`

/** The skeleton's template (teams off), whose comment mentions `enabled: true` in prose. */
const SKELETON_OFF = `// Teams: each customer company sees only its own data.
// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
export default {
  enabled: false,
  /** The column that holds each row's team. */
  column: 'tenant_id',
}
`

/** An in-memory {@link ReadableAppFs}. */
const memoryFs = (files: Readonly<Record<string, string>>): ReadableAppFs => ({
  exists: async (path) => Object.hasOwn(files, path),
  read: async (path) => {
    const text = files[path]
    if (text === undefined) throw new Error(`missing ${path}`)
    return text
  },
})

const unreadable = expect.objectContaining({ code: 'tenancy_unreadable' })

describe('installTenancy without a flag: the file decides, through readAppTenancy', () => {
  test("the installer's JSON-style output turns teams on (the acceptance failure)", async () => {
    const teams = memoryFs({ [TENANCY_FILE]: INSTALLER_TEAMS })
    expect(await installTenancy({ fs: teams, answers: {} })).toEqual({ column: 'tenant_id' })
    const renamed = memoryFs({
      [TENANCY_FILE]: INSTALLER_TEAMS.replace('"tenant_id"', '"team_id"'),
    })
    expect(await installTenancy({ fs: renamed, answers: {} })).toEqual({ column: 'team_id' })
  })

  test('bare, single-quoted, double-quoted and backtick keys are read the same way', async () => {
    for (const key of ['enabled', "'enabled'", '`enabled`', '"enabled"'])
      expect(
        await installTenancy({
          fs: memoryFs({ [TENANCY_FILE]: `export default { ${key}: true }` }),
          answers: {},
        }),
        key,
      ).toEqual({ column: DEFAULT_TENANT_COLUMN })
  })

  test('off for the skeleton template, false, empty, a comment-only switch or a longer key', async () => {
    for (const source of [
      SKELETON_OFF,
      'export default { "enabled": false }',
      'export default {}',
      '/* "enabled": true */ export default { enabled: false }',
      'export default { isEnabled: true }',
      'export default { "teamsEnabled": true }',
      '',
    ])
      expect(
        await installTenancy({ fs: memoryFs({ [TENANCY_FILE]: source }), answers: {} }),
        source,
      ).toBeUndefined()
    expect(await installTenancy({ fs: memoryFs({}), answers: {} })).toBeUndefined()
  })

  test('a computed switch or an unsafe column is never guessed: tenancy_unreadable', async () => {
    for (const source of [
      "export default { enabled: env('TEAMS') === 'true' }",
      'export default { enabled: true, column: "x; DROP" }',
      "export default { enabled: true, column: 'Team' }",
    ])
      await expect(
        installTenancy({ fs: memoryFs({ [TENANCY_FILE]: source }), answers: {} }),
        source,
      ).rejects.toEqual(unreadable)
  })

  test('any file text: the same answer (or the same refusal) as readAppTenancy', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 200 }), async (text) => {
        const fs = memoryFs({ [TENANCY_FILE]: `export default { enabled: true, column: ${text} }` })
        const direct = await readAppTenancy(fs).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        const viaInstaller = await installTenancy({ fs, answers: {} }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        expect(viaInstaller).toEqual(direct)
      }),
    )
  })
})

describe('installTenancy with a flag', () => {
  const teams = memoryFs({ [TENANCY_FILE]: INSTALLER_TEAMS.replace('tenant_id', 'team_id') })
  const off = memoryFs({ [TENANCY_FILE]: SKELETON_OFF.replace('tenant_id', 'org_id') })

  test('--no-tenancy wins over the file, even one it cannot read', async () => {
    expect(await installTenancy({ fs: teams, answers: { tenancy: false } })).toBeUndefined()
    const computed = memoryFs({ [TENANCY_FILE]: "export default { enabled: env('T') }" })
    expect(await installTenancy({ fs: computed, answers: { tenancy: false } })).toBeUndefined()
  })

  test('--tenancy wins over the file, keeping the column the file names', async () => {
    expect(await installTenancy({ fs: off, answers: { tenancy: true } })).toEqual({
      column: 'org_id',
    })
    expect(await installTenancy({ fs: teams, answers: { tenancy: true } })).toEqual({
      column: 'team_id',
    })
    expect(await installTenancy({ fs: memoryFs({}), answers: { tenancy: true } })).toEqual({
      column: DEFAULT_TENANT_COLUMN,
    })
    expect(
      await installTenancy({
        fs: memoryFs({ [TENANCY_FILE]: 'export default { enabled: false }' }),
        answers: { tenancy: true },
      }),
    ).toEqual({ column: DEFAULT_TENANT_COLUMN })
  })

  test('--tenancy with a file it cannot read for certain falls back to tenant_id', async () => {
    for (const source of [
      "export default { enabled: env('TEAMS') === 'true', column: env('COL') }",
      'export default { enabled: true, column: "x; DROP" }',
      'const c = { enabled: true }\nexport { c as default }',
      "import x from './x.ts'\nexport default { enabled: true, column: 'team_id' }",
    ])
      expect(
        await installTenancy({
          fs: memoryFs({ [TENANCY_FILE]: source }),
          answers: { tenancy: true },
        }),
        source,
      ).toEqual({ column: DEFAULT_TENANT_COLUMN })
  })

  test('--tenancy: any file text gives a plain lowercase column, never an error', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 200 }), async (text) => {
        for (const source of [text, `export default { enabled: true, column: ${text} }`]) {
          const result = await installTenancy({
            fs: memoryFs({ [TENANCY_FILE]: source }),
            answers: { tenancy: true },
          })
          expect(result?.column).toMatch(/^[a-z_][a-z0-9_]{0,62}$/)
        }
      }),
    )
  })

  test('a failure to read the file is not hidden behind the fallback', async () => {
    const broken: ReadableAppFs = {
      exists: async () => true,
      read: async () => {
        throw new Error('EACCES')
      },
    }
    await expect(installTenancy({ fs: broken, answers: { tenancy: true } })).rejects.toThrow(
      'EACCES',
    )
  })

  test('a non-boolean answer is ignored (the file decides)', async () => {
    expect(await installTenancy({ fs: off, answers: { tenancy: 'yes' } })).toBeUndefined()
    expect(await installTenancy({ fs: teams, answers: { tenancy: 1 } })).toEqual({
      column: 'team_id',
    })
  })
})

describe('installTenancy inside a real installer run', () => {
  let cleanup: (() => Promise<void>) | undefined
  afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
  })

  test("ctx.fs sees the app's file on disk and files staged earlier in the same run", async () => {
    const project = await tempProject()
    cleanup = project.cleanup
    await writeFiles(project.root, { [TENANCY_FILE]: INSTALLER_TEAMS })
    const seen: unknown[] = []
    const installer = defineInstaller({
      name: 'sample-addon',
      async install(ctx) {
        seen.push(await installTenancy(ctx))
        await ctx.fs.write(TENANCY_FILE, SKELETON_OFF, { overwrite: true })
        seen.push(await installTenancy(ctx))
      },
    })
    await runInstaller(installer, { projectRoot: project.root, dryRun: true })
    expect(seen).toEqual([{ column: 'tenant_id' }, undefined])
  })
})
