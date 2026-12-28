/**
 * `read-hooks.ts`, the v2 wiring of `resource.beforeQuery` and `resource.serialize`, on its own
 * (the HTTP proof on real engines is `test/database/orm/v2-read-hooks.test.ts`):
 *
 * - no handler: nothing runs, nothing is copied, the policy's scope is never even computed;
 * - `beforeQuery`: the v1 payload, registration order, a returned filter ANDed (never wider:
 *   `true` adds nothing), the policy's own part recognised and not re-translated, an undescribed
 *   table matching nothing, a non-filter or malformed filter a 500, a handler error propagated;
 * - the record checks before and after a write (no re-read without narrowing), and includes
 *   narrowed in SQL and in memory;
 * - `serialize`: own fields to the model's handlers, included rows to the related model's, put
 *   back; a missing record or a non-object JSON form fails closed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { QueryFilter } from '../../src/contracts/query-filter.ts'
import { createContainer } from '../../src/core/container.ts'
import { createHooks, HookError, type HookRegistry } from '../../src/core/hooks.ts'
import { HooksToken } from '../../src/core/tokens.ts'
import { registerSchema } from '../../src/database/schema/registry.ts'
import { runInApplication } from '../../src/foundation/current.ts'
import type { AuthUser } from '../../src/foundation/registry.ts'
import type { HttpContext } from '../../src/http/app/context.ts'
import { NO_ROWS } from '../../src/http/app/filter-scope.ts'
import {
  assertInQueryScope,
  assertStillInQueryScope,
  queryHookScope,
  serializeAllForResponse,
  serializeForResponse,
  withIncludeQueryHooks,
} from '../../src/http/app/read-hooks.ts'
import type {
  Constraint,
  IncludeAccess,
  ResourceModel,
  ResourceReadAccess,
  ResourceRecord,
} from '../../src/http/app/resource-model.ts'
import { discoverMigrations, loadMigrations, replayMigrations } from '../../src/schema/replay.ts'
import { schemaSnapshot } from '../../src/schema/snapshot.ts'

const ROOT = join(import.meta.dirname, '..', '..')
const MIGRATION = `import { migration } from '${pathToFileURL(join(ROOT, 'src', 'entries', 'schema.ts')).href}'
export default migration({
  up(schema) {
    schema.create('tickets', (t) => {
      t.id()
      t.integer('owner_id')
      t.string('title')
      t.boolean('open')
      t.timestamp('closed_at').nullable()
    })
    schema.create('comments', (t) => { t.id(); t.integer('ticket_id'); t.string('body') })
  },
  down(schema) { schema.drop('comments'); schema.drop('tickets') },
})
`

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), 'strut-read-hooks-'))
  try {
    writeFileSync(join(folder, '2026_12_28_000000_create_tables.ts'), MIGRATION)
    const replay = await replayMigrations(await loadMigrations(discoverMigrations(folder)))
    registerSchema(schemaSnapshot(replay.state))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
})
afterAll(() => {
  registerSchema({ version: 1, tables: {} })
})

const MEMBER = { id: '7', type: 'user', roles: ['member'], attrs: {} } as AuthUser
const ctx = { user: MEMBER } as unknown as HttpContext

type Hooks = HookRegistry<Record<string, unknown>>

/** Run `work` inside an app whose container holds `hooks`. */
function inApp<T>(hooks: Hooks, work: () => Promise<T>): Promise<T> {
  const container = createContainer()
  container.value(HooksToken, hooks)
  return runInApplication({ container, basePath: ROOT }, work)
}

/** A record as the ORM gives one: own properties and a JSON form. */
function record(values: Record<string, unknown>, json?: unknown): ResourceRecord {
  return {
    ...values,
    toJSON: () => json ?? { ...values },
    routeKey: (field?: string) => values[field ?? 'id'] as string,
    updateFromValidated: async () => undefined,
    delete: async () => undefined,
  } as unknown as ResourceRecord
}

