/**
 * The app generators `make:command`, `make:rule` and `make:observer`: where they write, the names
 * they derive, the universal flags (`--dry-run`, `--diff`, `--force`, idempotent re-runs), bad
 * input, and the generated files type-checking against the framework under strict settings.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appTestStub } from '../../src/console/make/app-test-stubs.ts'
import { names } from '../../src/console/make/names.ts'
import { appFolder, cleanupFolders, ROOT, strut, writeFiles } from './helpers.ts'

afterEach(cleanupFolders)

const read = (base: string, path: string): string => readFileSync(join(base, path), 'utf8')

describe('make:command', () => {
  it('writes app/console/commands/<name>.command.ts with a default app: name', async () => {
    const base = appFolder()
    const result = await strut(['make:command', 'SendReportsCommand', '--json'], { cwd: base })
    expect(result.code).toBe(0)
    expect(result.json().data).toEqual({
      path: 'app/console/commands/send-reports.command.ts',
      action: 'create',
      dryRun: false,
      command: 'app:send-reports',
    })
    const file = read(base, 'app/console/commands/send-reports.command.ts')
    expect(file).toContain('export const sendReportsCommand = defineCommand({')
    expect(file).toContain("name: 'app:send-reports'")
    expect(file).toContain("examples: ['node strut app:send-reports']")
    const text = await strut(['make:command', 'Other', '--command=reports:send'], { cwd: base })
    expect(text.stdout).toContain(
      'Next: register it in bootstrap/app.ts with .withCommands([otherCommand])',
    )
  })

  it('refuses an invalid command name and an invalid class name', async () => {
    const base = appFolder()
    const badCommand = await strut(['make:command', 'Send', '--command=Reports Send', '--json'], {
      cwd: base,
    })
    expect(badCommand.code).toBe(2)
    expect(badCommand.json().error?.code).toBe('invalid_command_name')
    const badName = await strut(['make:command', '../escape', '--json'], { cwd: base })
    expect(badName.code).not.toBe(0)
    expect(existsSync(join(base, 'app'))).toBe(false)
  })
})

describe('make:rule and make:observer', () => {
  it('writes a zod rule and an observer typed against the model when it exists', async () => {
    const base = appFolder({
      'app/models/post.ts': 'export interface Post { readonly id: number }\n',
    })
    const rule = await strut(['make:rule', 'UppercaseRule', '--json'], { cwd: base })
    expect(rule.json().data).toMatchObject({
      path: 'app/rules/uppercase.rule.ts',
      action: 'create',
    })
    expect(read(base, 'app/rules/uppercase.rule.ts')).toContain('export const uppercaseRule = z')
    const observer = await strut(['make:observer', 'PostObserver', '--json'], { cwd: base })
    expect(observer.json().data).toMatchObject({
      path: 'app/observers/post.observer.ts',
      model: 'Post',
      modelFound: true,
    })
    const file = read(base, 'app/observers/post.observer.ts')
    expect(file).toContain("import type { Post } from '../models/post.ts'")
    for (const method of ['created', 'updated', 'deleted', 'restored', 'forceDeleted'])
      expect(file).toContain(`  ${method}(post: Post)`)
    const audit = await strut(['make:observer', 'Audit', '--model=Invoice', '--json'], {
      cwd: base,
    })
    expect(audit.json().data).toMatchObject({ model: 'Invoice', modelFound: false })
    expect(read(base, 'app/observers/audit.observer.ts')).toContain('type Invoice = object')
  })

  it('--dry-run writes nothing, a second run changes nothing, --force replaces with --diff', async () => {
    const base = appFolder()
    const dry = await strut(['make:rule', 'Slug', '--dry-run', '--json'], { cwd: base })
    expect(dry.json().data).toMatchObject({ dryRun: true, action: 'create' })
    expect(existsSync(join(base, 'app', 'rules', 'slug.rule.ts'))).toBe(false)
    await strut(['make:rule', 'Slug'], { cwd: base })
    const again = await strut(['make:rule', 'Slug', '--json'], { cwd: base })
    expect(again.json().data).toMatchObject({ action: 'unchanged' })
    writeFileSync(join(base, 'app', 'rules', 'slug.rule.ts'), '// mine\n')
    const refused = await strut(['make:rule', 'Slug', '--json'], { cwd: base })
    expect(refused.code).toBe(4)
    expect(refused.json().error?.code).toBe('file_exists')
    expect(read(base, 'app/rules/slug.rule.ts')).toBe('// mine\n')
    const forced = await strut(['make:rule', 'Slug', '--force', '--diff'], { cwd: base })
    expect(forced.code).toBe(0)
    expect(forced.stdout).toContain('-// mine')
    expect(read(base, 'app/rules/slug.rule.ts')).toContain('export const slugRule')
  })

  it('the generated files type-check under the framework strict settings', async () => {
    const base = appFolder({
      'app/models/post.ts': 'export interface Post { readonly id: number }\n',
    })
    await strut(['make:command', 'SendReports'], { cwd: base })
    await strut(['make:rule', 'Uppercase'], { cwd: base })
    await strut(['make:observer', 'PostObserver'], { cwd: base })
    await strut(['make:observer', 'Audit', '--model=Invoice'], { cwd: base })
    writeFiles(base, {
      // Generated apps are ES modules.
      'package.json': '{ "type": "module" }',
      'tsconfig.json': JSON.stringify({
        extends: join(ROOT, 'tsconfig.base.json').replaceAll('\\', '/'),
        compilerOptions: {
          noEmit: true,
          // App settings: apps don't set isolatedDeclarations or declaration (they are for
          // publishing libraries; registry-typecheck.test.ts does the same). This check used to pass
          // only because the framework sources failed under `types: []`, and tsc skips declaration
          // diagnostics (TS9010) when there are semantic errors; once the sources compiled cleanly
          // in this setup (fix/release-0.2), the library-only rule surfaced on the generated files.
          isolatedDeclarations: false,
          declaration: false,
          declarationMap: false,
          types: [],
          typeRoots: [join(ROOT, 'node_modules', '@types').replaceAll('\\', '/')],
          lib: ['ES2024', 'DOM'],
          paths: {
            '@strutvane/framework/console': [join(ROOT, 'src', 'console', 'index.ts')],
            zod: [join(ROOT, 'node_modules', 'zod', 'index.d.cts')],
          },
        },
        include: ['app/**/*.ts'],
      }),
    })
    const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    let output = ''
    try {
      execFileSync(process.execPath, [tsc, '-p', join(base, 'tsconfig.json')], {
        encoding: 'utf8',
        cwd: base,
      })
    } catch (error) {
      output = String((error as { stdout?: unknown }).stdout ?? error)
    }
    // Only the generated files matter here: errors inside the framework source are its own gate.
    const own = output.split('\n').filter((line) => line.startsWith('app/'))
    expect(own).toEqual([])
  }, 120_000)
})

