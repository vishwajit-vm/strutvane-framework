/**
 * One `TenantRequiredError` (RFC-0029 §3). Before this, the root entry exported v1's class (a
 * `StrutvaneError` with no table) and `/database` the ORM's, so `instanceof` failed across them
 * and four add-ons matched the error by name strings. Now there is one class, the ORM's:
 *
 * - the root entry, `/database` and the v1 repository module hand out the same constructor;
 * - the v1 repository and the ORM both throw it, with the table in the message;
 * - the HTTP mapping answers 403 `tenant_required` for it, also when a hook handler threw it.
 *
 * The same identity on the BUILT package (one copy of the ORM's module state across bundle
 * chunks) is checked by scripts/smoke-dist.mjs, which runs after the build in `npm run ci`.
 */
import { describe, expect, test } from 'vitest'
import { StrutvaneError } from '../../src/core/errors/errors.ts'
import { HookError } from '../../src/core/hooks.ts'
import { TenantRequiredError as FromRepository } from '../../src/data/repository.ts'
import {
  TenantRequiredError as FromDatabase,
  LazyLoadingError,
  OrmError,
} from '../../src/database/index.ts'
import { normalizeError } from '../../src/http/errors.ts'
import { TenantRequiredError as FromRoot } from '../../src/index.ts'
import { DIALECTS } from '../helpers/engines.ts'
import { models } from '../helpers/models.ts'
import { setupDatabase } from '../helpers/setup.ts'

describe('one TenantRequiredError', () => {
  test('the root entry, /database and the v1 repository module export the same class', () => {
    expect(FromRoot).toBe(FromDatabase)
    expect(FromRepository).toBe(FromDatabase)
    const error = new FromRoot('projects')
    expect(error).toBeInstanceOf(FromDatabase)
    expect(error).toBeInstanceOf(OrmError)
    expect(error.code).toBe('tenant_required')
    expect(error.message).toContain('"projects" is tenant-scoped')
  })

  test.each(DIALECTS)('the v1 repository throws it on %s, naming the table', async (dialect) => {
    const fx = await setupDatabase(dialect, models)
    try {
      const refused = await fx
        .repo('Customer')
        .create({ name: 'x', email: 'x@x.test' }, {})
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(FromDatabase)
      expect(refused).not.toBeInstanceOf(StrutvaneError)
      expect((refused as Error).message).toContain('"customers" is tenant-scoped')
    } finally {
      await fx.db.close()
    }
  })

  test('the HTTP mapping gives 403 tenant_required, also inside a hook error', () => {
    for (const thrown of [
      new FromRoot('tasks'),
      new HookError('resource.onWrite', 'audit', 'Hook failed', { cause: new FromRoot('tasks') }),
    ]) {
      const problem = normalizeError(thrown)
      expect(problem).toBeInstanceOf(StrutvaneError)
      expect(problem).toMatchObject({ code: 'tenant_required', status: 403 })
    }
  })

  test('a hook-wrapped ORM error the mapping does not know stays wrapped (a 500, the hook named)', () => {
    const hook = new HookError('resource.onWrite', 'audit', 'Hook failed', {
      cause: new LazyLoadingError('posts', 'author'),
    })
    expect(normalizeError(hook)).toBe(hook)
    const plain = new HookError('resource.onWrite', 'audit', 'Hook failed', {
      cause: new Error('handler bug'),
    })
    expect(normalizeError(plain)).toBe(plain)
  })
})
