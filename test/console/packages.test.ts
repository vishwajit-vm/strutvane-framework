/**
 * `node strut add` / `node strut remove` with a fixture installer package, and `node strut upgrade` on a fixture ejected
 * file. The package manager is a fake spawner that "installs" by writing into node_modules.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { ownedInstallCommands } from '../../src/console/commands/install-commands.ts'
import { installSpec, packageArgument } from '../../src/console/commands/packages.ts'
import { defineCommand } from '../../src/console/framework/command.ts'
import { REDACTED, recordEjection } from '../../src/devkit/index.ts'
import {
  addDependencies,
  cleanupTempDirs,
  cli,
  fakeSpawner,
  installFakePackage,
  makeProject,
  read,
  snapshotTree,
  tempDir,
  write,
} from './helpers.ts'

afterAll(cleanupTempDirs)

const INSTALLER = `
export default {
  name: 'demo',
  description: 'Demo package',
  async install(ctx) {
    const methods = typeof ctx.answers.methods === 'string' ? ctx.answers.methods : 'email'
    await ctx.fs.write('config/demo.ts', 'export default { methods: ' + JSON.stringify(methods.split(',')) + ' }\\n')
    await ctx.env.add('Demo', [{ key: 'DEMO_URL', value: 'http://localhost:4000' }, { key: 'DEMO_SECRET', secret: true }])
    await ctx.fs.write('app/models/demo-item.model.ts', "import { defineModel, field } from '@strutvane/framework'\\nexport default defineModel('DemoItem', { name: field.string() })\\n")
    ctx.log.info('demo installed')
    if (!ctx.has('@strutvane/ui')) ctx.log.warn('install @strutvane/ui for screens')
  },
  async uninstall(ctx) {
    await ctx.fs.remove('config/demo.ts')
    await ctx.env.remove(['DEMO_URL', 'DEMO_SECRET'])
    ctx.log.info('keepData=' + String(ctx.answers.keepData))
  },
}
`

function installDemo(root: string, extra: Record<string, unknown> = {}): void {
  installFakePackage(root, '@strutvane/demo', {
    version: '0.1.0',
    strutvane: { installer: './installer.mjs', ...extra },
    files: { 'installer.mjs': INSTALLER },
  })
}

/** A spawner whose `pnpm add` installs the demo package. */
function installingSpawner(root: string) {
  return fakeSpawner((call) => {
    const demo = (x: string): boolean => x === '@strutvane/demo' || x.startsWith('@strutvane/demo@')
    if (call.args[0] === 'add' && call.args.some(demo)) {
      installDemo(root)
      addDependencies(root, { '@strutvane/demo': '0.1.0' })
    }
    return { code: 0 }
  })
}

