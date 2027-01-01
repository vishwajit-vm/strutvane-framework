/**
 * framework#190: the column that names a row (`titleField`) is guessed from the columns a client
 * may see, so customers show their company name, not `20`, and a title is never a hidden column,
 * a secret, the tenant column or an identity number.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { applyOperations } from '../../src/schema/apply.ts'
import {
  type ColumnDef,
  type ColumnKind,
  EMPTY_SCHEMA,
  isHiddenColumn,
  type TableState,
} from '../../src/schema/columns.ts'
import { generateMetadata } from '../../src/schema/generate/metadata.ts'
import type { ModelOptions } from '../../src/schema/generate/model-options.ts'
import { titleFieldOf } from '../../src/schema/generate/title-field.ts'
import { recordOperations } from '../../src/schema/migration.ts'

function column(name: string, extra: Partial<ColumnDef> = {}): ColumnDef {
  return { name, kind: 'string', nullable: false, ...extra }
}

function table(...columns: ColumnDef[]): TableState {
  return { name: 'things', columns: [column('id', { kind: 'id' }), ...columns], indexes: [] }
}

const none: ReadonlySet<string> = new Set()

describe('the guessed title column', () => {
  test.each([
    ['name beats everything', [column('code'), column('name'), column('title')], 'name'],
    [
      'then title, full_name, display_name, label',
      [column('label'), column('full_name')],
      'full_name',
    ],
    [
      'any *_name (company_name)',
      [column('contact_email'), column('company_name')],
      'company_name',
    ],
    [
      'first_name for people',
      [column('email'), column('first_name'), column('last_name')],
      'first_name',
    ],
    [
      'reference, number, code',
      [column('notes'), column('code'), column('reference')],
      'reference',
    ],
    ['the first required short text', [column('city', { nullable: true }), column('sku')], 'sku'],
    ['else the first short text', [column('city', { nullable: true })], 'city'],
    ['email only when nothing else names the row', [column('email'), column('phone')], 'email'],
    ['then another *_email', [column('work_email'), column('mobile')], 'work_email'],
    ['phone numbers never', [column('phone')], 'id'],
    [
      'long text, enums, numbers and dates never',
      [
        column('bio', { kind: 'text' }),
        column('status', { kind: 'enum', values: ['a'] }),
        column('total', { kind: 'decimal' }),
        column('placed_at', { kind: 'timestamp' }),
      ],
      'id',
    ],
    ['a slug before the key', [column('slug', { kind: 'slug', slugFrom: 'x' })], 'slug'],
  ])('%s', (_why, columns, expected) => {
    expect(titleFieldOf(table(...columns), none)).toBe(expected)
  })

  test('hidden, secret, tenant and identity-number columns are skipped at every step', () => {
    expect(titleFieldOf(table(column('name', { hidden: true }), column('code')), none)).toBe('code')
    expect(titleFieldOf(table(column('name', { secret: true }), column('code')), none)).toBe('code')
    expect(
      titleFieldOf(table(column('api_token'), column('passport_number'), column('iban')), none),
    ).toBe('id')
    expect(titleFieldOf(table(column('tenant_id', { tenant: true }), column('ssn')), none)).toBe(
      'id',
    )
    // Personal identifiers, security answers and network data are never a title, and numbers or
    // ids nobody named as an identifier are skipped by the "first text column" steps.
    for (const name of [
      'mother_maiden_name',
      'security_answer',
      'pin',
      'document_number',
      'aadhaar_number',
      'license_number',
      'ip_address',
      'member_number',
      'external_id',
      'passport_no',
    ])
      expect(titleFieldOf(table(column(name)), none), name).toBe('id')
    expect(titleFieldOf(table(column('member_number'), column('city')), none)).toBe('city')
    // The model's own `hidden` list counts too.
    expect(titleFieldOf(table(column('full_name'), column('code')), new Set(['full_name']))).toBe(
      'code',
    )
  })

  test('a table keyed by something else falls back to that key', () => {
    const coded: TableState = {
      name: 'countries',
      columns: [column('iso', { kind: 'uuid', primary: true }), column('notes', { kind: 'text' })],
      indexes: [],
    }
    expect(titleFieldOf(coded, none)).toBe('iso')
  })

  const NAMES = [
    'name',
    'title',
    'full_name',
    'company_name',
    'reference',
    'code',
    'email',
    'work_email',
    'phone',
    'password',
    'api_token',
    'remember_token',
    'client_secret',
    'ssn',
    'iban',
    'card_number',
    'tenant_id',
    'notes',
    'sku',
    'slug',
    'status',
  ]
  const KINDS: readonly ColumnKind[] = ['string', 'text', 'slug', 'enum', 'integer', 'uuid']
  const columnArb = fc.record({
    name: fc.constantFrom(...NAMES),
    kind: fc.constantFrom(...KINDS),
    nullable: fc.boolean(),
    hidden: fc.boolean(),
    secret: fc.boolean(),
    tenant: fc.boolean(),
  })

  test('property: the title is always a column a client may see, or the key', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(columnArb, { selector: (c) => c.name, maxLength: 12 }),
        fc.subarray(NAMES),
        (raw, modelHidden) => {
          const columns: ColumnDef[] = raw.map((c) => ({
            name: c.name,
            kind: c.kind,
            nullable: c.nullable,
            ...(c.kind === 'slug' ? { slugFrom: 'name' } : {}),
            ...(c.hidden ? { hidden: true as const } : {}),
            ...(c.secret ? { secret: true as const } : {}),
            ...(c.tenant ? { tenant: true as const } : {}),
          }))
          const subject = table(...columns)
          const title = titleFieldOf(subject, new Set(modelHidden))
          if (title === 'id') return
          const chosen = subject.columns.find((c) => c.name === title)
          expect(chosen).toBeDefined()
          if (chosen === undefined) return
          expect(isHiddenColumn(chosen)).toBe(false)
          expect(chosen.tenant).toBeUndefined()
          expect(modelHidden).not.toContain(title)
          expect(['string', 'slug']).toContain(chosen.kind)
          expect(['ssn', 'iban', 'card_number', 'phone']).not.toContain(title)
        },
      ),
      { numRuns: 500 },
    )
  })
})

describe('resources.json: the first-CRUD tutorial tables', () => {
  const state = applyOperations(
    EMPTY_SCHEMA,
    recordOperations((schema) => {
      schema.create('customers', (t) => {
        t.id()
        t.string('company_name')
        t.string('contact_email')
        t.timestamps()
      })
      schema.create('orders', (t) => {
        t.id()
        t.string('reference', 40)
        t.foreignId('customer_id').constrained('customers')
        t.timestamps()
      })
      schema.create('patients', (t) => {
        t.id()
        t.string('email')
        t.string('first_name')
        t.string('last_name')
      })
    }, EMPTY_SCHEMA),
  )

  test('customers by company name, orders by reference, patients never by email', () => {
    const titles = Object.fromEntries(
      generateMetadata(state).resources.map((resource) => [resource.table, resource.titleField]),
    )
    expect(titles).toEqual({
      customers: 'company_name',
      orders: 'reference',
      patients: 'first_name',
    })
  })

  test('a column the model hides is never the title', () => {
    const patient: ModelOptions = {
      model: 'Patient',
      file: 'app/models/patient.ts',
      fillable: [],
      hidden: ['first_name', 'last_name'],
      allowSensitive: [],
    }
    const patients = generateMetadata(state, {}, new Map([['patients', patient]])).resources.find(
      (resource) => resource.table === 'patients',
    )
    expect(patients?.titleField).toBe('email')
  })

  test('framework#200: the key is a list column only when it is also the title', () => {
    const keyed = applyOperations(
      state,
      recordOperations((schema) => {
        schema.create('notes', (t) => {
          t.id()
          t.text('body')
        })
      }, state),
    )
    const listed = (table: string): readonly string[] =>
      generateMetadata(keyed)
        .resources.find((resource) => resource.table === table)
        ?.fields.filter((field) => field.listed)
        .map((field) => field.name) ?? []
    expect(listed('customers')).toEqual(['company_name', 'contact_email', 'created_at'])
    expect(listed('orders')[0]).toBe('reference')
    // Nothing else names a note: its id stays, so each row still has something to click.
    expect(listed('notes')).toEqual(['id'])
  })
})
