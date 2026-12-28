/**
 * ORM errors a request can cause become RFC 9457 problems with lowercase codes, never a 500 and
 * never the ORM's own message (acceptance FW-10, security review F-L4: before this, every
 * `OrmError` was a 500 that flooded the error log and could name real columns).
 */
import { afterEach, describe, expect, test } from 'vitest'
import { HookError } from '../../src/core/hooks.ts'
import {
  ReferenceViolationError,
  registerSchema,
  UniqueViolationError,
  ValueViolationError,
} from '../../src/database/index.ts'
import { QueryAbortedError } from '../../src/database/orm/abort.ts'
import {
  AggregateOutOfRangeError,
  AggregateTooManyGroupsError,
} from '../../src/database/orm/aggregates.ts'
import { translateConstraintError } from '../../src/database/orm/constraint-errors.ts'
import {
  CastError,
  LazyLoadingError,
  MassAssignmentError,
  ModelNotFoundError,
  OrmUsageError,
  TenantRequiredError,
} from '../../src/database/orm/errors.ts'
import { runWithTenant } from '../../src/database/orm/tenancy.ts'
import { Application } from '../../src/foundation/application.ts'
import { normalizeError, singularLabelOf, uniqueCombinationIssue } from '../../src/http/errors.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'
import { makeTempDir } from '../helpers/temp-dir.ts'

const driver = new Error('UNIQUE constraint failed: customers.email')
const CASES: readonly {
  readonly name: string
  readonly error: () => unknown
  readonly status: number
  readonly code: string
  readonly issue?: { readonly path: readonly string[]; readonly code: string }
}[] = [
  {
    name: 'unique',
    error: () => new UniqueViolationError('customers', ['email'], { cause: driver }),
    status: 422,
    code: 'validation_failed',
    issue: { path: ['email'], code: 'unique' },
  },
  {
    name: 'unique-unnamed',
    error: () => new UniqueViolationError('customers', [], { cause: driver }),
    status: 409,
    code: 'conflict',
  },
  {
    name: 'reference-missing',
    error: () =>
      new ReferenceViolationError('orders', 'missing', ['customer_id'], { cause: driver }),
    status: 422,
    code: 'validation_failed',
    issue: { path: ['customer_id'], code: 'not_found' },
  },
  {
    name: 'reference-in-use',
    error: () => new ReferenceViolationError('customers', 'in_use', [], { cause: driver }),
    status: 409,
    code: 'record_in_use',
  },
  {
    name: 'value-named',
    error: () => new ValueViolationError('orders', ['total'], { cause: driver }),
    status: 422,
    code: 'validation_failed',
    issue: { path: ['total'], code: 'invalid' },
  },
  {
    name: 'value-unnamed',
    error: () => new ValueViolationError('orders', [], { cause: driver }),
    status: 422,
    code: 'validation_failed',
    issue: { path: [], code: 'invalid' },
  },
  {
    name: 'not-found',
    error: () => new ModelNotFoundError('customers', 7),
    status: 404,
    code: 'not_found',
  },
  {
    name: 'tenant-required',
    error: () => new TenantRequiredError('tasks'),
    status: 403,
    code: 'tenant_required',
  },
  // RFC-0029 §3: a hook handler whose query meets the ORM's error gives the client that problem,
  // not a 500 (unwrapHookError used to unwrap Strutvane errors only).
  {
    name: 'tenant-required-in-hook',
    error: () =>
      new HookError('resource.onWrite', 'audit', 'Hook failed', {
        cause: new TenantRequiredError('tasks'),
      }),
    status: 403,
    code: 'tenant_required',
  },
  {
    name: 'tenant-required-in-nested-hook',
    error: () =>
      new HookError('http.onRequest', 'outer', 'Hook failed', {
        cause: new HookError('resource.onWrite', 'inner', 'Hook failed', {
          cause: new TenantRequiredError('customers'),
        }),
      }),
    status: 403,
    code: 'tenant_required',
  },
  {
    name: 'mass-assignment',
    error: () => new MassAssignmentError('users', 'is_admin', 'not-fillable'),
    status: 422,
    code: 'validation_failed',
    issue: { path: ['is_admin'], code: 'unknown_field' },
  },
  {
    name: 'cast',
    error: () => new CastError('customers', 'credit_limit', 'not a decimal'),
    status: 422,
    code: 'validation_failed',
    issue: { path: ['credit_limit'], code: 'invalid' },
  },
  {
    name: 'unknown-column',
    error: () =>
      new OrmUsageError(
        'unknown_column',
        '"customers" has no column "pasword". Did you mean "password"?',
      ),
    status: 400,
    code: 'bad_request',
  },
  // Values a hand-written controller may pass straight from the query string to the ORM.
  ...(
    [
      ['invalid_page', 'Page numbers start at 1; got 0.'],
      ['invalid_page_size', 'A page size must be between 1 and 100; got 5000.'],
      ['invalid_cursor', 'That cursor was not issued for this query.'],
      ['invalid_direction', 'A sort direction is "asc" or "desc"; got "up".'],
      ['invalid_operator', 'Unknown operator "~=".'],
      ['invalid_filter', '"in" needs a list of values.'],
      ['too_many_values', '"in" takes at most 100 values.'],
      ['search_too_long', 'A search may be at most 200 characters.'],
      ['sort_too_long', 'A sort may name at most 5 columns.'],
      ['not_aggregatable', 'sum("title") is not possible: posts.title is a string column.'],
      ['invalid_bucket', 'A date column has no hour bucket.'],
    ] as const
  ).map(([code, message]) => ({
    name: `usage-${code}`,
    error: () => new OrmUsageError(code, message),
    status: 400,
    code: 'bad_request',
  })),
  // RFC-0014: aggregates and cancellation.
  {
    name: 'too-many-groups',
    error: () => new AggregateTooManyGroupsError('invoices', 5_000),
    status: 422,
    code: 'aggregate_too_many_groups',
  },
  {
    name: 'out-of-range',
    error: () =>
      new AggregateOutOfRangeError('invoices', 'amount', 'SQLite reported an integer overflow.'),
    status: 500,
    code: 'aggregate_out_of_range',
  },
  {
    name: 'aborted',
    error: () => new QueryAbortedError('invoices', false, new Error('client went away')),
    status: 503,
    code: 'query_aborted',
  },
  {
    name: 'timed-out',
    error: () => new QueryAbortedError('invoices', true, undefined),
    status: 503,
    code: 'query_timed_out',
  },
  {
    name: 'invalid-tenant',
    error: () => {
      try {
        return runWithTenant('not-a-uuid', () => undefined)
      } catch (error) {
        return error
      }
    },
    status: 400,
    code: 'invalid_tenant_id',
  },
]

