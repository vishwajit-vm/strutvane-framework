/**
 * Issue #83 (RFC-0028 §4, decision #156): `design:use` derives its designs from the catalogue
 * (`@strutvane/design-<name>` packages whose package.json declares `strutvane.kind: 'design'`)
 * instead of a hard-coded list, and the derived list is still an install allowlist: every doubt
 * is a refusal before anything is installed or written.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { exportsSubpath } from '../../src/console/commands/design.ts'
import {
  checkCatalogueManifest,
  checkDesignManifest,
  designIdOf,
  designPackage,
  isDesignId,
  isKnownDesign,
  KNOWN_DESIGNS,
} from '../../src/console/commands/design-catalogue.ts'
import { CLI_MESSAGES_EN } from '../../src/console/framework/messages.ts'
import { cli, fakeSpawner } from '../console/helpers.ts'
import { commandLines, fakeRegistry, STRUTVANE_BLOCKS } from './design-registry.ts'
import { appFolder, cleanupFolders } from './helpers.ts'

afterEach(cleanupFolders)

const env = { APP_ENV: 'testing' }

const MAIN_TSX =
  "import * as designs from '@strutvane/design-crisp'\nconst design = designs['crisp']\n"

/** An app on the crisp design (installed, from before the `strutvane` block existed). */
function crispApp(files: Readonly<Record<string, string>> = {}): string {
  return appFolder({
    'package.json': JSON.stringify({
      name: 'northwind',
      type: 'module',
      dependencies: { '@strutvane/design-crisp': '^0.5.0' },
    }),
    'package-lock.json': '{}',
    'node_modules/@strutvane/design-crisp/package.json': JSON.stringify({
      name: '@strutvane/design-crisp',
      version: '0.5.0',
    }),
    'config/ui.ts': "export default {\n  design: 'crisp',\n}\n",
    'resources/ui/main.tsx': MAIN_TSX,
    ...files,
  })
}

const read = (root: string, file: string): string => readFileSync(join(root, file), 'utf8')

/** Nothing was written or installed: the app still uses crisp. */
function expectUnchanged(root: string, calls: readonly string[]): void {
  expect(read(root, 'config/ui.ts')).toContain("design: 'crisp'")
  expect(read(root, 'resources/ui/main.tsx')).toBe(MAIN_TSX)
  expect(calls.some((line) => /^npm (install|uninstall) /.test(line))).toBe(false)
}

describe('design ids and package manifests', () => {
  it('accepts only lowercase ids that are safe in a package name and a command', () => {
    for (const id of ['crisp', 'strata', 'dense-2', 'a']) expect(isDesignId(id)).toBe(true)
    for (const id of ['', 'Crisp', '2fast', '-x', '../evil', 'a b', 'x;rm', 'a'.repeat(41)])
      expect(isDesignId(id)).toBe(false)
    expect(designPackage('strata')).toBe('@strutvane/design-strata')
    expect(designIdOf('@strutvane/design-strata')).toBe('strata')
    expect(designIdOf('@strutvane/ui')).toBeUndefined()
    expect(designIdOf('@evil/design-strata')).toBeUndefined()
    expect(designIdOf('@strutvane/design-Bad')).toBeUndefined()
  })

  it('a design must declare kind "design" and the id its name implies', () => {
    const pkg = '@strutvane/design-strata'
    expect(checkDesignManifest(pkg, { kind: 'design', id: 'strata', extra: 1 })).toEqual({
      ok: true,
      design: { id: 'strata', package: pkg },
    })
    for (const field of [
      undefined,
      null,
      'design',
      ['design'],
      {},
      { kind: 'package' },
      { id: 'strata' },
    ])
      expect(checkDesignManifest(pkg, field)).toEqual({ ok: false, code: 'design_not_declared' })
    expect(checkDesignManifest(pkg, { kind: 'design', id: 'crisp' })).toEqual({
      ok: false,
      code: 'design_id_mismatch',
      declared: 'crisp',
    })
    expect(checkDesignManifest(pkg, { kind: 'design' })).toEqual({
      ok: false,
      code: 'design_id_mismatch',
      declared: '',
    })
    // Registry text is untrusted: control characters never reach the terminal.
    expect(checkDesignManifest(pkg, { kind: 'design', id: 'x\u001b[2Jy' })).toMatchObject({
      declared: 'x[2Jy',
    })
    // A package outside the design naming is never a design, whatever it declares.
    expect(checkDesignManifest('@strutvane/ui', { kind: 'design', id: 'ui' }).ok).toBe(false)
  })

  it('the first-party fallback accepts a known design without a block, never against one', () => {
    expect([...KNOWN_DESIGNS]).toEqual(['crisp', 'strata', 'vivid'])
    expect(isKnownDesign('strata')).toBe(true)
    expect(isKnownDesign('mono')).toBe(false)
    expect(checkCatalogueManifest('@strutvane/design-vivid', undefined)).toEqual({
      ok: true,
      design: { id: 'vivid', package: '@strutvane/design-vivid' },
    })
    // An unknown design still has to declare itself.
    expect(checkCatalogueManifest('@strutvane/design-mono', undefined)).toEqual({
      ok: false,
      code: 'design_not_declared',
    })
    // A block that contradicts the name is never overridden, even for a known design.
    expect(checkCatalogueManifest('@strutvane/design-vivid', { kind: 'package' }).ok).toBe(false)
    expect(checkCatalogueManifest('@strutvane/design-vivid', { kind: 'design', id: 'x' })).toEqual({
      ok: false,
      code: 'design_id_mismatch',
      declared: 'x',
    })
    expect(checkCatalogueManifest('@evil/design-vivid', undefined).ok).toBe(false)
  })

  it('every refusal has a catalog message and a hint that says how to fix it', () => {
    const codes = [
      'unknown_design',
      'design_not_declared',
      'design_id_mismatch',
      'design_catalogue_unavailable',
      'design_subpath_missing',
    ]
    for (const code of codes) {
      expect(CLI_MESSAGES_EN.messages[`cli.error.${code}`]).toBeTypeOf('string')
      expect(CLI_MESSAGES_EN.messages[`cli.hint.${code}`]).toBeTypeOf('string')
    }
  })
})