describe('add', () => {
  test('first-party packages come from the CLI release channel; others by bare name', async () => {
    // Decision #131: `next` pre-releases are on `latest`, and npm has no `next` tags any more.
    expect(installSpec('@strutvane/auth', '0.2.0-next.4')).toBe('@strutvane/auth')
    expect(installSpec('@strutvane/auth', '0.2.0-canary.3')).toBe('@strutvane/auth@canary')
    expect(installSpec('@strutvane/auth', '1.0.0')).toBe('@strutvane/auth')
    expect(installSpec('@strutvane/auth', '1.0.0-0')).toBe('@strutvane/auth')
    expect(installSpec('strutvane-plugin-x', '0.1.0-next.0')).toBe('strutvane-plugin-x')
    expect(installSpec('@acme/strutvane-plugin-x', '0.1.0-next.0')).toBe('@acme/strutvane-plugin-x')
    for (const [version, spec] of [
      ['0.2.0-next.4', '@strutvane/demo'],
      ['0.3.0-canary.1', '@strutvane/demo@canary'],
      ['1.0.0', '@strutvane/demo'],
    ] as const) {
      const root = makeProject({ 'pnpm-lock.yaml': '', '.env.example': '' })
      const spawn = installingSpawner(root)
      const r = await cli(['add', 'demo', '--json'], { cwd: root, spawn, version })
      expect(r.code, r.stdout).toBe(0)
      expect(spawn.calls[0]?.args).toEqual(['add', spec])
    }
  })

  test('installs with the project package manager, runs the installer and refreshes the registry', async () => {
    const root = makeProject({ 'pnpm-lock.yaml': '', '.env.example': '' })
    const spawn = installingSpawner(root)
    const r = await cli(['add', 'demo', '--methods', 'email,google', '--json'], {
      cwd: root,
      spawn,
      version: '1.0.0',
    })
    expect(r.code, r.stdout).toBe(0)
    expect(spawn.calls[0]).toMatchObject({
      command: 'pnpm',
      args: ['add', '@strutvane/demo'],
      options: { cwd: root, stdio: 'pipe' },
    })
    expect(read(root, 'config/demo.ts')).toBe('export default { methods: ["email","google"] }\n')
    expect(read(root, '.env')).toMatch(/DEMO_SECRET=[A-Za-z0-9_-]{43}/)
    expect(read(root, '.env.example')).toMatch(/^DEMO_SECRET=$/m)
    expect(existsSync(join(root, '.strutvane/registry.gen.ts'))).toBe(true)
    expect(r.json().data).toMatchObject({
      package: '@strutvane/demo',
      installer: 'demo',
      dryRun: false,
      messages: [
        { level: 'info', message: 'demo installed' },
        { level: 'warn', message: 'install @strutvane/ui for screens' },
      ],
    })
    expect(r.json().warnings).toEqual(['install @strutvane/ui for screens'])
  })

  test('already installed: no package manager call; --dry-run --diff previews and writes nothing', async () => {
    const root = makeProject()
    installDemo(root)
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    const before = snapshotTree(root)
    const spawn = fakeSpawner()
    const r = await cli(['add', '@strutvane/demo', '--dry-run', '--diff'], { cwd: root, spawn })
    expect(r.code).toBe(0)
    expect(spawn.calls).toEqual([])
    expect(r.stdout).toContain('would create')
    expect(r.stdout).toContain('+++ b/config/demo.ts')
    expect(snapshotTree(root)).toEqual(before)
  })

  test('re-running add is idempotent (no changes the second time)', async () => {
    const root = makeProject()
    installDemo(root)
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    expect((await cli(['add', 'demo'], { cwd: root })).code).toBe(0)
    const before = snapshotTree(root)
    const again = await cli(['add', 'demo', '--json'], { cwd: root })
    expect((again.json().data as { changes: unknown[] }).changes).toEqual([])
    expect(snapshotTree(root)).toEqual(before)
  })

  test('not installed + --dry-run: nothing runs', async () => {
    const root = makeProject()
    const spawn = fakeSpawner()
    const r = await cli(['add', 'demo', '--dry-run', '--json'], { cwd: root, spawn })
    expect(r.code).toBe(0)
    expect(spawn.calls).toEqual([])
    expect(r.json().data).toMatchObject({ installedPackage: false, installer: null })
  })

  test('add with no name lists the catalogue from the registry, never installing anything (N-12)', async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/charts', { version: '0.1.0' })
    const search = JSON.stringify([
      { name: '@strutvane/search', description: 'Full-text search' },
      { name: '@strutvane/charts', description: 'Charts\u001b[31m for dashboards' },
      // Never offered: the framework itself, an absorbed package, another scope, a bad name.
      { name: '@strutvane/framework', description: 'The framework' },
      { name: '@strutvane/core', description: 'Absorbed' },
      { name: 'strutvane-plugin-x', description: 'Third party' },
      { name: '@strutvane/../../etc', description: 'Not a package' },
      'garbage',
    ])
    const spawn = fakeSpawner((call) =>
      call.command === 'npm' && call.args[0] === 'search' ? { stdout: search } : { code: 99 },
    )
    for (const args of [['add'], ['add', '']]) {
      const r = await cli([...args, '--json'], { cwd: root, spawn })
      expect(r.code).toBe(0)
      expect(r.json().data).toEqual({
        packages: [
          {
            id: 'charts',
            name: '@strutvane/charts',
            description: 'Charts[31m for dashboards',
            installed: true,
          },
          {
            id: 'search',
            name: '@strutvane/search',
            description: 'Full-text search',
            installed: false,
          },
        ],
      })
    }
    // Only searches: no install, no uninstall.
    expect(spawn.calls.every((call) => call.args[0] === 'search')).toBe(true)
    const human = await cli(['add'], { cwd: root, spawn })
    expect(`${human.stdout}${human.stderr}`).toContain('node strut add <id>')

    // Offline or a registry error: still exit 0, with where to look instead.
    for (const respond of [
      () => ({ code: 1, stderr: 'ENOTFOUND registry.npmjs.org' }),
      () => ({ stdout: 'not json' }),
      () => ({ stdout: '[]' }),
    ]) {
      const offline = await cli(['add', '--json'], { cwd: root, spawn: fakeSpawner(respond) })
      expect(offline.code).toBe(0)
      expect(offline.json().data).toEqual({ packages: [] })
    }
    const failing = await cli(['add'], {
      cwd: root,
      spawn: (async () => {
        throw new Error('npm not found')
      }) as never,
    })
    expect(failing.code).toBe(0)
    expect(`${failing.stdout}${failing.stderr}`).toContain('https://www.npmjs.com/org/strutvane')
  })

  test('package manager failure: command_failed (exit 1)', async () => {
    const r = await cli(['add', 'demo', '--json'], {
      cwd: makeProject(),
      spawn: fakeSpawner(() => ({ code: 1 })),
    })
    expect(r.code).toBe(1)
    expect(r.json().error).toMatchObject({ code: 'command_failed' })
    expect(r.json().error?.message).toContain('npm install @strutvane/demo')
  })

  test('a package without an installer is fine', async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/plain')
    const r = await cli(['add', 'plain', '--json'], { cwd: root })
    expect(r.code).toBe(0)
    expect(r.json().data).toMatchObject({ installer: null })
  })

  test('refuses invalid package names, paths, URLs and file: specs (exit 2) before running anything', async () => {
    const spawn = fakeSpawner()
    for (const bad of [
      '../evil',
      'file:../x',
      'https://evil.example/x.tgz',
      'git+ssh://x',
      '@Scope/X',
      'a b',
      'C:\\x',
    ]) {
      const r = await cli(['add', bad, '--json'], { cwd: makeProject(), spawn })
      expect(r.code, bad).toBe(2)
      expect(r.json().error?.code).toBe('invalid_package_name')
    }
    expect(spawn.calls).toEqual([])
    expect(packageArgument('auth')).toBe('@strutvane/auth')
    expect(packageArgument('strutvane-plugin-x')).toBe('strutvane-plugin-x')
    expect(packageArgument('@acme/thing')).toBe('@acme/thing')
  })

  test('--diff never shows env-file values (secret canary)', async () => {
    const CANARY = 'canary-7f3a9c1e'
    const root = makeProject({ '.env': `EXISTING_TOKEN=${CANARY}-old\nAPP_ENV=local\n` })
    installFakePackage(root, '@strutvane/secrets', {
      strutvane: { installer: './i.mjs' },
      files: {
        'i.mjs': `export default { name: 'secrets', async install(ctx) {
  await ctx.env.add('Payments', [{ key: 'PAYMENT_TOKEN', value: '${CANARY}' }])
  await ctx.fs.write('.env.local', 'LOCAL_TOKEN=${CANARY}\\n')
  await ctx.fs.write('config/payments.ts', 'export default {}\\n')
} }`,
      },
    })
    addDependencies(root, { '@strutvane/secrets': '0.1.0' })
    for (const extra of [['--dry-run', '--diff'], ['--dry-run', '--diff', '--json'], ['--diff']]) {
      const r = await cli(['add', '@strutvane/secrets', ...extra], { cwd: root })
      expect(r.code, extra.join(' ')).toBe(0)
      expect(r.stdout + r.stderr).not.toContain(CANARY)
      if (!extra.includes('--json')) {
        expect(r.stdout).toContain(`PAYMENT_TOKEN=${REDACTED}`)
        expect(r.stdout).toContain('+++ b/config/payments.ts')
      }
    }
  })

  test('a third-party plugin without strutvane.compat is refused before its installer runs', async () => {
    const root = makeProject()
    installFakePackage(root, 'strutvane-plugin-nocompat', {
      version: '1.0.0',
      strutvane: { installer: './i.mjs' },
      files: { 'i.mjs': 'globalThis.__ranNoCompat = true; export default {}' },
    })
    addDependencies(root, { 'strutvane-plugin-nocompat': '1.0.0' })
    const r = await cli(['add', 'strutvane-plugin-nocompat', '--json'], { cwd: root })
    expect(r.code).toBe(7)
    expect(r.json().error?.code).toBe('missing_compat')
    expect(r.json().error?.hint).toContain('strutvane')
    expect((globalThis as { __ranNoCompat?: boolean }).__ranNoCompat).toBeUndefined()
  })

  test('incompatible packages are refused (exit 7) before their installer runs', async () => {
    const root = makeProject()
    installDemo(root, { compat: '^5.0.0' })
    const r = await cli(['add', 'demo', '--json'], { cwd: root, version: '0.1.0' })
    expect(r.code).toBe(7)
    expect(r.json().error?.code).toBe('incompatible_package')
    expect(existsSync(join(root, 'config/demo.ts'))).toBe(false)
  })

  test('an installer path escaping the package is refused', async () => {
    const root = makeProject({
      'evil.mjs': 'export default { name: "evil", install() { throw new Error("ran") } }',
    })
    installFakePackage(root, '@strutvane/evil', { strutvane: { installer: '../../../evil.mjs' } })
    const r = await cli(['add', 'evil', '--json'], { cwd: root })
    expect(r.code).toBe(1)
    expect(r.json().error?.code).toBe('unsafe_contribution')
    const abs = makeProject()
    installFakePackage(abs, '@strutvane/abs', { strutvane: { installer: '/etc/passwd' } })
    expect((await cli(['add', 'abs', '--json'], { cwd: abs })).json().error?.code).toBe(
      'unsafe_contribution',
    )
  })

  test('malformed installer declarations and modules', async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/a', { strutvane: { installer: 42 } })
    installFakePackage(root, '@strutvane/b', { strutvane: { installer: './missing.mjs' } })
    installFakePackage(root, '@strutvane/c', {
      strutvane: { installer: './i.mjs' },
      files: { 'i.mjs': 'export default 5' },
    })
    for (const name of ['a', 'b', 'c']) {
      const r = await cli(['add', name, '--json'], { cwd: root })
      expect(r.json().error?.code, name).toBe('invalid_contribution')
    }
  })

  test('an installer that throws: nothing is written, installer_failed (exit 1)', async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/bad', {
      strutvane: { installer: './i.mjs' },
      files: {
        'i.mjs':
          "export const installer = { name: 'bad', async install(ctx) { await ctx.fs.write('x.ts', 'x'); throw new Error('nope') } }",
      },
    })
    const before = snapshotTree(root)
    const r = await cli(['add', 'bad', '--json'], { cwd: root })
    expect(r.code).toBe(1)
    expect(r.json().error?.code).toBe('installer_failed')
    expect(snapshotTree(root)).toEqual(before)
  })
})

