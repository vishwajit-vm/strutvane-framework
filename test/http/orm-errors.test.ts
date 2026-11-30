/**
 * ORM errors a request can cause become RFC 9457 problems with lowercase codes, never a 500 and
 * never the ORM's own message (acceptance FW-10, security review F-L4: before this, every
 * `OrmError` was a 500 that flooded the error log and could name real columns).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { ReferenceViolationError, UniqueViolationError } from '../../src/database/index.ts'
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
import { normalizeError } from '../../src/http/errors.ts'
import { defineRoutes, Route } from '../../src/routing/route.ts'
import { testClient } from '../../src/testing/app-client.ts'
import { APP_KEY } from '../app/helpers.ts'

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
    ] as const
  ).map(([code, message]) => ({
    name: `usage-${code}`,
    error: () => new OrmUsageError(code, message),
    status: 400,
    code: 'bad_request',
  })),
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

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function app(): Application {
  const root = mkdtempSync(join(tmpdir(), 'sv-orm-errors-'))
  roots.push(root)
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
  return Application.configure({
    basePath: root,
    env: { APP_ENV: 'testing', APP_DEBUG: 'false', APP_KEY },
  })
    .withRouting({ api: routes })
    .create()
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

  test('an ORM error that only a bug can cause stays a 500', async () => {
    ;(await testClient(app()).getJson('/api/lazy')).assertProblem(500, 'internal_error')
    for (const code of ['no_connection', 'unknown_relation', 'raw_sql_not_template', 'not_a_model'])
      expect(normalizeError(new OrmUsageError(code, 'x'))).toBeInstanceOf(OrmUsageError)
  })
})