/** A model with just what the read hooks use. */
function fakeModel(
  table: string,
  name: string,
  options: {
    readonly includable?: Readonly<Record<string, ResourceModel>>
    readonly bind?: (value: string) => ResourceRecord | null
  } = {},
): ResourceModel & { binds: string[] } {
  const binds: string[] = []
  const model = {
    name,
    binds,
    metadata: () => ({
      table,
      model: name,
      label: { singular: name, plural: `${name}s` },
      primaryKey: 'id',
      fields: [],
    }),
    paginate: async () => ({ data: [], meta: {} }),
    createFromValidated: async () => record({}),
    resolveRouteBinding: async (value: string) => {
      binds.push(value)
      return options.bind?.(value) ?? null
    },
    isTaken: async () => false,
    transaction: <T>(work: () => Promise<T>) => work(),
    ...(options.includable === undefined
      ? {}
      : { includable: (key: string) => options.includable?.[key] }),
  }
  return model as unknown as ResourceModel & { binds: string[] }
}

const Comment = fakeModel('comments', 'Comment')
const Ticket = fakeModel('tickets', 'Ticket', { includable: { comments: Comment, owner: Comment } })
const POLICY: readonly Constraint[] = [{ column: 'closed_at', equals: null }]

const own: QueryFilter = { op: 'eq', field: 'owner_id', value: { $actor: 'id' } }

describe('resource.beforeQuery: queryHookScope', () => {
  test('no handler: nothing runs, and the policy scope is never computed', async () => {
    let asked = 0
    const scope = await inApp(createHooks(), () =>
      queryHookScope(ctx, Ticket, 'viewAny', async () => {
        asked++
        return POLICY
      }),
    )
    expect(scope.constraints).toEqual([])
    expect(scope.matches({})).toBe(true)
    expect(asked).toBe(0)
  })

  test('the v1 payload, handlers in registration order, each seeing the one before', async () => {
    const hooks = createHooks()
    const seen: unknown[] = []
    hooks.on(
      'resource.beforeQuery',
      (payload) => {
        seen.push(payload)
        return { ...(payload as object), filter: own }
      },
      { name: 'first' },
    )
    hooks.on(
      'resource.beforeQuery',
      (payload) => {
        seen.push(payload)
        return undefined
      },
      { name: 'second' },
    )
    const scope = await inApp(hooks, () => queryHookScope(ctx, Ticket, 'view', async () => POLICY))
    expect(seen[0]).toEqual({
      resource: 'Ticket',
      action: 'view',
      actor: MEMBER,
      filter: { op: 'and', filters: [{ op: 'isNull', field: 'closed_at' }] },
    })
    expect((seen[1] as { filter: unknown }).filter).toBe(own)
    // `$actor: 'id'` is the request user's id, as the column's type.
    expect(scope.constraints).toEqual([{ column: 'owner_id', equals: 7 }])
    expect(scope.matches({ owner_id: 7 })).toBe(true)
    expect(scope.matches({ owner_id: '7' })).toBe(true)
    expect(scope.matches({ owner_id: 8 })).toBe(false)
    expect(scope.matches({})).toBe(false)
  })

  test('unchanged, `true`, or the policy filter itself: no narrowing, never wider', async () => {
    const returns: ((payload: { filter: QueryFilter }) => unknown)[] = [
      () => undefined,
      (payload) => payload,
      (payload) => ({ ...payload }),
      (payload) => ({ ...payload, filter: undefined }),
      (payload) => ({ ...payload, filter: { op: 'true' } }),
      (payload) => ({ ...payload, filter: { op: 'and', filters: [payload.filter] } }),
      (payload) => ({ ...payload, filter: { op: 'or', filters: [payload.filter, own] } }),
    ]
    for (const [index, answer] of returns.entries()) {
      const hooks = createHooks()
      hooks.on('resource.beforeQuery', (p) => answer(p as never) as never, { name: 'h' })
      const scope = await inApp(hooks, () =>
        queryHookScope(ctx, Ticket, 'viewAny', async () => POLICY),
      )
      expect(scope.constraints, String(index)).toEqual([])
      expect(scope.matches({ owner_id: 1 }), String(index)).toBe(true)
    }
  })

  test("the policy's own part is recognised, so columns it can't translate don't empty the list", async () => {
    const hooks = createHooks()
    hooks.on(
      'resource.beforeQuery',
      (payload) => {
        const p = payload as { filter: QueryFilter }
        return { ...p, filter: { op: 'and', filters: [p.filter, own] } }
      },
      { name: 'h' },
    )
    // closed_at is a timestamp, which the catalog doesn't describe: translated on its own it
    // would match nothing. Recognised as the policy's part, only the handler's own is added.
    const scope = await inApp(hooks, () =>
      queryHookScope(ctx, Ticket, 'viewAny', async () => POLICY),
    )
    expect(scope.constraints).toEqual([{ column: 'owner_id', equals: 7 }])
    // A copy of the policy filter is not the policy filter: translated, and narrowed to nothing.
    const copy = createHooks()
    copy.on(
      'resource.beforeQuery',
      (payload) => {
        const p = payload as { filter: QueryFilter }
        return { ...p, filter: structuredClone(p.filter) }
      },
      { name: 'h' },
    )
    const copied = await inApp(copy, () =>
      queryHookScope(ctx, Ticket, 'viewAny', async () => POLICY),
    )
    expect(copied.constraints).toEqual([NO_ROWS])
  })

  test('what the conditions cannot say narrows; a table the catalog does not describe matches nothing', async () => {
    const hooks = createHooks()
    hooks.on(
      'resource.beforeQuery',
      (payload) => ({ ...(payload as object), filter: { op: 'ne', field: 'title', value: 'x' } }),
      { name: 'h' },
    )
    const narrowed = await inApp(hooks, () =>
      queryHookScope(ctx, Ticket, 'viewAny', async () => []),
    )
    expect(narrowed.constraints).toEqual([NO_ROWS])
    expect(narrowed.matches({ title: 'y' })).toBe(false)
    const Unknown = fakeModel('not_in_schema', 'Unknown')
    const hidden = createHooks()
    hidden.on('resource.beforeQuery', (payload) => ({ ...(payload as object), filter: own }), {
      name: 'h',
    })
    const none = await inApp(hidden, () => queryHookScope(ctx, Unknown, 'viewAny', async () => []))
    expect(none.constraints).toEqual([NO_ROWS])
    expect(none.matches({ owner_id: 7 })).toBe(false)
  })

  test('fail closed: a non-filter, a malformed filter, a handler error', async () => {
    const answers: [unknown, RegExp][] = [
      ['everything', /not a QueryFilter for Ticket\.viewAny/],
      [{ op: 3 }, /not a QueryFilter/],
      [null, /not a QueryFilter/],
      [{ op: 'and', filters: 5 }, /malformed filter for Ticket\.viewAny/],
    ]
    for (const [filter, message] of answers) {
      const hooks = createHooks()
      hooks.on('resource.beforeQuery', (payload) => ({ ...(payload as object), filter }), {
        name: 'h',
      })
      await expect(
        inApp(hooks, () => queryHookScope(ctx, Ticket, 'viewAny', async () => [])),
        JSON.stringify(filter),
      ).rejects.toThrow(message)
    }
    const failing = createHooks()
    failing.on(
      'resource.beforeQuery',
      () => {
        throw new Error('bug')
      },
      { name: 'h' },
    )
    await expect(
      inApp(failing, () => queryHookScope(ctx, Ticket, 'viewAny', async () => [])),
    ).rejects.toBeInstanceOf(HookError)
  })
})