const apps: Application[] = []
// Each app writes its error log under its folder: shut it down (which closes the log file) before
// the folder is removed, or Windows refuses to delete the open file and the folder is left behind.
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.shutdown()))
})

/** An application serving only `routes`, in a temporary folder removed after the file. */
function appWith(routes: ReturnType<typeof defineRoutes>): Application {
  const root = makeTempDir('sv-orm-errors-')
  const app = Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY },
  })
    .withRouting({ api: routes })
    .create()
  apps.push(app)
  return app
}

const response = (res: { readonly json: unknown }) => expect(res.json)

function app(): Application {
  const routes = defineRoutes([
    ...CASES.map((item) =>
      Route.get(`/${item.name}`, () => {
        throw item.error()
      }),
    ),
    Route.get('/lazy', () => {
      throw new LazyLoadingError('posts', 'author')
    }),
  ])
  return appWith(routes)
}

describe('ORM errors as problems', () => {
  test.each(CASES)('$name → $status $code, without the ORM message', async (item) => {
    const response = await testClient(app()).getJson(`/api/${item.name}`)
    response.assertProblem(item.status, item.code)
    expect(item.code).toMatch(/^[a-z][a-z0-9_]*$/)
    if (item.issue !== undefined) {
      response.assertJsonPath('issues.0.path', item.issue.path)
      response.assertJsonPath('issues.0.code', item.issue.code)
    }
    // Neither the driver's SQL text nor the ORM's hints (which name real columns) reach the client.
    expect(response.text).not.toMatch(/UNIQUE constraint|pasword|password|Did you mean|not-a-uuid/)
    const thrown = item.error()
    if (thrown instanceof Error) expect(response.text).not.toContain(thrown.message)
  })

  test("other ORM errors inside a hook stay wrapped: the handler's bug, a 500", async () => {
    // Only TenantRequiredError is unwrapped from a HookError (RFC-0029 §3); every other ORM error
    // a handler meets is a fault of the handler, so the request is not told about it.
    const inHook = (cause: Error) =>
      new HookError('resource.onWrite', 'audit', 'Hook failed', { cause })
    const causes: readonly Error[] = [
      new UniqueViolationError('users', ['email'], { cause: driver }),
      new ModelNotFoundError('customers', 7),
      new MassAssignmentError('users', 'is_admin', 'not-fillable'),
      new OrmUsageError('invalid_page', 'Page numbers start at 1; got 0.'),
    ]
    for (const cause of causes) {
      const wrapped = inHook(cause)
      expect(normalizeError(wrapped), cause.name).toBe(wrapped)
    }
    const routes = defineRoutes([
      Route.get('/unique-in-hook', () => {
        throw inHook(new UniqueViolationError('users', ['email'], { cause: driver }))
      }),
    ])
    const res = await testClient(appWith(routes)).getJson('/api/unique-in-hook')
    res.assertProblem(500, 'internal_error')
    expect(res.text).not.toMatch(/UNIQUE constraint|email/)
  })

  test('an ORM error that only a bug can cause stays a 500', async () => {
    ;(await testClient(app()).getJson('/api/lazy')).assertProblem(500, 'internal_error')
    for (const code of ['no_connection', 'unknown_relation', 'raw_sql_not_template', 'not_a_model'])
      expect(normalizeError(new OrmUsageError(code, 'x'))).toBeInstanceOf(OrmUsageError)
  })
})