describe('design:use reads the catalogue (#83)', () => {
  it('switches to a design no list in the framework names (strata)', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'strata'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(commandLines(spawn.calls)).toEqual([
      'npm view @strutvane/design-strata strutvane --json',
      'npm install @strutvane/design-strata',
      'npm uninstall @strutvane/design-crisp',
    ])
    expect(read(root, 'config/ui.ts')).toContain("design: 'strata'")
    expect(read(root, 'resources/ui/main.tsx')).toContain("designs['strata']")
  })

  it('asks the registry on the CLI release channel, the same spec it installs', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'strata'], {
      cwd: root,
      env,
      spawn,
      version: '0.6.0-canary.1',
    })
    expect(run.code).toBe(0)
    expect(commandLines(spawn.calls).slice(0, 2)).toEqual([
      'npm view @strutvane/design-strata@canary strutvane --json',
      'npm install @strutvane/design-strata@canary',
    ])
  })

  it('refuses a name the registry does not know (unknown_design, exit 2)', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'glass'], { cwd: root, env, spawn })
    expect(run.code).toBe(2)
    expect(run.stderr).toContain('There is no design called "glass" in the catalogue.')
    expect(run.stderr).toContain('crisp, strata, vivid')
    expectUnchanged(root, commandLines(spawn.calls))
  })

  it('refuses a package that does not declare itself a design (design_not_declared, exit 3)', async () => {
    for (const field of [undefined, { kind: 'package', id: 'plain' }]) {
      const root = crispApp()
      const spawn = fakeRegistry(root, {
        published: { ...STRUTVANE_BLOCKS, '@strutvane/design-plain': field },
      })
      const run = await cli(['design:use', 'plain', '--json'], { cwd: root, env, spawn })
      expect(run.code).toBe(3)
      expect(run.json().error?.code).toBe('design_not_declared')
      expect(run.json().error?.hint).toContain('"strutvane": { "kind": "design", "id": "plain" }')
      expectUnchanged(root, commandLines(spawn.calls))
    }
  })

  it('refuses a package that declares another id (design_id_mismatch, exit 3)', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root, {
      published: { ...STRUTVANE_BLOCKS, '@strutvane/design-fake': { kind: 'design', id: 'crisp' } },
    })
    const run = await cli(['design:use', 'fake'], { cwd: root, env, spawn })
    expect(run.code).toBe(3)
    expect(run.stderr).toContain('declares the design id "crisp", not "fake"')
    // The fake one is not listed among the designs.
    expect(run.stderr).toContain('(crisp, strata, vivid)')
    expectUnchanged(root, commandLines(spawn.calls))
  })

  it('stops when the registry cannot be asked about a design it does not know (design_catalogue_unavailable, exit 1)', async () => {
    const outages = [
      { code: 1, stdout: JSON.stringify({ error: { code: 'ENOTFOUND' } }) },
      { code: 1, stdout: 'not json' },
      { code: 0, stdout: '{ truncated' },
    ]
    for (const outage of outages) {
      const root = crispApp()
      const spawn = fakeRegistry(root, { outage })
      const run = await cli(['design:use', 'mono', '--json'], { cwd: root, env, spawn })
      expect(run.code).toBe(1)
      expect(run.json().error?.code).toBe('design_catalogue_unavailable')
      expectUnchanged(root, commandLines(spawn.calls))
    }
    const root = crispApp()
    const throwing = fakeSpawner(() => {
      throw new Error('spawn npm ENOENT')
    })
    const run = await cli(['design:use', 'mono'], { cwd: root, env, spawn: throwing })
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('spawn npm ENOENT')
  })

  it('installs a first-party design (strata, vivid) when the registry cannot be asked, as before #83', async () => {
    for (const id of ['strata', 'vivid']) {
      const root = crispApp()
      const spawn = fakeRegistry(root, {
        outage: { code: 1, stdout: JSON.stringify({ error: { code: 'ENOTFOUND' } }) },
      })
      const run = await cli(['design:use', id], { cwd: root, env, spawn })
      expect(run.code).toBe(0)
      expect(commandLines(spawn.calls)).toEqual([
        `npm view @strutvane/design-${id} strutvane --json`,
        `npm install @strutvane/design-${id}`,
        'npm uninstall @strutvane/design-crisp',
      ])
      expect(read(root, 'config/ui.ts')).toContain(`design: '${id}'`)
      expect(read(root, 'resources/ui/main.tsx')).toContain(`designs['${id}']`)
    }
  })

  it('installs vivid as published today, without a strutvane block (0.5.0)', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root, {
      published: { ...STRUTVANE_BLOCKS, '@strutvane/design-vivid': undefined },
    })
    const run = await cli(['design:use', 'vivid'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(commandLines(spawn.calls)).toEqual([
      'npm view @strutvane/design-vivid strutvane --json',
      'npm install @strutvane/design-vivid',
      'npm uninstall @strutvane/design-crisp',
    ])
    expect(read(root, 'config/ui.ts')).toContain("design: 'vivid'")
  })

  it('still refuses a first-party name whose package declares something else', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root, {
      published: { ...STRUTVANE_BLOCKS, '@strutvane/design-strata': { kind: 'package' } },
    })
    const run = await cli(['design:use', 'strata', '--json'], { cwd: root, env, spawn })
    expect(run.code).toBe(3)
    expect(run.json().error?.code).toBe('design_not_declared')
    expectUnchanged(root, commandLines(spawn.calls))
  })

  it('does nothing when the app already uses the design', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'crisp'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('already uses the crisp design')
    expect(spawn.calls).toEqual([])
    expectUnchanged(root, [])
  })

  it('--dry-run checks the catalogue but installs and writes nothing', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'strata', '--dry-run'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('would install @strutvane/design-strata')
    expect(run.stdout).toContain('would update config/ui.ts')
    expect(commandLines(spawn.calls)).toEqual([
      'npm view @strutvane/design-strata strutvane --json',
    ])
    expectUnchanged(root, commandLines(spawn.calls))
  })

  it('points at the catalogue when its designs cannot be listed', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root, {
      respond: (call) => (call.args[0] === 'search' ? { code: 1 } : undefined),
    })
    const run = await cli(['design:use', 'glass'], { cwd: root, env, spawn })
    expect(run.code).toBe(2)
    // The first-party designs are still named, with the catalogue's address for the rest.
    expect(run.stderr).toContain(
      '(crisp, strata, vivid; all designs: https://www.npmjs.com/org/strutvane)',
    )
  })

  it('checks an installed design from node_modules, so it works offline', async () => {
    const root = crispApp({
      'node_modules/@strutvane/design-vivid/package.json': JSON.stringify({
        name: '@strutvane/design-vivid',
        version: '0.6.0',
        strutvane: { kind: 'design', id: 'vivid' },
      }),
    })
    const spawn = fakeRegistry(root, { outage: { code: 1, stdout: 'offline' } })
    const run = await cli(['design:use', 'vivid'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(commandLines(spawn.calls)).toEqual(['npm uninstall @strutvane/design-crisp'])
    expect(read(root, 'config/ui.ts')).toContain("design: 'vivid'")
  })

  it('refuses an installed package that does not declare itself a design, even when the registry copy declares one', async () => {
    const root = crispApp({
      'node_modules/@strutvane/design-mono/package.json': JSON.stringify({
        name: '@strutvane/design-mono',
        version: '0.5.0',
      }),
    })
    // The registry's mono declares a design; the installed copy is what the app would use.
    const spawn = fakeRegistry(root, {
      published: { ...STRUTVANE_BLOCKS, '@strutvane/design-mono': { kind: 'design', id: 'mono' } },
    })
    const run = await cli(['design:use', 'mono'], { cwd: root, env, spawn })
    expect(run.code).toBe(3)
    expect(run.stderr).toContain('does not declare itself a design')
    expectUnchanged(root, commandLines(spawn.calls))
  })

  it('removes a package that turns out not to be a design once installed, and changes no file', async () => {
    const root = crispApp()
    const spawn = fakeRegistry(root, {
      installs: { '@strutvane/design-strata': { kind: 'package' } },
    })
    const run = await cli(['design:use', 'strata'], { cwd: root, env, spawn })
    expect(run.code).toBe(3)
    expect(commandLines(spawn.calls)).toContain('npm uninstall @strutvane/design-strata')
    expect(commandLines(spawn.calls)).not.toContain('npm uninstall @strutvane/design-crisp')
    expect(read(root, 'config/ui.ts')).toContain("design: 'crisp'")
    expect(read(root, 'resources/ui/main.tsx')).toBe(MAIN_TSX)
  })

  it('rewrites a subpath import (fonts.css) the new design exports, and leaves other imports alone', async () => {
    const main =
      "import * as designs from '@strutvane/design-crisp'\n" +
      'import "@strutvane/design-crisp/fonts.css"\n' +
      "import '@strutvane/design-crisp-dark/extra.css'\n" +
      "import { App } from '@strutvane/ui'\n" +
      "const design = designs['crisp']\n"
    const root = crispApp({ 'resources/ui/main.tsx': main })
    const spawn = fakeRegistry(root, {
      respond: (call) => {
        if (call.args[0] !== 'install') return undefined
        const dir = join(root, 'node_modules', '@strutvane', 'design-strata')
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({
            name: '@strutvane/design-strata',
            version: '0.6.0',
            strutvane: { kind: 'design', id: 'strata' },
            exports: { '.': './dist/index.js', './fonts.css': './fonts.css' },
          }),
        )
        return {}
      },
    })
    const run = await cli(['design:use', 'strata'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(read(root, 'resources/ui/main.tsx')).toBe(
      "import * as designs from '@strutvane/design-strata'\n" +
        'import "@strutvane/design-strata/fonts.css"\n' +
        "import '@strutvane/design-crisp-dark/extra.css'\n" +
        "import { App } from '@strutvane/ui'\n" +
        "const design = designs['strata']\n",
    )
  })

  it('refuses a subpath import the new design does not export, naming the file and line, and changes no file', async () => {
    const main = `${MAIN_TSX}import '@strutvane/design-crisp/print.css'\n`
    const root = crispApp({ 'resources/ui/main.tsx': main })
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'strata', '--json'], { cwd: root, env, spawn })
    expect(run.code).toBe(3)
    expect(run.json().error?.code).toBe('design_subpath_missing')
    expect(run.json().error?.message).toContain('resources/ui/main.tsx line 3 imports /print.css')
    expect(commandLines(spawn.calls)).toContain('npm uninstall @strutvane/design-strata')
    expect(commandLines(spawn.calls)).not.toContain('npm uninstall @strutvane/design-crisp')
    expect(read(root, 'config/ui.ts')).toContain("design: 'crisp'")
    expect(read(root, 'resources/ui/main.tsx')).toBe(main)
  })
})

describe('subpath exports', () => {
  it('reads exact keys, single-star patterns, null and the folder when there is no exports map', () => {
    const root = appFolder({ 'node_modules/x/fonts.css': '' })
    const dir = join(root, 'node_modules', 'x')
    const exports = { '.': './i.js', './fonts.css': './f.css', './css/*': './c/*', './gone': null }
    expect(exportsSubpath({ exports }, dir, '/fonts.css')).toBe(true)
    expect(exportsSubpath({ exports }, dir, '/css/base.css')).toBe(true)
    expect(exportsSubpath({ exports }, dir, '/gone')).toBe(false)
    expect(exportsSubpath({ exports }, dir, '/print.css')).toBe(false)
    expect(exportsSubpath({ exports: './i.js' }, dir, '/fonts.css')).toBe(false)
    expect(exportsSubpath({}, dir, '/fonts.css')).toBe(true)
    expect(exportsSubpath({}, dir, '/print.css')).toBe(false)
    expect(exportsSubpath({}, dir, '/../../package.json')).toBe(false)
  })
})
