/**
 * The file log channels and the log readers never follow a symbolic link at a log file
 * (`support/safe-file.ts`, tested on its own in `test/support/safe-file.test.ts`): the writer
 * refuses it with an error naming the file, and the readers (the log viewer, `log:tail`) skip it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { tailLogs } from '../../src/logging/commands/tail.ts'
import { logFileName } from '../../src/logging/files.ts'
import { describeFiles, readLinesBackward, readRange } from '../../src/logging/read.ts'
import { appendFileWriter, fileTransport } from '../../src/logging/transports/file.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-log-symlink-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const RECORD = '{"time":"2026-12-28T00:00:00.000Z","level":"info","msg":"secret-looking line"}\n'

let counter = 0
/** A fresh log directory with a target file outside it. */
function fixture(): { readonly dir: string; readonly target: string } {
  const base = join(root, `case-${++counter}`)
  const dir = join(base, 'logs')
  mkdirSync(dir, { recursive: true })
  const target = join(base, 'target.txt')
  writeFileSync(target, RECORD)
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

describe.skipIf(!canSymlink)('a symlinked log file', () => {
  test('appendFileWriter refuses it, names the file, and writes nothing', async () => {
    const { dir, target } = fixture()
    const link = join(dir, 'app.log')
    symlinkSync(target, link, 'file')
    await expect(appendFileWriter(link)).rejects.toThrow(
      `refusing to write the log file "${link}": it is a symbolic link`,
    )
    expect(readFileSync(target, 'utf8')).toBe(RECORD)
  })

  test('the file transport surfaces the refusal and leaves the target untouched', async () => {
    const { dir, target } = fixture()
    symlinkSync(target, join(dir, logFileName({ base: 'strutvane' })), 'file')
    const transport = fileTransport({ dir, mode: 'single', days: 0 })
    const text = '{"msg":"hello"}\n'
    await expect(
      transport.write({ text, bytes: Buffer.byteLength(text), records: 1, dayKey: '2026-12-28' }),
    ).rejects.toThrow('it is a symbolic link')
    expect(readFileSync(target, 'utf8')).toBe(RECORD)
    await transport.close()
  })

  test('the readers skip it: not listed, read as empty, not tailed', async () => {
    const { dir, target } = fixture()
    const link = join(dir, logFileName({ base: 'strutvane' }))
    symlinkSync(target, link, 'file')
    expect(await describeFiles(dir)).toEqual([])
    const lines: string[] = []
    for await (const line of readLinesBackward(link, undefined)) lines.push(line.text)
    expect(lines).toEqual([])
    expect((await readRange(link, 0, 10)).length).toBe(0)
    const tailed: unknown[] = []
    for await (const entry of tailLogs({ sources: [{ dir, bases: new Set(['strutvane']) }] }))
      tailed.push(entry)
    expect(tailed).toEqual([])
  })
})

describe('regular log files are still read', () => {
  test('listed and read back', async () => {
    const { dir } = fixture()
    const path = join(dir, logFileName({ base: 'strutvane' }))
    writeFileSync(path, RECORD)
    expect((await describeFiles(dir)).map((f) => f.name)).toEqual([
      logFileName({ base: 'strutvane' }),
    ])
    const lines: string[] = []
    for await (const line of readLinesBackward(path, undefined)) lines.push(line.text)
    expect(lines).toEqual([RECORD.trimEnd()])
  })
})