describe('make:controller', () => {
  const MODEL = `import { Model } from '@strutvane/framework/database'

export class Customer extends Model('customers', { fillable: ['name'] }) {}
`
  const snapshot = (columns: readonly string[]): string =>
    JSON.stringify({
      version: 1,
      tables: { customers: { name: 'customers', columns: columns.map((name) => ({ name })) } },
    })

  it('writes a plain controller by default', async () => {
    const base = appFolder()
    const result = await strut(['make:controller', 'ReportController', '--json'], { cwd: base })
    expect(result.code).toBe(0)
    expect(result.json().data).toMatchObject({
      path: 'app/http/controllers/report.controller.ts',
      action: 'create',
      resource: false,
    })
    const file = read(base, 'app/http/controllers/report.controller.ts')
    expect(file).toContain('export class ReportController extends Controller {')
  })

  it('--resource extends ResourceController and sets the owner from the signed-in user', async () => {
    const base = appFolder({
      'app/models/customer.ts': MODEL,
      '.strutvane/schema.json': snapshot(['id', 'name', 'owner_id']),
    })
    const result = await strut(['make:controller', 'CustomerController', '--resource', '--json'], {
      cwd: base,
    })
    expect(result.code).toBe(0)
    expect(result.json().data).toMatchObject({
      path: 'app/http/controllers/customer.controller.ts',
      resource: true,
      model: 'Customer',
      ownerColumn: true,
      replacesGenerated: true,
    })
    const file = read(base, 'app/http/controllers/customer.controller.ts')
    expect(file).toContain("import { Customer } from '../../models/customer.ts'")
    expect(file).toContain(
      'export class CustomerController extends ResourceController<typeof Customer> {',
    )
    expect(file).toContain('return { ...values, owner_id: Number(ctx.requireUser().id) }')
    expect(file).toContain('hasAdminRole(user)')
  })

  it('without an owner_id column, prepareForStore keeps the values and says how', async () => {
    const base = appFolder({
      'app/models/customer.ts': MODEL.replace('export class', 'export default class'),
      '.strutvane/schema.json': snapshot(['id', 'name']),
    })
    const result = await strut(['make:controller', 'Customer', '--resource', '--json'], {
      cwd: base,
    })
    expect(result.json().data).toMatchObject({ ownerColumn: false })
    const file = read(base, 'app/http/controllers/customer.controller.ts')
    expect(file).toContain("import Customer from '../../models/customer.ts'")
    expect(file).toContain('    return values\n')
    expect(file).not.toContain('    return { ...values, owner_id')
  })

  it('finds a model kept as app/models/<name>.model.ts', async () => {
    const base = appFolder({ 'app/models/customer.model.ts': MODEL })
    const result = await strut(['make:controller', 'CustomerController', '--resource', '--json'], {
      cwd: base,
    })
    expect(result.code).toBe(0)
    expect(read(base, 'app/http/controllers/customer.controller.ts')).toContain(
      "import { Customer } from '../../models/customer.model.ts'",
    )
  })

  it('--model names another model: the controller is routed by hand', async () => {
    const base = appFolder({ 'app/models/customer.ts': MODEL })
    const result = await strut(['make:controller', 'Billing', '--model=Customer', '--json'], {
      cwd: base,
    })
    expect(result.json().data).toMatchObject({
      path: 'app/http/controllers/billing.controller.ts',
      resource: true,
      replacesGenerated: false,
    })
    expect(read(base, 'app/http/controllers/billing.controller.ts')).toContain(
      "Route.apiResource('customers', BillingController)",
    )
  })

  it('refuses a resource controller for a model that does not exist, and a bad name', async () => {
    const base = appFolder()
    const missing = await strut(['make:controller', 'Invoice', '--resource', '--json'], {
      cwd: base,
    })
    expect(missing.code).toBe(3)
    expect(missing.json().error?.code).toBe('model_not_found')
    const bad = await strut(['make:controller', '../escape', '--json'], { cwd: base })
    expect(bad.code).not.toBe(0)
    expect(existsSync(join(base, 'app'))).toBe(false)
  })

  it('the generated controllers type-check under the framework strict settings', async () => {
    const base = appFolder({
      'app/models/customer.ts': MODEL,
      '.strutvane/schema.json': snapshot(['id', 'name', 'owner_id']),
    })
    await strut(['make:controller', 'CustomerController', '--resource'], { cwd: base })
    await strut(['make:controller', 'Billing', '--model=Customer'], { cwd: base })
    await strut(['make:controller', 'Report'], { cwd: base })
    writeFiles(base, {
      // What `node strut migrate` generates for the table (.strutvane/types), trimmed.
      'app/tables.d.ts': `interface CustomerRow { id: number; name: string; owner_id: number }
declare module '@strutvane/framework/database' {
  interface TableRegistry {
    customers: {
      row: CustomerRow
      insert: { name: string; owner_id: number }
      update: Partial<{ name: string; owner_id: number }>
      json: object
    }
  }
}
export {}
`,
      'package.json': '{ "type": "module" }',
      'tsconfig.json': JSON.stringify({
        extends: join(ROOT, 'tsconfig.base.json').replaceAll('\\', '/'),
        compilerOptions: {
          noEmit: true,
          isolatedDeclarations: false,
          declaration: false,
          declarationMap: false,
          types: [],
          typeRoots: [join(ROOT, 'node_modules', '@types').replaceAll('\\', '/')],
          lib: ['ES2024', 'DOM'],
          paths: {
            '@strutvane/framework': [join(ROOT, 'src', 'index.ts')],
            '@strutvane/framework/database': [join(ROOT, 'src', 'entries', 'database.ts')],
            zod: [join(ROOT, 'node_modules', 'zod', 'index.d.cts')],
          },
        },
        include: ['app/**/*.ts'],
      }),
    })
    const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    let output = ''
    try {
      execFileSync(process.execPath, [tsc, '-p', join(base, 'tsconfig.json')], {
        encoding: 'utf8',
        cwd: base,
      })
    } catch (error) {
      output = String((error as { stdout?: unknown }).stdout ?? error)
    }
    const own = output.split('\n').filter((line) => line.startsWith('app/'))
    expect(own).toEqual([])
  }, 240_000)
})