describe('aggregate and cancellation problems (RFC-0014 §4)', () => {
  test('every code renders its catalog message; too many groups names the limit', async () => {
    const client = testClient(app())
    const groups = await client.getJson('/api/too-many-groups')
    response(groups).toMatchObject({
      title: 'Too many groups',
      detail:
        'This request would produce more than 5,000 groups. Narrow the period, the filters or the grouping.',
    })
    response(await client.getJson('/api/out-of-range')).toMatchObject({
      title: 'Result out of range',
      detail: 'A total in this request is too large to be computed exactly.',
    })
    response(await client.getJson('/api/aborted')).toMatchObject({
      title: 'Request cancelled',
      detail: 'The request was cancelled before its data could be read.',
    })
    response(await client.getJson('/api/timed-out')).toMatchObject({
      title: 'Request took too long',
    })
  })

  test('a cancelled statement is never the retryable transient 503 (rule 6)', async () => {
    // PostgreSQL 57014 (query_canceled) is transient on its own; wrapped as an abort it is not.
    const canceled = Object.assign(new Error('canceling statement due to user request'), {
      code: '57014',
    })
    const aborted = new QueryAbortedError('invoices', false, undefined)
    aborted.cause = canceled
    const problem = normalizeError(aborted)
    expect(problem).toMatchObject({ code: 'query_aborted', status: 503 })
    expect((problem as { headers: Record<string, string> }).headers).toEqual({})
  })

  test('developer errors of the aggregate API stay a 500 (invalid_aggregate, invalid_select)', () => {
    for (const code of ['invalid_aggregate', 'invalid_select', 'aggregate_format'])
      expect(normalizeError(new OrmUsageError(code, 'x'))).toBeInstanceOf(OrmUsageError)
  })
})

describe('composite unique and in-use problems speak about the row (H-03, H-04)', () => {
  test('a unique index over several columns is one issue for the combination', async () => {
    const routes = defineRoutes([
      Route.get('/pair', () => {
        throw new UniqueViolationError('product_tag', ['product_id', 'tag_id'], { cause: driver })
      }),
      Route.get('/triple', () => {
        throw new UniqueViolationError('slots', ['room_id', 'day', 'starts_at'], { cause: driver })
      }),
    ])
    const client = testClient(appWith(routes))
    const pair = await client.getJson('/api/pair')
    pair.assertProblem(422, 'validation_failed')
    expect((pair.json as { issues: unknown[] }).issues).toEqual([
      {
        path: [],
        field: '',
        code: 'unique_combination',
        params: { fields: 'product_id, tag_id', attributes: 'Product and Tag' },
        message: 'This combination of Product and Tag is already taken.',
      },
    ])
    const triple = await client.getJson('/api/triple')
    response(triple).toMatchObject({
      issues: [{ message: 'This combination of Room, Day and Starts at is already taken.' }],
    })
    // The issue builder on its own: columns in index order, labels joined for the message.
    expect(uniqueCombinationIssue(['a_id', 'b'])).toEqual({
      path: [],
      code: 'unique_combination',
      params: { fields: 'a_id, b', attributes: 'A and B' },
    })
  })

  test('record_in_use names the singular label of the table, not the table', async () => {
    const routes = defineRoutes([
      Route.get('/in-use', () => {
        throw new ReferenceViolationError('order_items', 'in_use', [], { cause: driver })
      }),
    ])
    const inUse = await testClient(appWith(routes)).getJson('/api/in-use')
    inUse.assertProblem(409, 'record_in_use')
    response(inUse).toMatchObject({
      detail: 'This order item is still referenced by other records.',
    })
    expect(singularLabelOf('customers')).toBe('customer')
  })
})

