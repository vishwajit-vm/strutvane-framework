/**
 * Golden output of the command line's help, listings, parsing errors and exit codes (issue #35).
 *
 * Built-in commands are registered from a small static manifest and load their implementation
 * only when they run (`src/console/commands/builtins.ts`). These files were recorded from the
 * eager registry, before that change, so any drift in what `node strut list`, `help <command>`,
 * `<command> --help`, `--json` help, usage errors or exit codes print fails here, byte for byte.
 *
 * The version is pinned so a release does not touch the files. To accept an intended change in
 * help text: `npx vitest run test/console/command-help.golden.test.ts -u`, then review the diff.
 */
import { afterAll, describe, expect, test } from 'vitest'
import { cleanupTempDirs, cli, makeProject, tempDir } from './helpers.ts'

afterAll(cleanupTempDirs)

const VERSION = '0.0.0-golden'
const golden = (name: string): string => `./__golden__/${name}.snap`

/** Run each command line and render code, stdout and stderr as one readable transcript. */
async function transcript(cwd: string, lines: readonly (readonly string[])[]): Promise<string> {
  const parts: string[] = []
  for (const argv of lines) {
    const result = await cli(argv, { cwd, version: VERSION })
    parts.push(
      `$ node strut ${argv.join(' ')}`,
      `exit ${result.code}`,
      '--- stdout',
      result.stdout,
      '--- stderr',
      result.stderr,
      '',
    )
  }
  return parts.join('\n')
}

describe('help, listings and usage errors are unchanged by the lazy registry', () => {
  test('outside a project', async () => {
    const outside = tempDir('sv-golden-')
    const text = await transcript(outside, [
      ['--version'],
      ['list'],
      ['help', '--json'],
      ['help', 'make:model'],
      ['make:model', '--help'],
      ['make', 'model', '--help'],
      ['make'],
      ['about', '--help'],
      ['help', 'queue:work', '--json'],
      ['route:list', '--help'],
      ['key:generate', '--help'],
      ['migrate:fresh', '--help'],
      ['add', '--help'],
      ['nope'],
      ['make:modle'],
      ['m'],
      ['make:model', '--bogus'],
      ['make:model', '--json', '--bogus'],
    ])
    await expect(text).toMatchFileSnapshot(golden('cli-help.outside'))
  })

  test('inside a project (no app, no packages)', async () => {
    const root = makeProject()
    const text = await transcript(root, [
      ['list'],
      ['help', 'db:seed'],
      ['migrate'],
      ['migrate:fresh'],
      ['migrate:fresh', '--json'],
      ['make:model'],
      ['make:model', 'Invoice', 'number:string', '--dry-run', '--json', '--rogue'],
      ['install:nothing'],
    ])
    await expect(text).toMatchFileSnapshot(golden('cli-help.project'))
  })
})
