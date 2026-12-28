/**
 * The lazily loaded built-in commands (issue #35): the generated manifest must match what the
 * commands declare, and a stand-in must behave like the command it stands for.
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { BUILTIN_COMMANDS } from '../../src/console/commands/builtins.ts'
import { type BuiltinManifestEntry, lazyCommands } from '../../src/console/commands/lazy-command.ts'
import { BUILTIN_SOURCES } from '../../src/console/commands/sources.ts'
import { type AnyCommand, defineCommand } from '../../src/console/framework/command.ts'
import { ROOT } from '../commands/helpers.ts'
import { cleanupTempDirs, cli, tempDir } from './helpers.ts'

/** Everything but `run`, as the help renderer and the parser see it. */
function metadataOf(command: AnyCommand): Omit<AnyCommand, 'run'> {
  const { run: _run, ...metadata } = command
  return metadata
}

describe('the generated manifest', () => {
  test('is up to date for Linux, macOS and Windows (node scripts/command-manifest.mjs --check)', () => {
    const check = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts', 'command-manifest.mjs'), '--check'],
      { encoding: 'utf8', timeout: 120_000 },
    )
    expect(check.stderr).toBe('')
    expect(check.status).toBe(0)
  })

  test('every stand-in has exactly the metadata its command declares, in the same order', async () => {
    const real: AnyCommand[] = []
    for (const load of Object.values(BUILTIN_SOURCES)) real.push(...(await load()))
    expect(BUILTIN_COMMANDS.map((c) => c.name)).toEqual(real.map((c) => c.name))
    // toStrictEqual: an explicit `undefined` or a reordered key would change help or parsing.
    expect(BUILTIN_COMMANDS.map(metadataOf)).toStrictEqual(real.map(metadataOf))
    for (const [i, command] of BUILTIN_COMMANDS.entries()) {
      expect(Object.keys(command)).toEqual(Object.keys(real[i] as AnyCommand))
    }
  })
})

/** A source whose loads are counted, returning commands that record the context they ran with. */
function countingSource(names: readonly string[]) {
  const state = { loads: 0, fail: false, ran: [] as string[] }
  const load = async (): Promise<readonly AnyCommand[]> => {
    state.loads += 1
    if (state.fail) throw new Error('the source failed to import')
    return names.map((name) =>
      defineCommand({
        name,
        description: `real ${name}`,
        requiresProject: false,
        run: (ctx) => {
          state.ran.push(ctx.command)
          return { data: { ran: name } }
        },
      }),
    )
  }
  return { state, load }
}

const entry = (name: string, source = 'demo'): BuiltinManifestEntry => ({
  source,
  command: {
    name,
    description: `Demo ${name}`,
    requiresProject: false,
    flags: { a: { type: 'boolean' } },
  },
})

/** Run a stand-in through the real runner, outside any project. */
async function runThrough(builtins: readonly AnyCommand[], argv: readonly string[]) {
  const cwd = tempDir('sv-lazy-')
  try {
    return await cli(argv, { cwd, builtins })
  } finally {
    cleanupTempDirs()
  }
}

describe('lazyCommands', () => {
  test('a source is imported only when one of its commands runs, and then only once', async () => {
    const demo = countingSource(['demo:one', 'demo:two'])
    const builtins = lazyCommands(
      [entry('demo:one'), entry('demo:two')],
      { demo: demo.load },
      'linux',
    )
    expect(builtins.map((c) => c.name)).toEqual(['demo:one', 'demo:two'])
    expect(Object.isFrozen(builtins)).toBe(true)
    // Listing and help read the metadata only.
    expect((await runThrough(builtins, ['list'])).stdout).toContain('Demo demo:one')
    expect((await runThrough(builtins, ['demo:two', '--help'])).code).toBe(0)
    expect(demo.state.loads).toBe(0)

    const one = await runThrough(builtins, ['demo:one', '--json'])
    expect(one.code).toBe(0)
    expect(one.json().data).toEqual({ ran: 'demo:one' })
    expect((await runThrough(builtins, ['demo:two'])).code).toBe(0)
    expect(demo.state.ran).toEqual(['demo:one', 'demo:two'])
    expect(demo.state.loads).toBe(1)
  })

  test('a failed import fails the command and is retried on the next run', async () => {
    const demo = countingSource(['demo:one'])
    demo.state.fail = true
    const builtins = lazyCommands([entry('demo:one')], { demo: demo.load }, 'linux')
    const failed = await runThrough(builtins, ['demo:one', '--json'])
    expect(failed.code).not.toBe(0)
    expect(failed.json().ok).toBe(false)
    demo.state.fail = false
    expect((await runThrough(builtins, ['demo:one'])).code).toBe(0)
    expect(demo.state.loads).toBe(2)
  })

  test('a source that no longer provides a listed command says how to regenerate the manifest', async () => {
    const demo = countingSource(['demo:other'])
    const [stale] = lazyCommands([entry('demo:one')], { demo: demo.load }, 'linux')
    await expect(Promise.resolve(stale?.run({} as never))).rejects.toThrow(
      /"demo:one", but its source "demo" does not provide it\. Regenerate it with: node scripts\/command-manifest\.mjs/,
    )
  })

  test('an unknown source is refused when the registry is built (fail closed)', () => {
    expect(() => lazyCommands([entry('demo:one', 'nowhere')], {}, 'linux')).toThrow(
      /unknown source "nowhere"/,
    )
    // Inherited properties are not sources.
    expect(() => lazyCommands([entry('demo:one', 'toString')], {}, 'linux')).toThrow(
      /unknown source "toString"/,
    )
  })

  test('the Windows variant replaces only the fields it names, on Windows only, in place', () => {
    const demo = countingSource(['demo:one'])
    const manifest: BuiltinManifestEntry[] = [
      {
        source: 'demo',
        command: { name: 'demo:one', description: 'd', details: 'posix', examples: ['p'] },
        win32: { details: 'windows' },
      },
    ]
    const [posix] = lazyCommands(manifest, { demo: demo.load }, 'darwin')
    const [windows] = lazyCommands(manifest, { demo: demo.load }, 'win32')
    expect(posix?.details).toBe('posix')
    expect(windows?.details).toBe('windows')
    expect(windows?.examples).toEqual(['p'])
    expect(Object.keys(windows ?? {})).toEqual([
      'name',
      'description',
      'details',
      'examples',
      'run',
    ])
  })
})
