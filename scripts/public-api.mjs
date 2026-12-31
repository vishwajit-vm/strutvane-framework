// The public-API check (RFC-0027 §6 and §10 Q6, framework#86): run after `tsdown`, part of
// `npm run ci`.
//
// Why: framework 0.5.5 to 0.5.7 widened the public surface (unions, a contract, a token, root
// exports) without an RFC, because the PR template only asked. This script makes the question
// enforced: it lists every name each `package.json` `exports` subpath exports, types and values,
// read from the BUILT declaration files (what an app really gets), and compares the list with the
// committed `public-api.json`. Any difference fails with the added, removed and changed names, so
// a new export can't merge unnoticed: the PR must update the snapshot (`--write`), and a yes to
// the template's question needs a hub RFC PR before the version PR merges.
//
// The snapshot is the reviewed state, committed with every change and so with every release: it
// is compared with the committed file, never fetched from npm, so the gate needs no network and
// gives the same answer on every machine.
//
//   node scripts/public-api.mjs --check   # fail on any difference (CI)
//   node scripts/public-api.mjs --write   # update public-api.json after a reviewed change
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SNAPSHOT = join(ROOT, 'public-api.json')

/**
 * Compare two snapshots. Pure, so it is unit tested (`test/support/public-api.test.ts`).
 *
 * @param {PublicApi} before the committed snapshot
 * @param {PublicApi} after what the build exports now
 * @returns {{ added: string[], removed: string[], changed: string[] }} `"<subpath> <name>"`
 *   entries; `changed` also says the kinds (`type → value+type`)
 */
export function diffPublicApi(before, after) {
  const added = []
  const removed = []
  const changed = []
  const subpaths = new Set([...Object.keys(before.exports), ...Object.keys(after.exports)])
  for (const subpath of [...subpaths].sort()) {
    const old = before.exports[subpath] ?? {}
    const now = after.exports[subpath] ?? {}
    for (const name of Object.keys(now).sort()) {
      if (!Object.hasOwn(old, name)) added.push(`${subpath} ${name}`)
      else if (old[name] !== now[name])
        changed.push(`${subpath} ${name} (${old[name]} → ${now[name]})`)
    }
    for (const name of Object.keys(old).sort())
      if (!Object.hasOwn(now, name)) removed.push(`${subpath} ${name}`)
  }
  return { added, removed, changed }
}

/**
 * The snapshot as a stable string: keys sorted at every level, two-space indent, LF, a final
 * newline (what Biome's JSON formatter keeps as it is).
 *
 * @param {PublicApi} api
 * @returns {string}
 */
export function formatPublicApi(api) {
  const exports = {}
  for (const subpath of Object.keys(api.exports).sort()) {
    const names = {}
    for (const name of Object.keys(api.exports[subpath]).sort())
      names[name] = api.exports[subpath][name]
    exports[subpath] = names
  }
  return `${JSON.stringify({ version: 1, exports }, null, 2)}\n`
}

/**
 * Every export of every subpath, from the built `.d.mts` files `package.json` points at.
 *
 * @returns {Promise<PublicApi>}
 */
async function readBuiltApi() {
  const ts = (await import('typescript')).default
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  /** @type {Array<[string, string]>} */
  const entries = []
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    const types = typeof target === 'object' && target !== null ? target.types : undefined
    if (typeof types !== 'string') continue
    const file = join(ROOT, types)
    if (!existsSync(file))
      fail(`${types} (the types of "${subpath}") is missing. Run npx tsdown first.`)
    entries.push([subpath, file])
  }
  const program = ts.createProgram(
    entries.map(([, file]) => file),
    {
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: [],
    },
  )
  const checker = program.getTypeChecker()
  const exports = {}
  for (const [subpath, file] of entries) {
    const source = program.getSourceFile(file)
    const module = source === undefined ? undefined : checker.getSymbolAtLocation(source)
    if (module === undefined) fail(`TypeScript could not read ${file}.`)
    const names = {}
    for (const symbol of checker.getExportsOfModule(module)) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
      const value = (target.flags & ts.SymbolFlags.Value) !== 0
      const type = (target.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Namespace)) !== 0
      names[symbol.getName()] = value && type ? 'value+type' : value ? 'value' : 'type'
    }
    exports[subpath] = names
  }
  return { version: 1, exports }
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`public-api: ${message}\n`)
  process.exit(1)
}

async function main() {
  const mode = process.argv[2]
  if (mode !== '--check' && mode !== '--write') fail('Use --check or --write.')
  const api = await readBuiltApi()
  const text = formatPublicApi(api)
  if (mode === '--write') {
    writeFileSync(SNAPSHOT, text)
    process.stdout.write('public-api: public-api.json updated.\n')
    return
  }
  if (!existsSync(SNAPSHOT))
    fail('public-api.json is missing. Run node scripts/public-api.mjs --write.')
  const committed = JSON.parse(readFileSync(SNAPSHOT, 'utf8'))
  const { added, removed, changed } = diffPublicApi(committed, api)
  if (added.length + removed.length + changed.length === 0) {
    process.stdout.write(
      `public-api: ${Object.keys(api.exports).length} entry points match public-api.json.\n`,
    )
    return
  }
  const lines = [
    'The public exports differ from public-api.json:',
    ...added.map((entry) => `  + ${entry}`),
    ...removed.map((entry) => `  - ${entry}`),
    ...changed.map((entry) => `  ~ ${entry}`),
    '',
    'If this is intended: run node scripts/public-api.mjs --write and commit public-api.json.',
    'A new or changed export is public surface: link a hub RFC PR in the pull request, and merge it',
    'before the version PR (RFC-0027 §6). A removal or a kind change is breaking.',
  ]
  fail(lines.join('\n'))
}

/**
 * @typedef {{ version: 1, exports: Record<string, Record<string, 'value' | 'type' | 'value+type'>> }} PublicApi
 */

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main()