/** Hooks whose only handler narrows tickets to `owner_id = 7`, recording each action. */
function ownRows(actions: string[] = []): Hooks {
  const hooks = createHooks()
  hooks.on(
    'resource.beforeQuery',
    (payload) => {
      const p = payload as { action: string; resource: string }
      actions.push(`${p.resource}.${p.action}`)
      return p.resource === 'Ticket' ? { ...p, filter: own } : undefined
    },
    { name: 'h' },
  )
  return hooks
}

describe('record checks', () => {
  test('assertInQueryScope: each action in order; outside any, the refusal', async () => {
    const actions: string[] = []
    const refuse = () => new Error('refused')
    await inApp(ownRows(actions), () =>
      assertInQueryScope(ctx, Ticket, { owner_id: 7 }, ['view', 'update'], async () => [], refuse),
    )
    expect(actions).toEqual(['Ticket.view', 'Ticket.update'])
    await expect(
      inApp(ownRows(), () =>
        assertInQueryScope(ctx, Ticket, { owner_id: 8 }, ['view'], async () => [], refuse),
      ),
    ).rejects.toThrow('refused')
  })

  test('assertStillInQueryScope: re-reads only when narrowed, and refuses a moved or gone row', async () => {
    const refuse = () => new Error('moved')
    const rows: Record<string, ResourceRecord | null> = {
      '1': record({ id: '1', owner_id: 7 }),
      '2': record({ id: '2', owner_id: 8 }),
      '3': null,
    }
    const Tickets = fakeModel('tickets', 'Ticket', { bind: (value) => rows[value] ?? null })
    // No handler: no re-read at all.
    await inApp(createHooks(), () =>
      assertStillInQueryScope(ctx, Tickets, record({ id: '2' }), ['view'], async () => [], refuse),
    )
    expect(Tickets.binds).toEqual([])
    // A handler that narrows nothing for this resource: no re-read either.
    await inApp(ownRows(), () =>
      assertStillInQueryScope(ctx, Comment, record({ id: '2' }), ['view'], async () => [], refuse),
    )
    expect(Comment.binds).toEqual([])
    await inApp(ownRows(), () =>
      assertStillInQueryScope(ctx, Tickets, record({ id: '1' }), ['view'], async () => [], refuse),
    )
    expect(Tickets.binds).toEqual(['1'])
    for (const id of ['2', '3'])
      await expect(
        inApp(ownRows(), () =>
          assertStillInQueryScope(
            ctx,
            Tickets,
            record({ id, owner_id: 7 }),
            ['view', 'update'],
            async () => [],
            refuse,
          ),
        ),
        id,
      ).rejects.toThrow('moved')
  })
})

