/**
 * `doctor`, `models`, `permissions`, `registry:build` and `design:use` on an application
 * (`bootstrap/app.ts`, no `strutvane.config.ts`), reproducing the demo acceptance run:
 *
 * - FW-11: `doctor` failed with "The registry has 1 error(s)" and a warning to enable auth "in
 *   strutvane.config.ts"; `models` / `permissions` failed with `unknown_model` or
 *   `unexpected_default_export`, because all of them compiled the v1 registry.
 * - FW-14 / INST-2: the installer and `config/ui.ts` tell people to run `node strut design:use`,
 *   which did not exist.
 */
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appModels } from '../../src/console/commands/app/inspect.ts'
import { configureOrm } from '../../src/database/orm/config.ts'
import { registerSchema } from '../../src/database/schema/registry.ts'
import { cli, fakeSpawner } from '../console/helpers.ts'
import { commandLines, fakeRegistry } from './design-registry.ts'
import { appFolder, cleanupFolders, sourceUrl, testEnv, writeFiles } from './helpers.ts'

afterEach(cleanupFolders)

const env = { APP_ENV: 'testing' }

/** `.strutvane/resources.json` for customers (with a policy) and orders (without one). */
const RESOURCES = {
  version: 1,
  internal: ['users'],
  resources: [
    {
      table: 'customers',
      model: 'Customer',
      route: 'customers',
      label: { singular: 'Customer', plural: 'Customers' },
      primaryKey: 'id',
      titleField: 'email',
      timestamps: true,
      softDeletes: false,
      defaultSort: '-created_at',
      perPage: 25,
      relations: [],
      sidebar: { order: 1, hidden: false },
      fields: [
        { name: 'id', label: 'Id', kind: 'id', cast: 'integer', hidden: false },
        { name: 'email', label: 'Email', kind: 'string', cast: 'string', hidden: false },
        { name: 'api_token', label: 'Token', kind: 'string', cast: 'string', hidden: true },
      ],
    },
    {
      table: 'orders',
      model: 'Order',
      route: 'orders',
      label: { singular: 'Order', plural: 'Orders' },
      primaryKey: 'id',
      titleField: 'id',
      timestamps: true,
      softDeletes: true,
      defaultSort: '-created_at',
      perPage: 25,
      relations: [],
      sidebar: { order: 2, hidden: false },
      tenant: 'tenant_id',
      fields: [
        {
          name: 'customer_id',
          label: 'Customer',
          kind: 'foreignId',
          cast: 'integer',
          hidden: false,
          references: 'customers',
        },
      ],
    },
  ],
}

/** A model file as migrate reads it (text only: the import never has to resolve). */
const MODEL = (name: string, table: string): string =>
  `import { Model } from '@strutvane/framework/database'\n\nexport class ${name} extends Model('${table}', { fillable: [] }) {}\n`

/** A real app: an ability used by a route, a Customer policy, and resources.json. */
function inspectableApp(extra: Record<string, string> = {}): string {
  const root = appFolder()
  writeFiles(root, {
    'package.json': JSON.stringify({ name: 'northwind', type: 'module', private: true }),
    '.env': Object.entries(testEnv)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    'bootstrap/app.ts': `import { dirname } from 'node:path'
import { Application } from '${sourceUrl('foundation/application.ts')}'
import { defineConfig } from '${sourceUrl('foundation/config.ts')}'
import { defineRoutes, Route } from '${sourceUrl('routing/route.ts')}'

const app = defineConfig((env) => ({
  name: 'Northwind',
  env: env.string('APP_ENV', 'production'),
  debug: false,
  url: env.string('APP_URL', 'http://localhost'),
  key: env.string('APP_KEY'),
}))

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig({ app })
  .withRouting({
    api: defineRoutes([
      Route.get('/customers', (ctx) => ctx.json([])).middleware('auth', 'can:manage-customers'),
    ]),
  })
  .withMiddleware((m) => m.defineAbility('manage-customers', () => true))
  .create()
`,
    // Read as text (never run): a model maps its table, which is what gives it an API (#129).
    'app/models/customer.ts': MODEL('Customer', 'customers'),
    'app/models/order.ts': MODEL('Order', 'orders'),
    'app/policies/customer.policy.ts': `export default class CustomerPolicy {
  viewAny() { return true }
  update() { return false }
}
`,
    '.strutvane/resources.json': JSON.stringify(RESOURCES),
    ...extra,
  })
  return root
}

