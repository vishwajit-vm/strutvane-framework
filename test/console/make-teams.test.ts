/**
 * Generators in an app with teams (`config/tenancy.ts` enabled), acceptance 2026-12-15:
 *
 * - B-01: `make:migration create_*_table` writes `t.tenant()` (the app's tenant column), or with
 *   `--global` the shared form `{ global: true }`; without teams nothing changes.
 * - B-03: `make:policy` writes rules by team role for a team table (the platform admin never
 *   reaches team rows), and keeps the admin form for a table every team shares.
 * - B-04: the seeder of a team table seeds only inside a team and otherwise skips with the
 *   command to run, so `node strut migrate` no longer warns on every run.
 *
 * `config/tenancy.ts` is read as text, never run, by devkit's reader (RFC-0029 §2; its own suite is
 * test/devkit/app-tenancy.test.ts). This file covers the generators' side of it, with the
 * shapes a developer writes (comments, quotes, computed values).
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, test } from 'vitest'
import { appTenancy } from '../../src/console/make/app-tenancy.ts'
import { isTeamTable, policyStub } from '../../src/console/make/migration-first.ts'
import { tenancyFromSources } from '../../src/devkit/app-tenancy.ts'
import { sourceUrl } from '../commands/helpers.ts'
import { cleanupTempDirs, cli, makeProject, read } from './helpers.ts'

afterAll(cleanupTempDirs)

const TEAMS = "export default { enabled: true, column: 'tenant_id' }\n"

/** A migration-first project, with teams unless `tenancy` says otherwise. */
const teamsApp = (files: Readonly<Record<string, string>> = {}, tenancy: string | null = TEAMS) =>
  makeProject({
    '.strutvane/schema.json': '{"version":1,"tables":{}}\n',
    ...(tenancy === null ? {} : { 'config/tenancy.ts': tenancy }),
    ...files,
  })

/** The create migration of `table`; `second` is its place among migrations made at the test clock. */
const MIGRATION = (table: string, second = 0) =>
  `database/migrations/2026_11_14_09300${second}_create_${table}_table.ts`

describe("appTenancy: devkit's reader over the app folder (RFC-0029 §2)", () => {
  test('enabled: true turns teams on, with the column it names or tenant_id', () => {
    const tenancy = (source: string) => tenancyFromSources({ tenancy: source, index: undefined })
    expect(tenancy(TEAMS)).toEqual({ column: 'tenant_id' })
    expect(tenancy('export default { "enabled": true, "column": "team_id" }')).toEqual({
      column: 'team_id',
    })
    expect(tenancy('export default {\n  enabled: true,\n}\n')).toEqual({ column: 'tenant_id' })
  })

  test('appTenancy reads the app folder; no file means no teams', () => {
    expect(appTenancy(teamsApp())).toEqual({ column: 'tenant_id' })
    expect(appTenancy(teamsApp({}, null))).toBeUndefined()
  })

  test('a computed enabled stops the generator with the fix (exit 3), never a guessed "off"', async () => {
    const root = teamsApp({}, "export default { enabled: process.env.TEAMS === 'on' }\n")
    expect(() => appTenancy(root)).toThrow(expect.objectContaining({ code: 'tenancy_unreadable' }))
    const r = await cli(['make:migration', 'create_projects_table'], { cwd: root })
    expect(r.code).toBe(3)
    expect(r.stdout + r.stderr).toContain('enabled is computed')
    expect(r.stdout + r.stderr).toContain('Write enabled: true or enabled: false')
    expect(existsSync(join(root, MIGRATION('projects')))).toBe(false)
  })
})

