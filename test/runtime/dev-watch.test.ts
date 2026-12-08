/**
 * What `node strut dev` hands Node's watch mode (acceptance H-08, 2026-12-06): a watched file was
 * logged by Node as "Change detected in '….strutvane\resources.json\resources.json'", because
 * Node joins every watched path with the changed file's name. `.strutvane` is now watched as a
 * folder, so the logged path is the real one.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { APPLICATION_WATCH, devWatchArgs } from '../../src/commands.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A temporary application layout with the folders and files `node strut dev` watches. */
function appLayout(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sv-dev-watch-')))
  // Retries: on Windows the folder stays locked for a moment after the watcher process exits.
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
  for (const folder of ['app', 'config', 'routes', '.strutvane']) mkdirSync(join(root, folder))
  writeFileSync(join(root, '.strutvane', 'resources.json'), '{"resources":[]}\n')
  writeFileSync(join(root, '.env'), 'APP_ENV=local\n')
  return root
}

describe('node strut dev: watch paths (H-08)', () => {
  test('.strutvane is watched as a folder; missing entries are left out', () => {
    const root = appLayout()
    const args = devWatchArgs(root, APPLICATION_WATCH)
    expect(args).toEqual([
      `--watch-path=${join(root, 'app')}`,
      `--watch-path=${join(root, 'config')}`,
      `--watch-path=${join(root, 'routes')}`,
      `--watch-path=${join(root, '.strutvane')}`,
      `--watch-path=${join(root, '.env')}`,
    ])
    // No path inside a folder is watched as a file: Node would log it with its name doubled.
    expect(args.some((arg) => arg.endsWith('resources.json'))).toBe(false)
  })

  test("Node's watch mode logs the real path of a changed resources.json", async () => {
    const root = appLayout()
    writeFileSync(join(root, 'main.mjs'), 'setInterval(() => {}, 1000)\n')
    const child: ChildProcess = spawn(
      process.execPath,
      [...devWatchArgs(root, APPLICATION_WATCH), join(root, 'main.mjs')],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    // Runs before the folder is removed (cleanups run in reverse), and waits for the exit, so
    // the watcher no longer holds the folder open.
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    cleanups.push(async () => {
      child.kill()
      await exited
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    const resources = join(root, '.strutvane', 'resources.json')
    // Only the path is matched, never Node's wording around it ("Change detected in …" may change
    // between Node 24 and 26). Node quotes the path the way util.inspect would, so backslashes are
    // doubled on Windows: undo that before comparing.
    const pathLine = (): string | undefined =>
      output
        .split(/\r?\n/)
        .map((entry) => entry.replaceAll('\\\\', '\\'))
        .find((entry) => entry.includes(resources))
    // Rewrite the file until watch mode reports it: the watcher may need a moment to start,
    // more so on a loaded machine.
    const deadline = Date.now() + 20_000
    let line: string | undefined
    for (let round = 0; line === undefined && Date.now() < deadline; round += 1) {
      writeFileSync(resources, `{"resources":[],"round":${round}}\n`)
      await new Promise((resolve) => setTimeout(resolve, 400))
      line = pathLine()
    }
    expect(line, output).toBeDefined()
    // Before H-08 the logged path was the file's name joined onto itself.
    expect(line).not.toContain(join(resources, 'resources.json'))
  }, 30_000)
})
