/**
 * The shared `config/tenancy.ts` reader (framework#151). Add-on installers used to parse the file
 * with their own regular expressions; eight of them missed the JSON-style form the installer
 * writes (`"enabled": true`) and built non-tenant tables in teams apps. These tests pin the forms a
 * real app has: the installer's output, the skeleton's template, and hand edits.
 */
import fc from 'fast-check'
import { afterEach, describe, expect, test } from 'vitest'
import { defineInstaller, runInstaller } from '../../src/devkit/installer.ts'
import {
  DEFAULT_TENANT_COLUMN,
  installTenancy,
  readAppTenancy,
  TENANCY_CONFIG_FILE,
  type TenancyReadFs,
  tenancyFromSource,
} from '../../src/devkit/tenancy.ts'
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

/** An in-memory {@link TenancyReadFs}. */
const memoryFs = (files: Readonly<Record<string, string>>): TenancyReadFs => ({
  exists: async (path) => Object.hasOwn(files, path),
  read: async (path) => {
    const text = files[path]
    if (text === undefined) throw new Error(`missing ${path}`)
    return text
  },
})

describe('tenancyFromSource', () => {
  test("the installer's JSON-style output turns teams on (the acceptance failure)", () => {
    expect(tenancyFromSource(INSTALLER_TEAMS)).toEqual({ column: 'tenant_id' })
    expect(tenancyFromSource(INSTALLER_TEAMS.replace('"tenant_id"', '"team_id"'))).toEqual({
      column: 'team_id',
    })
  })

  test('bare, single-quoted and backtick keys are read the same way', () => {
    for (const key of ['enabled', "'enabled'", '`enabled`', '"enabled"'])
      expect(tenancyFromSource(`export default { ${key}: true }`), key).toEqual({
        column: DEFAULT_TENANT_COLUMN,
      })
  })

  test('off for the skeleton template, false, missing, computed, comment-only or a longer key', () => {
    for (const source of [
      SKELETON_OFF,
      'export default { "enabled": false }',
      'export default {}',
      "export default { enabled: env('TEAMS') === 'true' }",
      '/* "enabled": true */ export default { enabled: false }',
      'export default { isEnabled: true }',
      'export default { "teamsEnabled": true }',
      '',
    ])
      expect(tenancyFromSource(source), source).toBeUndefined()
  })

  test('a column that is not a plain lowercase identifier never comes back', () => {
    for (const column of ['"x; DROP"', "'Team'", '"a-b"', '""'])
      expect(tenancyFromSource(`export default { enabled: true, column: ${column} }`)).toEqual({
        column: DEFAULT_TENANT_COLUMN,
      })
  })

  test('any text: never throws, and a column is always a safe identifier', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (text) => {
        const result = tenancyFromSource(`export default { enabled: true, column: ${text} }`)
        expect(result?.column).toMatch(/^[a-z_][a-z0-9_]{0,62}$/)
        const raw = tenancyFromSource(text)
        if (raw !== undefined) expect(raw.column).toMatch(/^[a-z_][a-z0-9_]{0,62}$/)
      }),
    )
  })
})

describe('readAppTenancy', () => {
  test('reads config/tenancy.ts; no file means no teams', async () => {
    expect(TENANCY_CONFIG_FILE).toBe('config/tenancy.ts')
    expect(await readAppTenancy(memoryFs({ [TENANCY_CONFIG_FILE]: INSTALLER_TEAMS }))).toEqual({
      column: 'tenant_id',
    })
    expect(await readAppTenancy(memoryFs({ [TENANCY_CONFIG_FILE]: SKELETON_OFF }))).toBeUndefined()
    expect(await readAppTenancy(memoryFs({}))).toBeUndefined()
  })
})

describe('installTenancy', () => {
  const teams = memoryFs({ [TENANCY_CONFIG_FILE]: INSTALLER_TEAMS.replace('tenant_id', 'team_id') })
  const off = memoryFs({ [TENANCY_CONFIG_FILE]: SKELETON_OFF.replace('tenant_id', 'org_id') })

  test('without an answer, the file decides', async () => {
    expect(await installTenancy({ fs: teams, answers: {} })).toEqual({ column: 'team_id' })
    expect(await installTenancy({ fs: off, answers: {} })).toBeUndefined()
    expect(await installTenancy({ fs: memoryFs({}), answers: {} })).toBeUndefined()
  })

  test('--no-tenancy wins over the file', async () => {
    expect(await installTenancy({ fs: teams, answers: { tenancy: false } })).toBeUndefined()
  })

  test('--tenancy wins over the file, keeping the column the file names', async () => {
    expect(await installTenancy({ fs: off, answers: { tenancy: true } })).toEqual({
      column: 'org_id',
    })
    expect(await installTenancy({ fs: memoryFs({}), answers: { tenancy: true } })).toEqual({
      column: DEFAULT_TENANT_COLUMN,
    })
  })

  test('a non-boolean answer is ignored (the file decides)', async () => {
    expect(await installTenancy({ fs: off, answers: { tenancy: 'yes' } })).toBeUndefined()
  })

  describe('inside a real installer run', () => {
    let cleanup: (() => Promise<void>) | undefined
    afterEach(async () => {
      await cleanup?.()
      cleanup = undefined
    })

    test("ctx.fs sees the app's file on disk and files staged earlier in the same run", async () => {
      const project = await tempProject()
      cleanup = project.cleanup
      await writeFiles(project.root, { [TENANCY_CONFIG_FILE]: INSTALLER_TEAMS })
      const seen: unknown[] = []
      const installer = defineInstaller({
        name: 'sample-addon',
        async install(ctx) {
          seen.push(await installTenancy(ctx))
          await ctx.fs.write(TENANCY_CONFIG_FILE, SKELETON_OFF, { overwrite: true })
          seen.push(await installTenancy(ctx))
        },
      })
      await runInstaller(installer, { projectRoot: project.root, dryRun: true })
      expect(seen).toEqual([{ column: 'tenant_id' }, undefined])
    })
  })
})
