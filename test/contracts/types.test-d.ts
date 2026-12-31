// Type-level tests: these run through the TypeScript compiler (vitest typecheck mode). A line marked
// `@ts-expect-error` FAILS the test run if it ever starts compiling, which proves the contract
// rejects that misuse.
import { describe, expectTypeOf, test } from 'vitest'
import { z } from 'zod'
import type {
  Actor,
  DomainEvent,
  InferOutput,
  ListQuery,
  Permission,
  PermissionProvider,
  PivotCapabilities,
  PivotDescriptor,
  Problem,
  QueryFilter,
  ResourceDescriptor,
  ResourceManifest,
  ResourceRelationDescriptor,
  StandardSchemaV1,
} from '../../src/contracts/index.ts'

describe('Permission', () => {
  test('accepts resource.action, resource wildcards and the global wildcard', () => {
    expectTypeOf<'invoice.approve'>().toExtend<Permission>()
    expectTypeOf<'invoice.*'>().toExtend<Permission>()
    expectTypeOf<'*'>().toExtend<Permission>()
  })

  test('rejects strings without a dot', () => {
    // @ts-expect-error a permission must be "<resource>.<action>"
    const bad: Permission = 'approve'
    void bad
  })
})

describe('QueryFilter', () => {
  test('models nested logic with actor references', () => {
    const filter: QueryFilter = {
      op: 'and',
      filters: [
        { op: 'eq', field: 'ownerId', value: { $actor: 'id' } },
        { op: 'not', filter: { op: 'in', field: 'status', values: ['void', 'paid'] } },
        { op: 'between', field: 'amount', from: 0, to: 10_000 },
        { op: 'contains', field: 'customer.name', value: 'acme' },
        { op: 'isNull', field: 'deletedAt' },
      ],
    }
    expectTypeOf(filter).toExtend<QueryFilter>()
  })

  test('forbids null as a comparison value (use isNull instead)', () => {
    // @ts-expect-error null is not a FilterOperand
    const bad: QueryFilter = { op: 'eq', field: 'deletedAt', value: null }
    void bad
  })

  test('forbids unknown operators and missing fields', () => {
    // @ts-expect-error "like" is not an operator
    const unknownOp: QueryFilter = { op: 'like', field: 'name', value: 'a%' }
    // @ts-expect-error comparison filters need a field
    const noField: QueryFilter = { op: 'eq', value: 1 }
    void unknownOp
    void noField
  })

  test('only allows documented actor references', () => {
    const ok: QueryFilter = { op: 'eq', field: 'region', value: { $actor: 'attrs.region' } }
    // @ts-expect-error actor references are id, tenantId or attrs.*
    const bad: QueryFilter = { op: 'eq', field: 'region', value: { $actor: 'email' } }
    void ok
    void bad
  })
})

describe('StandardSchemaV1', () => {
  test('a real Zod 4 schema satisfies the contract structurally (no import of contracts needed)', () => {
    const schema = z.object({ amount: z.number().min(0) })
    expectTypeOf(schema).toExtend<StandardSchemaV1<unknown, { amount: number }>>()
    expectTypeOf<InferOutput<typeof schema>>().toEqualTypeOf<{ amount: number }>()
  })
})

describe('Problem', () => {
  test('requires the standard members and allows RFC 9457 extension members', () => {
    const problem: Problem = {
      type: 'https://strutvane.dev/errors/validation',
      title: 'Validation failed',
      status: 422,
      code: 'validation_failed',
      fieldErrors: { amount: ['Must be at least 0'] },
      retryAfterSeconds: 30,
    }
    expectTypeOf(problem.status).toEqualTypeOf<number>()
    // @ts-expect-error `code` is required
    const missingCode: Problem = { type: 'x', title: 'x', status: 500 }
    void missingCode
  })
})

describe('Actor and PermissionProvider', () => {
  test('providers accept anonymous (null) actors and return decisions', () => {
    expectTypeOf<PermissionProvider['can']>().parameter(0).toEqualTypeOf<Actor | null>()
    expectTypeOf<
      Awaited<ReturnType<PermissionProvider['filterFor']>>
    >().toEqualTypeOf<QueryFilter>()
  })

  test('filterableFields is optional and returns a read-only set', () => {
    const minimal: PermissionProvider = {
      can: async () => ({ allowed: false, reason: 'default-deny' }),
      filterFor: async () => ({ op: 'false' }),
    }
    void minimal
    type Fn = NonNullable<PermissionProvider['filterableFields']>
    expectTypeOf<Awaited<ReturnType<Fn>>>().toEqualTypeOf<ReadonlySet<string>>()
    expectTypeOf<Fn>().parameter(0).toEqualTypeOf<Actor | null>()
  })

  test('roleNames is optional, async and read-only (RFC-0027 §10 Q2, for reports only)', () => {
    type Fn = NonNullable<PermissionProvider['roleNames']>
    expectTypeOf<Awaited<ReturnType<Fn>>>().toEqualTypeOf<readonly string[]>()
    expectTypeOf<Parameters<Fn>>().toEqualTypeOf<[]>()
    const named: PermissionProvider = {
      can: async () => ({ allowed: false, reason: 'default-deny' }),
      filterFor: async () => ({ op: 'false' }),
      roleNames: async () => ['member', 'owner'],
    }
    void named
    const sync: PermissionProvider = {
      can: async () => ({ allowed: false, reason: 'default-deny' }),
      filterFor: async () => ({ op: 'false' }),
      // @ts-expect-error roleNames returns a promise (providers may look roles up remotely)
      roleNames: () => ['member'],
    }
    void sync
    const wrong: PermissionProvider = {
      can: async () => ({ allowed: false, reason: 'default-deny' }),
      filterFor: async () => ({ op: 'false' }),
      // @ts-expect-error role names are strings, not role objects
      roleNames: async () => [{ name: 'member' }],
    }
    void wrong
  })

  test('actor collections are readonly (no accidental mutation of the current actor)', () => {
    expectTypeOf<Actor['roles']>().toEqualTypeOf<readonly string[]>()
  })
})