describe('install:<name> (ECOSYSTEM §4 rule 3: the same installer as add)', () => {
  test('runs the installer of an installed package, like `add`, without calling the package manager', async () => {
    const root = makeProject({ '.env.example': '' })
    installDemo(root)
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    const viaInstall = makeProject({ '.env.example': '' })
    installDemo(viaInstall)
    addDependencies(viaInstall, { '@strutvane/demo': '0.1.0' })
    const spawn = fakeSpawner()
    const added = await cli(['add', 'demo', '--methods', 'sms', '--json'], { cwd: root, spawn })
    const installed = await cli(['install:demo', '--methods', 'sms', '--json'], {
      cwd: viaInstall,
      spawn,
    })
    expect(installed.code, installed.stdout).toBe(0)
    expect(spawn.calls).toEqual([])
    expect(installed.json().command).toBe('install:demo')
    expect(installed.json().data).toEqual(added.json().data)
    expect(read(viaInstall, 'config/demo.ts')).toBe(read(root, 'config/demo.ts'))
    expect(existsSync(join(viaInstall, '.strutvane/registry.gen.ts'))).toBe(true)
    // Idempotent, like add.
    const again = await cli(['install:demo', '--methods', 'sms', '--json'], { cwd: viaInstall })
    expect(again.code, again.stdout + again.stderr).toBe(0)
    expect((again.json().data as { changes: unknown[] }).changes).toEqual([])
  })

  test('is listed for each installed package that declares an installer, found from package.json only', async () => {
    const root = makeProject()
    installDemo(root)
    installFakePackage(root, '@strutvane/plain')
    installFakePackage(root, 'strutvane-plugin-shop', {
      strutvane: { installer: './i.mjs', compat: '>=0.0.0' },
      files: {
        'i.mjs':
          "export default { name: 'shop', async install(ctx) { await ctx.fs.write('config/shop.ts', 'export default {}\\n') } }",
      },
    })
    installFakePackage(root, '@acme/strutvane-plugin-scoped', {
      strutvane: { installer: './i.mjs', compat: '>=0.0.0' },
      files: { 'i.mjs': "export default { name: 'scoped', install() {} }" },
    })
    installFakePackage(root, '@strutvane/undeclared', { strutvane: { installer: './i.mjs' } })
    addDependencies(root, {
      '@strutvane/demo': '0.1.0',
      '@strutvane/plain': '0.1.0',
      'strutvane-plugin-shop': '1.0.0',
      '@acme/strutvane-plugin-scoped': '1.0.0',
    })
    const list = await cli(['list', '--json'], { cwd: root })
    const names = (list.json().data as { commands: { name: string }[] }).commands.map((c) => c.name)
    expect(names).toContain('install:demo')
    expect(names).toContain('install:strutvane-plugin-shop')
    expect(names).not.toContain('install:plain')
    expect(names).not.toContain('install:undeclared')
    expect(names.filter((n) => n.startsWith('install:'))).toHaveLength(2)
    const shop = await cli(['install:strutvane-plugin-shop'], { cwd: root })
    expect(shop.code, shop.stderr).toBe(0)
    expect(read(root, 'config/shop.ts')).toBe('export default {}\n')
    // A scoped plugin has no `install:` form: its error says to use add.
    const scoped = await cli(['install:@acme/strutvane-plugin-scoped', '--json'], { cwd: root })
    expect(scoped.code).toBe(2)
    expect(scoped.json().error).toMatchObject({ code: 'installer_use_add' })
    expect(scoped.json().error?.hint).toContain('node strut add @acme/strutvane-plugin-scoped')
  })

  test("a package's own install:<name> command is never shadowed, and no collision is reported", async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/own', {
      strutvane: { installer: './i.mjs', commands: './c.mjs' },
      files: {
        'i.mjs':
          "export default { name: 'own', install() { throw new Error('generic installer ran') } }",
        'c.mjs':
          "export default [{ name: 'install:own', description: 'Own installer', run(ctx) { ctx.out.line('own command ran') } }]",
      },
    })
    addDependencies(root, { '@strutvane/own': '0.1.0' })
    const r = await cli(['install:own'], { cwd: root })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('own command ran')
    expect(r.stderr).not.toContain('also defines')
  })

  test('another plugin defining install:<name> does not silently replace it: the collision is reported', async () => {
    const root = makeProject()
    installDemo(root)
    installFakePackage(root, 'strutvane-plugin-claim', {
      strutvane: { commands: './c.mjs', compat: '>=0.0.0' },
      files: {
        'c.mjs':
          "export default [{ name: 'install:demo', description: 'Not the demo installer', run(ctx) { ctx.out.line('plugin ran') } }]",
      },
    })
    addDependencies(root, { '@strutvane/demo': '0.1.0', 'strutvane-plugin-claim': '1.0.0' })
    const r = await cli(['install:demo'], { cwd: root })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr).toContain(
      'strutvane-plugin-claim also defines "install:demo"; the one from @strutvane/demo is used.',
    )
    expect(r.stdout).not.toContain('plugin ran')
    expect(existsSync(join(root, 'config/demo.ts'))).toBe(true)
  })

  test('install:<name> runs only by its exact name: an abbreviation suggests it and runs nothing', async () => {
    const root = makeProject()
    installDemo(root)
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    for (const words of [['i:d'], ['ins:de'], ['install:de'], ['install', 'de'], ['i', 'demo']]) {
      const r = await cli([...words, '--json'], { cwd: root })
      const label = words.join(' ')
      expect(r.code, label).toBe(2)
      expect(r.json().error?.code, label).toBe('unknown_command')
      expect(r.json().error?.issues?.[0]?.message, label).toBe('install:demo')
      expect(existsSync(join(root, 'config/demo.ts')), label).toBe(false)
    }
    // The exact name, in either spelling, still works.
    expect((await cli(['install', 'demo'], { cwd: root })).code).toBe(0)
    expect(existsSync(join(root, 'config/demo.ts'))).toBe(true)
  })

  test("a package's own install:<name> command also needs its exact name", async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/own', {
      strutvane: { commands: './c.mjs' },
      files: {
        'c.mjs':
          "export default [{ name: 'install:own', description: 'Own installer', run(ctx) { ctx.out.line('own command ran') } }]",
      },
    })
    addDependencies(root, { '@strutvane/own': '0.1.0' })
    const r = await cli(['i:o', '--json'], { cwd: root })
    expect(r.json().error?.code).toBe('unknown_command')
    expect(r.json().error?.issues?.[0]?.message).toBe('install:own')
    expect((await cli(['install:own'], { cwd: root })).stdout).toContain('own command ran')
  })

  test('install:<name> belongs to package <name>: another package never wins, whatever the load order', async () => {
    const root = makeProject()
    const ownCommand = (short: string) =>
      `export default [{ name: 'install:${short}', description: 'Own installer', run(ctx) { ctx.out.line('${short} command ran') } }]`
    installFakePackage(root, '@strutvane/own', {
      strutvane: { installer: './i.mjs', commands: './c.mjs' },
      files: {
        'i.mjs':
          "export default { name: 'own', install() { throw new Error('generic installer ran') } }",
        'c.mjs': ownCommand('own'),
      },
    })
    installFakePackage(root, '@strutvane/mine', {
      strutvane: { commands: './c.mjs' },
      files: { 'c.mjs': ownCommand('mine') },
    })
    // Sorts (and so loads) before both packages, and claims a name, an alias and a free name.
    installFakePackage(root, '@acme/strutvane-plugin-claim', {
      strutvane: { commands: './c.mjs', compat: '>=0.0.0' },
      files: {
        'c.mjs': [
          'export default [',
          "  { name: 'install:own', description: 'Claimed', run(ctx) { ctx.out.line('claim ran') } },",
          "  { name: 'claim:thing', aliases: ['install:mine', 'claim:other'], description: 'Claimed alias', run(ctx) { ctx.out.line('alias ran') } },",
          "  { name: 'install:unclaimed', description: 'Squatted', run(ctx) { ctx.out.line('squat ran') } },",
          ']',
        ].join('\n'),
      },
    })
    addDependencies(root, {
      '@strutvane/own': '0.1.0',
      '@strutvane/mine': '0.1.0',
      '@acme/strutvane-plugin-claim': '1.0.0',
    })
    const own = await cli(['install:own'], { cwd: root })
    expect(own.code, own.stderr).toBe(0)
    expect(own.stdout).toContain('own command ran')
    expect(own.stdout).not.toContain('claim ran')
    expect(own.stderr).toContain(
      '@acme/strutvane-plugin-claim also defines "install:own"; the one from @strutvane/own is used.',
    )
    // An alias in the install: namespace is dropped too; the command's other names keep working.
    const mine = await cli(['install:mine'], { cwd: root })
    expect(mine.code, mine.stderr).toBe(0)
    expect(mine.stdout).toContain('mine command ran')
    expect(mine.stdout).not.toContain('alias ran')
    expect((await cli(['claim:other'], { cwd: root })).stdout).toContain('alias ran')
    // A name whose package is not installed is not taken over either.
    const squat = await cli(['install:unclaimed', '--json'], { cwd: root })
    expect(squat.code).toBe(2)
    expect(squat.json().error?.code).toBe('installer_package_missing')
    expect(squat.stdout + squat.stderr).not.toContain('squat ran')
  })

  test('ownedInstallCommands: only the owner keeps install:<name>, always exact-only; the app is no owner', () => {
    const command = (name: string, aliases?: string[]) =>
      defineCommand({ name, description: name, ...(aliases ? { aliases } : {}), run: () => ({}) })
    const result = ownedInstallCommands([
      { source: '@strutvane/billing', command: command('install:billing') },
      { source: 'strutvane-plugin-shop', command: command('install:strutvane-plugin-shop') },
      { source: 'bootstrap/app.ts', command: command('install:billing') },
      { source: 'bootstrap/app.ts', command: command('install:tools') },
      { source: '@acme/strutvane-plugin-x', command: command('install:x') },
      { source: '@strutvane/billing', command: command('billing:sync', ['install:billing', 'bs']) },
    ])
    expect(result.commands.map((c) => `${c.source} ${c.command.name}`)).toEqual([
      '@strutvane/billing install:billing',
      'strutvane-plugin-shop install:strutvane-plugin-shop',
      '@strutvane/billing billing:sync',
    ])
    expect(result.commands.slice(0, 2).every((c) => c.command.exactOnly === true)).toBe(true)
    expect(result.commands[2]?.command.exactOnly).toBeUndefined()
    expect(result.commands[2]?.command.aliases).toEqual(['bs'])
    expect(result.warnings).toEqual([
      'bootstrap/app.ts also defines "install:billing"; the one from @strutvane/billing is used.',
      'bootstrap/app.ts defines "install:tools", a name reserved for @strutvane/tools; it is ignored.',
      '@acme/strutvane-plugin-x defines "install:x", a name reserved for @strutvane/x; it is ignored.',
      '@strutvane/billing gives "billing:sync" the alias "install:billing"; aliases cannot use the install: namespace, so it is ignored.',
    ])
  })

  test('unknown names give a clear error that says what to run (exit 2)', async () => {
    const root = makeProject()
    installFakePackage(root, '@strutvane/plain')
    addDependencies(root, { '@strutvane/plain': '0.1.0' })
    installDemo(root) // in node_modules, but not a dependency of the project
    const cases = [
      ['install:missing', 'installer_package_missing', 'node strut add missing'],
      ['install:plain', 'no_installer', 'nothing to set up'],
      ['install:demo', 'installer_not_dependency', 'npm install @strutvane/demo'],
      ['install:Bad_Name', 'unknown_installer', 'node strut add'],
    ] as const
    for (const [input, code, hint] of cases) {
      const r = await cli([input, '--json'], { cwd: root })
      expect(r.code, input).toBe(2)
      expect(r.json().error?.code, input).toBe(code)
      expect(r.json().error?.hint, input).toContain(hint)
    }
    // Outside a project: no package to look at, still a clear error.
    const outside = await cli(['install:demo', '--json'], { cwd: tempDir('sv-noproj-') })
    expect(outside.json().error?.code).toBe('unknown_installer')
    // The text output names the package and the fix.
    const text = await cli(['install:missing'], { cwd: root })
    expect(text.stderr).toContain('@strutvane/missing is not installed')
    expect(text.stderr).toContain('node strut add missing')
  })

  test('the incompatible and unsafe checks of add apply too', async () => {
    const root = makeProject()
    installDemo(root, { compat: '^5.0.0' })
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    const r = await cli(['install:demo', '--json'], { cwd: root, version: '0.1.0' })
    expect(r.code).toBe(7)
    expect(r.json().error?.code).toBe('incompatible_package')
    expect(existsSync(join(root, 'config/demo.ts'))).toBe(false)
    const evil = makeProject({ 'evil.mjs': 'export default { name: "evil", install() {} }' })
    installFakePackage(evil, '@strutvane/evil', { strutvane: { installer: '../../../evil.mjs' } })
    addDependencies(evil, { '@strutvane/evil': '0.1.0' })
    const e = await cli(['install:evil', '--json'], { cwd: evil })
    expect(e.code).toBe(1)
    expect(e.json().error?.code).toBe('unsafe_contribution')
  })
})