describe('includes: withIncludeQueryHooks', () => {
  const rule: IncludeAccess = {
    constraints: [{ column: 'body', equals: 'x' }],
    readable: ['id'],
    visible: async (row) => (row as { visible?: boolean }).visible !== false,
  }
  const access: ResourceReadAccess = {
    readable: undefined,
    includes: new Map([['comments', rule]]),
  }

  test('unchanged without includes, without handlers, or when the handlers narrow nothing', async () => {
    const empty: ResourceReadAccess = { readable: undefined, includes: new Map() }
    expect(await inApp(ownRows(), () => withIncludeQueryHooks(ctx, Ticket, empty))).toBe(empty)
    expect(await inApp(createHooks(), () => withIncludeQueryHooks(ctx, Ticket, access))).toBe(
      access,
    )
    const same = await inApp(ownRows(), () => withIncludeQueryHooks(ctx, Ticket, access))
    expect(same.includes.get('comments')).toBe(rule)
  })

  test('narrowed in the eager load and on every row; an unknown related model shows nothing', async () => {
    const hooks = createHooks()
    const seen: unknown[] = []
    hooks.on(
      'resource.beforeQuery',
      (payload) => {
        seen.push(payload)
        return { ...(payload as object), filter: { op: 'eq', field: 'ticket_id', value: 3 } }
      },
      { name: 'h' },
    )
    const narrowed = await inApp(hooks, () =>
      withIncludeQueryHooks(ctx, Ticket, {
        readable: ['id'],
        includes: new Map([
          ['comments', rule],
          ['ghosts', rule],
        ]),
      }),
    )
    expect(seen).toEqual([
      expect.objectContaining({
        resource: 'Comment',
        action: 'viewAny',
        filter: { op: 'and', filters: [{ op: 'eq', field: 'body', value: 'x' }] },
      }),
    ])
    expect(narrowed.readable).toEqual(['id'])
    const comments = narrowed.includes.get('comments')
    expect(comments?.constraints).toEqual([...rule.constraints, { column: 'ticket_id', equals: 3 }])
    expect(comments?.readable).toEqual(['id'])
    expect(await comments?.visible({ ticket_id: 3 })).toBe(true)
    expect(await comments?.visible({ ticket_id: 4 })).toBe(false)
    // Both must agree: the related policy's `view` still has its say.
    expect(await comments?.visible({ ticket_id: 3, visible: false })).toBe(false)
    const ghosts = narrowed.includes.get('ghosts')
    expect(ghosts?.constraints).toEqual([...rule.constraints, NO_ROWS])
    expect(await ghosts?.visible({ ticket_id: 3 })).toBe(false)
  })
})

