/**
 * `<model>.deleted` as an add-on seam (framework#91), on every engine.
 *
 * Add-ons that attach data to app records (media files, tags, comments, activity entries) clean
 * up by listening to `modelEventName(table, 'deleted')`. These tests pin what they rely on:
 *
 * - `delete()` (soft or hard) and `forceDelete()` each announce one `deleted`, with `soft`;
 * - the key comes in canonical text form (`keyText`), the same for every driver's spelling;
 * - a tenant row's event carries its tenant;
 * - nothing is announced before the commit, and nothing at all for a rolled-back delete,
 *   including one inside a savepoint whose outer transaction commits;
 * - the v2 ORM has no mass-delete path that could remove model rows without an event, and pivot
 *   rows removed by `detach()` are not model deletes.
 */
import { describe, expect, test } from 'vitest'
import {
  canonicalKeyText,
  type ModelEventDispatcher,
  type ModelEventPayload,
  modelEventName,
  runWithModelEvents,
  runWithTenant,
  transaction,
} from '../../../src/database/index.ts'
import { Label } from './fixtures/app/models/label.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { Tag } from './fixtures/app/models/tag.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeTag, makeUser } from './support/seed.ts'

const TENANT_A = '0193a0b2-0000-7000-8000-00000000000a'
const TENANT_B = '0193a0b2-0000-7000-8000-00000000000b'

interface Seen {
  readonly type: string
  readonly payload: ModelEventPayload
  readonly tenantId: string | undefined
}

/** A dispatcher that records only `deleted` events, with the tenant they were dispatched for. */
function deletions(): { readonly dispatcher: ModelEventDispatcher; readonly seen: Seen[] } {
  const seen: Seen[] = []
  return {
    seen,
    dispatcher: {
      wants: (type) => type.endsWith('.deleted'),
      dispatch: async (type, payload, tenantId) => {
        seen.push({ type, payload, tenantId })
      },
    },
  }
}

function suite(engine: Engine): void {
  useEngine(engine)

  test('delete() and forceDelete() announce one deleted each, with soft and the key as text', async () => {
    const { dispatcher, seen } = deletions()
    let postKey: unknown
    let tagKey: unknown
    await runWithModelEvents(dispatcher, async () => {
      const post = await makePost(await makeUser('Ada'), 'Hello')
      postKey = post.id
      await post.delete() // posts have deleted_at: trashed
      await post.forceDelete() // and now really gone
      const tag = await makeTag('news')
      tagKey = tag.id
      await tag.delete() // tags have no deleted_at: a real delete
    })
    expect(seen.map((event) => [event.type, event.payload.soft])).toEqual([
      ['post.deleted', true],
      ['post.deleted', false],
      ['tag.deleted', false],
    ])
    expect(seen[0]?.payload).toMatchObject({ table: 'posts', model: 'Post', key: postKey })
    // Base 10, no leading zeros, whatever type the driver handed back (number, bigint, string).
    expect(seen[0]?.payload.keyText).toBe(canonicalKeyText(postKey, 'id'))
    expect(seen[0]?.payload.keyText).toMatch(/^[1-9]\d*$/)
    expect(seen[2]?.payload.keyText).toBe(String(tagKey))
    // No tenant column on the blog tables: no tenant on the event.
    expect(seen.every((event) => event.tenantId === undefined)).toBe(true)
  })

  test("a tenant row's deleted carries its tenant, and its UUID key in lower case", async () => {
    const { dispatcher, seen } = deletions()
    const keys: unknown[] = []
    await runWithModelEvents(dispatcher, async () => {
      await runWithTenant(TENANT_A, async () => {
        const project = await Project.create({ name: 'Alpha', budget: 1 })
        keys.push(project.id)
        await project.delete()
      })
      await runWithTenant(TENANT_B, async () => {
        const label = await Label.create({ name: 'urgent' })
        keys.push(label.id)
        await label.forceDelete()
      })
    })
    expect(seen.map((event) => [event.type, event.tenantId])).toEqual([
      ['project.deleted', TENANT_A],
      ['label.deleted', TENANT_B],
    ])
    expect(seen[0]?.payload.keyText).toBe(String(keys[0]).toLowerCase())
    expect(seen[0]?.payload.keyText).toMatch(/^[0-9a-f-]{36}$/)
    expect(seen[1]?.payload.keyText).toBe(canonicalKeyText(keys[1], 'id'))
  })

  test('waits for the commit, and a rolled-back delete announces nothing', async () => {
    const { dispatcher, seen } = deletions()
    await runWithModelEvents(dispatcher, async () => {
      const kept = await makeTag('kept')
      await transaction(async () => {
        await kept.delete()
        throw new Error('undo')
      }).catch(() => undefined)
      expect(seen).toEqual([])
      expect(await Tag.find(kept.id)).toBeInstanceOf(Tag) // the row is still there

      const gone = await makeTag('gone')
      await transaction(async () => {
        await gone.delete()
        expect(seen).toEqual([]) // not committed yet
      })
      expect(seen.map((event) => event.payload.record['name'])).toEqual(['gone'])
    })
  })

  test('a delete in a rolled-back savepoint announces nothing, even when the outer commits', async () => {
    const { dispatcher, seen } = deletions()
    await runWithModelEvents(dispatcher, async () => {
      await runWithTenant(TENANT_A, async () => {
        const inner = await Project.create({ name: 'Inner', budget: 1 })
        const outer = await Project.create({ name: 'Outer', budget: 1 })
        await transaction(async () => {
          await transaction(async () => {
            await inner.delete()
            throw new Error('undo the savepoint only')
          }).catch(() => undefined)
          await outer.delete()
        })
        expect(await Project.find(inner.id)).toBeInstanceOf(Project)
      })
    })
    expect(seen.map((event) => [event.payload.record['name'], event.tenantId])).toEqual([
      ['Outer', TENANT_A],
    ])
  })

  test('no mass delete removes model rows silently; detach() is not a model delete', async () => {
    // The v2 query builder has no delete(): a model row is only removed through an instance,
    // which announces it. A future bulk delete must decide on events first (framework#91).
    const query: object = Post.query()
    expect('delete' in query).toBe(false)
    expect('forceDelete' in query).toBe(false)

    const { dispatcher, seen } = deletions()
    await runWithModelEvents(dispatcher, async () => {
      const post = await makePost(await makeUser('Grace'), 'Tagged')
      const tag = await makeTag('pinned')
      await post.tags().attach([tag.id])
      await post.tags().detach([tag.id]) // removes a post_tag pivot row, not a post or a tag
    })
    expect(seen).toEqual([])
  })
}