describe('models on an application (FW-11)', () => {
  it('lists the models of resources.json with their model and policy files', async () => {
    const root = inspectableApp()
    const run = await cli(['models', '--json'], { cwd: root, env })
    expect(run.code).toBe(0)
    const models = (run.json().data as { models: Record<string, unknown>[] }).models
    expect(models).toMatchObject([
      {
        name: 'Customer',
        table: 'customers',
        file: 'app/models/customer.ts',
        policy: 'app/policies/customer.policy.ts',
        softDeletes: false,
        tenant: false,
      },
      {
        name: 'Order',
        file: 'app/models/order.ts',
        served: true,
        policy: null,
        fallback: 'admins',
        softDeletes: true,
        tenant: true,
      },
    ])
    // Hidden fields stay hidden; foreign keys name their table.
    expect(models[0]?.['fields']).toEqual([
      { name: 'id', type: 'id', target: null },
      { name: 'email', type: 'string', target: null },
    ])
    expect(models[1]?.['fields']).toEqual([
      { name: 'customer_id', type: 'foreignId', target: 'customers' },
    ])
    const text = await cli(['models', '--model', 'Order'], { cwd: root, env })
    // Not "every action is denied": admins get full CRUD through the generated controller's
    // fallback until the policy exists (acceptance G-08).
    expect(text.stdout).toContain(
      "none: admins only (the generated controller's fallback), or the role map of config/auth.ts with generatedResources: 'role-map' there; node strut make:policy Order for rules of your own",
    )
    expect(text.stdout).not.toContain('every action is denied')
    expect(text.stdout).not.toContain('Customer')
  })

  it('names the own controller fallback when app/http/controllers/<model>.controller.ts exists', () => {
    const root = inspectableApp({ 'app/http/controllers/order.controller.ts': 'export {}\n' })
    expect(appModels(root).find((model) => model.name === 'Order')?.fallback).toBe('controller')
    expect(appModels(root).find((model) => model.name === 'Customer')?.fallback).toBeNull()
  })

  it('gives app-relative policy paths when the project is reached through a link', () => {
    // macOS: the temp folder `/var/…` is really `/private/var/…`, so the policy's resolved path
    // and the project root differ. A directory junction/symlink reproduces that on every OS.
    const real = inspectableApp()
    const link = `${appFolder()}-link`
    symlinkSync(real, link, 'junction')
    try {
      const models = appModels(link)
      expect(models.map((model) => model.policy)).toEqual(['app/policies/customer.policy.ts', null])
    } finally {
      rmSync(link, { force: true, recursive: false })
    }
  })

  it('says how to generate resources.json when it is missing', async () => {
    const root = inspectableApp({ '.strutvane/resources.json': 'not json' })
    const run = await cli(['models'], { cwd: root, env })
    expect(run.code).toBe(3)
    expect(run.stderr).toContain('node strut migrate')
  })
})

describe('a table without a model is reported as unserved, not as admins only (#129)', () => {
  /** resources.json lists product_tag (migrate lists every table), but no model maps to it. */
  const withPivot = (): string =>
    inspectableApp({
      '.strutvane/resources.json': JSON.stringify({
        ...RESOURCES,
        resources: [
          ...RESOURCES.resources,
          {
            ...RESOURCES.resources[0],
            table: 'product_tag',
            model: 'ProductTag',
            route: 'product-tag',
            label: { singular: 'Product tag', plural: 'Product tags' },
            titleField: 'id',
          },
        ],
      }),
    })

  it('models: no file, not served, no fallback, and the model to create', async () => {
    const root = withPivot()
    expect(appModels(root).find((model) => model.name === 'ProductTag')).toMatchObject({
      file: null,
      served: false,
      policy: null,
      fallback: null,
    })
    const text = await cli(['models', '--model', 'ProductTag'], { cwd: root, env })
    expect(text.stdout).toContain('no API serves product_tag: it has no model.')
    expect(text.stdout).toContain('app/models/product-tag.ts')
    expect(text.stdout).not.toContain('admins only')
  })

  it('permissions: denied with the reason, never "admins only (generated controller)"', async () => {
    const run = await cli(['permissions', '--json'], { cwd: withPivot(), env })
    expect(run.code).toBe(0)
    const rows = (
      run.json().data as { rows: { permission: string; kind: string; source: string }[] }
    ).rows
    expect(rows.find((row) => row.permission === 'ProductTag.*')).toEqual({
      permission: 'ProductTag.*',
      kind: 'denied',
      source:
        'no API: product_tag has no model (create app/models/product-tag.ts; node strut migrate printed its content when the table appeared)',
      routes: [],
    })
    // Served tables are unchanged.
    expect(rows.find((row) => row.permission === 'Order.*')?.kind).toBe('fallback')
  })
})

