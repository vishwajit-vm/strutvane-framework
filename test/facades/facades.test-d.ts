/**
 * Facade signatures: return types flow through, misuse fails to compile, and the 0.3 facades
 * return `never`.
 */
import { describe, expectTypeOf, it } from 'vitest'
import type { CacheStore } from '../../src/cache/contract.ts'
import type { CacheLock } from '../../src/cache/lock.ts'
import type { CacheRepository, TaggedCache } from '../../src/cache/repository.ts'
import type { Logger } from '../../src/contracts/logger.ts'
import type { Database } from '../../src/database/types.ts'
import {
  Bus,
  Cache,
  Crypt,
  DB,
  Hash,
  Log,
  Mail,
  Queue,
  Route,
  Url,
} from '../../src/facades/index.ts'
import type { MatchedRoute } from '../../src/http/app/context.ts'
import type { SentMessage } from '../../src/mail/contract.ts'
import type { BatchStatus } from '../../src/queue/batches.ts'

describe('facade types', () => {
  it('Cache keeps the type remember() computes, and get() is unknown', () => {
    expectTypeOf(Cache.remember('n', 60, () => 3)).toEqualTypeOf<Promise<number>>()
    expectTypeOf(Cache.rememberForever('s', async () => 'x')).toEqualTypeOf<Promise<string>>()
    expectTypeOf(Cache.get('k')).toEqualTypeOf<Promise<unknown>>()
    expectTypeOf(Cache.store('file')).toEqualTypeOf<CacheRepository>()
    expectTypeOf(Cache.store('file').unscopedStore).toEqualTypeOf<CacheStore>()
    expectTypeOf(Cache.flexible('f', [5, 60], () => 3)).toEqualTypeOf<Promise<number>>()
    expectTypeOf(Cache.tags(['a']).remember('r', 60, () => 'x')).toEqualTypeOf<Promise<string>>()
    expectTypeOf(Cache.tags('a')).toEqualTypeOf<TaggedCache>()
    expectTypeOf(Cache.lock('l', 10)).toEqualTypeOf<CacheLock>()
    expectTypeOf(Cache.lock('l', 10).get(() => 1)).toEqualTypeOf<Promise<number | false>>()
    expectTypeOf(Cache.lock('l', 10).get()).toEqualTypeOf<Promise<boolean>>()
    expectTypeOf(Cache.lock('l', 10).block(5, async () => 'x')).toEqualTypeOf<Promise<string>>()
    expectTypeOf(Cache.global()).toEqualTypeOf<CacheRepository>()
    void Cache.put('k', 1, new Date())
    // @ts-expect-error a TTL is seconds or a Date, not a string
    void Cache.put('k', 1, '60')
    // @ts-expect-error a lock needs its ttl
    void Cache.lock('l')
    // @ts-expect-error tags are strings
    void Cache.tags(42)
    // @ts-expect-error flexible takes [fresh, stale]
    void Cache.flexible('k', [5], () => 1)
  })

  it('Log takes a message and fields, and hands out a Logger', () => {
    expectTypeOf(Log.child({ module: 'billing' })).toEqualTypeOf<Logger>()
    // @ts-expect-error the message is a string
    Log.info(42)
    // @ts-expect-error no such level
    Log.verbose('x')
  })

  it('Crypt.decrypt returns unknown, DB.query rows are typed', () => {
    expectTypeOf(Crypt.decrypt('payload')).toEqualTypeOf<unknown>()
    expectTypeOf(Crypt.encryptString('x')).toEqualTypeOf<string>()
    expectTypeOf(DB.query<{ id: number }>('select id from posts')).toEqualTypeOf<
      Promise<{ id: number }[]>
    >()
    expectTypeOf(DB.connection()).toEqualTypeOf<Database>()
  })

  it('Url and Route are typed like route()', () => {
    expectTypeOf(Url.route('posts.show', { post: 7 })).toEqualTypeOf<string>()
    expectTypeOf(Route.current()).toEqualTypeOf<MatchedRoute | undefined>()
    // @ts-expect-error a route name is a string
    Url.route(7)
  })

  it('the 0.3 facades still to come compile and return never', () => {
    expectTypeOf(Hash.make).returns.toEqualTypeOf<never>()
    // @ts-expect-error not a member of the reserved Hash facade
    Hash.dispatch()
  })

  it('Queue and Bus are the real facades now', () => {
    expectTypeOf(Queue.size()).toEqualTypeOf<Promise<number>>()
    expectTypeOf(Bus.findBatch('id')).toEqualTypeOf<Promise<BatchStatus | undefined>>()
    // @ts-expect-error push() takes a JobCall (Job.with(data)), not raw data
    void Queue.push({ userId: 1 })
    // @ts-expect-error not a member of the Queue facade
    Queue.dispatch()
  })

  it('Mail is the real facade now', () => {
    expectTypeOf(Mail.raw).returns.toEqualTypeOf<Promise<SentMessage>>()
    // @ts-expect-error send() needs a Mailable
    Mail.send()
    // @ts-expect-error a recipient is an address string or { address | email, name }
    Mail.to(42)
  })
})
