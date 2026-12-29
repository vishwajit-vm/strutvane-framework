/**
 * The local disk's prefix-scoped walk (RFC-0029 §5.4): `list()` reads only the prefix's folder and
 * stops after the page, with exactly the old keys, order and cursors.
 *
 * - Property test: on random trees, every prefix, cursor and limit gives what the old
 *   implementation (walk everything, filter, sort, slice) gave, page after page.
 * - The legacy sidecar folders are skipped at every level, a case-different prefix finds nothing
 *   (as before, even on case-insensitive file systems), and a missing folder is an empty page.
 * - Timing: listing a small folder in a large tree reads a handful of folders, not the tree.
 */

import type { Dirent } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, describe, expect, test } from 'vitest'
import { createLocalDisk } from '../../src/storage/local-disk.ts'
import { listLocalKeys } from '../../src/storage/local-list.ts'

const SKIP: ReadonlySet<string> = new Set(['.strutvane-meta', '.strutvane-tmp'])
const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})
function scratch(): string {
  const folder = mkdtempSync(join(tmpdir(), 'sv-local-list-'))
  folders.push(folder)
  return folder
}
function writeTree(root: string, keys: readonly string[]): void {
  for (const key of keys) {
    const file = join(root, ...key.split('/'))
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, key)
  }
}

/** The implementation before RFC-0029 §5.4, kept verbatim as the reference. */
async function oldList(
  root: string,
  prefix: string,
  cursor: string | undefined,
  limit: number,
): Promise<{ keys: string[]; next: string | undefined }> {
  const keys: string[] = []
  const walk = async (dir: string, parts: string[]): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue
      if (e.isDirectory()) await walk(join(dir, e.name), [...parts, e.name])
      else if (e.isFile()) keys.push([...parts, e.name].join('/'))
    }
  }
  await walk(root, [])
  const matching = keys.filter((k) => k.startsWith(prefix)).sort()
  const start = cursor ? matching.findIndex((k) => k > cursor) : 0
  const slice = start < 0 ? [] : matching.slice(start, start + limit)
  const last = slice.at(-1)
  return {
    keys: slice,
    next: start >= 0 && start + limit < matching.length && last ? last : undefined,
  }
}

async function newList(root: string, prefix: string, cursor: string | undefined, limit: number) {
  const page = await listLocalKeys(root, prefix, { cursor, limit, skip: SKIP })
  const last = page.keys.at(-1)
  return { keys: [...page.keys], next: page.more && last ? last : undefined }
}

// Names that stress the ordering: '-' and '.' sort before '/', digits and case differ.
const NAME = fc.constantFrom('a', 'b', 'a-b', 'a.b', 'ab', 'B', '0', '10', '9', 'z', 'a_')
const KEY = fc.array(NAME, { minLength: 1, maxLength: 4 }).map((parts) => parts.join('/'))

/**
 * Drop keys that would need a file and a folder of the same name, or two names differing only in
 * case (one file on Windows and macOS).
 */
function consistent(keys: readonly string[]): string[] {
  const out: string[] = []
  for (const key of new Set(keys)) {
    const folded = key.toLowerCase()
    const clash = out.some((k) => {
      const other = k.toLowerCase()
      return other === folded || other.startsWith(`${folded}/`) || folded.startsWith(`${other}/`)
    })
    if (!clash) out.push(key)
  }
  return out
}

describe('listLocalKeys equals the old walk', () => {
  test('property: random trees, prefixes, cursors and limits, page after page', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(KEY, { minLength: 0, maxLength: 25 }).map(consistent),
        fc.oneof(
          fc.constant(''),
          KEY,
          KEY.map((k) => k.slice(0, -1)),
          KEY.map((k) => `${k}/`),
        ),
        fc.integer({ min: 1, max: 6 }),
        fc.option(KEY, { nil: undefined }),
        async (keys, prefix, limit, startCursor) => {
          const root = scratch()
          writeTree(root, keys)
          let cursor = startCursor
          for (let page = 0; page < 30; page++) {
            const expected = await oldList(root, prefix, cursor, limit)
            expect(await newList(root, prefix, cursor, limit)).toEqual(expected)
            if (expected.next === undefined) break
            cursor = expected.next
          }
          rmSync(root, { recursive: true, force: true })
        },
      ),
      { numRuns: 150 },
    )
  }, 120_000)

  test('legacy sidecar folders are skipped at every level; their prefix finds nothing', async () => {
    const root = scratch()
    writeTree(root, ['a/x', 'a/.strutvane-meta/m', '.strutvane-tmp/t', 'b/.strutvane-tmp/c/d'])
    expect(await newList(root, '', undefined, 10)).toEqual({ keys: ['a/x'], next: undefined })
    expect(await newList(root, '.strutvane-tmp/', undefined, 10)).toEqual({
      keys: [],
      next: undefined,
    })
    expect(await newList(root, 'a/.strutvane-meta/', undefined, 10)).toEqual({
      keys: [],
      next: undefined,
    })
  })

  test('a case-different prefix finds nothing; a missing folder is an empty page', async () => {
    const root = scratch()
    writeTree(root, ['docs/readme', 'docs/guide'])
    expect((await newList(root, 'Docs/', undefined, 10)).keys).toEqual([])
    expect((await newList(root, 'docs/', undefined, 10)).keys).toEqual([
      'docs/guide',
      'docs/readme',
    ])
    expect((await newList(root, 'nope/deeper/', undefined, 10)).keys).toEqual([])
    expect((await newList(join(root, 'missing'), '', undefined, 10)).keys).toEqual([])
  })

  test('through the disk: list() pages a prefix with the same cursors', async () => {
    const disk = createLocalDisk({ root: scratch() })
    for (const key of ['inv/2026-01', 'inv/2026-02', 'inv/2025-12', 'other/x'])
      await disk.put(key, new TextEncoder().encode(key))
    const first = await disk.list('inv/2026-', { limit: 1 })
    expect(first.items.map((f) => f.key)).toEqual(['inv/2026-01'])
    expect(first.nextCursor).toBe('inv/2026-01')
    const second = await disk.list('inv/2026-', { limit: 1, cursor: first.nextCursor ?? '' })
    expect(second.items.map((f) => f.key)).toEqual(['inv/2026-02'])
    expect(second.nextCursor).toBeUndefined()
  })
})

describe('cost', () => {
  test('a small folder in a large tree: the new walk does not scale with the tree', async () => {
    const root = scratch()
    const big: string[] = []
    for (let d = 0; d < 60; d++) for (let f = 0; f < 40; f++) big.push(`bulk${d}/sub/f${f}`)
    writeTree(root, [...big, 'small/one', 'small/two'])
    const time = async (run: () => Promise<unknown>): Promise<number> => {
      let best = Number.POSITIVE_INFINITY
      for (let i = 0; i < 5; i++) {
        const started = performance.now()
        await run()
        best = Math.min(best, performance.now() - started)
      }
      return best
    }
    const oldMs = await time(() => oldList(root, 'small/', undefined, 100))
    const newMs = await time(() => newList(root, 'small/', undefined, 100))
    expect((await newList(root, 'small/', undefined, 100)).keys).toEqual(['small/one', 'small/two'])
    // The old walk reads 121 folders, the new one 2: well over 5x apart on any machine.
    expect(newMs * 5).toBeLessThan(oldMs)
  }, 60_000)
})