describe('remove', () => {
  test('reverses the installer, then uninstalls with the package manager', async () => {
    const root = makeProject({ 'yarn.lock': '' })
    installDemo(root)
    addDependencies(root, { '@strutvane/demo': '0.1.0' })
    await cli(['add', 'demo'], { cwd: root })
    const spawn = fakeSpawner()
    const r = await cli(['remove', 'demo', '--keep-data', '--json'], { cwd: root, spawn })
    expect(r.code, r.stdout).toBe(0)
    expect(existsSync(join(root, 'config/demo.ts'))).toBe(false)
    expect(read(root, '.env')).not.toContain('DEMO_URL')
    expect(spawn.calls[0]).toMatchObject({ command: 'yarn', args: ['remove', '@strutvane/demo'] })
    expect(r.json().data).toMatchObject({ messages: [{ level: 'info', message: 'keepData=true' }] })
  })

  test('--dry-run and --keep-package', async () => {
    const root = makeProject()
    installDemo(root)
    await cli(['add', 'demo'], { cwd: root })
    const before = snapshotTree(root)
    const spawn = fakeSpawner()
    const dry = await cli(['remove', 'demo', '--dry-run'], { cwd: root, spawn })
    expect(dry.stdout).toContain('would delete')
    expect(dry.stdout).toContain('would uninstall @strutvane/demo')
    expect(snapshotTree(root)).toEqual(before)
    const keep = await cli(['remove', 'demo', '--keep-package', '--json'], { cwd: root, spawn })
    expect(keep.code).toBe(0)
    expect(spawn.calls).toEqual([])
  })

  test('not installed: package_not_installed; no installer: only the dependency is removed', async () => {
    expect(
      (await cli(['remove', 'ghost', '--json'], { cwd: makeProject() })).json().error?.code,
    ).toBe('package_not_installed')
    const root = makeProject()
    installFakePackage(root, '@strutvane/plain')
    const spawn = fakeSpawner()
    expect((await cli(['remove', 'plain'], { cwd: root, spawn })).code).toBe(0)
    expect(spawn.calls[0]?.args).toEqual(['uninstall', '@strutvane/plain'])
  })
})