describe('permissions on an application (FW-11)', () => {
  it('lists abilities with their routes, policy abilities, and the admin fallback of models without a policy', async () => {
    const root = inspectableApp()
    const run = await cli(['permissions', '--json'], { cwd: root, env })
    expect(run.code).toBe(0)
    const data = run.json().data as {
      permissions: string[]
      rows: { permission: string; kind: string; source: string; routes: string[] }[]
    }
    expect(data.permissions).toEqual([
      'manage-customers',
      'Customer.update',
      'Customer.viewAny',
      'Order.*',
    ])
    expect(data.rows[0]?.routes).toEqual(['GET /api/customers'])
    expect(data.rows[1]?.source).toBe('app/policies/customer.policy.ts')
    expect(data.rows[3]).toMatchObject({
      kind: 'fallback',
      source:
        "admins only (generated controller); others denied until app/policies/order.policy.ts, or generatedResources: 'role-map' in config/auth.ts",
    })
    expect(run.json().data).toMatchObject({ access: 'admin-only', exposure: [] })
    // A new folder: each node strut command is its own process, and an app imported once is
    // cached by the module loader.
    const only = await cli(['permissions', '--model', 'Customer', '--json'], {
      cwd: inspectableApp(),
      env,
    })
    expect((only.json().data as { permissions: string[] }).permissions).toEqual([
      'Customer.update',
      'Customer.viewAny',
    ])
  })
})

/** bootstrap/app.ts of inspectableApp with a permission provider that plays a role map. */
const WITH_PROVIDER = `import { dirname } from 'node:path'
import { Application } from '${sourceUrl('foundation/application.ts')}'
import { defineConfig } from '${sourceUrl('foundation/config.ts')}'
import { PermissionProviderToken } from '${sourceUrl('core/tokens.ts')}'
import { defineRoutes } from '${sourceUrl('routing/route.ts')}'

const app = defineConfig((env) => ({
  name: 'Northwind',
  env: env.string('APP_ENV', 'production'),
  debug: false,
  url: env.string('APP_URL', 'http://localhost'),
  key: env.string('APP_KEY'),
}))

// member: list and view every order, create none; owner: everything, inside a team only.
const provider = {
  async can(actor, permission) {
    const roles = actor?.roles ?? []
    const allowed =
      (roles.includes('member') && permission === 'order.viewAny') ||
      (roles.includes('owner') && actor?.tenantId !== undefined)
    return { allowed, reason: allowed ? 'test:allow' : 'default-deny' }
  },
  async filterFor(actor, permission) {
    const roles = actor?.roles ?? []
    if (roles.includes('owner') && actor?.tenantId !== undefined) return { op: 'true' }
    if (roles.includes('member') && permission === 'order.view')
      return { op: 'eq', field: 'ownerId', value: { $actor: 'id' } }
    return { op: 'false' }
  },
}

export default Application.configure({ basePath: dirname(import.meta.dirname) })
  .withConfig({ app })
  .withProviders([{ name: 'test.permissions', register: (a) => a.container.value(PermissionProviderToken, provider) }])
  .withRouting({ api: defineRoutes([]) })
  .create()
`