describe('resource.serialize', () => {
  test('no handler: the record itself, not a copy', async () => {
    const one = record({ id: 1 })
    expect(await inApp(createHooks(), () => serializeForResponse(ctx, Ticket, one))).toBe(one)
    const list = [one]
    expect(await inApp(createHooks(), () => serializeAllForResponse(ctx, Ticket, list))).toBe(list)
  })

  test('own fields to the model, each included row to its own model, put back', async () => {
    const hooks = createHooks()
    const seen: { resource: string; type: string; record: Record<string, unknown> }[] = []
    hooks.on(
      'resource.serialize',
      (payload) => {
        const p = payload as (typeof seen)[number]
        seen.push(p)
        const { secret: _secret, ...rest } = p.record
        return { ...p, record: { ...rest, by: p.resource } }
      },
      { name: 'strip' },
    )
    const json = {
      id: 1,
      secret: 's',
      meta: { secret: 'json column, a field' },
      comments: [{ id: 2, secret: 'c' }],
      owner: { id: 3, secret: 'o', comments: [{ id: 4, secret: 'nested' }] },
    }
    const out = await inApp(hooks, () => serializeForResponse(ctx, Ticket, record({}, json)))
    expect(out).toEqual({
      id: 1,
      meta: { secret: 'json column, a field' },
      by: 'Ticket',
      comments: [{ id: 2, by: 'Comment' }],
      // One level: an included row's own relation-like keys are its fields.
      owner: { id: 3, comments: [{ id: 4, secret: 'nested' }], by: 'Comment' },
    })
    expect(seen.map((p) => `${p.resource}/${p.type}`)).toEqual([
      'Ticket/ticket',
      'Comment/comment',
      'Comment/comment',
    ])
    expect(seen[0]?.record).not.toHaveProperty('comments')
    expect(seen[0]?.record).not.toHaveProperty('owner')
    // A relation that loaded nothing stays null, and its handlers don't run.
    seen.length = 0
    const empty = await inApp(hooks, () =>
      serializeForResponse(ctx, Ticket, record({}, { id: 5, owner: null, comments: [] })),
    )
    expect(empty).toEqual({ id: 5, by: 'Ticket', owner: null, comments: [] })
    expect(seen).toHaveLength(1)
    // Lists: each record in order.
    seen.length = 0
    const page = await inApp(hooks, () =>
      serializeAllForResponse(ctx, Ticket, [record({ id: 6 }), record({ id: 7 })]),
    )
    expect(page).toEqual([
      { id: 6, by: 'Ticket' },
      { id: 7, by: 'Ticket' },
    ])
    // A model that can include nothing: every key is a field.
    seen.length = 0
    const plain = await inApp(hooks, () =>
      serializeForResponse(ctx, Comment, record({}, { id: 8, comments: [{ secret: 'kept' }] })),
    )
    expect(plain).toEqual({ id: 8, comments: [{ secret: 'kept' }], by: 'Comment' })
  })

  test('fail closed: no record back, a non-object JSON form, a handler error', async () => {
    const answers: unknown[] = [{ record: undefined }, { record: [1] }, { record: 'x' }]
    for (const answer of answers) {
      const hooks = createHooks()
      hooks.on(
        'resource.serialize',
        (payload) => ({ ...(payload as object), ...(answer as object) }),
        {
          name: 'h',
        },
      )
      await expect(
        inApp(hooks, () => serializeForResponse(ctx, Ticket, record({ id: 1 }))),
        JSON.stringify(answer),
      ).rejects.toThrow(/returned no record for Ticket/)
    }
    const keep = createHooks()
    keep.on('resource.serialize', () => undefined, { name: 'h' })
    await expect(
      inApp(keep, () => serializeForResponse(ctx, Ticket, record({}, [1, 2]))),
    ).rejects.toThrow(/A Ticket record's JSON form is not an object/)
    await expect(
      inApp(keep, () =>
        serializeForResponse(ctx, Ticket, record({}, { id: 1, comments: ['not a row'] })),
      ),
    ).rejects.toThrow(/A Comment record's JSON form is not an object/)
    const failing = createHooks()
    failing.on(
      'resource.serialize',
      () => {
        throw new Error('bug')
      },
      { name: 'h' },
    )
    await expect(
      inApp(failing, () => serializeForResponse(ctx, Ticket, record({ id: 1 }))),
    ).rejects.toBeInstanceOf(HookError)
  })
})