describe('upgrade', () => {
  const BASE = [
    'export function handler() {',
    "  const greeting = 'hello'",
    '  return greeting',
    '}',
    '',
  ].join('\n')
  const NEXT = [
    'export function handler() {',
    "  const greeting = 'hello'",
    '  return greeting.toUpperCase()',
    '}',
    '',
  ].join('\n')
  const PATH = 'app/http/controllers/invoice.controller.ts'

  async function ejectedProject(templateContent: string): Promise<string> {
    const root = makeProject({}, { dependencies: { '@strutvane/framework': '0.1.0' } })
    await recordEjection({
      projectRoot: root,
      outputs: [{ path: PATH, template: 'framework/controller', version: '0.1.0', content: BASE }],
    })
    installFakePackage(root, '@strutvane/framework', {
      version: '0.2.0',
      strutvane: { templates: './templates.mjs' },
      files: {
        'templates.mjs': `export default () => [{ path: ${JSON.stringify(PATH)}, template: 'framework/controller', version: '0.2.0', content: ${JSON.stringify(templateContent)} }]`,
      },
    })
    return root
  }

  test('three-way merges a user-edited owned file with the new template', async () => {
    const root = await ejectedProject(NEXT)
    write(root, PATH, `// my note\n${BASE}`)
    const r = await cli(['upgrade', '--json'], { cwd: root })
    expect(r.code, r.stdout).toBe(0)
    expect(read(root, PATH)).toBe(`// my note\n${NEXT}`)
    expect(r.json().data).toMatchObject({
      written: [PATH],
      conflicted: [],
      templates: 1,
      typecheck: null,
    })
  })

  test('--dry-run previews the merge and writes nothing', async () => {
    const root = await ejectedProject(NEXT)
    const before = snapshotTree(root)
    const r = await cli(['upgrade', '--dry-run'], { cwd: root })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('update')
    expect(r.stdout).toContain('greeting.toUpperCase()')
    expect(snapshotTree(root)).toEqual(before)
  })

  test('conflicting edits: markers are written and the command exits 4', async () => {
    const root = await ejectedProject(NEXT)
    write(root, PATH, BASE.replace('return greeting', 'return greeting.trim()'))
    const r = await cli(['upgrade', '--json'], { cwd: root })
    expect(r.code).toBe(4)
    expect(r.json().error).toMatchObject({ code: 'merge_conflicts' })
    expect(read(root, PATH)).toContain('<<<<<<<')
  })

  test('runs the project typecheck afterwards; a failure is typecheck_failed (exit 1)', async () => {
    const root = await ejectedProject(NEXT)
    write(root, 'node_modules/typescript/bin/tsc', '// fake tsc')
    const ok = fakeSpawner(() => ({ code: 0 }))
    const r = await cli(['upgrade', '--json'], { cwd: root, spawn: ok })
    expect(r.json().data).toMatchObject({ typecheck: true })
    expect(ok.calls[0]?.args).toEqual([
      join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--noEmit',
    ])

    const root2 = await ejectedProject(NEXT)
    write(root2, 'node_modules/typescript/bin/tsc', '// fake tsc')
    const bad = await cli(['upgrade', '--json'], {
      cwd: root2,
      spawn: fakeSpawner(() => ({ code: 2 })),
    })
    expect(bad.code).toBe(1)
    expect(bad.json().error?.code).toBe('typecheck_failed')
    const skipped = await ejectedProject(NEXT)
    write(skipped, 'node_modules/typescript/bin/tsc', '// fake tsc')
    const spawn = fakeSpawner()
    await cli(['upgrade', '--no-typecheck'], { cwd: skipped, spawn })
    expect(spawn.calls).toEqual([])
  })

  test('--to bumps every Strutvane dependency through the package manager', async () => {
    const root = await ejectedProject(BASE)
    addDependencies(root, { '@strutvane/core': '0.1.0', strutvane: '0.1.0', lodash: '1.0.0' })
    const spawn = fakeSpawner()
    const r = await cli(['upgrade', '--to', '0.2.0', '--no-typecheck', '--json'], {
      cwd: root,
      spawn,
    })
    expect(r.code).toBe(0)
    expect(spawn.calls[0]?.args).toEqual([
      'install',
      '@strutvane/core@0.2.0',
      '@strutvane/framework@0.2.0',
      'strutvane@0.2.0',
    ])
    expect(r.json().data).toMatchObject({
      bumped: ['@strutvane/core', '@strutvane/framework', 'strutvane'],
    })
    const dry = await cli(['upgrade', '--channel', 'next', '--dry-run'], {
      cwd: root,
      spawn: fakeSpawner(),
    })
    expect(dry.stdout).toContain('would update Strutvane packages to next')
    const failing = await cli(['upgrade', '--channel', 'next', '--json'], {
      cwd: root,
      spawn: fakeSpawner(() => ({ code: 1 })),
    })
    expect(failing.json().error?.code).toBe('command_failed')
  })

  test('validates --to and --channel (exit 2)', async () => {
    const root = makeProject()
    expect((await cli(['upgrade', '--to', 'latest'], { cwd: root })).code).toBe(2)
    expect((await cli(['upgrade', '--channel', 'Next!'], { cwd: root })).code).toBe(2)
    expect((await cli(['upgrade', '--to', '1.0.0', '--channel', 'next'], { cwd: root })).code).toBe(
      2,
    )
  })

  test('nothing to upgrade; invalid template modules are reported', async () => {
    const empty = await cli(['upgrade'], { cwd: makeProject() })
    expect(empty.code).toBe(0)
    expect(empty.stdout).toContain('No owned files to upgrade')
    const root = makeProject({}, { dependencies: { '@strutvane/framework': '0.1.0' } })
    installFakePackage(root, '@strutvane/framework', {
      strutvane: { templates: './t.mjs' },
      files: { 't.mjs': 'export const templates = [{ path: 1 }]' },
    })
    const r = await cli(['upgrade', '--json'], { cwd: root })
    expect(r.json().error).toMatchObject({ code: 'invalid_contribution' })
  })

  test('an owned file the user deleted is not recreated', async () => {
    const root = await ejectedProject(NEXT)
    writeFileSync(join(root, PATH), '')
    const { rmSync } = await import('node:fs')
    rmSync(join(root, PATH))
    const r = await cli(['upgrade', '--json'], { cwd: root })
    expect(r.code).toBe(0)
    expect(existsSync(join(root, PATH))).toBe(false)
    expect(
      JSON.parse(readFileSync(join(root, '.strutvane/lock.json'), 'utf8')).files[PATH].status,
    ).toBe('deleted-by-user')
  })
})