describe('canonicalKeyText', () => {
  test('integer keys: base 10, no leading zeros or sign, from any driver type', () => {
    for (const kind of ['id', 'integer', 'bigInteger', 'foreignId'] as const) {
      expect(canonicalKeyText(42, kind)).toBe('42')
      expect(canonicalKeyText(42n, kind)).toBe('42')
      expect(canonicalKeyText('42', kind)).toBe('42')
      expect(canonicalKeyText('0042', kind)).toBe('42')
      expect(canonicalKeyText('+7', kind)).toBe('7')
      expect(canonicalKeyText('0', kind)).toBe('0')
    }
    // Past 2^53: a string or bigint key keeps every digit.
    expect(canonicalKeyText('9007199254740993', 'bigInteger')).toBe('9007199254740993')
    expect(canonicalKeyText(9007199254740993n, 'id')).toBe('9007199254740993')
  })

  test('uuid keys are lower case; other string keys are kept exactly', () => {
    expect(canonicalKeyText('0193A0B2-0000-7000-8000-00000000000A', 'uuid')).toBe(TENANT_A)
    expect(canonicalKeyText('007', 'string')).toBe('007') // a string key is zero-sensitive
    expect(canonicalKeyText('ABC', 'string')).toBe('ABC') // and case-sensitive
    expect(canonicalKeyText('ABC', 'id')).toBe('ABC') // not a number: never guessed
  })

  test('a missing key is the empty string, and nothing throws', () => {
    expect(canonicalKeyText(undefined, 'id')).toBe('')
    expect(canonicalKeyText(null, 'uuid')).toBe('')
    expect(canonicalKeyText(1.5, 'id')).toBe('1.5')
  })

  test('numeric strings are canonicalised up to 40 digits; longer ones stay as they are', () => {
    const forty = `1${'0'.repeat(39)}`
    expect(canonicalKeyText(forty, 'bigInteger')).toBe(forty)
    expect(canonicalKeyText(`000${'9'.repeat(37)}`, 'id')).toBe('9'.repeat(37)) // 40 digits
    expect(canonicalKeyText(`+${'0'.repeat(39)}7`, 'id')).toBe('7') // sign + 40 digits
    const fortyOne = `0${'1'.repeat(40)}`
    expect(canonicalKeyText(fortyOne, 'id')).toBe(fortyOne) // 41 digits: unchanged, zero kept
    expect(canonicalKeyText(`-${fortyOne}`, 'integer')).toBe(`-${fortyOne}`)
  })

  test('a huge digit string costs no more than a short one (never parsed)', () => {
    const huge = '7'.repeat(1_000_000)
    const started = performance.now()
    for (let i = 0; i < 20; i += 1) expect(canonicalKeyText(huge, 'id')).toBe(huge)
    // BigInt parsing 1 MB of digits takes ~0.2 s each (seconds for 20); the bounded check is a quick miss.
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test('the event name add-ons subscribe to', () => {
    expect(modelEventName(Project, 'deleted')).toBe('project.deleted')
  })
})

describe.each(engines)('<model>.deleted for add-ons on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
