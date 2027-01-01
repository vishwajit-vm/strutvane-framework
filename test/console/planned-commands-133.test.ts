/**
 * #133: commands an application can't use must not look like real ones.
 *
 * 0.6.1 hid the seven planned database commands from `node strut list` and made running one
 * answer `framework_command_planned`. Still open: `node strut help <planned>` printed the full
 * help and exited 0, as if the command existed, and the three `strutvane.config.ts` (v1)
 * commands `make:resource`, `registry:build` and `registry:watch` were still listed in
 * applications, where they only refuse to run. The guard at the end catches the class: a
 * placeholder that is not planned must have a real implementation in the framework's
 * `strutvane.commands` module.
 */
import { afterAll, describe, expect, test } from 'vitest'
import { commands as frameworkCommands } from '../../src/commands.ts'
import { frameworkPlaceholders } from '../../src/console/commands/framework.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { isPlannedCommand } from '../../src/console/framework/scope.ts'
import { cleanupTempDirs, cli, makeProject, tempDir, writeFiles } from './helpers.ts'

afterAll(() => cleanupTempDirs())

const PLANNED = [
  'db:shell',
  'db:backup',
  'db:restore',
  'db:pull',
  'db:studio',
  'db:wipe',
  'migrate:squash',
]

const V1_ONLY = ['make:resource', 'registry:build', 'registry:watch']

/** A v2 application folder, as create-strutvane makes it (no `strutvane.config.ts`). */
function makeApplication(): string {
  const root = tempDir('sv-133-')
  writeFiles(root, {
    'package.json': '{ "name": "app-133", "private": true, "type": "module" }\n',
    'strut.js': '// app marker\n',
    'bootstrap/app.ts': 'export default {}\n',
  })
  return root
}

function listedNames(json: unknown): string[] {
  return ((json as { data: { commands: { name: string }[] } }).data.commands ?? []).map(
    (c) => c.name,
  )
}

describe('#133: help for a planned command', () => {
  test('`help <planned>` says it is planned and exits 1', async () => {
    const root = makeProject()
    for (const name of PLANNED) {
      const result = await cli(['help', name, '--json'], { cwd: root })
      expect(result.code, name).toBe(EXIT.FAILURE)
      expect(result.json().error?.code, name).toBe('framework_command_planned')
      expect(result.json().error?.message, name).toContain(`node strut ${name}`)
    }
  })

  test('`<planned> --help` answers the same way', async () => {
    const root = makeProject()
    const result = await cli(['db:wipe', '--help', '--json'], { cwd: root })
    expect(result.code).toBe(EXIT.FAILURE)
    expect(result.json().error?.code).toBe('framework_command_planned')
  })

  test('help for a shipped command still works', async () => {
    const root = makeProject()
    const result = await cli(['help', 'migrate:status', '--json'], { cwd: root })
    expect(result.code).toBe(EXIT.OK)
  })
})

describe('#133: v1-only commands in applications', () => {
  test('an application does not list make:resource, registry:build or registry:watch', async () => {
    const root = makeApplication()
    const all = await cli(['list', '--json'], { cwd: root })
    expect(all.code).toBe(EXIT.OK)
    const names = listedNames(all.json())
    for (const name of V1_ONLY) expect(names, name).not.toContain(name)
    expect(names).toContain('make:controller')
    const text = await cli(['list'], { cwd: root })
    for (const name of V1_ONLY) expect(text.stdout, name).not.toContain(name)
  })

  test('the namespace listings leave them out too', async () => {
    const root = makeApplication()
    const make = await cli(['make', '--json'], { cwd: root })
    expect(listedNames(make.json())).not.toContain('make:resource')
    const registry = await cli(['list', 'registry', '--json'], { cwd: root })
    expect(listedNames(registry.json())).not.toContain('registry:build')
  })

  test('a strutvane.config.ts project still lists them', async () => {
    const root = makeProject()
    const names = listedNames((await cli(['list', '--json'], { cwd: root })).json())
    for (const name of V1_ONLY) expect(names, name).toContain(name)
  })
})

describe('#133: every placeholder is either planned or implemented', () => {
  test('a non-planned framework placeholder has a real command in strutvane.commands', () => {
    const implemented = new Set(frameworkCommands.map((c) => c.name))
    const missing = frameworkPlaceholders
      .filter((placeholder) => !isPlannedCommand(placeholder))
      .map((placeholder) => placeholder.name)
      .filter((name) => !implemented.has(name))
    expect(missing).toEqual([])
  })

  test('the planned placeholders are exactly the seven known names', () => {
    const planned = frameworkPlaceholders.filter((c) => isPlannedCommand(c)).map((c) => c.name)
    expect(planned.sort()).toEqual([...PLANNED].sort())
  })
})