describe('permissions: what the generatedResources opt-in would open (0.5.6)', () => {
  const roles =
    "roles: { admin: { permissions: ['*'] }, member: { permissions: ['*.viewAny'] }, owner: { permissions: ['*'], scope: 'tenant' }, guest: { permissions: [] } }"

  it('lists, per role and place, what a policy-less resource would give, before the opt-in', async () => {
    const root = inspectableApp({
      'bootstrap/app.ts': WITH_PROVIDER,
      'config/auth.ts': `export default { ${roles} }\n`,
    })
    const run = await cli(['permissions', '--json'], { cwd: root, env })
    expect(run.code).toBe(0)
    const data = run.json().data as { access: string; exposure: unknown[] }
    expect(data.access).toBe('admin-only')
    // Customer has a policy file, so only Order counts; admin and guest add nothing.
    expect(data.exposure).toEqual([
      {
        role: 'member',
        where: 'platform',
        model: 'Order',
        abilities: ['viewAny', 'view (some rows)'],
      },
      { role: 'member', where: 'team', model: 'Order', abilities: ['viewAny', 'view (some rows)'] },
      {
        role: 'owner',
        where: 'team',
        model: 'Order',
        abilities: [
          'viewAny',
          'create',
          'view (all rows)',
          'update (all rows)',
          'delete (all rows)',
        ],
      },
    ])
    const text = await cli(['permissions'], {
      cwd: inspectableApp({
        'bootstrap/app.ts': WITH_PROVIDER,
        'config/auth.ts': `export default { ${roles} }\n`,
      }),
      env,
    })
    expect(text.stdout).toContain(
      "With generatedResources: 'role-map' in config/auth.ts, these roles would reach",
    )
  })

  it('reads the roles where the opt-in is read: the config tree first', async () => {
    const inTree = WITH_PROVIDER.replace(
      '.withConfig({ app })',
      `.withConfig({ app, auth: defineConfig(() => ({ ${roles} })) })`,
    )
    expect(inTree).not.toBe(WITH_PROVIDER)
    // No config/auth.ts at all: the roles come from the config tree.
    const run = await cli(['permissions', '--json'], {
      cwd: inspectableApp({ 'bootstrap/app.ts': inTree }),
      env,
    })
    expect(run.code).toBe(0)
    const data = run.json().data as { exposure: { role: string }[]; rolesFound: boolean }
    expect(data.rolesFound).toBe(true)
    expect(data.exposure.map((row) => row.role)).toEqual(['member', 'member', 'owner'])
  })

  it('says the roles were not found instead of printing an empty report', async () => {
    const root = inspectableApp({ 'bootstrap/app.ts': WITH_PROVIDER })
    const json = await cli(['permissions', '--json'], { cwd: root, env })
    expect(json.code).toBe(0)
    const data = json.json().data as { exposure: unknown[]; rolesFound: boolean }
    expect(data).toMatchObject({ exposure: [], rolesFound: false })
    // A fresh folder: the app module of the first run is cached in this process.
    const text = await cli(['permissions'], {
      cwd: inspectableApp({ 'bootstrap/app.ts': WITH_PROVIDER }),
      env,
    })
    expect(text.stdout).toContain("What generatedResources: 'role-map' would open: roles not found")
  })

  it('says the roles reach them once the opt-in is on; a typo stops the boot', async () => {
    const on = await cli(['permissions', '--json'], {
      cwd: inspectableApp({
        'bootstrap/app.ts': WITH_PROVIDER,
        'config/auth.ts': `export default { generatedResources: 'role-map', ${roles} }\n`,
      }),
      env,
    })
    expect(on.code).toBe(0)
    const data = on.json().data as {
      access: string
      exposure: unknown[]
      rows: { permission: string; source: string }[]
    }
    expect(data.access).toBe('role-map')
    expect(data.exposure).toHaveLength(3)
    expect(data.rows.find((row) => row.permission === 'Order.*')?.source).toContain(
      "generatedResources: 'role-map'",
    )
    const typo = await cli(['permissions'], {
      cwd: inspectableApp({ 'config/auth.ts': "export default { generatedResources: 'yes' }\n" }),
      env,
    })
    expect(typo.code).not.toBe(0)
    expect(`${typo.stdout}${typo.stderr}`).toContain('generatedResources')
  })
})

