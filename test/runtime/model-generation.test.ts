/**
 * The model generator behind `migrate` / `sync` (issue #13): what goes into a new model's
 * `fillable`, which `belongsTo` relations it gets, and that a model the developer touched is never
 * rewritten. The end-to-end proof (real migrate, boot and requests) is generated-models.test.ts.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { migrationFirstFiles } from '../../src/console/make/migration-first.ts'
import { modelStub } from '../../src/console/make/migration-stubs.ts'
import {
  fillModelStubs,
  fillNewModels,
  generatedModel,
  modelFileForTable,
  pristineModelStub,
} from '../../src/runtime/model-generation.ts'
import type { ColumnDef, TableState } from '../../src/schema/columns.ts'
import { readAppModels } from '../../src/schema/generate/model-options.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

function app(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sv-modelgen-'))
  folders.push(root)
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

function write(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const read = (root: string, path: string): string =>
  readFileSync(join(root, ...path.split('/')), 'utf8')

const col = (name: string, kind: ColumnDef['kind'], extra: Partial<ColumnDef> = {}): ColumnDef => ({
  name,
  kind,
  nullable: false,
  ...extra,
})
const table = (name: string, columns: readonly ColumnDef[]): TableState => ({
  name,
  columns,
  indexes: [],
})
const fk = (name: string, parent: string): ColumnDef =>
  col(name, 'foreignId', { references: { table: parent, column: 'id', onDelete: 'no action' } })
const timestamps = [
  col('created_at', 'timestamp', { nullable: true }),
  col('updated_at', 'timestamp', { nullable: true }),
]

describe('the untouched stub', () => {
  test('is exactly what make:migration writes, for any table name', () => {
    for (const name of ['posts', 'order_items', 'categories', 'statuses', 'people', 'warehouses'])
      expect(pristineModelStub(name)).toBe(modelStub(name))
  })

  test('lives where make:migration puts it', () => {
    const root = app()
    const plan = migrationFirstFiles(root, 'create_order_items_table', new Date(0), {
      seeder: false,
      factory: false,
      read: () => undefined,
    })
    expect(plan.files.map((file) => file.path)).toContain(modelFileForTable('order_items'))
    expect(modelFileForTable('order_items')).toBe('app/models/order-item.ts')
  })
})

describe('fillable, fail closed', () => {
  test('keys, timestamps, soft deletes, the tenant column, secrets and privilege-like names stay out', () => {
    const root = app()
    const generated = generatedModel(
      root,
      table('accounts', [
        col('id', 'id'),
        col('tenant_id', 'uuid', { tenant: true }),
        col('name', 'string'),
        col('password', 'string'),
        col('api_token', 'string', { nullable: true }),
        col('internal_note', 'text', { nullable: true, hidden: true }),
        col('is_admin', 'boolean', { default: false }),
        col('role', 'string'),
        col('plan', 'string'),
        col('approved_at', 'timestamp', { nullable: true }),
        col('approved_by', 'integer', { nullable: true }),
        col('balance', 'decimal', { precision: 10, scale: 2 }),
        ...timestamps,
        col('deleted_at', 'timestamp', { nullable: true }),
      ]),
      readAppModels(root),
    )
    expect(generated.fillable).toEqual(['name', 'balance'])
    const leftOut = generated.leftOut.map((entry) => entry.column)
    expect(leftOut).toEqual([
      'password',
      'api_token',
      'internal_note',
      'is_admin',
      'role',
      'plan',
      'approved_at',
      'approved_by',
    ])
    // The secret's name may appear in the comment; it is never in the list.
    expect(generated.content).toContain("fillable: ['name', 'balance'],")
    expect(generated.content).toContain('//   password: a secret')
    expect(generated.content).not.toContain("'password'")
  })

  test('framework#198: business dates are fillable; state-change stamps and *_by are not', () => {
    const business = ['placed_at', 'due_at', 'scheduled_at', 'starts_at', 'ends_at', 'published_at']
    const stamps = [
      'email_verified_at',
      'verified_at',
      'manager_approved_at',
      'rejected_at',
      'banned_at',
      'locked_at',
      'paid_at',
      'accepted_at',
      'expires_at',
      'last_login_at',
      'trial_ends_at',
    ]
    const generated = generatedModel(
      app(),
      table('orders', [
        col('id', 'id'),
        col('reference', 'string'),
        ...business.map((name) => col(name, 'timestamp', { nullable: true })),
        ...stamps.map((name) => col(name, 'timestamp', { nullable: true })),
        col('shipped_by', 'integer', { nullable: true }),
        ...timestamps,
        col('deleted_at', 'timestamp', { nullable: true }),
      ]),
      readAppModels(app()),
    )
    expect(generated.fillable).toEqual(['reference', ...business])
    expect(generated.leftOut.map((entry) => entry.column)).toEqual([...stamps, 'shipped_by'])
  })

  test('a uuid primary key is not fillable', () => {
    const generated = generatedModel(
      app(),
      table('tickets', [col('id', 'uuid', { primary: true }), col('subject', 'string')]),
      { tables: new Map(), problems: [] },
    )
    expect(generated.fillable).toEqual(['subject'])
  })
})

describe('belongsTo for constrained foreign keys', () => {
  const customerModel =
    "import { Model } from '@strutvane/framework/database'\nexport class Customer extends Model('customers', { fillable: [] }) {}\n"

  test('named like the column, importing the parent model; the key becomes fillable', () => {
    const root = app({ 'app/models/customer.ts': customerModel })
    const generated = generatedModel(
      root,
      table('orders', [col('id', 'id'), fk('customer_id', 'customers'), col('total', 'decimal')]),
      readAppModels(root),
    )
    expect(generated.fillable).toEqual(['customer_id', 'total'])
    expect(generated.relations).toEqual([
      {
        name: 'customer',
        column: 'customer_id',
        model: 'Customer',
        importFrom: './customer.ts',
        parentTable: 'customers',
        parentColumn: 'id',
      },
    ])
    expect(generated.content).toContain("import { Customer } from './customer.ts'")
  })

  test('a parent table without a model: no relation, and the key stays out of fillable', () => {
    const root = app()
    const generated = generatedModel(
      root,
      table('orders', [col('id', 'id'), fk('customer_id', 'customers'), col('total', 'decimal')]),
      readAppModels(root),
    )
    expect(generated.relations).toEqual([])
    expect(generated.fillable).toEqual(['total'])
    expect(generated.leftOut[0]?.reason).toContain('"customers" has no model yet')
    expect(generated.content).toContain('}) {}')
  })

  test('a parent model that is not a named export is not imported', () => {
    const root = app({
      'app/models/customer.ts':
        "import { Model } from '@strutvane/framework/database'\nclass Customer extends Model('customers', {}) {}\nexport default Customer\n",
    })
    const generated = generatedModel(
      root,
      table('orders', [col('id', 'id'), fk('customer_id', 'customers')]),
      readAppModels(root),
    )
    expect(generated.relations).toEqual([])
    expect(generated.fillable).toEqual([])
  })

  test('two models on one table: no single class to import', () => {
    const root = app({
      'app/models/customer.ts': customerModel,
      'app/models/vip.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class Vip extends Model('customers', { fillable: [] }) {}\n",
    })
    const generated = generatedModel(
      root,
      table('orders', [col('id', 'id'), fk('customer_id', 'customers')]),
      readAppModels(root),
    )
    expect(generated.relations).toEqual([])
  })

  test('a self-reference needs no import; two keys to one parent get two relations, one import', () => {
    const root = app({
      'app/models/user.ts':
        "import { Model } from '@strutvane/framework/database'\nexport class User extends Model('users', { fillable: [] }) {}\n",
    })
    const generated = generatedModel(
      root,
      table('categories', [
        col('id', 'id'),
        { ...fk('parent_id', 'categories'), nullable: true },
        fk('author_id', 'users'),
        fk('editor_id', 'users'),
        // user_id is privilege-like: the relation is written, the column is not fillable.
        fk('user_id', 'users'),
      ]),
      readAppModels(root),
    )
    expect(generated.relations.map((relation) => relation.name)).toEqual([
      'parent',
      'author',
      'editor',
      'user',
    ])
    expect(generated.fillable).toEqual(['parent_id', 'author_id', 'editor_id'])
    expect(generated.content.match(/import \{ User \}/g)).toHaveLength(1)
    expect(generated.content).toContain("return this.belongsTo(Category, 'parent_id')")
  })

  test('names that would clash, or a key without _id, get no relation and stay out of fillable', () => {
    const root = app({ 'app/models/customer.ts': customerModel })
    const generated = generatedModel(
      root,
      table('orders', [
        col('id', 'id'),
        fk('customer_id', 'customers'),
        col('customer', 'string'),
        fk('save_id', 'customers'),
        fk('buyer', 'customers'),
      ]),
      readAppModels(root),
    )
    expect(generated.relations).toEqual([])
    expect(generated.fillable).toEqual(['customer'])
    expect(generated.leftOut.map((entry) => entry.column)).toEqual([
      'customer_id',
      'save_id',
      'buyer',
    ])
  })
})

describe('fillNewModels', () => {
  const orders = table('orders', [col('id', 'id'), col('total', 'decimal'), ...timestamps])

  test('fills an untouched stub (keeping CRLF) and never touches it again', () => {
    const root = app({ 'app/models/order.ts': modelStub('orders').replace(/\n/g, '\r\n') })
    expect(fillNewModels(root, { tables: [orders] }, readAppModels(root))).toEqual([
      'app/models/order.ts',
    ])
    const filled = read(root, 'app/models/order.ts')
    expect(filled).toContain("fillable: ['total'],\r\n")
    expect(filled.replace(/\r\n/g, '')).not.toContain('\n')
    expect(fillNewModels(root, { tables: [orders] }, readAppModels(root))).toEqual([])
  })

  test('a model changed by even one character is left alone', () => {
    const edited = modelStub('orders').replace('fillable: []', "fillable: ['total']")
    const root = app({ 'app/models/order.ts': edited })
    expect(fillNewModels(root, { tables: [orders] }, readAppModels(root))).toEqual([])
    expect(read(root, 'app/models/order.ts')).toBe(edited)
  })

  test('a table with nothing to fill yet keeps its stub; internal tables and missing files are skipped', () => {
    const bare = table('notes', [col('id', 'id'), ...timestamps])
    const internal: TableState = {
      ...table('jobs', [col('id', 'id'), col('payload', 'text')]),
      internal: true,
    }
    const root = app({
      'app/models/note.ts': modelStub('notes'),
      'app/models/job.ts': modelStub('jobs'),
    })
    expect(fillNewModels(root, { tables: [bare, internal, orders] }, readAppModels(root))).toEqual(
      [],
    )
    expect(read(root, 'app/models/note.ts')).toBe(modelStub('notes'))
    expect(read(root, 'app/models/job.ts')).toBe(modelStub('jobs'))
  })
})

describe('fillModelStubs: a stub that cannot be written is a skip, never a crash (#37)', () => {
  const orders = table('orders', [col('id', 'id'), col('total', 'decimal'), ...timestamps])
  const stub = modelStub('orders')

  test('a stub another program holds open (EBUSY) is reported with the code, file unchanged', () => {
    const root = app({ 'app/models/order.ts': stub })
    const skipped: string[] = []
    const busy = (): never => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    // Before the fix the error escaped and crashed migrate after the migration had committed.
    const filled = fillModelStubs(root, { tables: [orders] }, readAppModels(root), {
      write: busy,
      onSkip: (file, reason) => skipped.push(`${file} | ${reason}`),
    })
    expect(filled).toEqual([])
    expect(skipped).toEqual([
      'app/models/order.ts | app/models/order.ts could not be written: EBUSY',
    ])
    expect(read(root, 'app/models/order.ts')).toBe(stub)
    // Still the untouched stub, so the next run fills it.
    expect(fillNewModels(root, { tables: [orders] }, readAppModels(root))).toEqual([
      'app/models/order.ts',
    ])
  })

  test('without onSkip a failed write is skipped silently, not thrown', () => {
    const root = app({ 'app/models/order.ts': stub })
    const fail = (): never => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }
    expect(
      fillModelStubs(root, { tables: [orders] }, readAppModels(root), { write: fail }),
    ).toEqual([])
    expect(read(root, 'app/models/order.ts')).toBe(stub)
  })

  test('the default write is atomic: no temporary file is left next to the model', () => {
    const root = app({ 'app/models/order.ts': stub })
    expect(fillNewModels(root, { tables: [orders] }, readAppModels(root))).toEqual([
      'app/models/order.ts',
    ])
    expect(readdirSync(join(root, 'app', 'models'))).toEqual(['order.ts'])
  })

  // Root ignores file permissions on Linux and macOS, so the check can't be made there.
  test.skipIf(process.getuid?.() === 0)(
    'a read-only stub is reported with the code, file unchanged',
    () => {
      const root = app({ 'app/models/order.ts': stub })
      const file = join(root, 'app', 'models', 'order.ts')
      chmodSync(file, 0o444)
      try {
        const reasons: string[] = []
        const filled = fillModelStubs(root, { tables: [orders] }, readAppModels(root), {
          onSkip: (_file, reason) => reasons.push(reason),
        })
        expect(filled).toEqual([])
        expect(reasons).toEqual([
          expect.stringMatching(/^app\/models\/order\.ts could not be written: E(?:ACCES|PERM)$/),
        ])
        expect(read(root, 'app/models/order.ts')).toBe(stub)
      } finally {
        chmodSync(file, 0o644)
      }
    },
  )
})
