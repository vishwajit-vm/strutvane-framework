/**
 * `killProcessTree()` (RFC-0029 §5.2): the one implementation that ends a child and everything it
 * started. Real processes on the platform the suite runs on (CI: Linux, macOS and Windows).
 *
 * - A child whose grandchild ignores SIGTERM: the whole tree is gone after `graceMs`, even the
 *   grandchild that outlives its parent (POSIX: the group gets SIGKILL; Windows: taskkill /T /F).
 * - Calling it twice is safe; a child that already exited resolves at once and is sent **no**
 *   signal (its id, and its old group's, may belong to another process by then).
 * - A child that never started (no pid) resolves.
 * - POSIX: a child that leads no group (not spawned `detached`) and ignores SIGTERM still gets
 *   SIGKILL after `graceMs`, like a group would.
 * - It stays a leaf: only Node built-ins and the system-tool leaf.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { killProcessTree } from '../../src/index.ts'

/** Is a process with this pid running? Signal 0 checks without sending. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * A child that starts a grandchild ignoring SIGTERM, prints the grandchild's pid, and itself
 * exits on SIGTERM. Both keep running until signalled.
 */
const PARENT = `
const { spawn } = require('node:child_process')
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
process.stdout.write(String(grandchild.pid) + '\\n')
setInterval(() => {}, 1000)
`

function startTree(): Promise<{ readonly child: ChildProcess; readonly grandchild: number }> {
  const child = spawn(process.execPath, ['-e', PARENT], {
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  return new Promise((resolve, reject) => {
    let out = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      const line = out.split('\n')[0]
      if (out.includes('\n') && line !== undefined) resolve({ child, grandchild: Number(line) })
    })
    child.once('error', reject)
  })
}

async function eventually(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return check()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('killProcessTree', () => {
  test('ends the child and a grandchild that ignores SIGTERM, within the grace', async () => {
    const { child, grandchild } = await startTree()
    expect(alive(grandchild)).toBe(true)
    const started = Date.now()
    await killProcessTree(child, { graceMs: 1_000 })
    // Resolved by the end of the grace (plus scheduling slack on a busy CI machine).
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(
      await eventually(() => child.exitCode !== null || child.signalCode !== null, 5_000),
    ).toBe(true)
    expect(await eventually(() => !alive(grandchild), 5_000)).toBe(true)
  }, 30_000)

  test('twice is safe, and a child that already exited resolves at once', async () => {
    const { child, grandchild } = await startTree()
    await Promise.all([
      killProcessTree(child, { graceMs: 500 }),
      killProcessTree(child, { graceMs: 500 }),
    ])
    expect(await eventually(() => !alive(grandchild), 5_000)).toBe(true)
    await eventually(() => child.exitCode !== null || child.signalCode !== null, 5_000)
    const again = Date.now()
    await expect(killProcessTree(child, { graceMs: 5_000 })).resolves.toBeUndefined()
    expect(Date.now() - again).toBeLessThan(2_000)
  }, 30_000)

  test('a child that already exited is sent no signal, to it or to its old group', async () => {
    const child = spawn(process.execPath, ['-e', ''], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    await new Promise((resolve) => child.once('exit', resolve))
    const groupSignals = vi.spyOn(process, 'kill')
    const childSignals = vi.spyOn(child, 'kill')
    await expect(killProcessTree(child, { graceMs: 1_000 })).resolves.toBeUndefined()
    expect(groupSignals).not.toHaveBeenCalled()
    expect(childSignals).not.toHaveBeenCalled()
  })

  test('the same for any exit state Node reports: exit code or signal', async () => {
    const groupSignals = vi.spyOn(process, 'kill').mockImplementation(() => true)
    for (const state of [
      { exitCode: 0, signalCode: null },
      { exitCode: null, signalCode: 'SIGTERM' as const },
    ]) {
      const kill = vi.fn(() => true)
      const exited = { pid: 4_242_424, ...state, kill } as unknown as ChildProcess
      await killProcessTree(exited, { graceMs: 1_000 })
      expect(kill).not.toHaveBeenCalled()
    }
    expect(groupSignals).not.toHaveBeenCalled()
  })

  test.skipIf(process.platform === 'win32')(
    'POSIX: a child that leads no group and ignores SIGTERM gets SIGKILL after the grace',
    async () => {
      // Not detached: the group signal fails, so the child is signalled alone.
      const child = spawn(
        process.execPath,
        [
          '-e',
          "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout?.once('data', () => resolve())
          child.once('error', reject)
        })
        const exited = new Promise<NodeJS.Signals | null>((resolve) =>
          child.once('exit', (_code, signal) => resolve(signal)),
        )
        const started = Date.now()
        await killProcessTree(child, { graceMs: 500 })
        // It waited out the grace (SIGTERM was ignored) before the SIGKILL.
        expect(Date.now() - started).toBeGreaterThanOrEqual(400)
        expect(await exited).toBe('SIGKILL')
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    },
    30_000,
  )

  test('no group to signal: the child alone gets SIGTERM, then SIGKILL after the grace (any OS)', async () => {
    // The POSIX path on every OS: the group signal fails (the child leads no group).
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const groupSignals = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      })
      const kill = vi.fn((_signal?: NodeJS.Signals) => true)
      const stubborn = { pid: 4_242_425, exitCode: null, signalCode: null, kill }
      await killProcessTree(stubborn as unknown as ChildProcess, { graceMs: 100 })
      expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL'])
      expect(groupSignals).toHaveBeenCalledWith(-4_242_425, 'SIGTERM')
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('a child that never started resolves', async () => {
    const child = spawn('strutvane-no-such-program-rfc29', [], { stdio: 'ignore' })
    const failed = new Promise((resolve) => child.once('error', resolve))
    await expect(killProcessTree(child, { graceMs: 100 })).resolves.toBeUndefined()
    await failed
    expect(child.pid).toBeUndefined()
  })

  test('stays a leaf: only Node built-ins and the system-tool leaf', () => {
    const source = readFileSync(
      new URL('../../src/support/process-tree.ts', import.meta.url),
      'utf8',
    )
    const specifiers = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    for (const specifier of specifiers) expect(specifier).toMatch(/^(node:|\.\/system-tool\.ts$)/)
    const tool = readFileSync(new URL('../../src/support/system-tool.ts', import.meta.url), 'utf8')
    for (const [, specifier] of tool.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm))
      expect(specifier).toMatch(/^node:/)
  })
})
