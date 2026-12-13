/**
 * Acceptance D-03 (2026-12-13): in Docker mode the dev server never restarted, neither on an edit
 * from Windows nor on the files `node strut migrate` wrote, because Node's `--watch-path` relies
 * on file events that a Docker Desktop bind mount never delivers. With `STRUT_WATCH_POLLING=1`
 * (set by the generated compose file) `node strut dev` now restarts from a polling watcher.
 *
 * Proven here with real child processes: an edit, a new file and a removed file each restart the
 * server; a burst of files (one migrate) gives one restart; a crashed server waits for a change;
 * stopping ends the child and reports 143 / 130; and the switch itself.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import {
  changedFile,
  snapshotFiles,
  superviseWithPolling,
  usePollingWatch,
} from '../../src/runtime/poll-watch.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-poll-'))
  folders.push(root)
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'app', 'a.ts'), 'export const a = 1\n')
  return root
}

/** A server stand-in: logs each start to `starts.log`, then stays up (or exits with `code`). */
function server(root: string, code?: number): string {
  const file = join(root, 'server.mjs')
  writeFileSync(
    file,
    `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(root, 'starts.log'))}, 'start\\n')
${code === undefined ? 'setInterval(() => undefined, 1000)' : `process.exit(${code})`}
`,
  )
  return file
}

const starts = (root: string): number => {
  try {
    return readFileSync(join(root, 'starts.log'), 'utf8').split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

async function until(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('the switch', () => {
  test.each([
    ['1', true],
    ['true', true],
    ['YES', true],
    [' 1 ', true],
    ['0', false],
    ['false', false],
    ['', false],
    [undefined, false],
  ])('STRUT_WATCH_POLLING=%s → %s', (value, expected) => {
    expect(usePollingWatch({ STRUT_WATCH_POLLING: value })).toBe(expected)
  })
})

describe('snapshots', () => {
  test('a new, an edited and a removed file are each a change; nothing else is', () => {
    const root = folder()
    const paths = [join(root, 'app'), join(root, '.env')]
    const first = snapshotFiles(paths)
    expect(changedFile(first, snapshotFiles(paths))).toBeUndefined()
    writeFileSync(join(root, '.env'), 'APP_NAME=x\n')
    const second = snapshotFiles(paths)
    expect(changedFile(first, second)).toBe(join(root, '.env'))
    writeFileSync(join(root, 'app', 'a.ts'), 'export const a = 22\n')
    const third = snapshotFiles(paths)
    expect(changedFile(second, third)).toBe(join(root, 'app', 'a.ts'))
    rmSync(join(root, 'app', 'a.ts'))
    expect(changedFile(third, snapshotFiles(paths))).toBe(join(root, 'app', 'a.ts'))
    // A missing watched path is simply empty.
    expect(snapshotFiles([join(root, 'nope')]).size).toBe(0)
  })
})

describe('superviseWithPolling', () => {
  test('restarts on a change, once per burst, and stops with the signal (143)', async () => {
    const root = folder()
    const controller = new AbortController()
    const logs: string[] = []
    const done = superviseWithPolling({
      args: [server(root)],
      cwd: root,
      paths: [join(root, 'app')],
      signal: controller.signal,
      intervalMs: 50,
      log: (message) => logs.push(message),
    })
    await until(() => starts(root) === 1, 'the first start')

    writeFileSync(join(root, 'app', 'a.ts'), 'export const a = 2\n')
    await until(() => starts(root) === 2, 'a restart after an edit')
    expect(logs).toContain(`Restarting: ${join(root, 'app', 'a.ts')} changed`)

    // What one migrate writes: several files in a row restart once.
    for (const name of ['b', 'c', 'd']) {
      mkdirSync(join(root, 'app', name))
      writeFileSync(join(root, 'app', name, 'x.ts'), 'export {}\n')
      await sleep(10)
    }
    await until(() => starts(root) === 3, 'a restart after a burst')
    await sleep(400)
    expect(starts(root)).toBe(3)

    controller.abort('SIGTERM')
    expect(await done).toBe(143)
    // Nothing restarts after the stop.
    writeFileSync(join(root, 'app', 'a.ts'), 'export const a = 3\n')
    await sleep(300)
    expect(starts(root)).toBe(3)
  }, 60_000)

  test('a crashed server waits for a change, like Node watch mode; Ctrl+C reports 130', async () => {
    const root = folder()
    const controller = new AbortController()
    const logs: string[] = []
    const done = superviseWithPolling({
      args: [server(root, 3)],
      cwd: root,
      paths: [join(root, 'app')],
      signal: controller.signal,
      intervalMs: 50,
      log: (message) => logs.push(message),
    })
    await until(
      () => logs.some((line) => line.includes('exited (code 3)')),
      'the crash to be reported',
    )
    await sleep(300)
    expect(starts(root)).toBe(1)
    writeFileSync(join(root, 'app', 'a.ts'), 'export const a = 4\n')
    await until(() => starts(root) === 2, 'a start after the fix')
    controller.abort('SIGINT')
    expect(await done).toBe(130)
  }, 60_000)

  test('an already aborted signal starts nothing', async () => {
    const root = folder()
    const controller = new AbortController()
    controller.abort('SIGTERM')
    const code = await superviseWithPolling({
      args: [server(root)],
      cwd: root,
      paths: [join(root, 'app')],
      signal: controller.signal,
    })
    expect(code).toBe(143)
    expect(starts(root)).toBe(0)
  })
})
