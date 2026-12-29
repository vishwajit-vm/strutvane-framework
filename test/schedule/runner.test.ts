/**
 * The runners on their own: a child process that can't even be spawned (sync throw), an output
 * file that can't be opened, a grandchild that keeps the pipes open after its parent exited, the
 * capture size, and in-process work with and without a timeout.
 */
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runInProcess, runProcess } from '../../src/schedule/runner.ts'
import { cleanup, tempFolder } from './support.ts'

afterEach(cleanup)

const node = (code: string): { file: string; args: string[] } => ({
  file: process.execPath,
  args: ['-e', code],
})

describe('runProcess', () => {
  it('reports a program that cannot be spawned at all (a synchronous throw)', async () => {
    const result = await runProcess({ file: 'bad\0name', args: [], cwd: process.cwd() })
    expect(result.exitCode).toBeNull()
    expect(result.error?.code).toBe('ERR_INVALID_ARG_VALUE')
  })

  it('reports a missing working directory', async () => {
    const result = await runProcess({
      ...node('0'),
      cwd: join(tempFolder(), 'does-not-exist'),
    })
    expect(result.error?.code).toBe('ENOENT')
  })

  it('still runs when the output file cannot be opened', async () => {
    const folder = tempFolder()
    // The output's parent "folder" is a file: mkdir fails, the run goes on.
    writeFileSync(join(folder, 'blocker'), '')
    const result = await runProcess(
      { ...node('process.stdout.write("hi")'), cwd: folder },
      { output: { path: join(folder, 'blocker', 'out.log'), append: false } },
    )
    expect(result.exitCode).toBe(0)
    expect(result.output).toBe('hi')
  })

  it('survives an output path that is a directory', async () => {
    const folder = tempFolder()
    const result = await runProcess(
      { ...node('process.stdout.write("hi")'), cwd: folder },
      { output: { path: folder, append: true } },
    )
    expect(result.exitCode).toBe(0)
  })

  it('replaces the output file (sendOutputTo) or appends to it (appendOutputTo)', async () => {
    const folder = tempFolder()
    const path = join(folder, 'out.log')
    writeFileSync(path, 'old\n')
    const spec = { ...node('process.stdout.write("hi\\n")'), cwd: folder }
    await runProcess(spec, { output: { path, append: true } })
    expect(readFileSync(path, 'utf8')).toBe('old\nhi\n')
    const replaced = await runProcess(spec, { output: { path, append: false } })
    expect(readFileSync(path, 'utf8')).toBe('hi\n')
    expect(replaced.outputError).toBeUndefined()
  })

  it.each([false, true])(
    'refuses an output file that is a symbolic link, leaves its target untouched, and still runs (append: %s)',
    async (append) => {
      const folder = tempFolder()
      const target = join(folder, 'target.txt')
      writeFileSync(target, 'keep me\n')
      const path = join(folder, 'out.log')
      try {
        symlinkSync(target, path, 'file')
      } catch {
        // Windows without the "Create symbolic links" privilege: nothing to test here.
        return
      }
      const result = await runProcess(
        { ...node('process.stdout.write("hi")'), cwd: folder },
        { output: { path, append } },
      )
      expect(result.exitCode).toBe(0)
      expect(result.output).toBe('hi')
      expect(result.outputError?.code).toBe('file_is_symlink')
      expect(result.outputError?.message).toContain(`"${path}": it is a symbolic link`)
      expect(readFileSync(target, 'utf8')).toBe('keep me\n')
    },
  )

  it('does not wait forever for pipes a grandchild keeps open', async () => {
    // The repository as working directory: Windows locks the folder a lingering process runs in.
    // The child starts a detached grandchild that inherits stdout, then exits at once.
    const grandchild = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true }).unref(); process.stdout.write('parent done')`
    const started = Date.now()
    // The timeout fires after the child exited but while its pipes are still draining: no timeout.
    // The window is wide (exit within 3 s, drain 4 s after it) so a loaded machine, where starting
    // node alone can take most of a second, can't push the exit past the timeout (it once did with
    // a 500 ms timeout: timedOut was true).
    const result = await runProcess(
      { ...node(grandchild), cwd: process.cwd() },
      { timeoutMs: 3000, pipeDrainMs: 4000 },
    )
    expect(result.timedOut).toBe(false)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('parent done')
    // Returned on the drain limit, long before the grandchild (15 s) lets go of the pipes.
    expect(Date.now() - started).toBeLessThan(14_000)
  }, 30_000)

  it('captures nothing with captureBytes 0, and the tail otherwise', async () => {
    const folder = tempFolder()
    const silent = await runProcess(
      { ...node('process.stdout.write("x".repeat(100))'), cwd: folder },
      { captureBytes: 0 },
    )
    expect(silent.output).toBe('')
    const tail = await runProcess(
      { ...node('process.stdout.write("a".repeat(50) + "b".repeat(10))'), cwd: folder },
      { captureBytes: 10 },
    )
    expect(tail.output).toBe('bbbbbbbbbb')
  })

  it('a timeout stops the whole process tree, not only the direct child', async () => {
    const folder = tempFolder('strut-tree-')
    const marker = join(folder, 'grandchild-survived')
    const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 2500)`
    const child = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`
    const result = await runProcess(
      { ...node(child), cwd: process.cwd() },
      { timeoutMs: 700, killGraceMs: 300 },
    )
    expect(result.timedOut).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 3500))
    expect(existsSync(marker)).toBe(false)
  }, 20_000)

  it('never starts the output tail inside a UTF-8 character', async () => {
    const result = await runProcess(
      { ...node('process.stdout.write("\u00e9".repeat(10))'), cwd: process.cwd() },
      { captureBytes: 5 },
    )
    expect(result.output).toBe('éé')
  })

  it('reports a signal exit', async () => {
    const folder = tempFolder()
    const result = await runProcess({
      ...node('process.kill(process.pid, "SIGKILL")'),
      cwd: folder,
    })
    expect(result.exitCode === null || result.exitCode !== 0).toBe(true)
  })
})

describe('runInProcess', () => {
  it('resolves ok, or with the error', async () => {
    expect((await runInProcess(() => 1)).ok).toBe(true)
    const failed = await runInProcess(async () => {
      throw new Error('x')
    })
    expect(failed.ok).toBe(false)
    expect(failed.timedOut).toBe(false)
    expect((failed.error as Error).message).toBe('x')
    const thrown = await runInProcess(() => {
      throw new Error('sync')
    }, 1000)
    expect((thrown.error as Error).message).toBe('sync')
  })

  it('times out, aborts the signal, and settles later', async () => {
    let aborted = false
    let finish = (): void => undefined
    const result = await runInProcess(
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
          })
          finish = resolve
        }),
      20,
    )
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(aborted).toBe(true)
    finish()
    await result.settled
  })

  it('finishes before its timeout without a late timeout', async () => {
    const result = await runInProcess(async () => 'done', 5000)
    expect(result).toMatchObject({ ok: true, timedOut: false })
  })
})
