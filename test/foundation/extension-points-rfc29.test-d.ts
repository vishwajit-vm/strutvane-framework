/**
 * Type-level tests for the RFC-0029 extension points: the public shapes, and the misuse each one
 * must refuse at compile time. Compiled by `tsc` and Vitest's typecheck; never run.
 * (`packageModel`'s own type tests are in test/database/orm/package-model.test.ts, which compiles
 * app-style models.)
 */
import { describe, expectTypeOf, test } from 'vitest'
import type {
  StorageDisk,
  TenantDirectory,
  TenantDirectoryPage,
} from '../../src/contracts/index.ts'
import type { Token } from '../../src/core/container.ts'
import { TenantDirectoryToken } from '../../src/core/index.ts'
import { TenantRequiredError as TenantRequiredFromData } from '../../src/data/repository.ts'
import {
  type AnyModelClass,
  type TenantMode,
  tenantColumn,
  tenantMode,
} from '../../src/database/index.ts'
import { type AppTenancy, readAppTenancy, tenancyFromSources } from '../../src/devkit/index.ts'
import {
  type Application,
  killProcessTree,
  type ModelCatalog,
  type ModelCatalogEntry,
  ModelCatalogToken,
  type Policy,
  type StorageManager,
  TenantRequiredError,
} from '../../src/index.ts'
import {
  createEmitter,
  createPipelineLogger,
  createSanitizer,
  type LogSanitizeOptions,
  type RedactionProfile,
  type RedactOptions,
  redactString,
  type SanitizeOptions,
} from '../../src/logging/index.ts'

describe('RFC-0029 public types', () => {
  test('one TenantRequiredError; it needs the table', () => {
    expectTypeOf(TenantRequiredFromData).toEqualTypeOf(TenantRequiredError)
    // @ts-expect-error: the v1 no-argument constructor is gone; name the table
    new TenantRequiredError()
    expectTypeOf(new TenantRequiredError('projects').code).toBeString()
  })

  test('tenantColumn() and tenantMode()', () => {
    expectTypeOf(tenantColumn).returns.toEqualTypeOf<string | undefined>()
    expectTypeOf(tenantMode).returns.toEqualTypeOf<TenantMode>()
    expectTypeOf<TenantMode>().toEqualTypeOf<'scoped' | 'unscopable' | 'global'>()
    // @ts-expect-error: tenantMode needs the table
    tenantMode()
  })

  test('readAppTenancy() reads files, never runs them', () => {
    expectTypeOf(readAppTenancy).returns.resolves.toEqualTypeOf<AppTenancy | undefined>()
    // @ts-expect-error: the sources are named
    tenancyFromSources('export default { enabled: true }')
  })

  test('redaction: a named profile only; no rule list, no off switch', () => {
    expectTypeOf<RedactionProfile>().toEqualTypeOf<'strict' | 'records'>()
    redactString('x', { profile: 'records', extraPatterns: [/a/] })
    createSanitizer({ profile: 'strict', extraKeys: ['iban'] })
    // @ts-expect-error: an unknown profile literal
    redactString('x', { profile: 'relaxed' })
    // @ts-expect-error: no public rule list
    redactString('x', { disable: new Set(['jwt']) })
    // @ts-expect-error: no public rule list
    createSanitizer({ disable: new Set(['jwt']) })
    // @ts-expect-error: redaction is always on
    createSanitizer({ redact: false })
    expectTypeOf<SanitizeOptions>().not.toHaveProperty('redact')
    expectTypeOf<SanitizeOptions>().not.toHaveProperty('disable')
    expectTypeOf<RedactOptions>().toEqualTypeOf<{
      readonly profile?: RedactionProfile
      readonly extraPatterns?: readonly RegExp[]
    }>()
  })

  test('logs take no profile and no sanitiser function: always strict', () => {
    expectTypeOf<LogSanitizeOptions>().not.toHaveProperty('profile')
    const transport = {} as Parameters<typeof createPipelineLogger>[0]['transport']
    // @ts-expect-error: logs are always 'strict' (RFC-0029 §4.5)
    createPipelineLogger({ transport, sanitize: { profile: 'records' } })
    // @ts-expect-error: no profile for the emitter either
    createEmitter({ sinks: [], sanitize: { profile: 'records' } })
    // @ts-expect-error: a sanitiser function can't replace the built-in redaction
    createEmitter({ sinks: [], sanitize: (value: unknown) => value })
  })

  test('the model catalog hands out untyped model classes', () => {
    expectTypeOf(ModelCatalogToken).toEqualTypeOf<Token<ModelCatalog>>()
    expectTypeOf<ModelCatalog['forTable']>().returns.resolves.toEqualTypeOf<
      ModelCatalogEntry | undefined
    >()
    expectTypeOf<ModelCatalogEntry>().toEqualTypeOf<{
      readonly model: AnyModelClass
      readonly policy: Policy<unknown>
    }>()
    const catalog = {} as ModelCatalog
    // @ts-expect-error: register() takes a model class, not a table name
    catalog.register('posts')
  })

  test('app.databaseEnv(), killProcessTree(), storage exposure, TenantDirectory', () => {
    expectTypeOf<Application['databaseEnv']>().returns.toEqualTypeOf<
      Readonly<Record<string, string | undefined>>
    >()
    expectTypeOf(killProcessTree).returns.toEqualTypeOf<Promise<void>>()
    // @ts-expect-error: the grace is a number of milliseconds
    void killProcessTree({} as never, { graceMs: '5s' })
    expectTypeOf<StorageDisk['exposure']>().toEqualTypeOf<'private' | 'public' | undefined>()
    expectTypeOf<StorageManager['isPrivate']>().toEqualTypeOf<(name: string) => boolean>()
    expectTypeOf(TenantDirectoryToken).toEqualTypeOf<Token<TenantDirectory>>()
    expectTypeOf<TenantDirectory['list']>().returns.resolves.toEqualTypeOf<TenantDirectoryPage>()
    const page = {} as TenantDirectoryPage
    // @ts-expect-error: ids only, read-only
    page.ids.push('x')
  })
})