describe('engine value errors become ValueViolationError (F-06), naming only real columns', () => {
  const withCode = (message: string, extra: Record<string, unknown>): Error =>
    Object.assign(new Error(message), extra)
  test.each([
    ['SQLite CHECK', new Error('CHECK constraint failed: abs("total") < 10000000000'), ['total']],
    // A value in the CHECK text that happens to be a column name is not a column.
    [
      'SQLite enum CHECK',
      new Error(`CHECK constraint failed: "status" IN ('open', 'total')`),
      ['status'],
    ],
    [
      'PostgreSQL CHECK',
      withCode('violates check constraint', { code: '23514', constraint: 'orders_total_check' }),
      ['total'],
    ],
    ['PostgreSQL numeric overflow', withCode('numeric field overflow', { code: '22003' }), []],
    ['PostgreSQL too long', withCode('value too long', { code: '22001' }), []],
    [
      'MySQL out of range',
      withCode("Out of range value for column 'quantity' at row 1", { errno: 1264 }),
      ['quantity'],
    ],
    [
      'MySQL too long',
      withCode("Data too long for column 'number' at row 1", { errno: 1406 }),
      ['number'],
    ],
    ['MySQL CHECK', withCode("Check constraint 'orders_chk_1' is violated.", { errno: 3819 }), []],
    [
      'MariaDB CHECK',
      withCode('CONSTRAINT `orders.status` failed for `shop`.`orders`', { errno: 4025 }),
      [],
    ],
    [
      'a column the table does not have',
      new Error('CHECK constraint failed: "secret_column" > 0'),
      [],
    ],
    // N-01: a missing value for a NOT NULL column was a 500 on every engine.
    ['SQLite NOT NULL', new Error('NOT NULL constraint failed: orders.number'), ['number']],
    [
      'PostgreSQL NOT NULL',
      withCode('null value in column "number" violates not-null constraint', {
        code: '23502',
        column: 'number',
      }),
      ['number'],
    ],
    ['MySQL NULL', withCode("Column 'number' cannot be null", { errno: 1048 }), ['number']],
    [
      'MySQL no default (strict mode)',
      withCode("Field 'quantity' doesn't have a default value", { errno: 1364 }),
      ['quantity'],
    ],
    [
      'a NOT NULL column the table does not have',
      new Error('NOT NULL constraint failed: orders.secret_column'),
      [],
    ],
  ])('%s', (_name, error, columns) => {
    registerSchema({
      version: 1,
      tables: {
        orders: {
          name: 'orders',
          columns: [
            { name: 'id', kind: 'id', nullable: false },
            { name: 'number', kind: 'string', nullable: false, length: 30 },
            { name: 'status', kind: 'enum', nullable: false, values: ['open', 'total'] },
            { name: 'total', kind: 'decimal', nullable: false, precision: 12, scale: 2 },
            { name: 'quantity', kind: 'integer', nullable: false },
          ],
          indexes: [],
        },
      },
    } as never)
    try {
      const translated = translateConstraintError(error, 'orders', 'write')
      expect(translated).toBeInstanceOf(ValueViolationError)
      expect((translated as ValueViolationError).columns).toEqual(columns)
      expect((translated as ValueViolationError).code).toBe('value_violation')
    } finally {
      registerSchema({ version: 1, tables: {} })
    }
  })

  test('other driver errors are left alone', () => {
    expect(translateConstraintError(new Error('disk I/O error'), 'orders', 'write')).toBeUndefined()
  })
})