describe('permissions: tenant and inferred owner column per generated resource (0.5.7)', () => {
  afterEach(() => {
    // The app's boot configures the process-wide ORM; leave it as other files expect it.
    registerSchema({ version: 1, tables: {} })
    configureOrm({ tenancy: false })
  })

  const column = (name: string, kind: string, references?: string) => ({
    name,
    kind,
    nullable: false,
    ...(references === undefined
      ? {}
      : { references: { table: references, column: 'id', onDelete: 'cascade' } }),
  })
  const schema = (orderColumns: unknown[]) =>
    JSON.stringify({
      version: 1,
      tables: {
        users: { name: 'users', global: true, columns: [column('id', 'id')], indexes: [] },
        customers: { name: 'customers', global: true, columns: [column('id', 'id')], indexes: [] },
        orders: { name: 'orders', columns: [column('id', 'id'), ...orderColumns], indexes: [] },
      },
    })
  const tenancy = "export default { enabled: true, column: 'tenant_id' }\n"

  it('prints the tenant column and the owner column it inferred, and says to check it', async () => {
    const files = {
      'config/tenancy.ts': tenancy,
      '.strutvane/schema.json': schema([
        column('tenant_id', 'uuid'),
        column('owner_id', 'foreignId', 'users'),
        column('user_id', 'foreignId', 'users'),
      ]),
    }
    const run = await cli(['permissions', '--json'], { cwd: inspectableApp(files), env })
    expect(run.code).toBe(0)
    // Customer has a policy file, so only Order is listed; owner_id wins over user_id.
    expect((run.json().data as { columns: unknown[] }).columns).toEqual([
      {
        model: 'Order',
        table: 'orders',
        described: true,
        tenantColumn: 'tenant_id',
        ownerColumn: 'owner_id',
      },
    ])
    const text = await cli(['permissions'], { cwd: inspectableApp(files), env })
    expect(text.stdout).toContain('The owner column is inferred')
    expect(text.stdout).toContain("check it before turning generatedResources: 'role-map' on")
    expect(text.stdout).toMatch(/Order\s+│?\s*orders\s+│?\s*tenant_id\s+│?\s*owner_id/)
  })

  it('user_id counts only when it references users; no tenancy means no tenant column', async () => {
    const run = await cli(['permissions', '--json'], {
      cwd: inspectableApp({
        '.strutvane/schema.json': schema([
          column('tenant_id', 'uuid'),
          column('user_id', 'foreignId', 'customers'),
        ]),
      }),
      env,
    })
    expect((run.json().data as { columns: unknown[] }).columns).toEqual([
      { model: 'Order', table: 'orders', described: true, tenantColumn: null, ownerColumn: null },
    ])
  })

  it('a table the catalog cannot describe is listed as admins only', async () => {
    const run = await cli(['permissions', '--json'], { cwd: inspectableApp(), env })
    expect((run.json().data as { columns: unknown[] }).columns).toEqual([
      { model: 'Order', table: 'orders', described: false, tenantColumn: null, ownerColumn: null },
    ])
    const text = await cli(['permissions'], { cwd: inspectableApp(), env })
    expect(text.stdout).toContain('not described: admins only')
  })
})

