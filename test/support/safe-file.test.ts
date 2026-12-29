/**
 * The shared guard for files under shared directories (log files, task output): a symbolic link
 * or anything but a regular file in the file's place is refused, for reading, appending and
 * replacing. Both strategies run on every platform (the flag is an option): `O_NOFOLLOW` where the
 * platform has it, and the `lstat` checks Windows uses.
 */
import { execFileSync } from 'node:child_process'
import {
  constants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import {
  openRegularFile,
  regularFileStats,
  type SafeFileIntent,
  UnsafeFileError,
} from '../../src/support/safe-file.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-safe-file-'))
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

/** The strategies under test: the platform's flag (POSIX only) and the lstat checks (everywhere). */
const strategies: ReadonlyArray<readonly [string, number | null]> = [
  ...(constants.O_NOFOLLOW === undefined ? [] : ([['O_NOFOLLOW', constants.O_NOFOLLOW]] as const)),
  ['lstat checks', null],
]
const intents: readonly SafeFileIntent[] = ['read', 'append', 'truncate']
const cases = strategies.flatMap(([name, flag]) =>
  intents.map((intent) => [name, flag, intent] as const),
)

async function refusal(promise: Promise<unknown>): Promise<UnsafeFileError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(UnsafeFileError)
  return error as UnsafeFileError
}

describe.skipIf(!canSymlink)("a symbolic link in the file's place", () => {
  test.each(cases)('%s, %s: refused, the target untouched', async (_name, flag, intent) => {
    const { dir, target } = fixture()
    const link = join(dir, 'app.log')
    symlinkSync(target, link, 'file')
    const error = await refusal(
      openRegularFile(link, intent, { noFollow: flag, label: 'log file', hint: 'Fix it.' }),
    )
    expect(error.code).toBe('file_is_symlink')
    expect(error.path).toBe(link)
    const verb = intent === 'read' ? 'read' : 'write'
    expect(error.message).toBe(
      `refusing to ${verb} the log file "${link}": it is a symbolic link. Fix it.`,
    )
    expect(readFileSync(target, 'utf8')).toBe('original\n')
  })

  test.each(cases)(
    '%s, %s: a dangling link is refused, nothing created',
    async (_n, flag, intent) => {
      const { dir } = fixture()
      const missing = join(dir, 'does-not-exist.txt')
      const link = join(dir, 'app.log')
      symlinkSync(missing, link, 'file')
      const error = await refusal(openRegularFile(link, intent, { noFollow: flag }))
      expect(error.code).toBe('file_is_symlink')
      expect(() => readFileSync(missing)).toThrow()
    },
  )

  test('regularFileStats skips a link', async () => {
    const { dir, target } = fixture()
    const link = join(dir, 'app.log')
    symlinkSync(target, link, 'file')
    expect(await regularFileStats(link)).toBeUndefined()
  })
})

describe('regular files', () => {
  test.each(strategies)('%s: append creates a missing file, then appends', async (_n, flag) => {
    const { dir } = fixture()
    const path = join(dir, 'app.log')
    for (const line of ['one\n', 'two\n']) {
      const handle = await openRegularFile(path, 'append', { noFollow: flag })
      await handle.write(line)
      await handle.close()
    }
    expect(readFileSync(path, 'utf8')).toBe('one\ntwo\n')
  })

  test.each(strategies)('%s: truncate empties an existing file, then writes', async (_n, flag) => {
    const { target } = fixture()
    const handle = await openRegularFile(target, 'truncate', { noFollow: flag })
    await handle.write('new\n')
    await handle.close()
    expect(readFileSync(target, 'utf8')).toBe('new\n')
  })

  test.each(strategies)('%s: read reads, and a missing file is ENOENT', async (_n, flag) => {
    const { dir, target } = fixture()
    const handle = await openRegularFile(target, 'read', { noFollow: flag })
    expect((await handle.readFile()).toString('utf8')).toBe('original\n')
    await handle.close()
    await expect(
      openRegularFile(join(dir, 'nope.log'), 'read', { noFollow: flag }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })

  test.each(strategies)('%s: a linked DIRECTORY on the way is followed', async (_n, flag) => {
    const { dir } = fixture()
    const real = join(dir, 'real-logs')
    mkdirSync(real)
    const linkedDir = join(dir, 'logs')
    // A junction on Windows needs no privilege; the type is ignored elsewhere.
    symlinkSync(real, linkedDir, 'junction')
    const handle = await openRegularFile(join(linkedDir, 'app.log'), 'append', { noFollow: flag })
    await handle.write('ok\n')
    await handle.close()
    expect(readFileSync(join(real, 'app.log'), 'utf8')).toBe('ok\n')
  })

  test.skipIf(process.platform === 'win32')(
    'new files get mode 0o640 (or less, by umask)',
    async () => {
      const { dir } = fixture()
      const path = join(dir, 'app.log')
      await (await openRegularFile(path, 'append')).close()
      expect(statSync(path).mode & 0o777 & ~0o640).toBe(0)
    },
  )

  test('regularFileStats: a file has stats, a missing path and a directory do not', async () => {
    const { dir, target } = fixture()
    expect((await regularFileStats(target))?.size).toBe(9)
    expect(await regularFileStats(join(dir, 'nope'))).toBeUndefined()
    expect(await regularFileStats(dir)).toBeUndefined()
  })
})

describe('a file with a second hard link', () => {
  test.each(strategies)(
    '%s: refused for append and truncate, the data untouched',
    async (_n, flag) => {
      const { dir, target } = fixture()
      const path = join(dir, 'app.log')
      linkSync(target, path)
      for (const intent of ['append', 'truncate'] as const) {
        const error = await refusal(
          openRegularFile(path, intent, { noFollow: flag, label: 'log file' }),
        )
        expect(error.code).toBe('file_hard_linked')
        expect(error.message).toContain(`"${path}": it has more than one hard link`)
      }
      expect(readFileSync(target, 'utf8')).toBe('original\n')
    },
  )

  test.each(strategies)('%s: still readable', async (_n, flag) => {
    const { dir, target } = fixture()
    const path = join(dir, 'app.log')
    linkSync(target, path)
    const handle = await openRegularFile(path, 'read', { noFollow: flag })
    expect((await handle.readFile()).toString('utf8')).toBe('original\n')
    await handle.close()
  })
})

describe('anything but a regular file is refused', () => {
  test.each(cases)("%s, %s: a directory in the file's place", async (_n, flag, intent) => {
    const { dir } = fixture()
    const path = join(dir, 'app.log')
    mkdirSync(path)
    await expect(openRegularFile(path, intent, { noFollow: flag })).rejects.toThrow()
  })

  test.skipIf(process.platform === 'win32' || constants.O_NOFOLLOW === undefined).each(intents)(
    'a FIFO with no other end fails at once instead of blocking (%s)',
    async (intent) => {
      const { dir } = fixture()
      const path = join(dir, 'app.log')
      execFileSync('mkfifo', [path])
      const error = await refusal(openRegularFile(path, intent, { label: 'log file' }))
      expect(error.code).toBe('file_not_regular')
      expect(error.message).toContain(`"${path}": it is not a regular file`)
    },
  )
})