describe('make:migration in a teams app (B-01, B-04)', () => {
  test('create_*_table gets t.tenant(), and its seeder seeds inside a team or skips', async () => {
    const root = teamsApp()
    const r = await cli(['make:migration', 'create_projects_table', '--seeder'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const migration = read(root, MIGRATION('projects'))
    expect(migration).toMatch(/t\.id\(\)\n\s+t\.tenant\(\)\n\s+t\.timestamps\(\)/)
    expect(migration).toContain('Teams are on (config/tenancy.ts)')
    expect(migration).not.toMatch(/^\s*\{ global: true \},?$/m)
    expect(isTeamTable(root, 'projects')).toBe(true)
    const seeder = read(root, 'database/seeders/project.seeder.ts')
    expect(seeder).toContain('async run({ tenantId, skip })')
    expect(seeder).toContain(
      "if (tenantId === undefined)\n      return skip(\n        'projects rows belong to a team: run node strut db:seed --class ProjectSeeder --tenant <team id>',",
    )
    expect(seeder).toContain('ProjectFactory.count(10).create()')
  })

  test('a tenant column of another name is passed to t.tenant()', async () => {
    const root = teamsApp({}, "export default { enabled: true, column: 'team_id' }\n")
    expect((await cli(['make:migration', 'create_projects_table'], { cwd: root })).code).toBe(0)
    expect(read(root, MIGRATION('projects'))).toContain("t.tenant('team_id')")
  })

  test('--global writes data every team shares, with a plain seeder', async () => {
    const root = teamsApp()
    const r = await cli(['make:migration', 'create_countries_table', '--global', '--seeder'], {
      cwd: root,
    })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const migration = read(root, MIGRATION('countries'))
    expect(migration).toContain('{ global: true },')
    expect(migration).not.toMatch(/^\s*t\.tenant\(/m)
    expect(isTeamTable(root, 'countries')).toBe(false)
    expect(read(root, 'database/seeders/country.seeder.ts')).not.toContain('tenantId')
  })

  test('without teams (no file, or enabled: false) the stubs are unchanged', async () => {
    for (const tenancy of [null, 'export default { enabled: false }\n']) {
      const root = teamsApp({}, tenancy)
      const r = await cli(['make:migration', 'create_projects_table', '--seeder', '--global'], {
        cwd: root,
      })
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const migration = read(root, MIGRATION('projects'))
      expect(migration).not.toContain('t.tenant(')
      expect(migration).not.toContain('global: true')
      expect(migration).not.toContain('Teams are on')
      expect(read(root, 'database/seeders/project.seeder.ts')).not.toContain('tenantId')
    }
  })
})

describe('make:policy and make:model in a teams app (B-03)', () => {
  test('a team table gets rules by team role; a shared table keeps the admin form', async () => {
    const root = teamsApp({
      'app/models/project.ts': 'export class Project {}\n',
      'app/models/country.ts': 'export class Country {}\n',
    })
    await cli(['make:migration', 'create_projects_table'], { cwd: root })
    await cli(['make:migration', 'create_countries_table', '--global'], {
      cwd: root,
      now: Date.UTC(2026, 10, 15),
    })
    const r = await cli(['make:policy', 'Project'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const team = read(root, 'app/policies/project.policy.ts')
    expect(team).toContain(
      "import { type AuthUser, currentTeam, hasTeamRole } from '@strutvane/framework'",
    )
    expect(team).toContain("return inCurrentTeam(user, project) && hasTeamRole(user, 'owner')")
    expect(team).not.toContain('hasAdminRole')
    // A list scope that says what view() says: the row's team is the current one.
    expect(team).toContain("[{ column: 'tenant_id', equals: team }]")

    const c = await cli(['make:policy', 'Country'], { cwd: root })
    expect(c.code, c.stdout + c.stderr).toBe(0)
    expect(read(root, 'app/policies/country.policy.ts')).toContain('hasAdminRole(user)')
  })

  test('a table whose create migration is not found keeps the admin form (never team rules)', async () => {
    // The model exists, the migration doesn't (yet, or under another name): no t.tenant() is
    // known, so team owners must not get rules that would reach rows every team shares.
    const root = teamsApp({ 'app/models/project.ts': 'export class Project {}\n' })
    const r = await cli(['make:policy', 'Project'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const policy = read(root, 'app/policies/project.policy.ts')
    expect(policy).toContain('hasAdminRole(user)')
    expect(policy).not.toContain('hasTeamRole')
  })

  test("the team policy checks the row's team too, and fails closed without the column", async () => {
    const TEAM = '0193a0b2-0000-7000-8000-00000000000a'
    const OTHER = '0193a0b2-0000-7000-8000-00000000000b'
    for (const column of ['tenant_id', 'team_id']) {
      const root = teamsApp()
      const file = join(root, `${column}.policy.ts`)
      writeFileSync(
        file,
        policyStub('projects', 'team', undefined, { tenantColumn: column })
          .replace("'@strutvane/framework'", `'${sourceUrl('index.ts')}'`)
          .replace(/^import type .*$/m, ''),
      )
      const module = (await import(pathToFileURL(file).href)) as {
        default: new () => Record<string, (...args: unknown[]) => unknown>
      }
      const policy = new module.default()
      const owner = { id: '1', type: 'user', roles: ['owner'], tenantId: TEAM, attrs: {} }
      const member = { ...owner, roles: ['member'] }
      const outside = { ...owner, tenantId: undefined }
      const mine = { id: 1, [column]: TEAM }
      const theirs = { id: 2, [column]: OTHER }
      const untagged = { id: 3 }
      expect(policy['viewScope']?.(owner), column).toEqual([{ column, equals: TEAM }])
      expect(policy['viewScope']?.(outside), column).toBe(false)
      expect(policy['view']?.(member, mine), column).toBe(true)
      expect(policy['update']?.(owner, mine), column).toBe(true)
      expect(policy['update']?.(member, mine), column).toBe(false)
      for (const ability of ['view', 'update', 'delete'])
        for (const row of [theirs, untagged]) {
          expect(policy[ability]?.(owner, row), `${column} ${ability}`).toBe(false)
          expect(policy[ability]?.(outside, mine), `${column} ${ability}`).toBe(false)
        }
    }
  })

  test('an explicit --template wins; --template team works without teams too', async () => {
    const root = teamsApp({ 'app/models/project.ts': 'export class Project {}\n' })
    expect((await cli(['make:policy', 'Project', '--template', 'owner'], { cwd: root })).code).toBe(
      0,
    )
    expect(read(root, 'app/policies/project.policy.ts')).toContain('hasAdminRole(user)')

    const plain = teamsApp({ 'app/models/project.ts': 'export class Project {}\n' }, null)
    expect((await cli(['make:policy', 'Project', '--template', 'team'], { cwd: plain })).code).toBe(
      0,
    )
    expect(read(plain, 'app/policies/project.policy.ts')).toContain('hasTeamRole')
    // Without teams the default stays the admin form.
    const other = teamsApp({ 'app/models/project.ts': 'export class Project {}\n' }, null)
    expect((await cli(['make:policy', 'Project'], { cwd: other })).code).toBe(0)
    expect(read(other, 'app/policies/project.policy.ts')).toContain('hasAdminRole')
  })

  test('make:model: a team table with a team seeder and policy; --no-tenant makes shared data', async () => {
    const root = teamsApp()
    const r = await cli(['make:model', 'Project', '--no-test'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(read(root, MIGRATION('projects'))).toContain('t.tenant()')
    expect(read(root, 'database/seeders/project.seeder.ts')).toContain('tenantId === undefined')
    expect(read(root, 'app/policies/project.policy.ts')).toContain('hasTeamRole')

    const shared = await cli(['make:model', 'Country', '--no-tenant', '--no-test'], { cwd: root })
    expect(shared.code, shared.stdout + shared.stderr).toBe(0)
    // Made in the same (test clock) second as projects: the next free second (framework#200).
    expect(read(root, MIGRATION('countries', 1))).toContain('{ global: true },')
    expect(read(root, 'database/seeders/country.seeder.ts')).not.toContain('tenantId')
    expect(read(root, 'app/policies/country.policy.ts')).toContain('hasAdminRole')
  })

  test('make:model --no-migration writes the admin policy: there is no migration to check', async () => {
    const root = teamsApp()
    const r = await cli(['make:model', 'Invoice', '--no-migration', '--no-test'], { cwd: root })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(existsSync(join(root, MIGRATION('invoices')))).toBe(false)
    const policy = read(root, 'app/policies/invoice.policy.ts')
    expect(policy).toContain('hasAdminRole')
    expect(policy).not.toContain('hasTeamRole')
  })

  test('make:seeder --model for a team table writes the team seeder', async () => {
    const root = teamsApp({ 'app/models/project.ts': 'export class Project {}\n' })
    await cli(['make:migration', 'create_projects_table'], { cwd: root })
    const r = await cli(['make:seeder', 'ProjectSeeder', '--model', 'Project'], {
      cwd: root,
      now: Date.UTC(2026, 10, 15),
    })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(existsSync(join(root, 'database/seeders/project.seeder.ts'))).toBe(true)
    expect(read(root, 'database/seeders/project.seeder.ts')).toContain('tenantId === undefined')
  })
})