describe('doctor and registry:build on an application (FW-11)', () => {
  it('checks that the app boots instead of compiling a v1 registry', async () => {
    const root = inspectableApp({
      '.gitignore': '.env\n',
      '.env.example': Object.keys(testEnv)
        .map((key) => `${key}=`)
        .join('\n'),
    })
    const run = await cli(['doctor', '--json'], { cwd: root, env })
    const checks = (run.json().data as { checks: { id: string; status: string }[] }).checks
    const ids = checks.map((check) => check.id)
    expect(ids).toContain('app-boots')
    expect(ids).not.toContain('registry')
    expect(checks.find((check) => check.id === 'app-boots')?.status).toBe('ok')
    expect(checks.find((check) => check.id === 'resources')?.status).toBe('ok')
    expect(JSON.stringify(checks)).not.toContain('strutvane.config.ts')
  })

  it('fails when the app does not boot, with the boot error and its hint', async () => {
    const root = inspectableApp({ '.env': 'APP_ENV=testing\nAPP_KEY=weak\n' })
    const run = await cli(['doctor', '--json'], { cwd: root, env })
    expect(run.code).toBe(3)
    const checks = (run.json().data as { checks: { id: string; status: string; hint?: string }[] })
      .checks
    const boot = checks.find((check) => check.id === 'app-boots')
    expect(boot?.status).toBe('fail')
    expect(boot?.hint).toBeTruthy()
  })

  it('warns about an https APP_URL when no proxy is trusted, and only then', async () => {
    const dotenv = (url: string): string =>
      Object.entries({ ...testEnv, APP_URL: url })
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    const checksOf = async (url: string) =>
      (
        (
          await cli(['doctor', '--json'], { cwd: inspectableApp({ '.env': dotenv(url) }), env })
        ).json().data as {
          checks: { id: string; status: string; message: string; hint?: string }[]
        }
      ).checks
    const https = await checksOf('https://northwind.example.com')
    expect(https.find((check) => check.id === 'app-boots')?.status).toBe('ok')
    const proxy = https.find((check) => check.id === 'proxy-https')
    expect(proxy?.status).toBe('warn')
    expect(proxy?.message).toContain('TRUST_PROXY=0')
    expect(proxy?.hint).toContain('TRUST_PROXY')
    const http = await checksOf('http://northwind.example.com')
    expect(http.some((check) => check.id === 'proxy-https')).toBe(false)
  })

  it('warns about an add-on installed but not registered in bootstrap/providers.ts (AUTH-2)', async () => {
    const auth = {
      'node_modules/@strutvane/auth/package.json': JSON.stringify({
        name: '@strutvane/auth',
        version: '0.2.0-next.1',
        exports: { '.': './index.js', './provider': './provider.js' },
      }),
    }
    const root = inspectableApp({
      ...auth,
      'package.json': JSON.stringify({
        name: 'northwind',
        type: 'module',
        dependencies: { '@strutvane/auth': '^0.2.0-next.1' },
      }),
    })
    const checksOf = async (): Promise<{ id: string; message: string; hint?: string }[]> =>
      (
        (await cli(['doctor', '--json'], { cwd: root, env })).json().data as {
          checks: { id: string; message: string; hint?: string }[]
        }
      ).checks
    const missing = (await checksOf()).find((check) => check.id === 'providers')
    expect(missing?.message).toContain(
      '@strutvane/auth is installed but its provider is not registered',
    )
    expect(missing?.hint).toContain("import auth from '@strutvane/auth/provider'")
    writeFiles(root, {
      'bootstrap/providers.ts':
        "import auth from '@strutvane/auth/provider'\nexport default [auth]\n",
    })
    expect((await checksOf()).some((check) => check.id === 'providers')).toBe(false)

    // N-10 / D-18: registered through a wrapper the app owns (what install:charts writes) is
    // registered too, however deep the app's own files go (within reason).
    writeFiles(root, {
      'bootstrap/providers.ts':
        "import authProvider from '../app/providers/auth.provider.ts'\nexport default [authProvider]\n",
      'app/providers/auth.provider.ts':
        "import { options } from './auth/options.ts'\nexport default options\n",
      'app/providers/auth/options.ts':
        "import auth from '@strutvane/auth/provider'\nexport const options = auth\n",
    })
    expect((await checksOf()).some((check) => check.id === 'providers')).toBe(false)
    // A wrapper that doesn't import the add-on's provider is still reported.
    writeFiles(root, {
      'app/providers/auth/options.ts': 'export const options = {}\n',
    })
    expect((await checksOf()).some((check) => check.id === 'providers')).toBe(true)
    // A relative import that climbs out of the app is never followed.
    const outside = join(root, '..', `${basename(root)}-outside.provider.ts`)
    writeFileSync(outside, "import auth from '@strutvane/auth/provider'\nexport default auth\n")
    try {
      writeFiles(root, {
        'bootstrap/providers.ts': `import outside from '../../${basename(outside)}'\nexport default [outside]\n`,
      })
      expect((await checksOf()).some((check) => check.id === 'providers')).toBe(true)
    } finally {
      rmSync(outside, { force: true })
    }
  })

  it('registry:build explains that an application has no registry', async () => {
    const run = await cli(['registry:build'], { cwd: inspectableApp(), env })
    expect(run.code).toBe(2)
    expect(run.stderr).toContain('node strut migrate')
  })
})

