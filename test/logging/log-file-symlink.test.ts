/**
 * The file log driver refuses a symbolic link in the log file's place, on every platform:
 * `O_NOFOLLOW` on POSIX, an `lstat` check where the platform has no such flag (Windows). Both
 * strategies run on every platform here (the flag is a parameter), and the platform's own default
 * runs through `appendFileWriter` and `fileTransport`.
 */

import { execFileSync } from 'node:child_process'
import {
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { logFileName } from '../../src/logging/files.ts'
import { appendFileWriter, fileTransport } from '../../src/logging/transports/file.ts'
import { openAppendNoFollow } from '../../src/logging/transports/open-append.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-log-symlink-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

let counter = 0
/** A fresh directory with a target file holding `original`. */
function fixture(): { readonly dir: string; readonly target: string } {
  const dir = join(root, `case-${++counter}`)
  mkdirSync(dir)
  const target = join(dir, 'target.txt')
  writeFileSync(target, 'original\n')
  return { dir, target }
}

/**
 * Whether this account may create file symbolic links. Windows needs the "Create symbolic links"
 * privilege (administrator or Developer Mode); GitHub's Windows runners have it.
 */
const canSymlink = ((): boolean => {
  const { dir, target } = fixture()
  try {
    symlinkSync(target, join(dir, 'probe'), 'file')
    return true
  } catch {
    return false
  }
})()

/** The strategies under test: the platform's flag (POSIX only) and the lstat check (everywhere). */
const strategies: ReadonlyArray<readonly [string, number | null]> = [
  ...(constants.O_NOFOLLOW === undefined ? [] : ([['O_NOFOLLOW', constants.O_NOFOLLOW]] as const)),
  ['lstat check', null],
]

describe.skipIf(!canSymlink)('a symlinked log file is refused', () => {
  test.each(strategies)('%s: refused with an error naming the file', async (_name, flag) => {
    const { dir, target } = fixture()
    const link = join(dir, 'app.log')
    symlinkSync(target, link, 'file')
    await expect(openAppendNoFollow(link, flag)).rejects.toThrow(
      `refusing to write the log file "${link}": it is a symbolic link`,
    )
    expect(readFileSync(target, 'utf8')).toBe('original\n')
  })

  test('appendFileWriter (the platform default) refuses it and writes nothing', async () => {
    const { dir, target } = fixture()
    const link = join(dir, 'app.log')
    symlinkSync(target, link, 'file')
    await expect(appendFileWriter(link)).rejects.toThrow(link)
    expect(readFileSync(target, 'utf8')).toBe('original\n')
  })

  test('the file transport surfaces the refusal and leaves the target untouched', async () => {
    const { dir, target } = fixture()
    symlinkSync(target, join(dir, logFileName({ base: 'strutvane' })), 'file')
    const transport = fileTransport({ dir, mode: 'single', days: 0 })
    const text = '{"msg":"hello"}\n'
    await expect(
      transport.write({ text, bytes: Buffer.byteLength(text), records: 1, dayKey: '2026-12-28' }),
    ).rejects.toThrow('it is a symbolic link')
    expect(readFileSync(target, 'utf8')).toBe('original\n')
    await transport.close()
  })

  test.each(strategies)('%s: a dangling link is refused, not created', async (_name, flag) => {
    const { dir } = fixture()
    const missing = join(dir, 'does-not-exist.txt')
    const link = join(dir, 'app.log')
    symlinkSync(missing, link, 'file')
    await expect(openAppendNoFollow(link, flag)).rejects.toThrow('it is a symbolic link')
    expect(() => readFileSync(missing)).toThrow()
  })
})

describe('regular files still work with both strategies', () => {
  test.each(strategies)('%s: creates a missing file, then appends', async (_name, flag) => {
    const { dir } = fixture()
    const path = join(dir, 'app.log')
    for (const line of ['one\n', 'two\n']) {
      const handle = await openAppendNoFollow(path, flag)
      await handle.write(line)
      await handle.close()
    }
    expect(readFileSync(path, 'utf8')).toBe('one\ntwo\n')
  })

  test.each(strategies)(
    '%s: a linked DIRECTORY on the way is still followed',
    async (_name, flag) => {
      const { dir } = fixture()
      const real = join(dir, 'real-logs')
      mkdirSync(real)
      const linkedDir = join(dir, 'logs')
      // A junction on Windows needs no privilege; the type is ignored elsewhere.
      symlinkSync(real, linkedDir, 'junction')
      const handle = await openAppendNoFollow(join(linkedDir, 'app.log'), flag)
      await handle.write('ok\n')
      await handle.close()
      expect(readFileSync(join(real, 'app.log'), 'utf8')).toBe('ok\n')
    },
  )
})

describe('anything but a regular file is refused', () => {
  test.each(strategies)("%s: a directory in the file's place", async (_name, flag) => {
    const { dir } = fixture()
    const path = join(dir, 'app.log')
    mkdirSync(path)
    await expect(openAppendNoFollow(path, flag)).rejects.toThrow()
  })

  test.skipIf(process.platform === 'win32' || constants.O_NOFOLLOW === undefined)(
    'a FIFO with no reader fails at once instead of blocking',
    async () => {
      const { dir } = fixture()
      const path = join(dir, 'app.log')
      execFileSync('mkfifo', [path])
      await expect(openAppendNoFollow(path)).rejects.toThrow(
        `refusing to write the log file "${path}": it is not a regular file`,
      )
    },
  )
})