describe('ListQuery', () => {
  test('cursor and offset pagination are distinct shapes', () => {
    const cursor: ListQuery = { page: { kind: 'cursor', size: 25, cursor: 'abc' } }
    const offset: ListQuery = { page: { kind: 'offset', size: 25, number: 3 } }
    // @ts-expect-error offset pagination needs a page number, not a cursor
    const mixed: ListQuery = { page: { kind: 'offset', size: 25, cursor: 'abc' } }
    void cursor
    void offset
    void mixed
  })
})

describe('DomainEvent', () => {
  test('carries a typed event name and payload', () => {
    type InvoiceSent = DomainEvent<'invoice.sent', { invoiceId: string }>
    expectTypeOf<InvoiceSent['type']>().toEqualTypeOf<'invoice.sent'>()
    expectTypeOf<InvoiceSent['payload']>().toEqualTypeOf<{ invoiceId: string }>()
  })
})

describe('ResourceManifest', () => {
  test('pins the manifest format version', () => {
    expectTypeOf<ResourceManifest['manifestVersion']>().toEqualTypeOf<1>()
  })
})

describe('ResourceRelationDescriptor (RFC-0011)', () => {
  const pivot: PivotDescriptor = {
    path: 'product-tag',
    foreignKey: 'product_id',
    relatedKey: 'tag_id',
    maxPerPage: 100,
    capabilities: { list: true, attach: false, detach: false },
  }
  const tags: ResourceRelationDescriptor = {
    name: 'tags',
    kind: 'manyToMany',
    label: 'Tags',
    target: 'Tag',
    titleField: 'name',
    pivot,
  }

  test('is an optional, readonly member of a resource (older servers omit it)', () => {
    expectTypeOf<ResourceDescriptor['relations']>().toEqualTypeOf<
      readonly ResourceRelationDescriptor[] | undefined
    >()
    const resource = {} as ResourceDescriptor
    // @ts-expect-error the list is readonly: a client reads the manifest, never edits it
    resource.relations?.push(tags)
  })

  test('has exactly the members RFC-0011 names', () => {
    expectTypeOf<keyof ResourceRelationDescriptor>().toEqualTypeOf<
      'name' | 'kind' | 'label' | 'target' | 'titleField' | 'pivot'
    >()
    expectTypeOf<keyof PivotDescriptor>().toEqualTypeOf<
      'path' | 'foreignKey' | 'relatedKey' | 'maxPerPage' | 'capabilities'
    >()
    expectTypeOf<keyof PivotCapabilities>().toEqualTypeOf<'list' | 'attach' | 'detach'>()
  })

  test('describes many-to-many only, always with its pivot', () => {
    // @ts-expect-error belongsTo is a field (FieldDescriptor.relation), not a resource relation
    const wrongKind: ResourceRelationDescriptor = { ...tags, kind: 'belongsTo' }
    // @ts-expect-error the pivot is what makes links listable and editable
    const noPivot: ResourceRelationDescriptor = {
      name: 'tags',
      kind: 'manyToMany',
      label: 'Tags',
      target: 'Tag',
      titleField: 'name',
    }
    // @ts-expect-error a relation's name is fixed by the server
    tags.name = 'other'
    void wrongKind
    void noPivot
  })

  test('every capability is named and boolean, and the pivot carries no extra members', () => {
    // @ts-expect-error capabilities are exhaustive: a missing one is a compile error
    const partial: PivotCapabilities = { list: true, attach: true }
    // @ts-expect-error a capability is a yes/no hint, not a string
    const text: PivotCapabilities = { list: 'yes', attach: true, detach: true }
    // @ts-expect-error not in RFC-0011: a client derives key types from the linked id fields
    const keyType: PivotDescriptor = { ...pivot, foreignKeyType: 'integer' }
    // @ts-expect-error the path and the keys are required
    const noPath: PivotDescriptor = {
      foreignKey: 'product_id',
      relatedKey: 'tag_id',
      maxPerPage: 100,
      capabilities: pivot.capabilities,
    }
    // @ts-expect-error the page size is a number the client pages with, not text
    const textSize: PivotDescriptor = { ...pivot, maxPerPage: '100' }
    // @ts-expect-error clients need the page size to page links without a 422
    const noSize: PivotDescriptor = {
      path: 'product-tag',
      foreignKey: 'product_id',
      relatedKey: 'tag_id',
      capabilities: pivot.capabilities,
    }
    void partial
    void text
    void keyType
    void noPath
    void textSize
    void noSize
  })
})
