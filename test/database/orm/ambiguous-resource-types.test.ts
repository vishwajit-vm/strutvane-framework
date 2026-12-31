/**
 * Two tables sharing one resource type (`people` and `persons` → `person`; RFC-0027 §3.3.2,
 * §10 Q3). The catalog describes neither, so the role map can't apply to them. Boot warns, and
 * from 0.6 stops (`ambiguous_resource_type`) only when the app opted in to the role map and a
 * clashing table is served by the generated controller without a policy file: there the opt-in
 * would silently not apply. Every other case keeps the warning (it already fails closed).
 *
 * Unit tests for the decision, then a real boot on SQLite (the check reads the schema snapshot
 * `migrate` writes; the engine does not change the decision).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { type CommandContextLike, commands } from '../../../src/commands.ts'
import { configureOrm, registerSchema } from '../../../src/database/index.ts'
import { Application } from '../../../src/foundation/application.ts'
import {
  type AmbiguousResourceTypesCheck,
  checkAmbiguousResourceTypes,
  governedModels,
} from '../../../src/http/app/ambiguous-resource-types.ts'
import { APP_KEY } from '../../app/helpers.ts'

const folders: string[] = []
const apps: Application[] = []
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((application) => application.shutdown()))
})
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-ambiguous-'))
  folders.push(root)
  return root
}

function write(root: string, file: string, text: string): void {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const PEOPLE = [{ type: 'person', tables: ['people', 'persons'] }]
const RESOURCES = [
  { model: 'Person', table: 'people' },
  { model: 'Persona', table: 'persons' },
  { model: 'Ticket', table: 'tickets' },
]

function check(
  overrides: Partial<AmbiguousResourceTypesCheck>,
): AmbiguousResourceTypesCheck & { readonly warnings: string[] } {
  const warnings: string[] = []
  return {
    access: 'role-map',
    ambiguous: PEOPLE,
    resources: RESOURCES,
    governed: async () => false,
    warn: (message) => warnings.push(message),
    ...overrides,
    warnings,
  }
}

describe('the ambiguous-type decision', () => {
  test('role-map + a clashing table without a policy file stops the boot, naming the models', async () => {
    const input = check({ governed: async (model) => model === 'Persona' })
    await expect(checkAmbiguousResourceTypes(input)).rejects.toMatchObject({
      name: 'BootError',
      code: 'ambiguous_resource_type',
    })
    const error = await checkAmbiguousResourceTypes(input).catch((caught: unknown) => caught)
    expect(String((error as Error).message)).toContain('Person (people) has no policy file')
    expect(String((error as Error).message)).not.toContain('Persona')
    expect((error as { hint: string }).hint).toContain('node strut make:policy')
    expect(input.warnings).toEqual([])
  })

  test('the default admin-only keeps the warning, whatever the policies', async () => {
    const input = check({ access: 'admin-only' })
    await checkAmbiguousResourceTypes(input)
    expect(input.warnings).toHaveLength(1)
    expect(input.warnings[0]).toContain('The tables people and persons share the resource name')
  })

  test('role-map where every clashing model has a policy file or controller: a warning', async () => {
    const asked: string[] = []
    const input = check({
      governed: async (model) => {
        asked.push(model)
        return true
      },
    })
    await checkAmbiguousResourceTypes(input)
    expect(input.warnings).toHaveLength(1)
    // Only the clashing tables' models are looked at, never an unrelated one.
    expect(asked.sort()).toEqual(['Person', 'Persona'])
  })

  test('role-map where no generated resource serves a clashing table: a warning', async () => {
    const input = check({ resources: [{ model: 'Ticket', table: 'tickets' }] })
    await checkAmbiguousResourceTypes(input)
    expect(input.warnings).toHaveLength(1)
  })

  test('no clash: nothing is said and nothing is looked up', async () => {
    const input = check({
      ambiguous: [],
      governed: async () => {
        throw new Error('not asked')
      },
    })
    await checkAmbiguousResourceTypes(input)
    expect(input.warnings).toEqual([])
  })

  test('governedModels: an own controller or a discovered policy counts, nothing else', async () => {
    const root = folder()
    write(root, 'app/http/controllers/blog-post.controller.ts', 'export {}\n')
    const discovered = new Set(['Person'])
    const governed = governedModels(root, async (model) =>
      discovered.has(model) ? { view: () => true } : undefined,
    )
    expect(await governed('BlogPost')).toBe(true)
    expect(await governed('Person')).toBe(true)
    expect(await governed('Persona')).toBe(false)
  })
})

const MIGRATION = (
  table: string,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('${table}', (t) => {
      t.id()
      t.string('name', 50)
    })
  },
  down(schema) { schema.dropIfExists('${table}') },
})
`

async function migrate(root: string, env: Readonly<Record<string, string>>): Promise<void> {
  const command = commands.find((candidate) => candidate.name === 'migrate')
  if (command === undefined) throw new Error('no migrate command')
  const quiet = (): undefined => undefined
  const ctx: CommandContextLike = {
    flags: {},
    appEnv: 'testing',
    services: { env: { ...env, APP_ENV: 'testing', DB_MIGRATION_REPLAY_TIMEOUT: '2min' } },
    requireProject: () => ({ root }),
    out: { line: quiet, success: quiet, info: quiet, warn: quiet, table: quiet },
  }
  await command.run(ctx)
  registerSchema({ version: 1, tables: {} })
  configureOrm({ tenancy: false })
}

const ENV = { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/database.sqlite' }

async function app(access: string, policies: readonly string[]): Promise<Application> {
  const root = folder()
  write(root, 'database/migrations/2026_01_01_000000_create_people_table.ts', MIGRATION('people'))
  write(root, 'database/migrations/2026_01_02_000000_create_persons_table.ts', MIGRATION('persons'))
  write(root, 'config/auth.ts', `export default { generatedResources: '${access}' }\n`)
  await migrate(root, ENV)
  // What `migrate` writes for a model each table has (written by hand: no model files here).
  write(
    root,
    '.strutvane/resources.json',
    JSON.stringify({
      version: 1,
      resources: [
        { model: 'Person', table: 'people' },
        { model: 'Persona', table: 'persons' },
      ],
    }),
  )
  for (const model of policies)
    write(
      root,
      `app/policies/${model.toLowerCase()}.policy.ts`,
      `export default class ${model}Policy { viewAny() { return false } }\n`,
    )
  const application = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY, ...ENV },
  }).create()
  apps.push(application)
  return application
}

describe('boot with two tables of one resource type (SQLite)', () => {
  test('role-map and a policy-less generated resource: boot stops', async () => {
    const application = await app('role-map', ['Persona'])
    await expect(application.boot()).rejects.toMatchObject({
      name: 'BootError',
      code: 'ambiguous_resource_type',
    })
  })

  test('role-map with a policy file for each model: boot goes on (warning only)', async () => {
    const application = await app('role-map', ['Person', 'Persona'])
    await expect(application.boot()).resolves.toBeUndefined()
  })

  test('admin-only (the default): boot goes on (warning only)', async () => {
    const application = await app('admin-only', [])
    await expect(application.boot()).resolves.toBeUndefined()
  })
})
