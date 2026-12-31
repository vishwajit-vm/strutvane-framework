/**
 * A fake npm registry for `design:use` tests (issue #83): answers `npm view <spec> strutvane
 * --json` and `npm search @strutvane --json` from a table, and makes `npm install` write the
 * package's package.json into `node_modules` like a real install would.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SpawnResult } from '../../src/console/framework/services.ts'
import { fakeSpawner, type SpawnCall } from '../console/helpers.ts'

/** The `strutvane` blocks of the design packages the tests use. */
export const STRUTVANE_BLOCKS = {
  '@strutvane/design-crisp': { kind: 'design', id: 'crisp' },
  '@strutvane/design-vivid': { kind: 'design', id: 'vivid' },
  '@strutvane/design-strata': { kind: 'design', id: 'strata' },
} as const

/** npm's `--json` answer for a name the registry does not know. */
const E404 = JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } })

/** Options for {@link fakeRegistry}. */
export interface FakeRegistryOptions {
  /** Package → its published `strutvane` field (`undefined`: published without one). */
  readonly published?: Readonly<Record<string, unknown>>
  /** Package → the `strutvane` field the installed copy has, when it differs from `published`. */
  readonly installs?: Readonly<Record<string, unknown>>
  /** Answer for every `npm view` / `npm search` instead of the table (a registry outage). */
  readonly outage?: Partial<SpawnResult>
  /** Other answers (install failures, …); `undefined` falls through to the registry. */
  readonly respond?: (call: SpawnCall) => Partial<SpawnResult> | undefined
}

/** The package name of an install spec: `@strutvane/design-x@canary` → `@strutvane/design-x`. */
function packageOf(spec: string): string {
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

/** A spawner that plays the npm registry for the app in `root`. */
export function fakeRegistry(
  root: string,
  options: FakeRegistryOptions = {},
): ReturnType<typeof fakeSpawner> {
  const published: Readonly<Record<string, unknown>> = options.published ?? STRUTVANE_BLOCKS
  return fakeSpawner((call) => {
    const own = options.respond?.(call)
    if (own !== undefined) return own
    if (call.command !== 'npm') return undefined
    const [action, ...rest] = call.args
    if (action === 'view' || action === 'search') {
      if (options.outage !== undefined) return options.outage
      if (action === 'search')
        return {
          stdout: JSON.stringify(
            [...Object.keys(published), '@strutvane/charts'].map((name) => ({ name })),
          ),
        }
      const name = packageOf(rest[0] ?? '')
      if (!Object.hasOwn(published, name)) return { code: 1, stdout: E404 }
      const field = published[name]
      return { stdout: field === undefined ? '' : JSON.stringify(field, null, 2) }
    }
    if (action === 'install') {
      for (const spec of rest.filter((arg) => !arg.startsWith('-'))) {
        const name = packageOf(spec)
        const field =
          options.installs !== undefined && Object.hasOwn(options.installs, name)
            ? options.installs[name]
            : published[name]
        const dir = join(root, 'node_modules', ...name.split('/'))
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({
            name,
            version: '0.6.0',
            ...(field === undefined ? {} : { strutvane: field }),
          }),
        )
      }
    }
    return undefined
  })
}

/** Each recorded call as one command line. */
export function commandLines(calls: readonly SpawnCall[]): string[] {
  return calls.map((call) => [call.command, ...call.args].join(' '))
}