describe('make:test in an app (F-24)', () => {
  /** The skeleton's helper, trimmed: only its signature matters to the generated test. */
  const HELPER = 'export async function migrateTestDatabase(): Promise<void> {}\n'
  const POST = `import { Model } from '@strutvane/framework/database'

export class Post extends Model('posts', { fillable: ['title'] }) {}
`

  it('writes a feature test that boots the app, like the skeleton (not the v1 template)', async () => {
    const base = appFolder({ 'tests/support/test-database.ts': HELPER })
    const result = await strut(['make:test', 'OrderTotalsTest', '--json'], { cwd: base })
    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(result.json().data).toMatchObject({
      files: [{ path: 'tests/feature/order-totals.test.ts', action: 'create' }],
      dryRun: false,
    })
    const file = read(base, 'tests/feature/order-totals.test.ts')
    expect(file).toContain("import app from '../../bootstrap/app.ts'")
    expect(file).toContain("import { migrateTestDatabase } from '../support/test-database.ts'")
    expect(file).toContain('  await migrateTestDatabase()\n  await app.boot()')
    expect(file).toContain('  await app.shutdown()')
    expect(file).toContain("describe('Order totals', () => {")
    expect(file).not.toContain('createTestApp')
    expect(file).not.toContain('@strutvane/framework/testing')
  })

  it('--unit writes tests/unit/<name>.test.ts, which boots nothing', async () => {
    const base = appFolder()
    const result = await strut(['make:test', 'price-rounding', '--unit'], { cwd: base })
    expect(result.code).toBe(0)
    const file = read(base, 'tests/unit/price-rounding.test.ts')
    expect(file).toContain("import { describe, expect, it } from 'vitest'")
    expect(file).not.toContain('bootstrap/app.ts')
    expect(file).not.toContain('createTestApp')
    expect(result.stdout).toContain('Next: npm test')
  })

  it('drops only a whole trailing "Test" word from the name', async () => {
    const base = appFolder()
    for (const [name, file] of [
      ['OrderTotalsTest', 'order-totals'],
      ['order-totals-test', 'order-totals'],
      ['order_totals_test', 'order-totals'],
      ['Latest', 'latest'],
      ['Contest', 'contest'],
      ['fastest', 'fastest'],
      ['Test', 'test'],
    ] as const) {
      const result = await strut(['make:test', name, '--unit', '--json'], { cwd: base })
      expect(result.code, name).toBe(0)
      expect(existsSync(join(base, 'tests', 'unit', `${file}.test.ts`)), name).toBe(true)
    }
  })

  it('without the test-database helper, the feature test says how to prepare the database', async () => {
    const base = appFolder()
    await strut(['make:test', 'Checkout'], { cwd: base })
    const file = read(base, 'tests/feature/checkout.test.ts')
    expect(file).toContain("import app from '../../bootstrap/app.ts'")
    expect(file).not.toContain('migrateTestDatabase')
    expect(file).toContain('tests/support/test-database.ts')
  })

  it('--model imports the app model; a missing model is refused', async () => {
    const base = appFolder({ 'app/models/post.ts': POST })
    const result = await strut(['make:test', 'Posts', '--model', 'Post', '--unit'], { cwd: base })
    expect(result.code).toBe(0)
    const file = read(base, 'tests/unit/posts.test.ts')
    expect(file).toContain("import { Post } from '../../app/models/post.ts'")
    expect(file).toContain("expect(Post.name).toBe('Post')")
    const missing = await strut(['make:test', 'Ghosts', '--model', 'Ghost', '--json'], {
      cwd: base,
    })
    expect(missing.code).toBe(3)
    expect(missing.json().error?.code).toBe('model_not_found')
    expect(existsSync(join(base, 'tests', 'feature', 'ghosts.test.ts'))).toBe(false)
  })

  it('refuses --e2e (no Playwright in an app), a bad name, and an existing file without --force', async () => {
    const base = appFolder()
    const e2e = await strut(['make:test', 'Login', '--e2e', '--json'], { cwd: base })
    expect(e2e.code).toBe(2)
    expect(e2e.json().error?.code).toBe('invalid_argument')
    const bad = await strut(['make:test', '../escape', '--json'], { cwd: base })
    expect(bad.code).not.toBe(0)
    expect(existsSync(join(base, 'tests'))).toBe(false)
    writeFiles(base, { 'tests/unit/slug.test.ts': '// mine\n' })
    const refused = await strut(['make:test', 'Slug', '--unit', '--json'], { cwd: base })
    expect(refused.code).toBe(4)
    expect(refused.json().error?.code).toBe('file_exists')
    expect(read(base, 'tests/unit/slug.test.ts')).toBe('// mine\n')
    const again = await strut(['make:test', 'Slug', '--unit', '--force', '--json'], { cwd: base })
    expect(again.code).toBe(0)
    expect(read(base, 'tests/unit/slug.test.ts')).toContain("describe('Slug', () => {")
  })

  it('the generated tests type-check under the app tsconfig', async () => {
    const base = appFolder({
      'tests/support/test-database.ts': HELPER,
      'app/models/post.ts': POST,
    })
    for (const argv of [
      ['make:test', 'Orders'],
      ['make:test', 'Rounding', '--unit'],
      ['make:test', 'PostApi', '--model=Post'],
      ['make:test', 'PostMath', '--unit', '--model=Post'],
    ])
      expect((await strut(argv, { cwd: base })).code, argv.join(' ')).toBe(0)
    const slash = (path: string): string => path.replaceAll('\\', '/')
    writeFiles(base, {
      // A real app's bootstrap/app.ts, as far as the tests use it.
      'bootstrap/app.ts': `import { Application } from '@strutvane/framework'

export default Application.configure({ basePath: import.meta.dirname }).create()
`,
      // The variant written when the app has no test-database helper.
      'tests/feature/no-helper.test.ts': appTestStub(names('NoHelper'), {
        kind: 'feature',
        testDatabaseHelper: false,
      }),
      'package.json': '{ "type": "module" }',
      'tsconfig.json': JSON.stringify({
        extends: slash(join(ROOT, 'tsconfig.base.json')),
        compilerOptions: {
          noEmit: true,
          // What an app's tsconfig differs in: no library-only declaration settings.
          isolatedDeclarations: false,
          declaration: false,
          declarationMap: false,
          types: ['node'],
          typeRoots: [slash(join(ROOT, 'node_modules', '@types'))],
          lib: ['ES2024', 'DOM'],
          paths: {
            '@strutvane/framework': [slash(join(ROOT, 'src', 'index.ts'))],
            '@strutvane/framework/database': [slash(join(ROOT, 'src', 'entries', 'database.ts'))],
            vitest: [slash(join(ROOT, 'node_modules', 'vitest', 'dist', 'index.d.ts'))],
            zod: [slash(join(ROOT, 'node_modules', 'zod', 'index.d.cts'))],
          },
        },
        include: ['tests/**/*.ts'],
      }),
    })
    const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    let output = ''
    try {
      execFileSync(process.execPath, [tsc, '-p', join(base, 'tsconfig.json')], {
        encoding: 'utf8',
        cwd: base,
      })
    } catch (error) {
      output = String((error as { stdout?: unknown }).stdout ?? error)
    }
    // Only the generated tests matter here: errors inside the framework source are its own gate.
    const own = output.split('\n').filter((line) => slash(line).startsWith('tests/'))
    expect(own).toEqual([])
    // The five tests really were in the program (a tsconfig that matched nothing is silent too).
    const listed = slash(
      execFileSync(process.execPath, [tsc, '-p', join(base, 'tsconfig.json'), '--listFilesOnly'], {
        encoding: 'utf8',
        cwd: base,
      }),
    )
    for (const file of [
      'feature/orders',
      'unit/rounding',
      'feature/post-api',
      'unit/post-math',
      'feature/no-helper',
    ])
      expect(listed).toContain(`/tests/${file}.test.ts`)
  }, 240_000)
})
