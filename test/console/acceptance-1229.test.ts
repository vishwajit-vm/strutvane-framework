/**
 * CLI fixes from the 2026-12-29 acceptance run.
 *
 * - A-12: commands no framework release provides (db:shell, db:wipe, migrate:squash, …) were
 *   listed, and running one said "upgrade" when no version had them.
 * - A-13: `make:controller ReportController --resource` without a Report model printed
 *   `Model "{model}" does not exist ({path} is missing)`: a command's own message lost to a
 *   catalog entry it couldn't fill. Fixed for the whole class in `renderMessages`.
 */
import { afterAll, describe, expect, test } from 'vitest'
import { BUILTIN_COMMANDS } from '../../src/console/commands/builtins.ts'
import { EXIT } from '../../src/console/framework/exit-codes.ts'
import { CLI_MESSAGES_EN } from '../../src/console/framework/messages.ts'
import { fillable, renderMessages } from '../../src/console/framework/run.ts'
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

describe('A-12: planned commands are not listed', () => {
  test('list leaves out every planned command and keeps the shipped ones', async () => {
    const root = makeProject()
    const help = await cli(['list', '--json'], { cwd: root })
    const names = (help.json().data as { commands: { name: string }[] }).commands.map((c) => c.name)
    for (const name of PLANNED) expect(names, name).not.toContain(name)
    for (const name of ['migrate', 'migrate:status', 'migrate:fresh', 'db:seed'])
      expect(names).toContain(name)
    expect(help.json().data).toBeDefined()
    const text = await cli(['list'], { cwd: root })
    for (const name of PLANNED) expect(text.stdout).not.toContain(name)
  })

  test('running a planned command says it is planned, never "upgrade"', async () => {
    const root = makeProject({}, { dependencies: { '@strutvane/framework': '0.6.0' } })
    for (const name of PLANNED) {
      const result = await cli([name, '--json'], { cwd: root, env: { APP_ENV: 'local' } })
      expect(result.code, name).toBe(EXIT.FAILURE)
      expect(result.json().error?.code, name).toBe('framework_command_planned')
      expect(result.json().error?.message).toContain(`node strut ${name}`)
      expect(result.json().error?.hint ?? '').not.toContain('upgrade')
    }
  })

  test('the destructive planned names keep the production guard', () => {
    for (const name of ['db:wipe', 'db:restore'])
      expect(BUILTIN_COMMANDS.find((c) => c.name === name)?.destructive).toBe(true)
  })
})

describe('A-13: a message never shows an unfilled placeholder', () => {
  test('make:controller --resource without the model names it and its file', async () => {
    const root = tempDir('sv-a13-')
    writeFiles(root, {
      'package.json': '{ "name": "a13-app", "private": true, "type": "module" }\n',
      'strut.js': '// app marker\n',
      'bootstrap/app.ts': 'export default {}\n',
    })
    const result = await cli(['make:controller', 'ReportController', '--resource', '--json'], {
      cwd: root,
    })
    const error = result.json().error
    expect(error?.code).toBe('model_not_found')
    expect(error?.message).toContain('No model Report at app/models/report.ts.')
    expect(error?.message).toContain('leave out --resource for a plain controller')
    expect(`${error?.message} ${error?.hint ?? ''}`).not.toMatch(/\{[a-z]+\}/i)
  })

  test('every catalog code rendered with only a detail shows no raw {placeholder}', () => {
    const codes = new Set(
      Object.keys(CLI_MESSAGES_EN.messages)
        .filter((key) => key.startsWith('cli.error.'))
        .map((key) => key.slice('cli.error.'.length)),
    )
    for (const code of codes) {
      const rendered = renderMessages({
        code,
        exitCode: EXIT.FAILURE,
        params: { detail: 'The command explains itself.' },
        issues: [],
        error: undefined,
        unexpected: false,
      })
      expect(`${rendered.message} ${rendered.hint ?? ''}`, code).not.toMatch(
        /\{\s*[A-Za-z_]\w*\s*[,}]/,
      )
    }
  })

  test('fillable reads simple and plural arguments', () => {
    expect(fillable('Model "{model}" in {path}.', { model: 'Post', path: 'p' })).toBe(true)
    expect(fillable('Model "{model}" in {path}.', { model: 'Post' })).toBe(false)
    expect(fillable('{count, plural, one {# file} other {# files}}', { count: 2 })).toBe(true)
    expect(fillable('{count, plural, one {# file} other {# files}}', {})).toBe(false)
    expect(fillable(undefined, {})).toBe(true)
  })
})
