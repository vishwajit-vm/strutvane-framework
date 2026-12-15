/**
 * A static guard against test suites that leave folders in the OS temp directory.
 *
 * Developer machines collected thousands of `sv-*` / `strut-*` folders in %TEMP%: suites made a
 * folder and removed it only at the end of a test body (so never on a failure), or never at all.
 * Checking %TEMP% itself after a run cannot be made reliable here: several worktrees and agents
 * run suites on the same machine at the same time and share that folder, so "a new `sv-` folder
 * appeared" proves nothing about this run. So the rule is checked in the source instead, on every
 * run, for every file under `test/`:
 *
 * 1. A file that calls `mkdtemp`/`mkdtempSync` must also remove (`rm`, `rmSync`,
 *    `removeTempDir`, `removeProject`) from a place that runs when a test fails: an `afterEach`,
 *    `afterAll` or `onTestFinished` hook, or a `finally` block. The easy way is the shared helper
 *    `test/helpers/temp-dir.ts` (`makeTempDir`), which needs neither.
 * 2. A unique folder name built by hand under `os.tmpdir()` (`join(tmpdir(), \`…${…}\`)`) is held
 *    to the same rule unless it goes through `trackTempDir`/`makeTempDir`, or the line says it is
 *    never created (`temp-dir: never created`).
 *
 * It is a heuristic (it can't prove the hook removes *that* folder); it catches the two shapes
 * that leaked.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, test } from 'vitest'

const TEST_ROOT = join(import.meta.dirname, '..')

/**
 * Files outside the rule, each with the reason. Child-process scripts can't use Vitest hooks.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  'helpers/temp-dir.ts': 'the shared helper itself',
  'helpers/temp-dir-hygiene.test.ts': 'this guard (its examples contain the patterns)',
  'soak/soak-server.ts':
    'a child process of the soak suite (not in the gate): removes its folder on the shutdown message',
}

const MAKES_TEMP = /\bmkdtemp(?:Sync)?\(/
const REMOVES = /\b(?:rm|rmSync|removeTempDir|removeProject)\(/
const ALWAYS_RUNS = /\b(?:afterEach|afterAll|onTestFinished)\(|\bfinally\b/
const HAND_MADE_NAME = /join\(\s*tmpdir\(\),\s*`[^`]*\$\{/
const TRACKED = /\b(?:trackTempDir|makeTempDir)\(/
const NEVER_CREATED = 'temp-dir: never created'

/** Why `source` may leak a temp folder, or `undefined` when it follows the rules above. */
function leakReason(source: string): string | undefined {
  const cleansUp = REMOVES.test(source) && ALWAYS_RUNS.test(source)
  if (MAKES_TEMP.test(source) && !cleansUp) {
    return 'calls mkdtemp without removing the folder in an afterEach/afterAll/onTestFinished hook or a finally block: use makeTempDir from test/helpers/temp-dir.ts'
  }
  const handMade = source
    .split('\n')
    .filter((line) => HAND_MADE_NAME.test(line) && !line.includes(NEVER_CREATED))
  if (handMade.length > 0 && !cleansUp && !handMade.every((line) => TRACKED.test(line))) {
    return `builds a unique folder name under os.tmpdir() without cleanup: wrap it in trackTempDir (test/helpers/temp-dir.ts), or mark the line "${NEVER_CREATED}" (${handMade[0]?.trim()})`
  }
  return undefined
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : sourceFiles(path)
    return /\.(?:ts|mts|tsx)$/.test(entry.name) ? [path] : []
  })
}

describe('test suites clean up their temp folders', () => {
  test('every file under test/ follows the rule', () => {
    const offenders = sourceFiles(TEST_ROOT).flatMap((path) => {
      const name = relative(TEST_ROOT, path).split(sep).join('/')
      if (EXEMPT[name] !== undefined) return []
      const reason = leakReason(readFileSync(path, 'utf8'))
      return reason === undefined ? [] : [`test/${name}: ${reason}`]
    })
    expect(offenders).toEqual([])
  })

  test('the files it scans include the suites that used to leak', () => {
    const names = sourceFiles(TEST_ROOT).map((path) =>
      relative(TEST_ROOT, path).split(sep).join('/'),
    )
    expect(names).toEqual(
      expect.arrayContaining([
        'http/orm-errors.test.ts',
        'http/wiring.test.ts',
        'runtime/app-services.test.ts',
        'schedule/support.ts',
      ]),
    )
    expect(names.some((name) => name.includes('/fixtures/'))).toBe(false)
  })
})

describe('the rule itself', () => {
  test.each([
    [
      'a folder removed only at the end of the test body',
      "test('x', () => { const d = mkdtempSync(join(tmpdir(), 'a-')); run(d); rmSync(d) })",
    ],
    ['a folder never removed', "const d = await mkdtemp(join(tmpdir(), 'a-'))"],
    [
      'a hand-made unique name, removed only at the end',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text for the rule, not a template
      'const d = join(tmpdir(), `a-${Date.now()}`); mkdirSync(d); rmSync(d)',
    ],
  ])('flags %s', (_label, source) => {
    expect(leakReason(source)).toBeDefined()
  })

  test.each([
    [
      'removal in afterAll',
      "afterAll(() => rmSync(d, o)); const d = mkdtempSync(join(tmpdir(), 'a-'))",
    ],
    ['removal in finally', 'const d = mkdtempSync(p); try { run(d) } finally { rmSync(d, o) }'],
    ['the shared helper', "const d = makeTempDir('a-')"],
    [
      'a tracked hand-made name',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text for the rule, not a template
      'const d = trackTempDir(join(tmpdir(), `a-${Date.now()}`))',
    ],
    [
      'a path that is never created',
      `const d = join(tmpdir(), \`a-\${Date.now()}\`) // ${NEVER_CREATED}`,
    ],
  ])('accepts %s', (_label, source) => {
    expect(leakReason(source)).toBeUndefined()
  })
})