/** An app with the admin UI on the crisp design, as create-strutvane writes it. */
function uiApp(): string {
  return inspectableApp({
    'package.json': JSON.stringify({
      name: 'northwind',
      type: 'module',
      dependencies: { '@strutvane/design-crisp': '^0.2.0-next.0' },
    }),
    'package-lock.json': '{}',
    'node_modules/@strutvane/design-crisp/package.json': JSON.stringify({
      name: '@strutvane/design-crisp',
      version: '0.2.0-next.0',
    }),
    'config/ui.ts': "export default {\n  design: 'crisp',\n  appearance: 'system',\n}\n",
    'resources/ui/main.tsx':
      "import * as designs from '@strutvane/design-crisp'\nconst design = designs['crisp']\n",
    'resources/ui/theme.css': ':root { --brand: red; }\n',
    'strutvane.json': JSON.stringify(
      { ui: { design: 'crisp' }, packages: ['@strutvane/design-crisp'] },
      null,
      2,
    ),
  })
}

const read = (root: string, file: string): string => readFileSync(join(root, file), 'utf8')

describe('design:use (FW-14)', () => {
  it('installs the design, points config/ui.ts and main.tsx at it, and removes the old one', async () => {
    const root = uiApp()
    const spawn = fakeRegistry(root)
    const run = await cli(['design:use', 'vivid'], { cwd: root, env, spawn })
    expect(run.code).toBe(0)
    expect(commandLines(spawn.calls)).toEqual([
      // #83: the catalogue says it is a design before anything is installed.
      'npm view @strutvane/design-vivid strutvane --json',
      expect.stringMatching(/^npm (install|add|i) @strutvane\/design-vivid/),
      expect.stringMatching(/^npm (uninstall|remove|rm) @strutvane\/design-crisp$/),
    ])
    expect(read(root, 'config/ui.ts')).toContain("design: 'vivid'")
    expect(read(root, 'resources/ui/main.tsx')).toBe(
      "import * as designs from '@strutvane/design-vivid'\nconst design = designs['vivid']\n",
    )
    expect(JSON.parse(read(root, 'strutvane.json'))).toEqual({
      ui: { design: 'vivid' },
      packages: ['@strutvane/design-vivid'],
    })
    // The app's own overrides are never touched.
    expect(read(root, 'resources/ui/theme.css')).toBe(':root { --brand: red; }\n')
  })

  it('changes nothing when the install fails, or on a dry run', async () => {
    const root = uiApp()
    const failing = fakeRegistry(root, {
      respond: (call) => (call.args[0] === 'install' ? { code: 1 } : undefined),
    })
    expect((await cli(['design:use', 'vivid'], { cwd: root, env, spawn: failing })).code).not.toBe(
      0,
    )
    expect(read(root, 'config/ui.ts')).toContain("design: 'crisp'")
    const spawn = fakeRegistry(root)
    const dry = await cli(['design:use', 'vivid', '--dry-run'], { cwd: root, env, spawn })
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('would update config/ui.ts')
    // A dry run asks the registry (read-only) but installs nothing.
    expect(commandLines(spawn.calls)).toEqual(['npm view @strutvane/design-vivid strutvane --json'])
    expect(read(root, 'resources/ui/main.tsx')).toContain('design-crisp')
  })

  it('refuses an unknown design, does nothing when already in use, and needs a UI', async () => {
    const root = uiApp()
    const spawn = fakeRegistry(root)
    const unknown = await cli(['design:use', '../../evil'], { cwd: root, env, spawn })
    expect(unknown.code).toBe(2)
    // The hint lists the designs the catalogue declares; the malformed name never reaches npm.
    expect(unknown.stderr).toContain('crisp, strata, vivid')
    expect(commandLines(spawn.calls).some((line) => line.includes('evil'))).toBe(false)
    const quiet = fakeSpawner()
    const same = await cli(['design:use', 'crisp'], { cwd: root, env, spawn: quiet })
    expect(same.code).toBe(0)
    expect(same.stdout).toContain('already uses the crisp design')
    expect(quiet.calls).toEqual([])
    const apiOnly = await cli(['design:use', 'vivid'], { cwd: inspectableApp(), env, spawn })
    expect(apiOnly.code).toBe(3)
    expect(apiOnly.stderr).toContain('config/ui.ts')
  })
})
