/**
 * Property tests for cache values and tags:
 *
 * - any JSON value round-trips exactly (after JSON's own `-0` → `0`), on the memory and file
 *   stores, and its encoding never holds a `__proto__` key;
 * - decoding never throws, whatever the bytes (fuzz), and never yields a prototype-pollution
 *   payload;
 * - tags (model-based): after any sequence of puts, gets, forgets and tag flushes, a tagged read
 *   returns exactly what a simple reference model says, in any tag order.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FileCacheStore } from '../../src/cache/file-store.ts'
import { CacheRepository } from '../../src/cache/repository.ts'
import { decodeCacheValue, encodeCacheValue, isSafeCacheValue } from '../../src/cache/serializer.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { MemoryCacheStore } from '../../src/http/app/memory-cache.ts'
import { tempFolder } from './support.ts'

/** JSON values without `__proto__` keys (those are refused on purpose, tested elsewhere). */
const jsonValue = fc
  .jsonValue({ maxDepth: 6 })
  .filter((value) => !JSON.stringify(value).includes('"__proto__"'))

/** What JSON itself gives back (it turns -0 into 0). */
const normalised = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown

describe('cache values', () => {
  it('round-trip any JSON value through encode and decode', () => {
    fc.assert(
      fc.property(jsonValue, (value) => {
        expect(decodeCacheValue(encodeCacheValue(value))).toEqual(normalised(value))
      }),
      { numRuns: 300 },
    )
  })

  it('round-trip any JSON value through the memory and file stores', async () => {
    const folder = tempFolder('strut-cache-prop-')
    try {
      const clock = createTestClock()
      const caches = [
        new CacheRepository({ store: new MemoryCacheStore({ clock }), clock }),
        new CacheRepository({
          store: new FileCacheStore({ directory: folder.path, clock }),
          clock,
        }),
      ]
      await fc.assert(
        fc.asyncProperty(
          jsonValue,
          fc.string({ minLength: 1, maxLength: 40 }),
          async (value, key) => {
            fc.pre(!key.startsWith('__sv:') && !key.includes('\u0000'))
            for (const cache of caches) {
              await cache.put(key, value)
              expect(await cache.get(key)).toEqual(normalised(value))
            }
          },
        ),
        { numRuns: 60 },
      )
    } finally {
      folder.cleanup()
    }
  })

  it('decoding never throws and never yields a pollution payload (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.json(),
          fc.constantFrom(
            '{"__proto__":{"admin":true}}',
            '{"a":{"__proto__":{"x":1}}}',
            '{"constructor":{"prototype":{"admin":true}}}',
            `${'['.repeat(5000)}${']'.repeat(5000)}`,
            '{"a":1,}',
            '\u0000',
          ),
        ),
        (text) => {
          const value = decodeCacheValue(text)
          expect(isSafeCacheValue(value)).toBe(true)
        },
      ),
      { numRuns: 500 },
    )
    expect(({} as { admin?: boolean }).admin).toBeUndefined()
  })
})

type TagOp =
  | {
      readonly kind: 'put'
      readonly tags: readonly string[]
      readonly key: string
      readonly value: number
    }
  | { readonly kind: 'get'; readonly tags: readonly string[]; readonly key: string }
  | { readonly kind: 'forget'; readonly tags: readonly string[]; readonly key: string }
  | { readonly kind: 'flush'; readonly tags: readonly string[] }

const TAGS = ['a', 'b', 'c', 'd']
const tagSet = fc
  .subarray(TAGS, { minLength: 1 })
  .chain((tags) => fc.shuffledSubarray(tags, { minLength: tags.length }))
const key = fc.constantFrom('k1', 'k2', 'k3')
const op: fc.Arbitrary<TagOp> = fc.oneof(
  fc.record({ kind: fc.constant('put' as const), tags: tagSet, key, value: fc.integer() }),
  fc.record({ kind: fc.constant('get' as const), tags: tagSet, key }),
  fc.record({ kind: fc.constant('forget' as const), tags: tagSet, key }),
  fc.record({ kind: fc.constant('flush' as const), tags: tagSet }),
)

/** The reference model: an item is (tag set, key) → value; flushing a tag drops every item holding it. */
class TagModel {
  readonly #items = new Map<
    string,
    { readonly tags: ReadonlySet<string>; readonly value: number }
  >()

  static id(tags: readonly string[], key: string): string {
    return `${[...new Set(tags)].sort().join(',')}|${key}`
  }

  put(tags: readonly string[], key: string, value: number): void {
    this.#items.set(TagModel.id(tags, key), { tags: new Set(tags), value })
  }

  get(tags: readonly string[], key: string): number | undefined {
    return this.#items.get(TagModel.id(tags, key))?.value
  }

  forget(tags: readonly string[], key: string): void {
    this.#items.delete(TagModel.id(tags, key))
  }

  flush(tags: readonly string[]): void {
    for (const [id, item] of this.#items)
      if (tags.some((tag) => item.tags.has(tag))) this.#items.delete(id)
  }
}

describe('tags (model-based)', () => {
  it('a tagged read always matches the reference model', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 40 }), async (ops) => {
        const clock = createTestClock()
        const cache = new CacheRepository({ store: new MemoryCacheStore({ clock }), clock })
        const model = new TagModel()
        for (const step of ops) {
          const tagged = cache.tags(step.tags)
          switch (step.kind) {
            case 'put':
              await tagged.put(step.key, step.value)
              model.put(step.tags, step.key, step.value)
              break
            case 'get':
              expect(await tagged.get(step.key)).toBe(model.get(step.tags, step.key))
              break
            case 'forget':
              await tagged.forget(step.key)
              model.forget(step.tags, step.key)
              break
            case 'flush':
              await tagged.flush()
              model.flush(step.tags)
              break
          }
        }
        // Finally every item the model knows is readable, and only those.
        for (const tags of [['a'], ['a', 'b'], ['b', 'c', 'd'], TAGS])
          for (const name of ['k1', 'k2', 'k3'])
            expect(await cache.tags(tags).get(name)).toBe(model.get(tags, name))
      }),
      { numRuns: 150 },
    )
  })
})
